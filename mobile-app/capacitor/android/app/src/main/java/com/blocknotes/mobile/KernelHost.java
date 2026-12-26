package com.blocknotes.mobile;

import android.content.Context;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.ServerSocket;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 本地内核宿主（打包设计 §5.1，M1；M2 端口按安装期固定）：
 * <ul>
 *   <li>资产展开：assets/bnroot → filesDir/bnroot，戳（bnroot-stamp.txt）不一致才整目录重铺；</li>
 *   <li>子进程：nativeLibraryDir/libblocknotes.so serve --host 127.0.0.1 --port &lt;固定端口&gt;
 *       --data filesDir/blocknotes。W^X：targetSdk≥29 禁 data 目录 exec，
 *       nativeLibraryDir 是唯一合法执行位（M0 已验证）；BLOCKNOTES_ROOT 指向 bnroot
 *       ——内核 plugin_root() 的既定环境变量覆盖点。</li>
 *   <li><b>M2 端口固定（bnport.txt）</b>：首启随机选一个端口持久化，之后每次 spawn 复用
 *       ——内核重启端口不变，WebView 同源不变 ⇒ IndexedDB（写队列、文档缓存）跨内核
 *       重启与 app 重启存活（origin 按 scheme+host+port 隔离，随机端口会每次换仓）；
 *       且崩溃自恢复不再需要整页重载，页面按同源自行重连。绑定失败（端口被占，
 *       内核 exit 1）→ 就绪前退出探测 → 换新随机端口重试（至多 3 次）；</li>
 *   <li>看护：1s 轮询存活；非主动停机的退出 → 1s 退避重启 + 重新等就绪 → 回调重载；</li>
 *   <li>就绪：轮询发现文件 .blocknotes-kernel.json（内核绑定端口后自写）→ GET /api/health
 *       200 才算就绪（发现文件残留与新启竞争由 spawn 前删除 + health 校验双保险）；</li>
 *   <li>生命周期：resume 确保内核在跑并就绪，就绪即回调（壳按 WebView 当前地址决定是否重载
 *           ——固定端口下崩溃自恢复同源自重连，不应整页重载）；destroy 优雅停机
 *       （POST /api/shutdown 带 X-Blocknotes-Shutdown 头，桌面壳 §8.10 同款语义）。</li>
 * </ul>
 * 一期不经 Capacitor JS 桥（内核源的页面不注入桥接 JS）：WebView 加载、重连、
 * 重启恢复全部原生侧驱动。M2 的导出/分享目标经 MainActivity 挂的自有
 * {@link NativeBridge}（addJavascriptInterface，非 Capacitor 桥）；M5 的通知等
 * 壳能力同样原生轮询内核队列。
 */
public final class KernelHost {
    private static final String TAG = "bn-kernel";
    private static final String BIN = "libblocknotes.so";
    private static final String ROOT_ASSET = "bnroot";
    private static final String STAMP_ASSET = "bnroot/bnroot-stamp.txt";
    private static final String STAMP_NAME = "bnroot-stamp.txt";
    private static final String PORT_NAME = "bnport.txt";
    private static final long READY_TIMEOUT_MS = 60000;
    private static final int PORT_ROTATE_MAX = 3;

    public interface ReadyListener {
        /** 内核就绪（每次 resume 与看护重启后都会回调）——壳按 WebView 当前地址决定是否 loadUrl。 */
        void onReady(int port);
    }

    private static KernelHost instance;

    public static synchronized KernelHost getInstance(Context context) {
        if (instance == null) {
            instance = new KernelHost(context.getApplicationContext());
        }
        return instance;
    }

    private final Context appContext;
    private final File bnRoot;
    private final File dataDir;
    private final File discoveryFile;
    private final File portFile;

    private volatile Process process;
    private volatile boolean stopping;
    private volatile int readyPort;
    private volatile ReadyListener listener;
    private Thread watchdog;

    private KernelHost(Context appContext) {
        this.appContext = appContext;
        this.bnRoot = new File(appContext.getFilesDir(), "bnroot");
        this.dataDir = new File(appContext.getFilesDir(), "blocknotes");
        this.discoveryFile = new File(dataDir, ".blocknotes-kernel.json");
        this.portFile = new File(appContext.getFilesDir(), PORT_NAME);
        // 内核数据目录提前建好（首启 serve 建库就在这里）
        // no-op：serve 自己会建，这里保证 deleteDiscovery 不因目录缺失报错
    }

    /** resume 入口：确保内核在跑并就绪；就绪即回调（壳按 WebView 当前地址决定是否重载）。 */
    public void onResume(ReadyListener readyListener) {
        this.listener = readyListener;
        this.stopping = false;
        Thread thread = new Thread(() -> {
            ensureStarted();
            int port = awaitReadyRotating();
            if (port > 0) {
                notifyReady(port);
            }
        }, "bn-resume");
        thread.setDaemon(true);
        thread.start();
    }

