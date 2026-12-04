package cn.gdut.connect;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Handler;
import android.os.Looper;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class DeviceSharing {
    private static final long STALE_AFTER_MILLIS = 35_000;
    private static final long FORGET_AFTER_MILLIS = 10 * 60 * 1000;
    private static DeviceSharing singleton;

    static synchronized DeviceSharing get(Context context) {
        if (singleton == null) singleton = new DeviceSharing(context.getApplicationContext());
        return singleton;
    }

    private final SharedPreferences prefs;
    private final String deviceId;
    private final ConnectivityManager connectivity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final List<Runnable> listeners = new ArrayList<>();
    private final Map<String, Peers.Peer> seen = new LinkedHashMap<>();
    private final Set<String> peersOnLan = new HashSet<>();
    private final ConnectivityManager.NetworkCallback watch = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) { main.post(DeviceSharing.this::reconcile); }
        @Override public void onLost(Network network) { main.post(DeviceSharing.this::reconcile); }
        @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
            main.post(DeviceSharing.this::reconcile);
        }
        @Override public void onLinkPropertiesChanged(Network network, LinkProperties properties) {
            main.post(DeviceSharing.this::reconcile);
        }
    };

    // Activity and service call the manager from the main thread. The executor owns the UDP socket.
    private Network preferred;
    private Network desiredNetwork;
    private Network statusNetwork;
    private String desiredCode;
    private String desiredInterface;
    private long generation;
    private Peers workerPeers;
    private String groupCode;
    private String connection = "idle";
    private String internet = "unknown";
    private String error = "";
    private boolean listening;
    private boolean visible;
    private boolean monitoring;
    private boolean watching;

    private DeviceSharing(Context context) {
        prefs = context.getSharedPreferences("device-sharing", Context.MODE_PRIVATE);
        String existing = prefs.getString("deviceId", null);
        deviceId = existing == null ? UUID.randomUUID().toString() : existing;
        if (existing == null) prefs.edit().putString("deviceId", deviceId).apply();
        groupCode = prefs.getString("groupCode", "");
        connectivity = context.getSystemService(ConnectivityManager.class);
    }

    String code() { return groupCode; }
    String error() { return error; }
    String internet() { return internet; }
    boolean listening() { return listening; }
    boolean hasWifi() { return desiredNetwork != null; }

    List<Peers.Peer> peers() {
        List<Peers.Peer> snapshot = new ArrayList<>(seen.values());
        snapshot.sort(Comparator.comparingLong((Peers.Peer peer) -> peer.seenAt).reversed());
        return snapshot;
    }

    boolean reachable(Peers.Peer peer) {
        return listening && peersOnLan.contains(peer.id)
                && System.currentTimeMillis() - peer.seenAt <= STALE_AFTER_MILLIS;
    }

    Runnable subscribe(Runnable listener) {
        listeners.add(listener);
        return () -> listeners.remove(listener);
    }

    void setVisible(boolean next) {
        if (visible == next) return;
        visible = next;
        reconcile();
    }

    void setMonitoring(boolean next) {
        if (monitoring == next) return;
        monitoring = next;
        reconcile();
    }

    void updateNetwork(Network network) {
        if (Objects.equals(preferred, network)) return;
        preferred = network;
        reconcile();
    }

    void updateStatus(MonitorService.Status status) {
        if (status == null) return;
        statusNetwork = findWifi();
        switch (status.kind) {
            case "internet":
                connection = "external";
                break;
            case "waiting":
            case "connecting":
            case "online":
            case "paused":
            case "error":
            case "external":
                connection = status.kind;
                break;
            default:
                connection = "idle";
        }
        publishEnvironment();
    }

    String create() throws IOException {
        String code = Peers.createGroupCode();
        setGroup(code);
        return code;
    }

    void join(String code) throws IOException {
        String clean = code.trim();
        if (!Peers.isValidGroupCode(clean)) throw new IOException("配对码无效，请从另一台设备重新复制。");
        setGroup(clean);
    }

    void leave() throws IOException {
        setGroup("");
    }

    void retry() {
        desiredCode = null;
        reconcile();
    }

    private void setGroup(String code) throws IOException {
        if (groupCode.equals(code)) return;
        if (!prefs.edit().putString("groupCode", code).commit()) throw new IOException("无法保存设备配对设置。");
        groupCode = code;
        seen.clear();
        reconcile();
        notifyListeners();
    }

    private void reconcile() {
        boolean enabled = !groupCode.isEmpty() && (visible || monitoring);
        updateWatch(enabled || visible);
        Network wifi = enabled ? findWifi() : null;
        LinkProperties properties = wifi == null ? null : connectivity.getLinkProperties(wifi);
        String interfaceName = properties == null ? null : properties.getInterfaceName();
        Network network = interfaceName == null || interfaceName.isEmpty() ? null : wifi;
        String nextCode = network == null ? null : groupCode;
        if (Objects.equals(network, desiredNetwork) && Objects.equals(nextCode, desiredCode)
                && Objects.equals(interfaceName, desiredInterface)) {
            publishEnvironment();
            return;
        }

        desiredNetwork = network;
        desiredCode = nextCode;
        desiredInterface = interfaceName;
        peersOnLan.clear();
        listening = false;
        error = "";
        long attempt = ++generation;
        worker.execute(() -> {
            if (workerPeers != null) {
                workerPeers.stop();
                workerPeers = null;
            }
            if (network == null) return;
            Peers candidate = new Peers(deviceId, peers -> main.post(() -> receive(attempt, peers)));
            try {
                candidate.start(nextCode, network, interfaceName);
                workerPeers = candidate;
                main.post(() -> {
                    if (attempt != generation) return;
                    listening = true;
                    publishEnvironment();
                    notifyListeners();
                });
            } catch (IOException | RuntimeException problem) {
                candidate.stop();
                main.post(() -> {
                    if (attempt != generation) return;
                    error = "无法开启局域网发现，请检查 Wi-Fi 后重试配对。";
                    notifyListeners();
                });
            }
        });
        publishEnvironment();
        notifyListeners();
    }

    private void updateWatch(boolean enable) {
        if (enable == watching || connectivity == null) return;
        if (enable) {
            NetworkRequest wifiRequest = new NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                    .build();
            connectivity.registerNetworkCallback(wifiRequest, watch);
        } else {
            connectivity.unregisterNetworkCallback(watch);
        }
        watching = enable;
    }

    private Network findWifi() {
        if (connectivity == null) return null;
        if (isWifi(preferred)) return preferred;
        if (isWifi(desiredNetwork)) return desiredNetwork;
        Network active = connectivity.getActiveNetwork();
        if (isWifi(active)) return active;
        for (Network network : connectivity.getAllNetworks()) {
            if (isWifi(network)) return network;
        }
        return null;
    }

    private boolean isWifi(Network network) {
        NetworkCapabilities caps = network == null || connectivity == null ? null
                : connectivity.getNetworkCapabilities(network);
        return caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                && !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
    }

    private void publishEnvironment() {
        Network network = desiredNetwork == null && visible ? findWifi() : desiredNetwork;
        NetworkCapabilities caps = network == null || connectivity == null ? null
                : connectivity.getNetworkCapabilities(network);
        String result = caps == null ? "unknown"
                : caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? "verified" : "unavailable";
        if (!internet.equals(result)) {
            internet = result;
            notifyListeners();
        }
        if (!listening) return;
        String campus = Objects.equals(statusNetwork, desiredNetwork) ? connection : "idle";
        worker.execute(() -> {
            if (workerPeers != null) workerPeers.setStatus(campus, result);
        });
    }

    private void receive(long attempt, List<Peers.Peer> peers) {
        if (attempt != generation) return;
        long oldest = System.currentTimeMillis() - FORGET_AFTER_MILLIS;
        seen.values().removeIf(peer -> peer.seenAt < oldest);
        peersOnLan.clear();
        for (Peers.Peer peer : peers) {
            peersOnLan.add(peer.id);
            seen.remove(peer.id);
            seen.put(peer.id, peer);
        }
        while (seen.size() > 32) seen.remove(seen.keySet().iterator().next());
        notifyListeners();
    }

    private void notifyListeners() {
        for (Runnable listener : new ArrayList<>(listeners)) listener.run();
    }
}
