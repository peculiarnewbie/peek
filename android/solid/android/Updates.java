package dev.peek.app;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.ProtocolException;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BiConsumer;
import javax.net.ssl.SSLException;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * App updates, after Couch's. The page says when to check, download and install. What is downloaded,
 * and whether it is Peek, is decided here: the page never supplies an address, a size or a checksum.
 */
public final class Updates {
    static final String TAG = "PeekUpdate";
    public static final int NOTIFY_REQUEST = 73;
    private static volatile Updates current;

    private final Activity activity;
    private final BiConsumer<String, Object> emit;
    private final ExecutorService io = Executors.newSingleThreadExecutor(r -> new Thread(r, "PeekUpdates"));
    private volatile HttpURLConnection connection;
    private volatile boolean cancelled, closed;
    /** The installer was told that it need not ask, and has not asked. */
    private volatile boolean silent;
    // Only the io thread touches these.
    private Release release;
    private File ready;
    private long reported;

    /** `emit` may be called from any thread. */
    public Updates(Activity activity, BiConsumer<String, Object> emit) {
        this.activity = activity;
        this.emit = emit;
        current = this;
    }

    public void close() {
        closed = true;
        if (current == this) current = null;
        cancel();
        io.shutdown();
    }

    private interface Job { Object run() throws Exception; }

    /** Every request is answered once, by an `update` event with its id. */
    public void call(int id, String method) {
        if (closed) return;
        if (method.equals("cancel")) {
            cancel();
            answer(id, true, null);
            return;
        }
        Job job = switch (method) {
            case "info" -> this::info;
            case "check" -> this::check;
            case "download" -> this::download;
            case "install" -> this::install;
            case "allow" -> this::allow;
            case "notify" -> this::notifyAfter;
            default -> throw new IllegalArgumentException("Unknown update operation");
        };
        if (method.equals("download")) cancelled = false;
        io.execute(() -> {
            try {
                answer(id, job.run(), null);
            } catch (Exception failure) {
                Log.w(TAG, method + ": " + failure);
                answer(id, null, explain(failure));
            }
        });
    }

    private void answer(int id, Object result, String error) {
        event("update", "id", id, "result", result, "error", error);
    }