    /** 优雅停机：POST /api/shutdown（在途请求跑完）→ 兜底 destroy。 */
    public void shutdown() {
        stopping = true;
        Process current = process;
        process = null;
        if (watchdog != null) {
            watchdog.interrupt();
            watchdog = null;
        }
        if (current != null) {
            int port = readyPort;
            if (port > 0) {
                // postShutdown 是网络请求：onDestroy 在主线程调用本方法，直跑必撞
                // NetworkOnMainThreadException（冒烟实锤，优雅停机从未真正送达）——
                // 放后台线程，限时 500ms 等在途请求收尾，超时由 destroy 兜底。
                Thread poster = new Thread(() -> postShutdown(port), "bn-shutdown");
                poster.setDaemon(true);
                poster.start();
                try {
                    poster.join(500);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }
            current.destroy();
        }
        readyPort = 0;
    }

    // ---------- 内部 ----------

    private synchronized void ensureStarted() {
        if (process != null && isAlive(process)) {
            return;
        }
        unpackAssets();
        spawnKernel();
        startWatchdog();
    }

    private void spawnKernel() {
        File bin = new File(appContext.getApplicationInfo().nativeLibraryDir, BIN);
        // 旧发现文件清掉：残留会让就绪探测读到上一世的端口（M2 起端口固定，此文件
        // 每次由内核覆盖写，仍删防上一世未清的 pid 误导排障）
        deleteFile(discoveryFile);
        readyPort = 0;
        int port = resolvePort();
        try {
            ProcessBuilder builder = new ProcessBuilder(
                bin.getAbsolutePath(), "serve",
                "--host", "127.0.0.1", "--port", String.valueOf(port),
                "--data", dataDir.getAbsolutePath());
            builder.environment().put("BLOCKNOTES_ROOT", bnRoot.getAbsolutePath());
            process = builder.start();
        } catch (Exception error) {
            Log.e(TAG, "内核拉起失败", error);
            process = null;
            return;
        }
        Log.i(TAG, "内核已拉起（port=" + port + "）");
        pump(process.getErrorStream(), "stderr");
        pump(process.getInputStream(), "stdout");
    }

    private void startWatchdog() {
        if (watchdog != null) {
            return;
        }
        Thread thread = new Thread(() -> {
            while (!stopping) {
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException interrupted) {
                    return;
                }
                Process current = process;
                if (stopping || current == null || isAlive(current)) {
                    continue;
                }
                int code = exitCode(current);
                Log.w(TAG, "内核退出（code=" + code + "），1s 后重启");
                process = null;
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException interrupted) {
                    return;
                }
                if (stopping) {
                    return;
                }
                synchronized (this) {
                    if (stopping || process != null) {
                        continue;
                    }
                    spawnKernel();
                }
                int port = awaitReadyRotating();
                if (port > 0 && !stopping) {
                    notifyReady(port);
                }
            }
        }, "bn-watchdog");
        thread.setDaemon(true);
        watchdog = thread;
        thread.start();
    }

    /** 等就绪；绑定失败（就绪前进程退出，最常见是端口被占）→ 换随机端口重试，至多 3 次。 */
    private int awaitReadyRotating() {
        for (int attempt = 0; attempt < PORT_ROTATE_MAX && !stopping; attempt++) {
            int port = awaitReady();
            if (port >= 0) {
                return port; // >0 就绪；0 超时（非绑定失败，外层按超时处理）
            }
            Log.w(TAG, "内核就绪前退出（疑似端口被占），换端口重试 " + (attempt + 1) + "/" + PORT_ROTATE_MAX);
            rotatePort();
            synchronized (this) {
                if (stopping || process != null) {
                    return 0;
                }
                spawnKernel();
            }
        }
        return 0;
    }

    // ---------- 端口按安装期固定（M2） ----------

    /** bnport.txt 读出持久化端口；无效（首启/损坏）则随机选一个并落盘。 */
    private synchronized int resolvePort() {
        String raw = new String(readFile(portFile), StandardCharsets.UTF_8).trim();
        try {
            int port = Integer.parseInt(raw);
            if (port >= 1024 && port <= 65535) {
                return port;
            }
        } catch (NumberFormatException ignored) {
            // 首启或文件损坏：落到下面的随机分配
        }
        int port = allocateFreePort();
        writePort(port);
        return port;
    }

    /** 换新随机端口并落盘（绑定失败重试用）。 */
    private synchronized void rotatePort() {
        writePort(allocateFreePort());
    }

    private int allocateFreePort() {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        } catch (Exception error) {
            Log.e(TAG, "随机端口分配失败", error);
            return 39871; // 极罕见；内核绑定失败会再轮换
        }
    }

    private void writePort(int port) {
        try (OutputStream output = new FileOutputStream(portFile)) {
            output.write(String.valueOf(port).getBytes(StandardCharsets.UTF_8));
        } catch (Exception error) {
            Log.e(TAG, "端口文件写入失败", error);
        }
    }

    /** 轮询发现文件 → health 200 才返回端口；进程就绪前退出返回 -1（绑定失败）；超时返回 0。 */
    private int awaitReady() {
        long deadline = SystemClock.elapsedRealtime() + READY_TIMEOUT_MS;
        while (!stopping && SystemClock.elapsedRealtime() < deadline) {
            Process current = process;
            if (current != null && !isAlive(current)) {
                return -1; // bind 失败等早退：交 awaitReadyRotating 换端口
            }
            int port = readPort();
            if (port > 0 && healthOk(port)) {
                readyPort = port;
                return port;
            }
            try {
                Thread.sleep(200);
            } catch (InterruptedException interrupted) {
                return 0;
            }
        }
        return 0;
    }

    private void notifyReady(int port) {
        ReadyListener readyListener = listener;
        if (readyListener != null) {
            readyListener.onReady(port);
        }
    }

    private int readPort() {
        try {
            String raw = new String(readFile(discoveryFile), StandardCharsets.UTF_8);
            return new JSONObject(raw).optInt("port", 0);
        } catch (Exception error) {
            return 0;
        }
    }

    private boolean healthOk(int port) {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/api/health").openConnection();
            connection.setConnectTimeout(1000);
            connection.setReadTimeout(1000);
            int status = connection.getResponseCode();
            connection.disconnect();
            return status == 200;
        } catch (Exception error) {
            return false;
        }
    }

    private void postShutdown(int port) {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/api/shutdown").openConnection();
            connection.setRequestMethod("POST");
            connection.setRequestProperty("X-Blocknotes-Shutdown", "1");
            connection.setConnectTimeout(2000);
            connection.setReadTimeout(2000);
            connection.getResponseCode();
            connection.disconnect();
            Log.i(TAG, "优雅停机请求已送达");
        } catch (Exception error) {
            Log.w(TAG, "优雅停机请求失败（destroy 兜底）：" + error);
        }
    }

    // ---------- 资产展开 ----------

    private void unpackAssets() {
        String stamp;
        try (InputStream input = appContext.getAssets().open(STAMP_ASSET)) {
            stamp = new String(readAll(input), StandardCharsets.UTF_8).trim();
        } catch (Exception error) {
            Log.e(TAG, "资产缺 bnroot-stamp（先跑 assemble）", error);
            return;
        }
        String installed = "";
        File stampFile = new File(bnRoot, STAMP_NAME);
        if (stampFile.isFile()) {
            installed = new String(readFile(stampFile), StandardCharsets.UTF_8).trim();
        }
        if (stamp.equals(installed)) {
            return;
        }
        Log.i(TAG, "bnroot 资产更新（" + installed + " → " + stamp + "），重铺");
        deleteRecursive(bnRoot);
        try {
            copyAssetDir(ROOT_ASSET, bnRoot);
        } catch (Exception error) {
            Log.e(TAG, "bnroot 解包失败", error);
        }
    }

    private void copyAssetDir(String assetPath, File targetDir) throws Exception {
        String[] names = appContext.getAssets().list(assetPath);
        targetDir.mkdirs();
        if (names == null || names.length == 0) {
            copyAssetFile(assetPath, targetDir);
            return;
        }
        for (String name : names) {
            String child = assetPath + "/" + name;
            if (appContext.getAssets().list(child).length > 0) {
                copyAssetDir(child, new File(targetDir, name));
            } else {
                copyAssetFile(child, new File(targetDir, name));
            }
        }
    }

    private void copyAssetFile(String assetPath, File target) throws Exception {
        try (InputStream input = appContext.getAssets().open(assetPath);
             OutputStream output = new FileOutputStream(target)) {
            byte[] buffer = new byte[65536];
            int read;
            while ((read = input.read(buffer)) > 0) {
                output.write(buffer, 0, read);
            }
        }
    }

    // ---------- 小工具 ----------

    private static boolean isAlive(Process process) {
        try {
            process.exitValue();
            return false;
        } catch (IllegalThreadStateException stillRunning) {
            return true;
        }
    }

    private static int exitCode(Process process) {
        try {
            return process.exitValue();
        } catch (IllegalThreadStateException stillRunning) {
            return Integer.MIN_VALUE;
        }
    }

    private void pump(InputStream stream, String label) {
        Thread thread = new Thread(() -> {
            try (java.io.BufferedReader reader = new java.io.BufferedReader(new java.io.InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    Log.i(TAG + "/" + label, line);
                }
            } catch (Exception ignored) {
                // 进程退出时流关闭，正常
            }
        }, "bn-pump-" + label);
        thread.setDaemon(true);
        thread.start();
    }

    private static void deleteRecursive(File dir) {
        File[] children = dir.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory()) {
                    deleteRecursive(child);
                } else {
                    deleteFile(child);
                }
            }
        }
        deleteFile(dir);
    }

    private static void deleteFile(File file) {
        if (file.exists() && !file.delete()) {
            Log.w(TAG, "删除失败：" + file);
        }
    }

    private static byte[] readFile(File file) {
        try (InputStream input = new java.io.FileInputStream(file)) {
            return readAll(input);
        } catch (Exception error) {
            return new byte[0];
        }
    }

    private static byte[] readAll(InputStream input) throws Exception {
        java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
        byte[] buffer = new byte[65536];
        int read;
        while ((read = input.read(buffer)) > 0) {
            output.write(buffer, 0, read);
        }
        return output.toByteArray();
    }
}
