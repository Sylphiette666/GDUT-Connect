package cn.gdut.connect;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URI;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

public final class MonitorService extends Service {
    private static final String CHANNEL = "gdut_monitor";
    private static final int NOTIFICATION_ID = 5731;
    private static final long ONLINE_CHECK_INTERVAL = 45_000;
    private static final String VALIDATED_WIFI = "Android 已验证校园 Wi-Fi 可上网。";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final List<Consumer<Status>> LISTENERS = new CopyOnWriteArrayList<>();
    private static volatile boolean paused;

    public static final class Status {
        public final String kind, detail, username, balanceCny, internet;
        public final long checkedAt;

        private Status(String kind, String detail, String username, String balanceCny) {
            this(kind, detail, username, balanceCny, "unknown");
        }

        private Status(String kind, String detail, String username, String balanceCny, String internet) {
            this.kind = kind;
            this.detail = detail;
            this.username = username;
            this.balanceCny = balanceCny;
            this.internet = internet;
            checkedAt = System.currentTimeMillis();
        }
    }

    public static volatile Status status = new Status("idle", "准备连接校园网。", null, null);

    public static Runnable subscribe(Consumer<Status> listener) {
        LISTENERS.add(listener);
        MAIN.post(() -> {
            if (LISTENERS.contains(listener)) listener.accept(status);
        });
        return () -> LISTENERS.remove(listener);
    }

    private enum Action { AUTO, CHECK, CONNECT, DISCONNECT, SWITCH }

    public static void connect(Context context) { start(context, Action.CONNECT, null); }
    public static void check(Context context) { start(context, Action.CHECK, null); }
    public static void disconnect(Context context) { start(context, Action.DISCONNECT, null); }
    public static void switchTo(Context context, String id) { start(context, Action.SWITCH, id); }

    public static void refresh(Context context) {
        Store store = new Store(context);
        if (store.autoConnect() && store.active() != null && !paused) start(context, Action.AUTO, null);
        else stop(context);
    }

    public static void stop(Context context) {
        if (!new Store(context).autoConnect()) paused = false;
        context.stopService(new Intent(context, MonitorService.class));
    }

    private static void start(Context context, Action action, String id) {
        Intent intent = new Intent(context, MonitorService.class).setAction(action.name());
        if (id != null) intent.putExtra("profile", id);
        try {
            context.startForegroundService(intent);
        } catch (IllegalStateException | SecurityException error) {
            String detail = "系统暂未允许启动校园网后台服务。请打开应用后连接。";
            new Store(context).recordFailure("error", detail);
            MAIN.post(() -> publish(new Status("error", detail, null, null)));
        }
    }

    private static void publish(Status update) {
        status = update;
        for (Consumer<Status> listener : LISTENERS) listener.accept(update);
    }

    private final Object lock = new Object();
    private final Map<Network, WifiLink> wifiLinks = new HashMap<>();
    private final ScheduledThreadPoolExecutor worker = new ScheduledThreadPoolExecutor(1);
    private Store store;
    private RecoveryHistory history;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback callback;
    private NotificationManager notifications;
    private ScheduledFuture<?> pending;
    private volatile long generation;
    private int latestStart;
    private boolean manualQueued, destroyed, resetBackoff;
    private int failures;
    private Store.Profile verifiedProfile;
    private Network verifiedNetwork;
    private Portal.Result verifiedResult;
    private volatile Network campusVerifiedNetwork;
    private Network advertisedNetwork;

    private static final class WifiLink {
        String ssid;
        LinkProperties properties;
        boolean wifi;
        boolean validated;
    }

    private static final class CampusLink {
        final Network network;
        final String address, ssid;

        CampusLink(Network network, String address, String ssid) {
            this.network = network;
            this.address = address;
            this.ssid = ssid;
        }
    }

    private static final class Waiting extends IOException {
        Waiting(String message) { super(message); }
    }

