package cn.gdut.connect;

import android.net.Network;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** Encrypted, opt-in IPv4 status sharing for devices on the same local network. */
public final class Peers {
    private static final int PORT = 51307;
    private static final byte[] MAGIC = { 'G', 'D', '1' };
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final int MAX_PACKET = 384;
    private static final int MAX_PEERS = 32;
    private static final long HEARTBEAT = 8000;
    private static final long STALE = 35000;
    private static final long RETENTION = 600000;
    private static final Pattern ID = Pattern.compile("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", Pattern.CASE_INSENSITIVE);
    private static final List<String> PLATFORMS = Arrays.asList("macos", "windows", "android");
    private static final List<String> STATUSES = Arrays.asList("idle", "waiting", "connecting", "online", "paused", "error", "external");
    private static final List<String> INTERNET = Arrays.asList("verified", "unavailable", "unknown");

    private final String deviceId;
    private final Consumer<List<Peer>> onChange;
    private final Map<String, Peer> peers = new LinkedHashMap<>();
    private final Map<String, Long> seen = new LinkedHashMap<>();
    private final Set<String> stale = new LinkedHashSet<>();
    private Session session;
    private String status = "idle";
    private String internet = "unknown";
    private long lastSent;

    public static final class Peer {
        public final String id, platform, status, internet;
        public final long seenAt;

        public Peer(String id, String platform, String status, String internet, long seenAt) {
            this.id = id;
            this.platform = platform;
            this.status = status;
            this.internet = internet;
            this.seenAt = seenAt;
        }
    }

    private static final class Session {
        final DatagramSocket socket;
        final byte[] key;
        final String interfaceName;
        final boolean wifiBound;
        final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
        volatile List<Subnet> subnets = Collections.emptyList();

        Session(DatagramSocket socket, byte[] key, String interfaceName, boolean wifiBound) {
            this.socket = socket;
            this.key = key;
            this.interfaceName = interfaceName;
            this.wifiBound = wifiBound;
        }
    }

    private static final class Subnet {
        final int mask, prefix;
        final InetAddress broadcast;

        Subnet(byte[] address, int length, InetAddress broadcast) {
            mask = -1 << (32 - length);
            prefix = networkNumber(address) & mask;
            this.broadcast = broadcast;
        }

        boolean contains(int value) {
            return (value & mask) == prefix;
        }
    }

    public Peers(String deviceId, Consumer<List<Peer>> onChange) {
        if (deviceId == null || !ID.matcher(deviceId).matches()) throw new IllegalArgumentException("局域网设备标识无效。");
        this.deviceId = deviceId.toLowerCase(Locale.ROOT);
        this.onChange = onChange;
    }

    public static String createGroupCode() {
        byte[] key = new byte[32];
        RANDOM.nextBytes(key);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(key);
    }

    public static boolean isValidGroupCode(String value) {
        try {
            Arrays.fill(groupKey(value), (byte) 0);
            return true;
        } catch (IOException exception) {
            return false;
        }
    }

    private static byte[] groupKey(String value) throws IOException {
        String code = value == null ? "" : value.trim();
        if (code.matches("[A-Za-z0-9_-]{43}")) {
            byte[] key = Base64.getUrlDecoder().decode(code);
            if (Base64.getUrlEncoder().withoutPadding().encodeToString(key).equals(code)) return key;
        }
        throw new IOException("请填写有效的 43 位局域网配对码。");
    }

    public void start(String code) throws IOException {
        start(code, null);
    }

    public void start(String code, Network network) throws IOException {
        start(code, network, null);
    }

    public void start(String code, Network network, String interfaceName) throws IOException {
        byte[] key = groupKey(code);
        Session active;
        boolean clear;
        synchronized (this) {
            clear = closeSession();
            DatagramSocket socket = new DatagramSocket(null);
            try {
                socket.setReuseAddress(true);
                socket.setBroadcast(true);
                socket.bind(new InetSocketAddress(InetAddress.getByAddress(new byte[4]), PORT));
                if (network != null) network.bindSocket(socket);
            } catch (IOException | RuntimeException exception) {
                socket.close();
                Arrays.fill(key, (byte) 0);
                throw new IOException("无法启动局域网设备发现，请检查本机网络。");
            }
            active = new Session(socket, key, interfaceName, network != null);
            session = active;
            active.timer.scheduleAtFixedRate(() -> heartbeat(active), 0, HEARTBEAT, TimeUnit.MILLISECONDS);
            new Thread(() -> receive(active), "gdut-peer-receiver").start();
        }
        if (clear) notifyChange();
    }

