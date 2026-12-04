package cn.gdut.connect;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;

public final class CampusLinksActivity extends Activity {
    private static final int INK = 0xff172942;
    private static final int MUTED = 0xff4e607d;
    private static final int ACCENT = 0xff3154bc;
    private int opacity;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        SharedPreferences appearance = getSharedPreferences("appearance", MODE_PRIVATE);
        opacity = appearance.getInt("surfaceOpacity", 0);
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

        FrameLayout root = new FrameLayout(this);
        AppWallpaper.Backdrop backdrop = new AppWallpaper.Backdrop(this, appearance.getInt("wallpaperOpacity", 100));
        root.addView(backdrop, new FrameLayout.LayoutParams(-1, -1));
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        root.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout());
                scroll.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                scroll.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });

        LinearLayout page = stack();
        page.setPadding(dp(20), dp(20), dp(20), dp(24));
        int width = Math.min(getResources().getDisplayMetrics().widthPixels, dp(560));
        scroll.addView(page, new FrameLayout.LayoutParams(width, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL));
        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = label("校园服务", 26, INK, true);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        header.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        TextView back = label("返回", 14, ACCENT, true);
        back.setGravity(Gravity.CENTER);
        back.setPadding(dp(14), 0, dp(14), 0);
        back.setMinHeight(dp(48));
        interactive(back, "返回主界面", this::finish);
        header.addView(back);
        page.addView(header);

        LinearLayout about = section(page, "关于本应用");
        row(about, "软件使用声明", "了解校园网使用和数据处理方式", false, () -> LegalNotice.show(this));

        LinearLayout access = section(page, "校园网认证");
        link(access, "大学城 / 番禺", "校园内网认证 · 10.0.3.2", "http://10.0.3.2/");
        link(access, "东风路 / 龙洞", "校园内网认证 · 10.0.3.6", "http://10.0.3.6/");
        link(access, "GDUT Wi-Fi 使用指南", "连接和认证步骤", "https://nic.gdut.edu.cn/info/1029/2396.htm");
        link(access, "Dr.COM 客户端下载", "广东工业大学官方下载", "https://selfmanager.gdut.edu.cn/Dr.COM/");

        LinearLayout account = section(page, "账户与缴费");
        row(account, "余额查询", "在应用内打开校方自助服务", false,
                () -> startActivity(new Intent(this, BalanceActivity.class)));
        link(account, "校园网开户与续费", "校方自助服务网站", "https://selfmanager.gdut.edu.cn/");
        link(account, "开户续费说明", "开户和充值操作步骤", "https://nic.gdut.edu.cn/info/1009/1315.htm");
        link(account, "智慧广工统一门户", "访问学校统一门户", "https://ehall.gdut.edu.cn/");
        link(account, "统一身份认证", "账号登录与密码帮助", "https://authserver.gdut.edu.cn/authserver/index.do");

        LinearLayout help = section(page, "网络报障与帮助");
        link(help, "宿舍网络排障", "宿舍接入问题自查", "https://nic.gdut.edu.cn/info/1029/2747.htm");
        link(help, "我要报障", "网络故障提交入口", "https://nic.gdut.edu.cn/wybz.htm");
        link(help, "常见问题", "网络中心常见问题", "https://nic.gdut.edu.cn/wybz/cjwt.htm");
        link(help, "联系网络中心", "联系电话和校区服务点", "https://nic.gdut.edu.cn/zxgk/lxwm.htm");

        LinearLayout vpn = section(page, "校外访问");
        link(vpn, "学生 VPN", "校外访问校内资源", "https://stuvpn.gdut.edu.cn/");
        link(vpn, "教工 VPN", "校外访问校内资源", "https://vpn.gdut.edu.cn/");
        setContentView(root);

        AppWallpaper wallpaper = new AppWallpaper(this);
        AppWallpaper.IO.execute(() -> {
            try {
                android.graphics.Bitmap image = wallpaper.load();
                runOnUiThread(() -> {
                    if (!isDestroyed()) backdrop.setImage(image);
                });
            } catch (IOException ignored) {
                // The rest of the translucent page remains available if the file cannot be decoded.
            }
        });
    }

    private LinearLayout section(LinearLayout page, String title) {
        LinearLayout section = stack();
        section.setPadding(dp(15), dp(13), dp(15), dp(13));
        GradientDrawable glass = new GradientDrawable();
        glass.setColor(0x00ffffff | (255 * opacity / 100) << 24);
        glass.setCornerRadius(dp(24));
        section.setBackground(glass);
        section.setElevation(dp(2) * opacity / 100f);
        TextView heading = label(title, 18, INK, true);
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        section.addView(heading);
        LinearLayout.LayoutParams spacing = new LinearLayout.LayoutParams(-1, -2);
        spacing.topMargin = dp(14);
        page.addView(section, spacing);
        return section;
    }

    private void link(LinearLayout section, String title, String detail, String url) {
        row(section, title, detail, true, () -> browse(url));
    }

    private void row(LinearLayout section, String title, String detail, boolean external, Runnable action) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(10), dp(7), dp(10), dp(7));
        row.setMinimumHeight(dp(58));
        LinearLayout text = stack();
        text.addView(label(title, 15, INK, true));
        text.addView(label(detail, 12, MUTED, false));
        text.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        row.addView(text, new LinearLayout.LayoutParams(0, -2, 1));
        TextView arrow = label(external ? "↗" : "›", 18, ACCENT, true);
        arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(arrow);
        interactive(row, title + "，" + detail + (external ? "，在浏览器打开" : ""), action);
        LinearLayout.LayoutParams spacing = new LinearLayout.LayoutParams(-1, -2);
        spacing.topMargin = dp(7);
        section.addView(row, spacing);
    }

    private void interactive(View view, String description, Runnable action) {
        GradientDrawable surface = new GradientDrawable();
        surface.setColor(0x00edf1ff | (255 * opacity / 100) << 24);
        surface.setCornerRadius(dp(13));
        surface.setStroke(dp(1), 0x556480ae);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x263154bc), surface, null));
        view.setContentDescription(description);
        view.setFocusable(true);
        view.setOnClickListener(pressed -> action.run());
        view.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override
            public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(host, info);
                info.setClassName(android.widget.Button.class.getName());
            }
        });
    }

    private void browse(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (ActivityNotFoundException error) {
            Toast.makeText(this, "本机未找到可打开网页的浏览器。", Toast.LENGTH_SHORT).show();
        }
    }

    private LinearLayout stack() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private TextView label(String text, int size, int color, boolean strong) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setShadowLayer(dp(2), 0, 0, Color.WHITE);
        view.setTypeface(Typeface.create(strong ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