    @Override public void onCreate() {
        super.onCreate();
        store = new Store(this);
        history = RecoveryHistory.get(this);
        connectivity = getSystemService(ConnectivityManager.class);
        notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "校园网连接", NotificationManager.IMPORTANCE_LOW));
        worker.setRemoveOnCancelPolicy(true);
        watchWifi();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            startForeground(NOTIFICATION_ID, notification("正在检查校园网设置。"));
        } catch (IllegalStateException | SecurityException error) {
            String detail = "系统限制了后台连接，请保留应用通知并在前台重试。";
            store.recordFailure("error", detail);
            publish(new Status("error", detail, null, null));
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }

        DeviceSharing.get(this).setMonitoring(true);
        refreshSharedNetwork();
        Action action = intent == null || intent.getAction() == null ? Action.AUTO : Action.valueOf(intent.getAction());
        synchronized (lock) {
            latestStart = startId;
            enqueue(action, intent == null ? null : intent.getStringExtra("profile"), 0, true);
        }
        return store.autoConnect() ? START_STICKY : START_NOT_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        synchronized (lock) {
            destroyed = true;
            generation++;
            if (pending != null) pending.cancel(true);
            wifiLinks.clear();
        }
        worker.shutdownNow();
        if (!store.autoConnect() || store.active() == null || paused) {
            history.finish(null, RecoveryHistory.INTERRUPTED, "自动连接监测已停止。");
        }
        if (callback != null) connectivity.unregisterNetworkCallback(callback);
        DeviceSharing.get(this).setMonitoring(false);
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private Notification notification(String text) {
        Intent launch = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent launchApp = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle("广工校园网")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(launchApp)
            .build();
    }

    private void watchWifi() {
        NetworkRequest request = new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build();
        boolean includeLocation = Build.VERSION.SDK_INT >= 31 && checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        try {
            callback = wifiCallback(includeLocation);
            connectivity.registerNetworkCallback(request, callback, MAIN);
        } catch (SecurityException error) {
            callback = wifiCallback(false);
            connectivity.registerNetworkCallback(request, callback, MAIN);
        }
    }

    private ConnectivityManager.NetworkCallback wifiCallback(boolean includeLocation) {
        if (Build.VERSION.SDK_INT >= 31 && includeLocation) {
            return new WifiCallback(ConnectivityManager.NetworkCallback.FLAG_INCLUDE_LOCATION_INFO);
        }
        return new WifiCallback();
    }

    private final class WifiCallback extends ConnectivityManager.NetworkCallback {
        WifiCallback() { super(); }
        WifiCallback(int flags) { super(flags); }

        @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
            synchronized (lock) {
                WifiLink link = wifiLinks.computeIfAbsent(network, unused -> new WifiLink());
                boolean wasWifi = link.wifi;
                boolean wasValidated = link.validated;
                String previous = link.ssid;
                link.wifi = isWifi(capabilities);
                link.validated = link.wifi && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
                link.ssid = null;
                if (Build.VERSION.SDK_INT >= 29 && capabilities.getTransportInfo() instanceof WifiInfo) {
                    link.ssid = normalizeSsid(((WifiInfo) capabilities.getTransportInfo()).getSSID());
                }
                if (link.properties != null && (wasWifi != link.wifi || wasValidated != link.validated
                        || !Objects.equals(previous, link.ssid))) networkChanged();
            }
            refreshSharedNetwork();
        }

        @Override public void onLinkPropertiesChanged(Network network, LinkProperties properties) {
            synchronized (lock) {
                WifiLink link = wifiLinks.computeIfAbsent(network, unused -> new WifiLink());
                LinkProperties old = link.properties;
                link.properties = properties;
                if (old != null && network.equals(campusVerifiedNetwork)
                        && !old.getLinkAddresses().equals(properties.getLinkAddresses())) {
                    campusVerifiedNetwork = null;
                }
                if (link.wifi && (old == null || !old.getLinkAddresses().equals(properties.getLinkAddresses()) || !old.getRoutes().equals(properties.getRoutes()))) {
                    networkChanged();
                }
            }
            refreshSharedNetwork();
        }

        @Override public void onLost(Network network) {
            synchronized (lock) {
                if (wifiLinks.remove(network) != null) networkChanged();
            }
            if (network.equals(campusVerifiedNetwork)) campusVerifiedNetwork = null;
            refreshSharedNetwork();
        }
    }

    private void networkChanged() {
        if (!destroyed && !manualQueued && latestStart != 0 && store.autoConnect() && !paused) {
            enqueue(Action.AUTO, null, 300, true);
        }
    }

    private void enqueue(Action action, String id, long milliseconds, boolean reset) {
        if (destroyed) return;
        if (pending != null) pending.cancel(true);
        long current = ++generation;
        manualQueued = action != Action.AUTO;
        resetBackoff |= reset;
        pending = worker.schedule(() -> run(action, id, current), milliseconds, TimeUnit.MILLISECONDS);
    }

    private void run(Action action, String id, long current) {
        synchronized (lock) {
            if (current != generation || destroyed) return;
            if (resetBackoff) failures = 0;
            resetBackoff = false;
        }

        Store.Profile profile = action == Action.SWITCH ? store.find(id) : store.active();
        RecoveryHistory.Attempt recovery = null;
        long next = ONLINE_CHECK_INTERVAL;
        try {
            if (action == Action.SWITCH && profile == null) throw new IOException("此账号已移除。");
            if (profile == null) {
                update(current, "unconfigured", "添加校园网账号后即可连接。", null);
                next = -1;
                return;
            }
            verifyCurrent(current);
            if (action == Action.CONNECT || action == Action.SWITCH) {
                history.finish(null, RecoveryHistory.INTERRUPTED, "已改用手动连接。");
                paused = false;
                store.setBlockedReason(profile, null);
            }
            if (action == Action.SWITCH) store.select(profile.id);
            if (action == Action.DISCONNECT) {
                history.finish(null, RecoveryHistory.INTERRUPTED, "已手动断开校园网。");
                paused = true;
            }
            if (action == Action.AUTO && (!store.autoConnect() || paused)) {
                next = -1;
                return;
            }

            String blocked = store.blockedReason(profile.id);
            if (action == Action.AUTO && blocked != null) {
                history.finish(profile, RecoveryHistory.BLOCKED, "需检查账号或连接设置。");
                update(current, "error", blocked + " 已暂停此账号的自动认证。", null);
                next = -1;
                return;
            }
            CampusLink link = campusLink(profile.campus);
            verifyCurrent(current);
            if (action == Action.AUTO && wifiValidated(link.network)) {
                history.finish(profile, RecoveryHistory.VERIFIED, VALIDATED_WIFI);
                reportValidated(current, profile, link);
                return;
            }
            if (action == Action.AUTO) recovery = beginRecovery(profile, current);
            update(current, "checking", "正在检查校内认证状态。", null, link.network);
            Portal.Result existing = Portal.status(link.network, link.address, profile.campus);
            verifyCurrent(current);
            campusVerifiedNetwork = existing.online ? link.network : null;

            if (action == Action.DISCONNECT) {
                if (existing.online) Portal.logout(link.network, link.address, profile.campus, existing.username);
                forgetSession();
                campusVerifiedNetwork = null;
                update(current, "paused", "已断开本机校园网。点击连接可恢复。", null);
                next = -1;
                return;
            }
            if (existing.online && (Portal.sameAccount(profile.username, existing.username)
                    || observedAccountIsBlank(existing) && sameVerifiedProfile(profile, link))) {
                rememberSession(profile, link, existing);
                next = observeSession(current, link, "online", "学校认证服务已确认当前账号在线。", existing, recovery);
                return;
            }
            forgetSession();
            if (existing.online && action != Action.SWITCH) {
                next = observeSession(current, link, "external", "本机已认证。点击切换可改用所选账号。", null, recovery);
                return;
            }
            if (action == Action.CHECK) {
                update(current, "idle", "本机尚未登录校园网。", null, link.network);
                if (!wifiValidated(link.network)) next = retryDelay();
                return;
            }
            if (blocked != null) {
                update(current, "error", blocked + " 已暂停此账号的自动认证。", null, link.network);
                next = -1;
                return;
            }
            if (!profile.consent) throw new IOException("请先确认校园网无线认证使用 HTTP。");

            verifyCurrent(current);
            CampusLink confirmed = campusLink(profile.campus);
            if (!link.network.equals(confirmed.network) || !link.address.equals(confirmed.address)) {
                throw new Waiting("校园网络已切换，等待连接稳定。");
            }
            if (action == Action.AUTO && wifiValidated(confirmed.network)) {
                history.result(recovery, RecoveryHistory.VERIFIED, VALIDATED_WIFI);
                reportValidated(current, profile, confirmed);
                return;
            }
            String password = store.password(profile);
            verifyCurrent(current);
            if (existing.online) Portal.logout(confirmed.network, confirmed.address, profile.campus, existing.username);
            update(current, "connecting", "正在向校内网关提交认证。", null, confirmed.network);
            verifyCurrent(current);
            Portal.Result online = Portal.login(confirmed.network, confirmed.address, profile.campus,
                profile.username, password, confirmed.ssid, profile.agreementAccepted);
            verifyCurrent(current);
            if (!online.online) throw new Waiting("学校认证服务尚未确认本机在线。");
            campusVerifiedNetwork = confirmed.network;
            if (!observedAccountIsBlank(online) && !Portal.sameAccount(profile.username, online.username)) {
                next = observeSession(current, confirmed, "external", "本机校园网会话已变化。", null, recovery);
                return;
            }
            rememberSession(profile, confirmed, online);
            failures = 0;
            next = observeSession(current, confirmed, "online", "学校认证服务已确认当前账号在线。", online, recovery);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
            next = -1;
        } catch (Waiting error) {
            if (action == Action.DISCONNECT) {
                update(current, "paused", "已暂停自动连接，目前没有可确认的校园 Wi-Fi。", null);
                next = -1;
            } else {
                if (action == Action.AUTO && recovery == null) recovery = beginRecovery(profile, current);
                next = failed(current, true, error.getMessage(), recovery);
            }
        } catch (Portal.PortalException error) {
            String detail = portalMessage(error.code);
            if (!error.retryable && !"cancelled".equals(error.code)) blockIfNeeded(action, profile, current, detail);
            next = failed(current, error.retryable, detail, recovery);
        } catch (Exception error) {
            // Store IOExceptions are fixed local messages, never response text.
            String detail = error instanceof IOException ? error.getMessage() : "校园网连接遇到错误，请重新检查设置。";
            blockIfNeeded(action, profile, current, detail);
            next = failed(current, false, detail, recovery);
        } finally {
            history.result(recovery, RecoveryHistory.INTERRUPTED, "连接检查被中断。");
            finish(current, next);
        }
    }

    private static boolean observedAccountIsBlank(Portal.Result existing) {
        return existing.username == null || existing.username.isEmpty();
    }

    private boolean sameVerifiedProfile(Store.Profile profile, CampusLink link) {
        return verifiedProfile != null && profile.id.equals(verifiedProfile.id)
                && profile.revision.equals(verifiedProfile.revision) && link.network.equals(verifiedNetwork);
    }

    private void rememberSession(Store.Profile profile, CampusLink link, Portal.Result result) {
        verifiedProfile = profile;
        verifiedNetwork = link.network;
        verifiedResult = result;
    }

    private void forgetSession() {
        verifiedProfile = null;
        verifiedNetwork = null;
        verifiedResult = null;
    }

    private boolean wifiValidated(Network network) {
        NetworkCapabilities capabilities = connectivity.getNetworkCapabilities(network);
        return isWifi(capabilities) && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    private void reportValidated(long current, Store.Profile profile, CampusLink link) {
        failures = 0;
        if (sameVerifiedProfile(profile, link) && link.network.equals(campusVerifiedNetwork)) {
            update(current, "online", "学校已确认认证。" + VALIDATED_WIFI, verifiedResult, link.network);
        } else {
            update(current, "internet", VALIDATED_WIFI, null, link.network);
        }
    }

    private long observeSession(long current, CampusLink link, String kind, String detail, Portal.Result result,
                                RecoveryHistory.Attempt recovery) throws InterruptedException {
        verifyCurrent(current);
        if (wifiValidated(link.network)) {
            failures = 0;
            history.result(recovery, RecoveryHistory.VERIFIED, VALIDATED_WIFI);
            update(current, kind, detail + " " + VALIDATED_WIFI, result, link.network);
            return ONLINE_CHECK_INTERVAL;
        }
        history.result(recovery, RecoveryHistory.WAITING, "校方已确认本机认证，Android 尚未验证互联网。");
        if (!store.autoConnect() || paused) {
            update(current, kind, detail + " Android 尚未验证互联网。", result, link.network);
            return -1;
        }
        long delay = retryDelay();
        update(current, kind, detail + " Android 尚未验证互联网，" + delay / 1000
            + " 秒后检查连接。", result, link.network);
        return delay;
    }

    private void blockIfNeeded(Action action, Store.Profile profile, long current, String detail) {
        if (profile != null && action != Action.CHECK && action != Action.DISCONNECT
                && generation == current && !Thread.currentThread().isInterrupted()) {
            store.setBlockedReason(profile, detail);
        }
    }

    private void verifyCurrent(long current) throws InterruptedException {
        if (Thread.currentThread().isInterrupted() || current != generation) throw new InterruptedException();
    }

    private RecoveryHistory.Attempt beginRecovery(Store.Profile profile, long current) {
        synchronized (lock) {
            return profile != null && !destroyed && current == generation && store.autoConnect() && !paused
                    && !Thread.currentThread().isInterrupted() ? history.begin(profile) : null;
        }
    }

    private void finish(long current, long next) {
        synchronized (lock) {
            if (destroyed || generation != current) return;
            pending = null;
            manualQueued = false;
            if (!store.autoConnect() || store.active() == null || paused) {
                int completedStart = latestStart;
                MAIN.post(() -> stopSelfResult(completedStart));
            } else if (next >= 0) {
                pending = worker.schedule(() -> run(Action.AUTO, null, current), next, TimeUnit.MILLISECONDS);
            }
        }
    }

    private long failed(long current, boolean retryable, String detail, RecoveryHistory.Attempt recovery) {
        if (current != generation || Thread.currentThread().isInterrupted()) return -1;
        if (detail == null || detail.isEmpty()) detail = "校园网连接遇到错误。";
        if (recovery == null) store.recordFailure(retryable ? "waiting" : "error", detail);
        else history.result(recovery, retryable ? RecoveryHistory.WAITING : RecoveryHistory.BLOCKED, detail);
        if (retryable && store.autoConnect() && !paused) {
            long delay = retryDelay();
            update(current, "waiting", detail + " " + delay / 1000 + " 秒后重试。", null);
            return delay;
        }
        update(current, retryable ? "waiting" : "error", detail, null);
        return -1;
    }

    private long retryDelay() {
        long delay = Math.min(store.maxRetrySeconds(), (long) store.retrySeconds() << failures);
        if (failures < 20) failures++;
        return delay * 1000;
    }

    private void update(long current, String kind, String detail, Portal.Result result) {
        update(current, kind, detail, result, null);
    }

    private void update(long current, String kind, String detail, Portal.Result result, Network network) {
        MAIN.post(() -> {
            if (current != generation) return;
            Status update = new Status(kind, detail, result == null ? null : result.username,
                result == null ? null : result.balanceCny, internetState(network == null ? advertisedNetwork : network));
            publish(update);
            DeviceSharing.get(this).updateStatus(update);
            notifications.notify(NOTIFICATION_ID, notification(detail));
        });
    }

    private void refreshSharedNetwork() {
        Network network = physicalWifi();
        DeviceSharing sharing = DeviceSharing.get(this);
        boolean changed = !Objects.equals(network, advertisedNetwork);
        if (changed) {
            advertisedNetwork = network;
            sharing.updateNetwork(network);
        }
        String internet = internetState(network);
        Status previous = status;
        boolean hadCampusSession = "online".equals(previous.kind) || "external".equals(previous.kind);
        if (hadCampusSession && (campusVerifiedNetwork == null || (changed && !networkMatches(network)))) {
            Status update = new Status("waiting", "Wi-Fi 已改变，正在等待重新确认。", null, null, internet);
            publish(update);
            sharing.updateStatus(update);
        } else if ("internet".equals(previous.kind) && !"internet".equals(internet)) {
            Status update = new Status("waiting", "校园 Wi-Fi 的互联网连接已中断，正在重新检查。", null, null, internet);
            publish(update);
            sharing.updateStatus(update);
        } else if (!internet.equals(previous.internet)) {
            Status update = new Status(previous.kind, previous.detail, previous.username, previous.balanceCny, internet);
            publish(update);
            sharing.updateStatus(update);
        }
    }

    private boolean networkMatches(Network network) {
        return network != null && network.equals(campusVerifiedNetwork);
    }

    private String internetState(Network network) {
        if (network == null) return "unknown";
        NetworkCapabilities capabilities = connectivity.getNetworkCapabilities(network);
        if (!isWifi(capabilities)) return "unknown";
        if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) return "internet";
        return networkMatches(network) ? "campus-only" : "unknown";
    }

    @SuppressWarnings("deprecation")
    private Network physicalWifi() {
        Network active = connectivity.getActiveNetwork();
        if (active != null && isWifi(connectivity.getNetworkCapabilities(active))) return active;
        Network only = null;
        for (Network network : connectivity.getAllNetworks()) {
            if (!isWifi(connectivity.getNetworkCapabilities(network))) continue;
            if (only != null) return null;
            only = network;
        }
        return only;
    }

    @SuppressWarnings("deprecation")
    private CampusLink campusLink(String campus) throws Exception {
        InetAddress gateway = InetAddress.getByName(URI.create(Portal.url(campus)).getHost());
        List<CampusLink> known = new ArrayList<>();
        List<CampusLink> hidden = new ArrayList<>();
        int wifiCount = 0;
        for (Network network : connectivity.getAllNetworks()) {
            if (!isWifi(connectivity.getNetworkCapabilities(network))) continue;
            wifiCount++;
            LinkProperties properties = connectivity.getLinkProperties(network);
            if (properties == null) continue;
            String address = reachableAddress(properties, gateway);
            if (address == null) continue;
            String ssid;
            synchronized (lock) {
                WifiLink link = wifiLinks.get(network);
                ssid = link == null ? null : link.ssid;
            }
            if (ssid == null) ssid = legacySsid(address);
            if (ssid == null) hidden.add(new CampusLink(network, address, null));
            else if (ssid.matches("(?i)^gdut(?:[-_].+)?$")) known.add(new CampusLink(network, address, ssid));
        }
        Network active = connectivity.getActiveNetwork();
        for (CampusLink link : known) if (link.network.equals(active)) return link;
        if (known.size() == 1) return known.get(0);
        if (wifiCount == 1 && hidden.size() == 1 && store.allowHiddenSsid()) return hidden.get(0);
        if (!hidden.isEmpty() && !store.allowHiddenSsid()) {
            throw new Waiting("系统未提供 Wi-Fi 名称。确认已连上 gdut 后，可在设置中允许继续验证。");
        }
        throw new Waiting("等待系统连接可用于认证的 gdut 校园 Wi-Fi。");
    }

    private static String reachableAddress(LinkProperties link, InetAddress gateway) {
        if (!link.getRoutes().stream().anyMatch(route -> route.matches(gateway))) return null;
        for (LinkAddress address : link.getLinkAddresses()) {
            InetAddress ip = address.getAddress();
            if (ip instanceof Inet4Address && !ip.isLoopbackAddress() && !ip.isLinkLocalAddress()) return ip.getHostAddress();
        }
        return null;
    }

    private static boolean isWifi(NetworkCapabilities capabilities) {
        return capabilities != null && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
            && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN);
    }

    @SuppressWarnings("deprecation")
    private String legacySsid(String address) {
        WifiManager wifi = getApplicationContext().getSystemService(WifiManager.class);
        try {
            WifiInfo info = wifi == null ? null : wifi.getConnectionInfo();
            if (info == null) return null;
            int ip = info.getIpAddress();
            String wifiIP = (ip & 255) + "." + ((ip >>> 8) & 255) + "." + ((ip >>> 16) & 255) + "." + ((ip >>> 24) & 255);
            return address.equals(wifiIP) ? normalizeSsid(info.getSSID()) : null;
        } catch (SecurityException ignored) {
            return null;
        }
    }

    private static String normalizeSsid(String ssid) {
        if (ssid == null || ssid.isEmpty() || "<unknown ssid>".equalsIgnoreCase(ssid)) return null;
        if (ssid.length() >= 2 && ssid.startsWith("\"") && ssid.endsWith("\"")) return ssid.substring(1, ssid.length() - 1);
        return ssid;
    }

    private static String portalMessage(String code) {
        switch (code) {
            case "credentials": return "校园网拒绝账号或密码，请核对后重试。";
            case "agreement": return "学校要求确认上网协议，请在应用中的账号设置查看。";
            case "unavailable": return "暂时未能访问学校认证网关。";
            case "temporarily-rejected": return "学校认证服务暂时繁忙或超时。";
            case "unconfirmed": return "学校暂时未能确认认证结果。";
            case "network-changed": return "校园网络已切换，等待连接稳定。";
            case "account-changed": return "当前校园网会话已经改变，请重新检查。";
            case "logout-rejected": return "学校认证服务未能确认登出。";
            case "operator": return "此 Wi-Fi 需要在学校认证页选择运营商。";
            case "rejected": return "学校认证服务拒绝了连接，请使用网页登录页查看原因。";
            default: return "学校认证服务返回了无法确认的结果。";
        }
    }
}
