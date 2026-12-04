package cn.gdut.connect;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.database.sqlite.SQLiteException;
import android.graphics.Canvas;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PersistableBundle;
import android.provider.Settings;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Spinner;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import java.text.DateFormat;
import java.util.Date;
import java.util.List;
import java.util.concurrent.Callable;

public final class MainActivity extends Activity {
    private static final int INK = 0xff172942;
    private static final int MUTED = 0xff4e607d;
    private static final int ACCENT = 0xff3154bc;
    private static final int PALE = 0xffe4ebff;
    private static final int GREEN = 0xff16784d;
    private static final int RED = 0xffa12c43;
    private static final int AMBER = 0xff90521d;
    private static final int NOTIFICATION_REQUEST = 31;
    private static final int LOCATION_REQUEST = 32;
    private static final int WALLPAPER_REQUEST = 33;
    private static final String[] CAMPUS_IDS = {"university-town", "panyu", "dongfeng", "longdong"};
    private static final String[] CAMPUS_NAMES = {"大学城", "番禺", "东风路", "龙洞"};

    private Store store;
    private DeviceSharing sharing;
    private FrameLayout root;
    private ScrollView dashboard;
    private LinearLayout content;
    private LinearLayout appearanceCard;
    private AppWallpaper.Backdrop wallpaperView;
    private AppWallpaper wallpaper;
    private SharedPreferences appearance;
    private int surfaceOpacity;
    private int wallpaperOpacity;
    private int wallpaperRevision;
    private LinearLayout profiles;
    private TextView statusTitle;
    private TextView statusDetail;
    private TextView internetDetail;
    private TextView statusTime;
    private TextView activeAccount;
    private TextView connectButton;
    private TextView checkButton;
    private TextView retrySummary;
    private TextView balanceSummary;
    private TextView pairingSummary;
    private LinearLayout pairingActions;
    private LinearLayout deviceRows;
    private Switch monitorSwitch;
    private Runnable unsubscribe;
    private Runnable unsubscribeDevices;
    private Runnable afterLocation;
    private boolean monitorResumed;
    private Boolean pairedActions;

