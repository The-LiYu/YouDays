package com.youri.anniversary;

import android.content.ClipData;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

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

    private final AtomicInteger updateDownloadGen = new AtomicInteger(0);
    private volatile HttpURLConnection updateConnection;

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
            getBridge().getWebView().addJavascriptInterface(new UpdateBridge(), "YouriUpdate");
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
    public void onDestroy() {
        cancelUpdateDownload();
        super.onDestroy();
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

    /* ---------------------------- 应用更新：下载 APK 并交给系统安装 ---------------------------- */

    private static boolean validUpdateFileName(String name) {
        return name != null && name.matches("[A-Za-z0-9._-]+") && name.endsWith(".apk");
    }

    private static boolean allowedUpdateUrl(String raw) {
        try {
            URL u = new URL(raw);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
            if ("github.com".equals(host)) {
                String path = u.getPath() == null ? "" : u.getPath();
                return path.startsWith("/The-LiYu/YouDays/releases/download/");
            }
            if ("gh-proxy.com".equals(host) || "gh-proxy.org".equals(host)
                || "ghproxy.icu".equals(host) || "xsadwsd.kdns.fr".equals(host)) {
                String path = u.getPath() == null ? "" : u.getPath();
                return path.startsWith("/https://github.com/The-LiYu/YouDays/releases/download/");
            }
            return host.endsWith(".githubusercontent.com");
        } catch (Exception e) {
            return false;
        }
    }

    private void emitUpdateEvent(String type, JSONObject payload) {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        String js = "window.YouriUpdateEvent && window.YouriUpdateEvent("
            + JSONObject.quote(type) + "," + payload.toString() + ");";
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    private void cancelUpdateDownload() {
        updateDownloadGen.incrementAndGet();
        HttpURLConnection conn = updateConnection;
        updateConnection = null;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
    }

    private void startUpdateDownload(final String rawUrl, final String fileName) {
        if (!validUpdateFileName(fileName)) {
            sendUpdateError(fileName, "安装包文件名不合法");
            return;
        }
        if (!allowedUpdateUrl(rawUrl)) {
            sendUpdateError(fileName, "不支持的更新下载地址");
            return;
        }
        cancelUpdateDownload();
        final int gen = updateDownloadGen.incrementAndGet();
        new Thread(() -> {
            File dir = new File(getCacheDir(), "updates");
            if (!dir.exists() && !dir.mkdirs()) {
                sendUpdateError(fileName, "无法创建更新缓存目录");
                return;
            }
            File part = new File(dir, fileName + "." + gen + ".part");
            File target = new File(dir, fileName);
            HttpURLConnection conn = null;
            try {
                String current = rawUrl;
                InputStream input = null;
                long total = -1;
                for (int redirects = 0; redirects <= 5; redirects++) {
                    if (gen != updateDownloadGen.get()) return;
                    URL u = new URL(current);
                    if (!allowedUpdateUrl(current)) throw new IOException("不支持的更新下载地址");
                    conn = (HttpURLConnection) u.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setRequestProperty("User-Agent", "YouDays-Android");
                    conn.setRequestProperty("Accept", "application/vnd.android.package-archive");
                    updateConnection = conn;
                    int code = conn.getResponseCode();
                    if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                        String location = conn.getHeaderField("Location");
                        conn.disconnect();
                        updateConnection = null;
                        if (location == null || location.isEmpty()) throw new IOException("更新地址重定向失败");
                        current = new URL(u, location).toString();
                        continue;
                    }
                    if (code != 200) throw new IOException("下载失败（HTTP " + code + "）");
                    total = conn.getContentLengthLong();
                    input = conn.getInputStream();
                    break;
                }
                if (input == null) throw new IOException("更新地址重定向次数过多");

                long done = 0;
                long lastEmit = 0;
                int lastPct = -1;
                byte[] buf = new byte[16384];
                try (InputStream in = input; FileOutputStream out = new FileOutputStream(part)) {
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        if (gen != updateDownloadGen.get()) return;
                        out.write(buf, 0, n);
                        done += n;
                        long now = System.currentTimeMillis();
                        int pct = total > 0 ? (int) Math.min(100, done * 100 / total) : -1;
                        boolean emit = total <= 0
                            ? now - lastEmit > 300
                            : (pct != lastPct && (now - lastEmit > 120 || pct == 100));
                        if (emit) {
                            lastEmit = now;
                            lastPct = pct;
                            JSONObject p = new JSONObject();
                            p.put("fileName", fileName);
                            p.put("downloaded", done);
                            p.put("total", total);
                            emitUpdateEvent("progress", p);
                        }
                    }
                }
                if (gen != updateDownloadGen.get()) {
                    part.delete();
                    return;
                }
                if (target.exists()) target.delete();
                if (!part.renameTo(target)) {
                    part.delete();
                    throw new IOException("保存安装包失败");
                }
                JSONObject ok = new JSONObject();
                ok.put("fileName", fileName);
                ok.put("size", target.length());
                emitUpdateEvent("complete", ok);
            } catch (Exception e) {
                part.delete();
                if (gen == updateDownloadGen.get()) {
                    sendUpdateError(fileName, e.getMessage() == null || e.getMessage().isEmpty() ? "下载更新失败" : e.getMessage());
                }
            } finally {
                if (conn != null) conn.disconnect();
                if (updateConnection == conn) updateConnection = null;
            }
        }, "youri-update-download").start();
    }

    private void sendUpdateError(String fileName, String message) {
        try {
            JSONObject err = new JSONObject();
            err.put("fileName", fileName == null ? "" : fileName);
            err.put("message", message);
            emitUpdateEvent("error", err);
        } catch (Exception ignored) {
        }
    }

    private class UpdateBridge {
        @JavascriptInterface
        public boolean canInstall() {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getPackageManager().canRequestPackageInstalls();
        }

        @JavascriptInterface
        public void requestInstallPermission() {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                    );
                    startActivity(intent);
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public boolean isDownloaded(String fileName) {
            if (!validUpdateFileName(fileName)) return false;
            File file = new File(new File(getCacheDir(), "updates"), fileName);
            return file.exists() && file.length() > 0;
        }

        @JavascriptInterface
        public String installApk(String fileName) {
            if (!validUpdateFileName(fileName)) return "invalid";
            final File apk = new File(new File(getCacheDir(), "updates"), fileName);
            if (!apk.exists() || apk.length() == 0) return "missing";
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
                return "permission";
            }
            runOnUiThread(() -> {
                try {
                    Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", apk);
                    Intent intent = new Intent(Intent.ACTION_VIEW);
                    intent.setDataAndType(uri, "application/vnd.android.package-archive");
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    intent.setClipData(ClipData.newRawUri("apk", uri));
                    startActivity(intent);
                } catch (Exception e) {
                    try {
                        JSONObject err = new JSONObject();
                        err.put("fileName", apk.getName());
                        err.put("message", e.getMessage() == null ? "无法打开安装界面" : e.getMessage());
                        emitUpdateEvent("install_error", err);
                    } catch (Exception ignored) {
                    }
                }
            });
            return "ok";
        }

        @JavascriptInterface
        public void download(String url, String fileName) {
            startUpdateDownload(url, fileName);
        }

        @JavascriptInterface
        public void cancelDownload() {
            cancelUpdateDownload();
        }
    }
}