    private void event(String kind, Object... pairs) {
        if (closed) return;
        try {
            JSONObject data = new JSONObject();
            for (int i = 0; i < pairs.length; i += 2) if (pairs[i + 1] != null) data.put((String) pairs[i], pairs[i + 1]);
            emit.accept(kind, data);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static boolean offline(Exception failure) {
        return failure instanceof SocketTimeoutException || failure instanceof SocketException
                || failure instanceof UnknownHostException || failure instanceof SSLException
                || failure instanceof ProtocolException || failure instanceof EOFException
                || String.valueOf(failure.getMessage()).startsWith("unexpected end of stream");
    }

    private static String explain(Exception failure) {
        if (offline(failure)) return "Could not reach the update server. Check your connection and try again.";
        if (String.valueOf(failure.getMessage()).contains("ENOSPC")) return "There is not enough room for the update.";
        // Ours are written to be read. Anything else (JSON, a key factory) is not.
        return failure.getClass() == IOException.class && failure.getMessage() != null
                ? failure.getMessage() : "Could not verify the release. Try again later.";
    }

    private void step() throws IOException {
        if (cancelled || closed) throw new IOException("Cancelled.");
    }

    private void cancel() {
        cancelled = true;
        HttpURLConnection open = connection;
        // disconnect() can wait for a read. Keep that off the main thread.
        if (open != null) new Thread(open::disconnect, "PeekUpdateCancel").start();
    }

    private PackageInfo installed() throws PackageManager.NameNotFoundException {
        return activity.getPackageManager().getPackageInfo(activity.getPackageName(),
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES));
    }

    private Object info() throws Exception {
        PackageInfo self = installed();
        return new JSONObject().put("version", self.versionName).put("build", self.getLongVersionCode())
                .put("offerNotice", UpdateReceiver.canOfferNotice(activity));
    }

    /** `false` when this is the newest, or what there is to download. */
    private Object check() throws Exception {
        UpdateReceiver.opened(activity);
        ByteArrayOutputStream text = new ByteArrayOutputStream();
        try {
            fetch("app.json", text, 8192, false, 4000);
        } catch (IOException failure) {
            // The first request after the phone wakes can stall. Ask once more on a fresh connection.
            if (!offline(failure)) throw failure;
            Thread.sleep(350);
            text.reset();
            fetch("app.json", text, 8192, false, 15_000);
        }
        Release found = Release.verify(text.toString(StandardCharsets.UTF_8), BuildConfig.KEY, BuildConfig.CERTIFICATE);
        int build = (int) installed().getLongVersionCode();
        if (found.version <= build) {
            release = null;
            ready = null;
            clear(null);
            return false;
        }
        release = found;
        Release.Patch patch = found.patchFrom(build);
        File whole = target(found);
        boolean kept = false;
        try {
            verify(whole, found);
            ready = whole;
            kept = true;
        } catch (Exception missing) {
            ready = null;
        }
        return new JSONObject().put("version", found.name).put("build", found.version)
                .put("size", patch != null ? patch.size : found.size).put("ready", kept);
    }

    private File folder() throws IOException {
        File folder = new File(activity.getCacheDir(), "app-update");
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("There is no room for the update.");
        return folder;
    }

    private File target(Release of) throws IOException {
        return new File(folder(), of.version + "-" + of.sha256 + ".apk");
    }

    private void clear(File except) throws IOException {
        File[] files = folder().listFiles();
        if (files != null) for (File file : files) if (!file.equals(except)) file.delete();
    }

    private Object download() throws Exception {
        if (release == null) throw new IOException("Check for updates again.");
        File target = target(release);
        if (target.equals(ready) && ready.isFile()) return true;
        clear(null);
        File partial = new File(folder(), "partial.apk");
        try {
            if (!patched(partial)) {
                try (OutputStream out = new FileOutputStream(partial)) {
                    fetch(release.file(), out, release.size, true, 15_000);
                }
            }
            verify(partial, release);
            step();
            if (!partial.renameTo(target)) throw new IOException("Could not save the update.");
            ready = target;
            return true;
        } catch (Exception failure) {
            step(); // Disconnecting looks like a network failure. Say what it was.
            throw failure;
        } finally {
            clear(target);
        }
    }

    /** A patch that cannot be used costs a longer download, never the update. */
    private boolean patched(File output) throws Exception {
        PackageInfo self = installed();
        Release.Patch patch = release.patchFrom((int) self.getLongVersionCode());
        if (patch == null) return false;
        File base = new File(self.applicationInfo.sourceDir), file = new File(folder(), "partial.patch");
        boolean fetched = false;
        try {
            if (!patch.fromSha256.equals(Delta.sha256(base))) return false;
            try (OutputStream out = new FileOutputStream(file)) {
                fetch(release.file(patch), out, patch.size, true, 15_000);
            }
            fetched = true;
            Delta.verify(file, patch.size, patch.sha256);
            Delta.apply(base, file, output, release.sha256, release.size, this::step);
            Log.i(TAG, "Patched " + patch.from + " to " + release.version + " with " + patch.size + " bytes");
            return true;
        } catch (Exception failure) {
            step();
            if (!fetched && offline(failure)) throw failure; // The whole file is many times larger, over the same connection.
            Log.w(TAG, "Patch not used: " + failure);
            return false;
        }
    }

    private void fetch(String file, OutputStream output, long limit, boolean exact, int timeout) throws IOException {
        HttpURLConnection request = (HttpURLConnection) new URL(BuildConfig.FEED + file).openConnection();
        connection = request;
        try {
            if (exact) step();
            request.setInstanceFollowRedirects(false);
            request.setUseCaches(false);
            request.setConnectTimeout(timeout);
            request.setReadTimeout(exact ? 30_000 : timeout);
            request.setRequestProperty("Accept-Encoding", "identity");
            int status = request.getResponseCode();
            if (status == 404 && !exact) throw new IOException("No release has been published yet.");
            if (status != 200) throw new IOException("The update server answered with an error (" + status + ").");
            long length = request.getContentLengthLong();
            if (length > limit || exact && length != -1 && length != limit) throw new IOException("Unexpected download size.");
            long received = 0;
            reported = 0;
            if (exact) progress(0, limit);
            try (InputStream input = request.getInputStream()) {
                byte[] buffer = new byte[64 * 1024];
                for (int count; (count = input.read(buffer)) != -1; ) {
                    if (exact) step();
                    received += count;
                    if (received > limit) throw new IOException("Unexpected download size.");
                    output.write(buffer, 0, count);
                    if (exact) progress(received, limit);
                }
            }
        } finally {
            connection = null;
            request.disconnect();
        }
    }

    /** At most ten a second, and always the last. */
    private void progress(long received, long total) {
        long now = System.nanoTime();
        if (received != 0 && received != total && now - reported < 100_000_000) return;
        reported = now;
        event("updateProgress", "percent", (int) (100 * received / total));
    }

    /** The signed feed says which bytes. Android's own record says whose app they may replace. */
    private void verify(File file, Release expected) throws Exception {
        Delta.verify(file, expected.size, expected.sha256);
        PackageInfo apk = activity.getPackageManager().getPackageArchiveInfo(file.getPath(),
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES));
        PackageInfo self = installed();
        if (apk == null || !self.packageName.equals(apk.packageName) || apk.getLongVersionCode() != expected.version
                || !expected.name.equals(apk.versionName) || expected.version <= self.getLongVersionCode()
                || apk.signingInfo == null || self.signingInfo == null
                || !Arrays.equals(self.signingInfo.getApkContentsSigners(), apk.signingInfo.getApkContentsSigners())) {
            throw new IOException("The update is not signed as this app.");
        }
    }

