package com.blocknotes.mobile;

import android.content.Intent;
import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.WebBackForwardList;
import android.webkit.WebView;

import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

/**
 * 印记手机壳主界面（打包设计 §5.1，M1；M2 分享目标 + 导出桥）。
 *
 * Capacitor 只当 WebView 容器：启动先显示占位页（www-stub），KernelHost 就绪后
 * loadUrl 到内核伺服的 /m/index.html。生命周期驱动：
 * - onResume：确保内核在跑并就绪；就绪即回调，壳按 WebView 当前地址决定是否重载——
 *   不在内核源（首启占位页 / Activity 重建后的壳页）才 loadUrl，已在内核源则不打断
 *   （M2 起端口固定，内核崩溃自恢复后页面同源自行重连，不需要也不应整页重载）。
 *   旧实现按「端口与上次加载不同」重载：固定端口下二次进入（进程与 KernelHost
 *   单例仍活着）不再回调，壳页「印记正在启动…」永挂——现在就绪即回调，壳侧看地址。
 *   有未取走的分享时首屏直接落速记页（#/capture）。
 * - 占位页历史清除（2026-12-25 §16）：占位页是 WebView 历史第 0 条，SPA 的返回走
 *   真 history.back()，栈底再退一步就把 WebView 导航出 SPA、永挂启动文案且无任何
 *   事件可恢复。onPageLoaded 里发现历史还带非内核条目就 clearHistory，占位页从此
 *   不可达（壳侧保底，SPA 侧 navBack 栈底守卫见 web-mobile/src/lib/navHost.js）。
 * - 系统返回接管（dispatchKeyEvent）：Capacitor 7 不处理返回键（默认直接 finish），
 *   SPA 出不了栈。上一条历史还是内核页就 goBack（= SPA 出栈，页签/推入页/面板全走
 *   真历史），到栈底按 Android 惯例退出；输入法弹出时不截（先收键盘）。
 * - onDestroy：优雅停机（POST /api/shutdown → destroy 兜底）。
 *
 * 分享目标（M2 §5.6）：Manifest 的 ACTION_SEND intent-filter → 冷启时 onCreate
 * 暂存进 NativeBridge（onReady 首屏落速记页取走）；热启时 onNewIntent 暂存 +
 * evaluateJavascript 把 SPA 导到速记页并派发 bn:share（栈内 push，不丢现场）。
 * 导出：WebView 上挂自有 BlocknotesNative 接口（非 Capacitor 桥），页面调
 * shareFile 经 FileProvider 出系统分享面板。
 */
public class MainActivity extends BridgeActivity {

    private NativeBridge nativeBridge;
    private boolean bridgeAttached;
    /** 内核页已加载过（热启分享用 evaluateJavascript 导航；冷启走 onReady 首屏）。 */
    private volatile boolean kernelPageLoaded;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        nativeBridge = new NativeBridge(getApplicationContext());
        handleShare(getIntent(), false);
    }

    @Override
    public void onResume() {
        super.onResume();
        KernelHost.getInstance(getApplicationContext()).onResume(port -> runOnUiThread(() -> {
            attachBridge();
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView == null) {
                return;
            }
            // 已在内核源就不重载：保留 SPA 现场（内核崩溃重启同端口，页面自重连）。
            // 占位页走 Capacitor 的 localhost 域，永不会撞上 127.0.0.1 前缀。
            String current = webView.getUrl();
            if (current != null && current.startsWith("http://127.0.0.1:" + port + "/")) {
                return;
            }
            String url = "http://127.0.0.1:" + port + "/m/index.html";
            // 有暂存分享（冷启分享流）：首屏直落速记页
            if (nativeBridge != null && nativeBridge.hasPendingShare()) {
                url += "#/capture";
                android.util.Log.i("bn-native", "首屏落速记页（有暂存分享）");
            }
            webView.loadUrl(url);
            kernelPageLoaded = true;
        }));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleShare(intent, true);
    }

    @Override
    public void onDestroy() {
        KernelHost.getInstance(getApplicationContext()).shutdown();
        super.onDestroy();
    }

    // ---------- 分享目标（M2） ----------

    /**
     * ACTION_SEND：暂存进 NativeBridge。热启（内核页已在跑）evaluateJavascript
     * 导到速记页并派发 bn:share；冷启交给 onReady 的首屏落点 + 页面挂载时取走。
     */
    private void handleShare(Intent intent, boolean warm) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) {
            return;
        }
        if (nativeBridge == null) {
            return;
        }
        nativeBridge.onShareIntent(intent);
        if (warm && kernelPageLoaded && getBridge() != null && getBridge().getWebView() != null) {
            attachBridge();
            android.util.Log.i("bn-native", "热启分享：SPA 导航到速记页");
            getBridge().getWebView().post(() -> getBridge().getWebView().evaluateJavascript(
                "location.hash='#/capture'; window.dispatchEvent(new CustomEvent('bn:share'));", null));
        }
    }

    /** 首次 loadUrl 前把自有桥挂上（对之后加载的内核页生效）。 */
    private void attachBridge() {
        if (bridgeAttached || nativeBridge == null) {
            return;
        }
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().addJavascriptInterface(nativeBridge, "BlocknotesNative");
            // 占位页出历史（见类注）：内核页每次落位都扫一遍身后的历史，还带非内核
            // 条目（首载时就是占位页第 0 条）就清一次；此后纯 SPA 历史，这里空转。
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageLoaded(WebView webView) {
                    if (!isKernelPage(webView.getUrl())) {
                        return;
                    }
                    WebBackForwardList history = webView.copyBackForwardList();
                    for (int i = history.getCurrentIndex() - 1; i >= 0; i -= 1) {
                        if (!isKernelPage(history.getItemAtIndex(i).getUrl())) {
                            webView.clearHistory();
                            android.util.Log.i("bn-native", "占位页已出 WebView 历史");
                            break;
                        }
                    }
                }
            });
            bridgeAttached = true;
        }
    }

    /** 内核源页（SPA 与其哈希历史）。占位页走 Capacitor 的 localhost 域，天然区分。 */
    private static boolean isKernelPage(String url) {
        return url != null && url.startsWith("http://127.0.0.1:");
    }

    private boolean imeShowing() {
        android.view.View decor = getWindow() != null ? getWindow().getDecorView() : null;
        WindowInsetsCompat insets = decor != null ? ViewCompat.getRootWindowInsets(decor) : null;
        return insets != null && insets.isVisible(WindowInsetsCompat.Type.ime());
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK && !imeShowing()) {
            // 输入法弹出时不截（交给 super，先收键盘）；其余系统返回全接管
            if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null && kernelPageLoaded && webView.canGoBack()) {
                    WebBackForwardList history = webView.copyBackForwardList();
                    String prev = history.getItemAtIndex(history.getCurrentIndex() - 1).getUrl();
                    if (isKernelPage(prev)) {
                        webView.goBack(); // SPA 出栈（上一条是内核页，占位页已被清出历史）
                        return true;
                    }
                }
                finish(); // 栈底 / 尚未落位：按 Android 惯例退出（重开由 onResume 自愈）
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }
}
