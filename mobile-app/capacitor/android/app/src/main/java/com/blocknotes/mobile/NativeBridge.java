package com.blocknotes.mobile;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 壳自有 JS 接口（打包设计 §5.6，M2）。MainActivity 在 WebView 上
 * addJavascriptInterface(this, "BlocknotesNative")——不走 Capacitor 桥（M1 决策：
 * 内核源的页面不注入桥接 JS），addJavascriptInterface 对该 WebView 里加载的
 * 内核页全部生效。桌面浏览器开 /m/ 时没有该对象，web 侧全部优雅降级。
 *
 * <ul>
 *   <li>分享目标：系统分享（ACTION_SEND）的文本/图片 → {@link #onShareIntent} 暂存；
 *       速记页挂载/收到 bn:share 事件时调 {@link #popPendingShare()} 取走（取走即清）。</li>
 *   <li>文件导出：{@link #shareFile} 把 Markdown 写进 cache/export/ 经 FileProvider
 *       交系统分享面板（「用其他应用打开」）。</li>
 * </ul>
 *
 * 安全面：该 WebView 只加载本机内核（127.0.0.1）伺服的页面，外部链接由系统浏览器
 * 打开（allowNavigation 仅 127.0.0.1），桥不暴露敏感能力（无文件读、无任意路径写）。
 */
public final class NativeBridge {

    private static final String TAG = "bn-native";
    private static final int MAX_SHARE_IMAGES = 3;
    private static final long MAX_IMAGE_BYTES = 8L * 1024 * 1024;

    private final Context appContext;
    private final Handler main = new Handler(Looper.getMainLooper());

    /** 暂存的分享载荷（JSON：{text, images:[dataUrl…]}）；null = 无。 */
    private volatile String pendingShare;

    public NativeBridge(Context appContext) {
        this.appContext = appContext.getApplicationContext();
    }

    // ---------- 供 JS 调用（@JavascriptInterface，运行在 WebView 提供的线程） ----------

    /** 取走暂存的系统分享内容（JSON 串）；无暂存返回空串。取走即清。 */
    @JavascriptInterface
    public String popPendingShare() {
        String raw = pendingShare;
        pendingShare = null;
        return raw == null ? "" : raw;
    }

    /** 是否有未取走的分享（MainActivity 决定冷启首屏要不要落到速记页）。 */
    public boolean hasPendingShare() {
        return pendingShare != null;
    }

    /**
     * 导出 Markdown：内容写 cache/export/&lt;fileName&gt;，经 FileProvider 出系统分享面板。
     * 返回 false（写盘失败）时 JS 侧回退浏览器下载。
     */
    @JavascriptInterface
    public boolean shareFile(String title, String fileName, String content) {
        try {
            String safe = String.valueOf(fileName).replaceAll("[\\\\/:*?\"<>|]", "-");
            File dir = new File(appContext.getCacheDir(), "export");
            dir.mkdirs();
            File file = new File(dir, safe);
            try (OutputStream output = new FileOutputStream(file)) {
                output.write(String.valueOf(content).getBytes(StandardCharsets.UTF_8));
            }
            Uri uri = androidx.core.content.FileProvider.getUriForFile(
                appContext, appContext.getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/markdown");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_TITLE, String.valueOf(title));
            // 接收方需要读 content:// 的临时授权
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startChooser(Intent.createChooser(send, String.valueOf(title)));
            return true;
        } catch (Exception error) {
            Log.e(TAG, "导出分享失败", error);
            return false;
        }
    }

    /** 纯文本分享（M2 预留：笔记文本直接分享出去）。 */
    @JavascriptInterface
    public void shareText(String title, String text) {
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_TEXT, String.valueOf(text));
        startChooser(Intent.createChooser(send, String.valueOf(title)));
    }

    // ---------- 供壳调用（MainActivity） ----------

    /**
     * 接收系统分享（ACTION_SEND）：文本走 EXTRA_TEXT/EXTRA_CHAR_SEQUENCE，图片走
     * EXTRA_STREAM（content:// 读成 dataUrl，至多 3 张、单张 8MB 上限）。读流在
     * 后台线程做（content provider 可能慢），就绪后置 pendingShare。
     */
    public void onShareIntent(Intent intent) {
        Thread worker = new Thread(() -> {
            try {
                JSONObject payload = new JSONObject();
                CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                if (text == null) text = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
                payload.put("text", text == null ? "" : text.toString());
                JSONArray images = new JSONArray();
                Uri stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (stream != null) {
                    String dataUrl = readDataUrl(stream);
                    if (dataUrl != null) images.put(dataUrl);
                }
                payload.put("images", images);
                pendingShare = payload.toString();
                Log.i(TAG, "接收分享：text=" + (text == null ? 0 : text.length()) + " 字，images=" + images.length());
            } catch (Exception error) {
                Log.e(TAG, "接收分享失败", error);
            }
        }, "bn-share-in");
        worker.setDaemon(true);
        worker.start();
    }

    // ---------- 内部 ----------

    /** content:// 读成 data:data/<mime>;base64,…（分享目标：图片进速记页同 dataUrl 管线）。 */
    private String readDataUrl(Uri uri) {
        try (InputStream input = appContext.getContentResolver().openInputStream(uri)) {
            byte[] bytes = readAll(input, MAX_IMAGE_BYTES);
            if (bytes == null || bytes.length == 0) {
                return null;
            }
            String mime = appContext.getContentResolver().getType(uri);
            if (mime == null || !mime.startsWith("image/")) {
                mime = "image/jpeg";
            }
            return "data:" + mime + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
        } catch (Exception error) {
            Log.w(TAG, "分享图片读取失败：" + error);
            return null;
        }
    }

    private static byte[] readAll(InputStream input, long limit) throws Exception {
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[65536];
        int read;
        while ((read = input.read(buffer)) > 0) {
            output.write(buffer, 0, read);
            if (output.size() > limit) {
                return null; // 超限放弃（分享大图不让壳 OOM）
            }
        }
        return output.toByteArray();
    }

    /** startActivity 要在主线程（JS 桥线程直接起会炸）。 */
    private void startChooser(Intent chooser) {
        main.post(() -> {
            try {
                chooser.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                appContext.startActivity(chooser);
            } catch (Exception error) {
                Log.e(TAG, "分享面板拉起失败", error);
            }
        });
    }
}