    public void stop() {
        boolean clear;
        synchronized (this) {
            clear = closeSession();
        }
        if (clear) notifyChange();
    }

    private boolean closeSession() {
        Session previous = session;
        session = null;
        if (previous != null) {
            previous.socket.close();
            previous.timer.shutdownNow();
            Arrays.fill(previous.key, (byte) 0);
        }
        seen.clear();
        stale.clear();
        boolean clear = !peers.isEmpty();
        peers.clear();
        return clear;
    }

    public void setStatus(String status) {
        setStatus(status, "unknown");
    }

    public void setStatus(String status, String internet) {
        String nextStatus = STATUSES.contains(status) ? status : "idle";
        String nextInternet = INTERNET.contains(internet) ? internet : "unknown";
        synchronized (this) {
            if (nextStatus.equals(this.status) && nextInternet.equals(this.internet)) return;
            this.status = nextStatus;
            this.internet = nextInternet;
            Session active = session;
            if (active != null) {
                try {
                    active.timer.execute(() -> broadcast(active));
                } catch (RejectedExecutionException ignored) {
                    // The caller is leaving this group or switching networks.
                }
            }
        }
    }

    public synchronized List<Peer> list() {
        List<Peer> result = new ArrayList<>(peers.values());
        result.sort(Comparator.comparingLong((Peer peer) -> peer.seenAt).reversed());
        return result;
    }

    private void notifyChange() {
        if (onChange != null) onChange.accept(list());
    }

    private void heartbeat(Session active) {
        active.subnets = localSubnets(active.interfaceName, active.wifiBound);
        boolean changed = false;
        synchronized (this) {
            if (session != active) return;
            long now = System.currentTimeMillis();
            long cutoff = now - STALE;
            Iterator<Peer> iterator = peers.values().iterator();
            while (iterator.hasNext()) {
                Peer peer = iterator.next();
                if (peer.seenAt < now - RETENTION) {
                    iterator.remove();
                    stale.remove(peer.id);
                    changed = true;
                } else if (peer.seenAt < cutoff && stale.add(peer.id)) {
                    changed = true;
                }
            }
            seen.values().removeIf(timestamp -> timestamp < cutoff);
        }
        if (changed) notifyChange();
        broadcast(active);
    }

    private void broadcast(Session active) {
        if (active.subnets.isEmpty()) return;
        byte[] packet;
        synchronized (this) {
            if (session != active) return;
            lastSent = Math.max(System.currentTimeMillis(), lastSent + 1);
            try {
                JSONObject data = new JSONObject().put("v", 1).put("id", deviceId).put("platform", "android")
                        .put("status", status).put("internet", internet).put("ts", lastSent);
                packet = seal(active.key, data.toString());
            } catch (GeneralSecurityException | JSONException exception) {
                return;
            }
        }
        Set<InetAddress> targets = new LinkedHashSet<>();
        for (Subnet subnet : active.subnets) targets.add(subnet.broadcast);
        for (InetAddress target : targets) {
            try {
                active.socket.send(new DatagramPacket(packet, packet.length, target, PORT));
            } catch (IOException ignored) {
                // The next heartbeat refreshes addresses after interface changes.
            }
        }
    }

    private void receive(Session active) {
        byte[] buffer = new byte[MAX_PACKET + 1];
        while (!active.socket.isClosed()) {
            DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
            try {
                active.socket.receive(packet);
            } catch (IOException exception) {
                break;
            }
            if (packet.getLength() <= MAX_PACKET && localSender(active.subnets, packet.getAddress())) {
                accept(active, packet);
            }
        }
    }

