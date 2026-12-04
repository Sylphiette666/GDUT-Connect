package cn.gdut.connect;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import java.io.ByteArrayInputStream;

public final class BalanceActivity extends Activity {
    private static final String SERVICE_URL = "https://selfmanager.gdut.edu.cn/";
    private static final int INK = 0xff172942;
    private static final int BLUE = 0xff3154bc;
    private WebView webView;
    private TextView notice;
    private ProgressBar progress;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        getWindow().setStatusBarColor(0xffeff3ff);
        getWindow().setNavigationBarColor(0xffeff3ff);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        configureLayout();
        configureWebView();
        WebStorage.getInstance().deleteAllData();
        CookieManager.getInstance().removeAllCookies(removed -> {
            if (webView != null) webView.loadUrl(SERVICE_URL);
        });
    }

    private void configureLayout() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setBackgroundColor(0xffeff3ff);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout());
                layout.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            }
            return insets;
        });

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        Button back = new Button(this, null, android.R.attr.borderlessButtonStyle);
        back.setText("返回");
        back.setTextColor(BLUE);
        back.setOnClickListener(view -> finish());
        toolbar.addView(back);

        LinearLayout title = new LinearLayout(this);
        title.setOrientation(LinearLayout.VERTICAL);
        TextView heading = new TextView(this);
        heading.setText("校园网余额");
        heading.setTextSize(18);
        heading.setTextColor(INK);
        title.addView(heading);
        TextView domain = new TextView(this);
        domain.setText("selfmanager.gdut.edu.cn");
        domain.setTextSize(12);
        domain.setTextColor(0xff4e607d);
        title.addView(domain);
        toolbar.addView(title, new LinearLayout.LayoutParams(0, -2, 1));

        Button reload = new Button(this, null, android.R.attr.borderlessButtonStyle);
        reload.setText("刷新");
        reload.setTextColor(BLUE);
        reload.setOnClickListener(view -> {
            notice.setVisibility(View.GONE);
            if (official(webView.getUrl())) webView.reload();
            else webView.loadUrl(SERVICE_URL);
        });
        toolbar.addView(reload);
        layout.addView(toolbar);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        layout.addView(progress, new LinearLayout.LayoutParams(-1, dp(3)));
        notice = new TextView(this);
        notice.setPadding(dp(14), dp(9), dp(14), dp(9));
        notice.setTextColor(0xffa12c43);
        notice.setVisibility(View.GONE);
        layout.addView(notice);
        webView = new WebView(this);
        layout.addView(webView, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        webView.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.setBackgroundColor(Color.WHITE);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int percent) {
                progress.setProgress(percent);
                progress.setVisibility(percent == 100 ? View.GONE : View.VISIBLE);
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (official(request.getUrl().toString())) return false;
                if (request.isForMainFrame()) showError("此链接已离开校方余额查询页面。");
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                String scheme = url.getScheme();
                if ("data".equals(scheme) || "blob".equals(scheme) || official(url.toString())) return null;
                return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showError("暂时无法加载校方自助服务。请确认已联网，再点刷新。");
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                showError("无法验证校方网页的 HTTPS 证书。");
            }
        });
    }

    private static boolean official(String url) {
        if (url == null) return false;
        Uri parsed = Uri.parse(url);
        if (!"https".equals(parsed.getScheme()) || parsed.getUserInfo() != null
                || parsed.getPort() != -1 && parsed.getPort() != 443) return false;
        String host = parsed.getHost();
        return "selfmanager.gdut.edu.cn".equals(host) || "authserver.gdut.edu.cn".equals(host);
    }

    private void showError(String message) {
        notice.setText(message);
        notice.setVisibility(View.VISIBLE);
        progress.setVisibility(View.GONE);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.stopLoading();
            webView.clearCache(true);
            ((LinearLayout) webView.getParent()).removeView(webView);
            webView.destroy();
            webView = null;
        }
        WebStorage.getInstance().deleteAllData();
        CookieManager.getInstance().removeAllCookies(removed -> CookieManager.getInstance().flush());
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