    private Object allow() {
        if (activity.getPackageManager().canRequestPackageInstalls()) return true;
        try {
            activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName())));
        } catch (ActivityNotFoundException unavailable) {
            activity.startActivity(new Intent(Settings.ACTION_SECURITY_SETTINGS));
        }
        return false;
    }

    private Object notifyAfter() {
        activity.requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, NOTIFY_REQUEST);
        return true;
    }

    /** `false` while Android does not allow Peek to install apps. Otherwise the outcome arrives as an event. */
    private Object install() throws Exception {
        if (!activity.getPackageManager().canRequestPackageInstalls()) return false;
        if (release == null || ready == null) throw new IOException("Download the update again.");
        try {
            verify(ready, release);
        } catch (Exception damaged) {
            ready = null;
            throw damaged;
        }
        commit(!activity.getSharedPreferences("updates", Context.MODE_PRIVATE).getBoolean("ask", false));
        return true;
    }

    /**
     * Android lets an app update itself without a question. HyperOS answers such an install with "Permission
     * denied" instead of a question. So when it is refused before anyone was asked, ask, and do so from then on.
     */
    private void refused() {
        silent = false;
        activity.getSharedPreferences("updates", Context.MODE_PRIVATE).edit().putBoolean("ask", true).apply();
        io.execute(() -> {
            try {
                commit(false);
            } catch (Exception failure) {
                Log.w(TAG, "install: " + failure);
                event("updateInstall", "status", "stopped", "error", explain(failure));
            }
        });
    }

    private void commit(boolean quietly) throws Exception {
        PackageInstaller installer = activity.getPackageManager().getPackageInstaller();
        for (PackageInstaller.SessionInfo old : installer.getMySessions()) {
            try { installer.abandonSession(old.getSessionId()); }
            catch (RuntimeException finished) { /* It ended by itself. */ }
        }
        var params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(activity.getPackageName());
        params.setSize(ready.length());
        params.setInstallReason(PackageManager.INSTALL_REASON_USER);
        params.setRequireUserAction(quietly ? PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED
                : PackageInstaller.SessionParams.USER_ACTION_REQUIRED);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (InputStream input = new FileInputStream(ready);
                 OutputStream output = session.openWrite("base.apk", 0, ready.length())) {
                byte[] buffer = new byte[64 * 1024];
                for (int count; (count = input.read(buffer)) != -1; ) output.write(buffer, 0, count);
                session.fsync(output);
            }
            silent = quietly;
            Intent callback = new Intent(activity, UpdateReceiver.class).setAction(UpdateReceiver.RESULT);
            session.commit(PendingIntent.getBroadcast(activity, id, callback,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE).getIntentSender());
        } catch (Exception failure) {
            installer.abandonSession(id);
            throw failure;
        }
        Log.i(TAG, "Installing " + release.version + (quietly ? "" : ", with a question"));
    }

    /** From the installer, on the main thread. Success replaces this process, so it is never seen here. */
    static void installResult(Context context, int status, Intent confirm, String detail) {
        Log.i(TAG, "Installer " + status + (detail == null ? "" : ": " + detail));
        Updates page = current;
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION && confirm != null) {
            try {
                if (page != null) page.silent = false;
                if (page != null) page.activity.startActivity(confirm);
                else context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                if (page != null) page.event("updateInstall", "status", "asked");
                return;
            } catch (RuntimeException unavailable) {
                Log.w(TAG, "Could not open the installer", unavailable);
            }
        }
        if (page == null || page.closed || status == PackageInstaller.STATUS_SUCCESS) return;
        if (page.silent && status == PackageInstaller.STATUS_FAILURE_ABORTED) {
            page.refused();
            return;
        }
        String message = switch (status) {
            case PackageInstaller.STATUS_FAILURE_ABORTED -> null;
            case PackageInstaller.STATUS_FAILURE_STORAGE -> "There is not enough room to install the update.";
            case PackageInstaller.STATUS_FAILURE_BLOCKED -> "Android blocked this update.";
            case PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "This update does not run on this device.";
            case PackageInstaller.STATUS_FAILURE_CONFLICT -> "The update conflicts with the installed app.";
            default -> "Android could not install the update.";
        };
        page.event("updateInstall", "status", "stopped", "error", message);
    }

    /** The answer to notifyAfter(). Android does not ask twice, so send a refusal on to its settings. */
    public void onNotificationPermission() {
        boolean allowed = UpdateReceiver.canNotify(activity);
        if (!allowed && !activity.shouldShowRequestPermissionRationale(android.Manifest.permission.POST_NOTIFICATIONS)) {
            activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()));
        }
        event("updateNotice", "offer", !allowed);
    }
}