    private void accept(Session active, DatagramPacket packet) {
        long now = System.currentTimeMillis();
        JSONObject data = open(active.key, packet.getData(), packet.getLength());
        if (data == null || !(data.opt("v") instanceof Number) || data.optInt("v", -1) != 1
                || !(data.opt("ts") instanceof Number)) return;
        String id = data.optString("id").toLowerCase(Locale.ROOT);
        String platform = data.optString("platform");
        String status = data.optString("status");
        String internet = data.optString("internet");
        long timestamp = data.optLong("ts", -1);
        if (!ID.matcher(id).matches() || deviceId.equals(id) || !PLATFORMS.contains(platform) || !STATUSES.contains(status)
                || !INTERNET.contains(internet) || timestamp < now - STALE || timestamp > now + 10000) return;

        synchronized (this) {
            if (session != active || timestamp <= seen.getOrDefault(id, 0L)) return;
            seen.remove(id);
            if (seen.size() >= MAX_PEERS * 4) seen.remove(seen.keySet().iterator().next());
            seen.put(id, timestamp);
            peers.remove(id);
            if (peers.size() >= MAX_PEERS) {
                String oldest = peers.keySet().iterator().next();
                peers.remove(oldest);
                stale.remove(oldest);
            }
            stale.remove(id);
            peers.put(id, new Peer(id, platform, status, internet, now));
        }
        notifyChange();
    }

    static byte[] seal(byte[] key, String json) throws GeneralSecurityException {
        byte[] nonce = new byte[12];
        RANDOM.nextBytes(nonce);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(MAGIC);
        byte[] encrypted = cipher.doFinal(json.getBytes(StandardCharsets.UTF_8));
        byte[] packet = new byte[MAGIC.length + nonce.length + encrypted.length];
        System.arraycopy(MAGIC, 0, packet, 0, MAGIC.length);
        System.arraycopy(nonce, 0, packet, MAGIC.length, nonce.length);
        System.arraycopy(encrypted, 0, packet, MAGIC.length + nonce.length, encrypted.length);
        return packet;
    }

    static JSONObject open(byte[] key, byte[] packet, int length) {
        if (length <= 31 || length > MAX_PACKET || packet[0] != MAGIC[0] || packet[1] != MAGIC[1] || packet[2] != MAGIC[2]) return null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, packet, 3, 12));
            cipher.updateAAD(MAGIC);
            return new JSONObject(new String(cipher.doFinal(packet, 15, length - 15), StandardCharsets.UTF_8));
        } catch (GeneralSecurityException | JSONException exception) {
            return null;
        }
    }

    private static int networkNumber(byte[] address) {
        int value = 0;
        for (byte octet : address) value = (value << 8) | (octet & 255);
        return value;
    }

    private static boolean localSender(List<Subnet> subnets, InetAddress address) {
        if (!(address instanceof Inet4Address)) return false;
        int source = networkNumber(address.getAddress());
        for (Subnet subnet : subnets) if (subnet.contains(source)) return true;
        return false;
    }

    private static List<Subnet> localSubnets(String interfaceName, boolean wifiBound) {
        List<Subnet> result = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            if (interfaces == null) return result;
            while (interfaces.hasMoreElements()) {
                NetworkInterface device = interfaces.nextElement();
                if (interfaceName != null && !interfaceName.equals(device.getName())) continue;
                if (interfaceName == null && wifiBound && !device.getName().matches("(?i)(wlan|swlan|wifi).*")) continue;
                if (!device.isUp() || device.isLoopback() || device.isPointToPoint()
                        || device.getName().matches("(?i)(rmnet|ccmni|pdp|wwan|tun|tap|wg).*")) continue;
                for (InterfaceAddress address : device.getInterfaceAddresses()) {
                    int prefix = address.getNetworkPrefixLength();
                    if (address.getAddress() instanceof Inet4Address && address.getBroadcast() != null && prefix > 0 && prefix < 31) {
                        result.add(new Subnet(address.getAddress().getAddress(), prefix, address.getBroadcast()));
                    }
                }
            }
        } catch (IOException | SecurityException ignored) {
            // Discovery resumes when the OS makes the LAN interface available.
        }
        return result;
    }
}
