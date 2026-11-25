package com.youri.anniversary;

import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

/**
 * 优日：让 WebView 铺满屏幕（edge-to-edge），再用系统栏 insets 给内容留出安全距离。
 * 输入法键盘交给 adjustResize 处理——不能再加一次 IME 底部 padding，否则键盘弹出时
 * WebView 会被压缩两次，页面只剩顶部一小条。
 *
 * 深色模式：窗口底色和状态栏图标颜色由网页通过 YouriTheme.setDark() 指定，
 * 网页加载前先按系统夜间模式给一个默认值，避免冷启动闪一下浅色。
 * 系统深浅色切换时 Activity 因为声明了 uiMode 的 configChanges 不会重建，
 * WebView 里的 prefers-color-scheme 也不会自己刷新，所以由 onConfigurationChanged
 * 主动把新的状态推给网页（网页「跟随系统」时据此重新上色）。
 */
public class MainActivity extends BridgeActivity {

    private static final String BG_LIGHT = "#F6F2EB";
    private static final String BG_DARK = "#15120E";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        WindowCompat.setDecorFitsSystemWindows(window, false);
        applyDark(systemIsDark());

        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().addJavascriptInterface(new Object() {
                @JavascriptInterface
                public void setDark(final boolean dark) {
                    runOnUiThread(() -> applyDark(dark));
                }

                @JavascriptInterface
                public boolean isDark() {
                    return systemIsDark();
                }
            }, "YouriTheme");
        }

        View content = findViewById(android.R.id.content);
        if (content instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) content;
            for (int i = 0; i < group.getChildCount(); i++) {
                final View child = group.getChildAt(i);
                ViewCompat.setOnApplyWindowInsetsListener(child, (view, insets) -> {
                    Insets bars = insets.getInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                    );
                    view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                    return insets;
                });
                ViewCompat.requestApplyInsets(child);
            }
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        boolean dark = (newConfig.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        notifySystemTheme(dark);
    }

    /** 把系统深浅色状态推给网页，由网页按自己的主题设置决定要不要换色 */
    private void notifySystemTheme(boolean dark) {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        String js = "window.YouriSystemTheme && window.YouriSystemTheme(" + (dark ? "true" : "false") + ");";
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    private boolean systemIsDark() {
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    /** 窗口底色跟随主题，状态栏 / 导航栏图标在黑底上用浅色，在米色底上用深色 */
    private void applyDark(boolean dark) {
        Window window = getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.parseColor(dark ? BG_DARK : BG_LIGHT)));
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(!dark);
        controller.setAppearanceLightNavigationBars(!dark);
    }
}