    private enum Surface { CARD, ROW, PRIMARY, SECONDARY }

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        store = new Store(this);
        sharing = DeviceSharing.get(this);
        wallpaper = new AppWallpaper(this);
        appearance = getSharedPreferences("appearance", MODE_PRIVATE);
        surfaceOpacity = appearance.getInt("surfaceOpacity", 0);
        wallpaperOpacity = appearance.getInt("wallpaperOpacity", 100);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        if (Build.VERSION.SDK_INT >= 29) {
            getWindow().setStatusBarContrastEnforced(false);
            getWindow().setNavigationBarContrastEnforced(false);
        }
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        buildDashboard();
        updateWallpaper(wallpaper::load, "");
    }

    @Override
    protected void onStart() {
        super.onStart();
        renderProfiles();
        renderStatus(MonitorService.status);
        unsubscribe = MonitorService.subscribe(this::renderStatus);
        unsubscribeDevices = sharing.subscribe(this::renderDevices);
        sharing.setVisible(true);
        renderDevices();
    }

    @Override
    protected void onResume() {
        super.onResume();
        root.setVisibility(View.VISIBLE);
        if (!monitorResumed && store.autoConnect() && hasNotificationPermission()) {
            monitorResumed = true;
            MonitorService.refresh(this);
        }
    }

    @Override
    protected void onStop() {
        if (unsubscribeDevices != null) {
            unsubscribeDevices.run();
            unsubscribeDevices = null;
        }
        sharing.setVisible(false);
        if (unsubscribe != null) {
            unsubscribe.run();
            unsubscribe = null;
        }
        super.onStop();
    }

    private void buildDashboard() {
        root = new FrameLayout(this);
        wallpaperView = new AppWallpaper.Backdrop(this, wallpaperOpacity);
        root.addView(wallpaperView, new FrameLayout.LayoutParams(-1, -1));
        dashboard = new ScrollView(this);
        dashboard.setFillViewport(true);
        dashboard.setClipToPadding(false);
        dashboard.setVerticalScrollBarEnabled(false);
        root.addView(dashboard, new FrameLayout.LayoutParams(-1, -1));
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout());
                dashboard.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                dashboard.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        content = stack();
        int displayWidth = getResources().getDisplayMetrics().widthPixels;
        FrameLayout.LayoutParams column = new FrameLayout.LayoutParams(Math.min(displayWidth, dp(560)),
                -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        content.setPadding(dp(20), dp(20), dp(20), dp(24));
        dashboard.addView(content, column);

        LinearLayout header = row();
        TextView title = text("广工校园网", 25, INK, true);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        View icon = new WifiMark();
        header.addView(icon, new LinearLayout.LayoutParams(dp(48), dp(48)));
        LinearLayout titles = stack();
        titles.setPadding(dp(14), 0, 0, 0);
        titles.addView(title);
        titles.addView(text("广东工业大学", 13, MUTED, false));
        header.addView(titles, new LinearLayout.LayoutParams(0, -2, 1));
        header.addView(button("外观", false, () -> dashboard.smoothScrollTo(0, appearanceCard.getTop())));
        content.addView(header);
        addSpace(content, 20);

        LinearLayout connection = card();
        LinearLayout connectionHead = row();
        connectionHead.addView(text("校园网连接", 15, MUTED, true), new LinearLayout.LayoutParams(0, -2, 1));
        checkButton = button("检查状态", false, () -> withWifiPermission(() -> MonitorService.check(this)));
        connectionHead.addView(checkButton);
        connection.addView(connectionHead);
        statusTitle = text("等待连接", 35, INK, true);
        if (Build.VERSION.SDK_INT >= 28) statusTitle.setAccessibilityHeading(true);
        addSpace(connection, 8);
        connection.addView(statusTitle);
        addSpace(connection, 5);
        statusDetail = text("连接校园 Wi-Fi 后可以开始认证。", 15, MUTED, false);
        connection.addView(statusDetail);
        addSpace(connection, 5);
        internetDetail = text("互联网 · 尚未验证", 13, MUTED, true);
        connection.addView(internetDetail);
        activeAccount = text("", 13, MUTED, false);
        addSpace(connection, 8);
        connection.addView(activeAccount);
        statusTime = text("", 12, MUTED, false);
        connection.addView(statusTime);
        addSpace(connection, 16);
        LinearLayout connectionActions = row();
        connectButton = button("连接校园网", true, this::connect);
        connectionActions.addView(connectButton, new LinearLayout.LayoutParams(0, -2, 1));
        connectionActions.addView(gap(10));
        connectionActions.addView(button("断开", false, () -> MonitorService.disconnect(this)));
        connection.addView(connectionActions);
        content.addView(connection);

        addSpace(content, 14);
        LinearLayout accounts = card();
        LinearLayout accountHead = row();
        accountHead.addView(heading("账号"), new LinearLayout.LayoutParams(0, -2, 1));
        accountHead.addView(button("添加账号", false, () -> editProfile(null)));
        accounts.addView(accountHead);
        profiles = stack();
        accounts.addView(profiles);
        content.addView(accounts);

        addSpace(content, 14);
        LinearLayout tools = card();
        tools.addView(heading("自助服务"));
        addSpace(tools, 8);
        balanceSummary = text("在校方页面登录后查看网费余额和账单。", 14, MUTED, false);
        tools.addView(balanceSummary);
        addSpace(tools, 12);
        LinearLayout toolsRow = row();
        toolsRow.addView(button("余额查询", true, () -> startActivity(new Intent(this, BalanceActivity.class))),
                new LinearLayout.LayoutParams(0, -2, 1));
        toolsRow.addView(gap(10));
        toolsRow.addView(button("打开认证页", false, this::openPortal), new LinearLayout.LayoutParams(0, -2, 1));
        tools.addView(toolsRow);
        addSpace(tools, 8);
        tools.addView(button("全部校园服务", false, this::openCampusLinks));
        content.addView(tools);

        addSpace(content, 14);
        LinearLayout devices = card();
        devices.addView(heading("同网设备"));
        addSpace(devices, 8);
        pairingSummary = text("", 14, MUTED, false);
        devices.addView(pairingSummary);
        addSpace(devices, 8);
        devices.addView(text("在同一局域网用配对码共享状态，无需服务器。校园网设备隔离可能影响发现。", 13, MUTED, false));
        addSpace(devices, 12);
        pairingActions = row();
        devices.addView(pairingActions);
        deviceRows = stack();
        devices.addView(deviceRows);
        content.addView(devices);

        addSpace(content, 14);
        LinearLayout options = card();
        options.addView(heading("自动连接"));
        addSpace(options, 10);
        monitorSwitch = toggle("后台自动认证", store.autoConnect());
        monitorSwitch.setOnCheckedChangeListener((button, checked) -> toggleMonitor(checked));
        options.addView(monitorSwitch);
        options.addView(text("开机解锁后恢复监测，并持续重试到校园 Wi-Fi 的互联网可用。请允许通知与 Wi-Fi 识别所需的定位权限。", 13, MUTED, false));
        addSpace(options, 8);
        TextView vpnStartupTip = text("若想达到开机自动连接校园网，请关闭所有VPN的开机自启动！", 13, 0xFF573809, true);
        vpnStartupTip.setBackground(rounded(0xEBFFF2D7, 14, 0x66D69A3A));
        vpnStartupTip.setPadding(dp(12), dp(9), dp(12), dp(9));
        options.addView(vpnStartupTip);
        addSpace(options, 10);
        options.addView(button("检查定位设置", false, this::requestLocation));
        addSpace(options, 10);
        Switch hidden = toggle("无法读取 Wi-Fi 名称时检测门户", store.allowHiddenSsid());
        hidden.setOnCheckedChangeListener((button, checked) -> {
            store.setAllowHiddenSsid(checked);
            if (store.autoConnect()) MonitorService.refresh(this);
        });
        options.addView(hidden);
        options.addView(text("开启后，应用会先确认校园网路由、认证页和本机地址。", 13, MUTED, false));
        addSpace(options, 14);
        LinearLayout retries = row();
        LinearLayout retryText = stack();
        retryText.addView(text("重试策略", 15, INK, true));
        retrySummary = text("", 13, MUTED, false);
        retryText.addView(retrySummary);
        retries.addView(retryText, new LinearLayout.LayoutParams(0, -2, 1));
        retries.addView(button("设置", false, this::editRetries));
        options.addView(retries);
        renderRetrySummary();
        content.addView(options);

        addSpace(content, 14);
        LinearLayout logsCard = card();
        LinearLayout logsHead = row();
        logsHead.addView(heading("连接记录"), new LinearLayout.LayoutParams(0, -2, 1));
        logsHead.addView(button("查看记录", false, this::showEvents));
        logsCard.addView(logsHead);
        content.addView(logsCard);
        addSpace(content, 14);
        buildAppearance();
        setContentView(root);
    }

    private void buildAppearance() {
        appearanceCard = card();
        appearanceCard.addView(heading("外观"));
        addSpace(appearanceCard, 9);
        addOpacity(appearanceCard, "控件不透明度", "surfaceOpacity", surfaceOpacity, value -> {
            surfaceOpacity = value;
            refreshSurfaces(root);
        });
        addOpacity(appearanceCard, "壁纸不透明度", "wallpaperOpacity", wallpaperOpacity, value -> {
            wallpaperOpacity = value;
            wallpaperView.setOpacity(value);
        });
        addSpace(appearanceCard, 10);
        LinearLayout wallpaperActions = row();
        wallpaperActions.addView(button("选择本地壁纸", true, this::pickWallpaper),
                new LinearLayout.LayoutParams(0, -2, 1));
        wallpaperActions.addView(gap(8));
        wallpaperActions.addView(button("重置壁纸", false, () -> updateWallpaper(() -> {
            wallpaper.reset();
            return null;
        }, "已重置壁纸。")), new LinearLayout.LayoutParams(0, -2, 1));
        appearanceCard.addView(wallpaperActions);
        content.addView(appearanceCard);
    }

    private void addOpacity(LinearLayout panel, String title, String key, int current,
                            java.util.function.IntConsumer change) {
        TextView value = text(title + " · " + current + "%", 14, INK, true);
        panel.addView(value);
        SeekBar slider = new SeekBar(this);
        slider.setContentDescription(title);
        slider.setMax(100);
        slider.setProgress(current);
        slider.setMinimumHeight(dp(48));
        panel.addView(slider);
        slider.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (!fromUser) return;
                value.setText(title + " · " + progress + "%");
                appearance.edit().putInt(key, progress).apply();
                change.accept(progress);
            }

            @Override public void onStartTrackingTouch(SeekBar bar) {}
            @Override public void onStopTrackingTouch(SeekBar bar) {}
        });
    }

    private void pickWallpaper() {
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("image/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(picker, WALLPAPER_REQUEST);
        } catch (ActivityNotFoundException error) {
            toast("本机无法打开图片选择器。");
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == WALLPAPER_REQUEST && result == RESULT_OK && data != null && data.getData() != null) {
            Uri image = data.getData();
            updateWallpaper(() -> wallpaper.set(image), "已应用本地壁纸。");
        }
    }

    private void updateWallpaper(Callable<Bitmap> operation, String success) {
        int revision = ++wallpaperRevision;
        AppWallpaper.IO.execute(() -> {
            try {
                Bitmap result = operation.call();
                runOnUiThread(() -> {
                    if (revision != wallpaperRevision || isDestroyed()) return;
                    wallpaperView.setImage(result);
                    if (!success.isEmpty()) toast(success);
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    if (revision == wallpaperRevision && !isDestroyed()) {
                        toast(errorText(error, "无法读取本地壁纸。"));
                    }
                });
            }
        });
    }

    private void renderProfiles() {
        Store.Profile current = store.active();
        activeAccount.setText(current == null ? "尚未选择账号"
                : "默认账号 · " + current.label + " · " + campusName(current.campus));
        MonitorService.Status status = MonitorService.status;
        String reported = status == null ? null : status.balanceCny;
        boolean displayBalance = current != null && status != null && "online".equals(status.kind)
                && sameAccount(current.username, status.username)
                && reported != null && reported.matches("-?[0-9]+(\\.[0-9]{1,2})?");
        balanceSummary.setText(displayBalance ? "当前会话余额 · ¥" + reported
                : "在校方页面登录后查看网费余额和账单。");
        profiles.removeAllViews();
        List<Store.Profile> saved = store.profiles();
        if (saved.isEmpty()) {
            addSpace(profiles, 8);
            profiles.addView(text("添加学号或工号后即可登录。密码由本机保存。", 14, MUTED, false));
            return;
        }
        for (Store.Profile profile : saved) {
            addSpace(profiles, 10);
            LinearLayout line = row();
            line.setPadding(dp(12), dp(8), dp(8), dp(8));
            setSurface(line, Surface.ROW);
            LinearLayout meta = stack();
            TextView name = text(profile.label, 16, INK, true);
            meta.addView(name);
            boolean selected = current != null && current.id.equals(profile.id);
            String detail = profile.username + " · " + campusName(profile.campus);
            meta.addView(text(selected ? detail + " · 默认" : detail, 12, MUTED, false));
            line.addView(meta, new LinearLayout.LayoutParams(0, -2, 1));
            if (!selected) {
                line.addView(button("使用", false, () -> pickProfile(profile)));
                line.addView(gap(5));
            }
            line.addView(button("编辑", false, () -> editProfile(profile)));
            profiles.addView(line);
        }
    }

    private void renderStatus(MonitorService.Status status) {
        if (status == null) return;
        String label;
        int color = INK;
        boolean busy = false;
        switch (status.kind == null ? "" : status.kind) {
            case "online":
                label = "校园网已认证";
                color = GREEN;
                break;
            case "internet":
                label = "校园 Wi-Fi 已联网";
                color = GREEN;
                break;
            case "external":
                label = "已有网络连接";
                color = GREEN;
                break;
            case "checking":
                label = "正在检查";
                busy = true;
                break;
            case "connecting":
                label = "正在认证";
                busy = true;
                break;
            case "unconfigured":
                label = "等待设置";
                break;
            case "waiting":
                label = "等待校园网";
                break;
            case "paused":
                label = "自动连接已暂停";
                color = AMBER;
                break;
            case "error":
                label = "连接未完成";
                color = RED;
                break;
            default:
                label = "等待连接";
        }
        statusTitle.setText(label);
        statusTitle.setTextColor(color);
        String detail = status.detail;
        statusDetail.setText(detail == null || detail.isEmpty() ? "连接校园 Wi-Fi 后可以开始认证。" : detail);
        statusTime.setText(status.checkedAt > 0
                ? "最近检查 · " + DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(status.checkedAt))
                : "");
        statusTime.setVisibility(status.checkedAt > 0 ? View.VISIBLE : View.GONE);
        connectButton.setEnabled(!busy);
        connectButton.setAlpha(busy ? 0.65f : 1f);
        checkButton.setEnabled(!busy);
        checkButton.setAlpha(busy ? 0.65f : 1f);
        renderProfiles();
        renderInternet();
    }

    private void renderInternet() {
        String internet = sharing.internet();
        boolean verified = "verified".equals(internet);
        internetDetail.setText(verified ? "互联网 · Wi-Fi 已验证可用" : "互联网 · 尚未验证");
        internetDetail.setTextColor(verified ? GREEN : MUTED);
    }

    private void renderDevices() {
        renderInternet();
        boolean paired = !sharing.code().isEmpty();
        String error = sharing.error();
        pairingSummary.setTextColor(error.isEmpty() ? MUTED : RED);
        if (!paired) pairingSummary.setText("尚未配对");
        else if (!error.isEmpty()) pairingSummary.setText(error);
        else if (sharing.listening()) pairingSummary.setText("已配对 · 正在发现本地设备");
        else pairingSummary.setText(sharing.hasWifi() ? "已配对 · 正在启动" : "已配对 · 等待 Wi-Fi");
        if (pairedActions == null || pairedActions != paired) {
            pairedActions = paired;
            pairingActions.removeAllViews();
            pairingActions.addView(paired ? button("查看配对码", true, () -> showPairCode(sharing.code()))
                    : button("创建配对码", true, this::createPairCode), new LinearLayout.LayoutParams(0, -2, 1));
            pairingActions.addView(gap(8));
            pairingActions.addView(paired ? button("退出配对", false, this::leavePairing)
                    : button("输入配对码", false, this::joinPairing), new LinearLayout.LayoutParams(0, -2, 1));
        }
        deviceRows.removeAllViews();
        if (!paired) return;
        addSpace(deviceRows, 9);
        if (!error.isEmpty()) deviceRows.addView(button("重试发现", false, sharing::retry));
        List<Peers.Peer> peers = sharing.peers();
        if (peers.isEmpty()) deviceRows.addView(text("还没有发现其他设备。", 13, MUTED, false));
        for (Peers.Peer peer : peers) addPeerRow(peer);
        addSpace(deviceRows, 8);
        deviceRows.addView(text("认证状态和互联网验证分别显示。连接监测运行时，应用退到后台仍会同步。", 12, MUTED, false));
    }

    private void addPeerRow(Peers.Peer peer) {
        boolean reachable = sharing.reachable(peer);
        String platform;
        switch (peer.platform) {
            case "macos":
            case "darwin": platform = "macOS"; break;
            case "windows":
            case "win32": platform = "Windows"; break;
            case "android": platform = "Android"; break;
            default: platform = "设备";
        }
        String identity = peer.id.substring(0, Math.min(6, peer.id.length()));
        String campus;
        switch (peer.status) {
            case "online": campus = "校园网已认证"; break;
            case "connecting": campus = "正在认证"; break;
            case "waiting": campus = "等待校园网"; break;
            case "paused": campus = "自动认证已暂停"; break;
            case "error": campus = "认证未完成"; break;
            case "external": campus = "已有网络连接"; break;
            default: campus = "认证状态未知";
        }
        String internet = "verified".equals(peer.internet) ? "互联网已验证" : "互联网未验证";
        LinearLayout peerCard = stack();
        peerCard.setPadding(dp(11), dp(8), dp(11), dp(8));
        setSurface(peerCard, Surface.ROW);
        LinearLayout title = row();
        title.addView(text(platform + " · " + identity, 15, INK, true), new LinearLayout.LayoutParams(0, -2, 1));
        title.addView(text(reachable ? "局域网可达" : "状态已过期", 12, reachable ? GREEN : MUTED, true));
        peerCard.addView(title);
        peerCard.addView(text((reachable ? "" : "最后状态 · ") + campus + " · " + internet, 13, MUTED, false));
        peerCard.addView(text("最后收到 · " + DateFormat.getDateTimeInstance(DateFormat.SHORT,
                DateFormat.SHORT).format(new Date(peer.seenAt)), 12, MUTED, false));
        addSpace(deviceRows, 8);
        deviceRows.addView(peerCard);
    }

    private void createPairCode() {
        try {
            showPairCode(sharing.create());
        } catch (Exception error) {
            toast(errorText(error, "无法创建配对码。"));
        }
    }

    private void showPairCode(String code) {
        LinearLayout body = stack();
        body.setPadding(dp(22), dp(8), dp(22), dp(8));
        body.addView(text("在另一台设备的同网设备面板输入这串配对码。仅与自己的设备分享。", 14, MUTED, false));
        addSpace(body, 12);
        TextView value = text(code, 16, INK, false);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(true);
        body.addView(value);
        new AlertDialog.Builder(this).setTitle("设备配对码").setView(body)
                .setNegativeButton("关闭", null).setPositiveButton("复制", (dialog, button) -> {
                    ClipboardManager clipboard = getSystemService(ClipboardManager.class);
                    ClipData entry = ClipData.newPlainText("广工校园网设备配对码", code);
                    if (Build.VERSION.SDK_INT >= 33) {
                        PersistableBundle flags = new PersistableBundle();
                        flags.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
                        entry.getDescription().setExtras(flags);
                    }
                    clipboard.setPrimaryClip(entry);
                    if (Build.VERSION.SDK_INT < 33) toast("已复制配对码。");
                }).show();
    }

    private void joinPairing() {
        LinearLayout body = stack();
        body.setPadding(dp(22), dp(8), dp(22), dp(8));
        EditText code = field("粘贴另一台设备的配对码", "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS, 128);
        code.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        code.setSaveEnabled(false);
        body.addView(code);
        TextView validation = text("", 14, RED, true);
        body.addView(validation);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("加入设备配对")
                .setView(body).setNegativeButton("取消", null).setPositiveButton("加入", null).create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            try {
                sharing.join(code.getText().toString());
                dialog.dismiss();
            } catch (Exception error) {
                validation.setText(errorText(error, "无法加入设备配对。"));
            }
        }));
        dialog.show();
    }

    private void leavePairing() {
        new AlertDialog.Builder(this).setTitle("退出设备配对")
                .setMessage("这台设备将停止与配对组共享状态。")
                .setNegativeButton("取消", null).setPositiveButton("退出", (dialog, button) -> {
                    try {
                        sharing.leave();
                    } catch (Exception error) {
                        toast(errorText(error, "无法退出设备配对。"));
                    }
                }).show();
    }

    private void connect() {
        if (store.active() == null) {
            editProfile(null);
            return;
        }
        withWifiPermission(() -> MonitorService.connect(this));
    }

    private void pickProfile(Store.Profile profile) {
        new AlertDialog.Builder(this).setTitle("使用 " + profile.label)
                .setMessage("可以设为默认。立即切换时，应用会先退出本机当前的校园网会话。")
                .setNegativeButton("取消", null)
                .setNeutralButton("设为默认", (dialog, button) -> {
                    try {
                        store.select(profile.id);
                        renderProfiles();
                    } catch (Exception error) {
                        toast(errorText(error, "无法切换默认账号。"));
                    }
                })
                .setPositiveButton("切换并连接", (dialog, button) ->
                        withWifiPermission(() -> MonitorService.switchTo(this, profile.id)))
                .show();
    }

    private void renderRetrySummary() {
        retrySummary.setText(store.retrySeconds() + "–" + store.maxRetrySeconds() + " 秒 · 持续重试");
    }

    private void editRetries() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout form = stack();
        form.setPadding(dp(22), dp(8), dp(22), dp(8));
        scroll.addView(form);
        form.addView(text("首次重试间隔（秒）", 13, MUTED, true));
        EditText first = field("1–300", String.valueOf(store.retrySeconds()), InputType.TYPE_CLASS_NUMBER, 4);
        form.addView(first);
        form.addView(text("最长重试间隔（秒）", 13, MUTED, true));
        EditText maximum = field("最长 3600", String.valueOf(store.maxRetrySeconds()), InputType.TYPE_CLASS_NUMBER, 4);
        form.addView(maximum);
        TextView validation = text("", 14, RED, true);
        form.addView(validation);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("设置重试策略")
                .setView(scroll).setNegativeButton("取消", null).setPositiveButton("保存", null).create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            try {
                store.setRetrySettings(Integer.parseInt(first.getText().toString()),
                        Integer.parseInt(maximum.getText().toString()));
                renderRetrySummary();
                if (store.autoConnect()) MonitorService.refresh(this);
                dialog.dismiss();
            } catch (NumberFormatException error) {
                validation.setText("请输入两个重试间隔。");
            } catch (Exception error) {
                validation.setText(errorText(error, "无法保存重试策略。"));
            }
        }));
        dialog.show();
    }

    private void editProfile(Store.Profile profile) {
        boolean editing = profile != null;
        ScrollView formScroll = new ScrollView(this);
        LinearLayout form = stack();
        form.setPadding(dp(22), dp(8), dp(22), dp(8));
        formScroll.addView(form);
        EditText label = field("账号备注", editing ? profile.label : "", InputType.TYPE_CLASS_TEXT, 32);
        form.addView(label);
        EditText username = field("学号或工号", editing ? profile.username : "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS, 100);
        form.addView(username);
        EditText password = field(editing ? "密码（留空保留原密码）" : "校园网密码", "",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, 256);
        password.setSaveEnabled(false);
        password.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        form.addView(password);
        addSpace(form, 8);
        form.addView(text("校区", 13, MUTED, true));
        Spinner campus = new Spinner(this, Spinner.MODE_DROPDOWN);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this,
                android.R.layout.simple_spinner_item, CAMPUS_NAMES);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        campus.setAdapter(adapter);
        campus.setMinimumHeight(dp(48));
        campus.setSelection(editing ? campusIndex(profile.campus) : 0);
        form.addView(campus);
        CheckBox consent = new CheckBox(this);
        consent.setText("我了解学校无线认证通过校园内网 HTTP 传输账号密码。");
        consent.setChecked(editing && profile.consent);
        form.addView(consent);
        LinearLayout agreementGroup = stack();
        CheckBox agreement = new CheckBox(this);
        agreement.setText("我已阅读并接受学校认证免责声明。");
        agreement.setChecked(editing && profile.agreementAccepted);
        if (editing && campusIndex(profile.campus) >= 2) agreement.setTag(profile.campus);
        agreement.setOnCheckedChangeListener((button, checked) -> {
            if (checked) agreement.setTag(CAMPUS_IDS[campus.getSelectedItemPosition()]);
        });
        agreementGroup.addView(button("查看学校免责声明", false,
                () -> browse(portalURL(CAMPUS_IDS[campus.getSelectedItemPosition()]) + "a09.htm")));
        agreementGroup.addView(agreement);
        form.addView(agreementGroup);
        campus.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int index, long id) {
                agreementGroup.setVisibility(index >= 2 ? View.VISIBLE : View.GONE);
                if (agreement.isChecked() && !CAMPUS_IDS[index].equals(agreement.getTag())) {
                    agreement.setChecked(false);
                }
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {}
        });
        agreementGroup.setVisibility(campus.getSelectedItemPosition() >= 2 ? View.VISIBLE : View.GONE);

        TextView validation = text("", 14, RED, true);
        form.addView(validation);
        AlertDialog.Builder builder = new AlertDialog.Builder(this)
                .setTitle(editing ? "编辑账号" : "添加账号")
                .setView(formScroll)
                .setNegativeButton("取消", null)
                .setPositiveButton("保存", null);
        if (editing) builder.setNeutralButton("移除", (dialog, button) -> removeProfile(profile));
        AlertDialog dialog = builder.create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(view -> {
                    try {
                        Store.Profile saved = store.save(editing ? profile.id : "",
                                label.getText().toString(), username.getText().toString(),
                                password.getText().toString(), CAMPUS_IDS[campus.getSelectedItemPosition()],
                                consent.isChecked(), campus.getSelectedItemPosition() >= 2 && agreement.isChecked());
                        if (store.active() == null) store.select(saved.id);
                        dialog.dismiss();
                        renderProfiles();
                        if (store.autoConnect()) MonitorService.refresh(this);
                    } catch (Exception error) {
                        validation.setText(errorText(error, "无法保存账号。"));
                    }
                }));
        dialog.show();
    }

    private void removeProfile(Store.Profile profile) {
        new AlertDialog.Builder(this).setTitle("移除 " + profile.label)
                .setMessage("此账号及其保存在本机的密码将被删除。")
                .setNegativeButton("取消", null)
                .setPositiveButton("移除", (dialog, button) -> {
                    try {
                        store.remove(profile.id);
                        renderProfiles();
                        if (store.autoConnect()) MonitorService.refresh(this);
                    } catch (Exception error) {
                        toast(errorText(error, "无法移除账号。"));
                    }
                }).show();
    }

    private void showEvents() {
        showEvents(Long.MAX_VALUE);
    }

    private void showEvents(long before) {
        int pageSize = 40;
        boolean latest = before == Long.MAX_VALUE;
        List<Store.Event> events = latest ? store.events() : java.util.Collections.emptyList();
        RecoveryHistory history = RecoveryHistory.get(this);
        List<RecoveryHistory.Round> rounds = java.util.Collections.emptyList();
        boolean unavailable = false;
        try {
            rounds = history.rounds(before, pageSize + 1);
        } catch (SQLiteException error) {
            unavailable = true;
        }
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = stack();
        body.setPadding(dp(22), dp(8), dp(22), dp(8));
        scroll.addView(body);
        DateFormat format = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT);
        if (unavailable) body.addView(text("暂时无法读取自动恢复记录。", 14, RED, false));
        else if (rounds.isEmpty() && events.isEmpty()) body.addView(text("尚无连接记录。", 14, MUTED, false));
        if (!rounds.isEmpty()) {
            body.addView(heading("自动恢复"));
            for (int index = 0; index < Math.min(pageSize, rounds.size()); index++) {
                RecoveryHistory.Round round = rounds.get(index);
                addSpace(body, 8);
                body.addView(text(format.format(new Date(round.started)), 12, MUTED, false));
                body.addView(button(recoveryState(round) + " · 重试 " + round.retries + " 次", false,
                    () -> showRecovery(history, round.id, 0)));
            }
            addSpace(body, 14);
        }
        if (!events.isEmpty()) {
            body.addView(heading("其他连接记录"));
            addSpace(body, 8);
        }
        for (Store.Event entry : events) {
            body.addView(text(format.format(new Date(entry.at)), 12, MUTED, false));
            body.addView(text(entry.detail, 14, INK, false));
            addSpace(body, 12);
        }
        AlertDialog.Builder builder = new AlertDialog.Builder(this).setTitle("连接记录")
                .setView(scroll).setPositiveButton("关闭", null);
        if (rounds.size() > pageSize) {
            long olderThan = rounds.get(pageSize - 1).id;
            builder.setNegativeButton("较早轮次", (dialog, button) -> showEvents(olderThan));
        } else if (!latest) {
            builder.setNegativeButton("返回最新", (dialog, button) -> showEvents());
        }
        if (!rounds.isEmpty() || !events.isEmpty() || unavailable) builder.setNeutralButton("清空", (dialog, button) -> {
            try {
                history.clear();
                store.clearEvents();
                toast("已清空连接记录。");
            } catch (SQLiteException error) {
                toast("暂时无法清空连接记录。");
            }
        });
        builder.show();
    }

    private void showRecovery(RecoveryHistory history, long id, long first) {
        int pageSize = 40;
        RecoveryHistory.Round round;
        List<RecoveryHistory.AttemptLog> attempts;
        try {
            round = history.round(id);
            if (round == null) {
                toast("此轮记录已清除。");
                return;
            }
            int limit = (int) Math.min(pageSize + 1, Math.max(0, round.retries + 1 - first));
            attempts = history.attempts(id, first, limit);
        } catch (SQLiteException error) {
            toast("暂时无法读取重试详情。");
            return;
        }
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = stack();
        body.setPadding(dp(22), dp(8), dp(22), dp(8));
        scroll.addView(body);
        DateFormat date = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT);
        body.addView(text(recoveryState(round) + " · 重试 " + round.retries + " 次", 16, INK, true));
        body.addView(text("开始 · " + date.format(new Date(round.started)), 13, MUTED, false));
        if (round.ended > 0) {
            body.addView(text("结束 · " + date.format(new Date(round.ended)), 13, MUTED, false));
            body.addView(text(round.detail, 14, INK, false));
        }
        for (int index = 0; index < Math.min(pageSize, attempts.size()); index++) {
            RecoveryHistory.AttemptLog attempt = attempts.get(index);
            String label = attempt.number == 0 ? "首次检查" : "第 " + attempt.number + " 次重试";
            addSpace(body, 12);
            body.addView(text(label + " · " + date.format(new Date(attempt.started)), 13, MUTED, true));
            body.addView(text(attempt.detail, 14, INK, false));
        }
        if (attempts.isEmpty()) body.addView(text("此轮详情已清除。", 14, MUTED, false));
        AlertDialog.Builder builder = new AlertDialog.Builder(this).setTitle("重试详情")
            .setView(scroll).setPositiveButton("关闭", null);
        if (first > 0) builder.setNegativeButton("上一页", (dialog, button) ->
            showRecovery(history, id, Math.max(0, first - pageSize)));
        if (attempts.size() > pageSize) builder.setNeutralButton("下一页", (dialog, button) ->
            showRecovery(history, id, first + pageSize));
        builder.show();
    }

    private static String recoveryState(RecoveryHistory.Round round) {
        switch (round.state) {
            case RecoveryHistory.VERIFIED: return "已验证联网";
            case RecoveryHistory.BLOCKED: return "暂停待处理";
            case RecoveryHistory.INTERRUPTED: return "已中断";
            default: return "恢复中";
        }
    }

    private void toggleMonitor(boolean enabled) {
        if (!enabled) {
            store.setAutoConnect(false);
            MonitorService.stop(this);
            return;
        }
        if (!hasNotificationPermission()) {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_REQUEST);
            return;
        }
        startMonitor();
    }

    private boolean hasNotificationPermission() {
        return Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    private void startMonitor() {
        store.setAutoConnect(true);
        MonitorService.refresh(this);
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            requestLocation();
        }
    }

    private void requestLocation() {
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION}, LOCATION_REQUEST);
        } else {
            startActivity(new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS));
        }
    }

    private void withWifiPermission(Runnable action) {
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || store.allowHiddenSsid()) {
            action.run();
        } else {
            afterLocation = action;
            requestLocation();
        }
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == NOTIFICATION_REQUEST) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) startMonitor();
            else {
                monitorSwitch.setChecked(false);
                toast("允许通知后可开启后台自动认证。");
            }
        } else if (request == LOCATION_REQUEST) {
            Runnable next = afterLocation;
            afterLocation = null;
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                if (next != null) next.run();
                else if (store.autoConnect()) MonitorService.refresh(this);
            } else if (next != null) {
                toast("请允许精确定位，以识别校园 Wi-Fi。");
            }
        }
    }

    private void openPortal() {
        Store.Profile current = store.active();
        if (current != null) {
            browse(portalURL(current.campus));
            return;
        }
        new AlertDialog.Builder(this).setTitle("选择认证校区")
                .setItems(CAMPUS_NAMES, (dialog, choice) -> browse(portalURL(CAMPUS_IDS[choice]))).show();
    }

    private void openCampusLinks() {
        // The next page is translucent too. Keep dashboard labels out of its background.
        root.setVisibility(View.INVISIBLE);
        startActivity(new Intent(this, CampusLinksActivity.class));
    }

    private static String portalURL(String campus) {
        return campusIndex(campus) >= 2 ? "http://10.0.3.6/" : "http://10.0.3.2/";
    }

    private static int campusIndex(String campus) {
        for (int index = 0; index < CAMPUS_IDS.length; index++) {
            if (CAMPUS_IDS[index].equals(campus)) return index;
        }
        return 0;
    }

    private static String campusName(String campus) {
        return CAMPUS_NAMES[campusIndex(campus)];
    }

    private static boolean sameAccount(String configured, String reported) {
        if (reported == null) return false;
        String name = reported.replaceFirst("^,[01],", "");
        return configured.equalsIgnoreCase(name) || (!configured.contains("@")
                && configured.equalsIgnoreCase(name.split("@", 2)[0]));
    }

    private void browse(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (ActivityNotFoundException error) {
            toast("本机未找到可打开网页的浏览器。");
        }
    }

    private String errorText(Exception error, String fallback) {
        String message = error.getMessage();
        return message == null || message.isEmpty() ? fallback : message;
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }

    private LinearLayout stack() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private LinearLayout row() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        layout.setGravity(Gravity.CENTER_VERTICAL);
        return layout;
    }

    private LinearLayout card() {
        LinearLayout layout = stack();
        setSurface(layout, Surface.CARD);
        layout.setPadding(dp(16), dp(15), dp(16), dp(15));
        return layout;
    }

    private TextView heading(String value) {
        TextView label = text(value, 19, INK, true);
        if (Build.VERSION.SDK_INT >= 28) label.setAccessibilityHeading(true);
        return label;
    }

    private TextView button(String value, boolean primary, Runnable onClick) {
        TextView button = text(value, 14, ACCENT, true);
        button.setGravity(Gravity.CENTER);
        button.setMinHeight(dp(48));
        button.setPadding(dp(11), dp(4), dp(11), dp(4));
        setSurface(button, primary ? Surface.PRIMARY : Surface.SECONDARY);
        button.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override
            public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(host, info);
                info.setClassName(android.widget.Button.class.getName());
            }
        });
        button.setFocusable(true);
        button.setOnClickListener(view -> onClick.run());
        return button;
    }

    private Switch toggle(String title, boolean checked) {
        Switch toggle = new Switch(this);
        toggle.setText(title);
        toggle.setTextColor(INK);
        toggle.setTextSize(15);
        toggle.setMinHeight(dp(48));
        toggle.setChecked(checked);
        return toggle;
    }

    private TextView text(String value, int size, int color, boolean strong) {
        TextView label = new TextView(this);
        label.setText(value);
        label.setTextSize(size);
        label.setTextColor(color);
        label.setShadowLayer(dp(2), 0, 0, Color.WHITE);
        label.setTypeface(Typeface.create(strong ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        label.setLineSpacing(dp(2), 1f);
        return label;
    }

    private EditText field(String hint, String value, int type, int limit) {
        EditText field = new EditText(this);
        field.setHint(hint);
        field.setText(value);
        field.setInputType(type);
        field.setSingleLine(true);
        field.setFilters(new InputFilter[] { new InputFilter.LengthFilter(limit) });
        return field;
    }

    private void addSpace(LinearLayout layout, int height) {
        layout.addView(new View(this), new LinearLayout.LayoutParams(1, dp(height)));
    }

    private View gap(int width) {
        View view = new View(this);
        view.setLayoutParams(new LinearLayout.LayoutParams(dp(width), 1));
        return view;
    }

    private GradientDrawable rounded(int color, int radius, int stroke) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        if (stroke != Color.TRANSPARENT) drawable.setStroke(dp(1), stroke);
        return drawable;
    }

    private void setSurface(View view, Surface surface) {
        view.setTag(surface);
        renderSurface(view, surface);
    }

    private void refreshSurfaces(View view) {
        if (view.getTag() instanceof Surface) renderSurface(view, (Surface) view.getTag());
        if (view instanceof ViewGroup) {
            ViewGroup children = (ViewGroup) view;
            for (int index = 0; index < children.getChildCount(); index++) refreshSurfaces(children.getChildAt(index));
        }
    }

    private void renderSurface(View view, Surface surface) {
        switch (surface) {
            case CARD:
                view.setBackground(rounded(withOpacity(Color.WHITE), 24, withOpacity(0xeaffffff)));
                view.setElevation(dp(2) * surfaceOpacity / 100f);
                break;
            case ROW:
                view.setBackground(rounded(withOpacity(0xacffffff), 16, withOpacity(0xcbffffff)));
                break;
            default:
                boolean primary = surface == Surface.PRIMARY;
                boolean lightText = primary && surfaceOpacity >= 65;
                TextView button = (TextView) view;
                button.setTextColor(lightText ? Color.WHITE : ACCENT);
                button.setShadowLayer(dp(2), 0, 0, lightText ? 0x990d1422 : Color.WHITE);
                button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x263154bc),
                        rounded(withOpacity(primary ? ACCENT : PALE), 14, primary ? 0xb3395cb5 : 0x776480ae), null));
        }
    }

    private int withOpacity(int color) {
        return color & 0x00ffffff | (Color.alpha(color) * surfaceOpacity / 100) << 24;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private final class WifiMark extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        WifiMark() {
            super(MainActivity.this);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            canvas.save();
            canvas.scale(getWidth() / 48f, getHeight() / 48f);
            paint.setColor(0xff172942);
            paint.setStyle(Paint.Style.FILL);
            canvas.drawRoundRect(0, 0, 48, 48, 15, 15, paint);
            paint.setColor(0xffc7ef91);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeWidth(2.9f);
            paint.setStyle(Paint.Style.STROKE);
            for (float radius : new float[] {7f, 12f, 17f}) {
                canvas.drawArc(new RectF(24 - radius, 31 - radius, 24 + radius, 31 + radius),
                        228f, 84f, false, paint);
            }
            paint.setStyle(Paint.Style.FILL);
            canvas.drawCircle(24f, 31f, 1.55f, paint);
            canvas.restore();
        }
    }
}
