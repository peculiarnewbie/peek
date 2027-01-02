package dev.peek.hosted;

import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;

import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

/** Quiet checks run away from startup and never interrupt an active desktop. */
final class Updates {
    private final MainActivity app;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Release pending;
    private boolean busy;

    Updates(MainActivity app) { this.app = app; }

    void check(boolean manual) {
        if (busy || pending != null || io.isShutdown()) return;
        var prefs = app.getSharedPreferences("updates", 0);
        long elapsed = System.currentTimeMillis() - prefs.getLong("checked", 0);
        if (!manual && elapsed >= 0 && elapsed < 6 * 60 * 60 * 1000) return;
        busy = true;
        if (manual) app.toast("Checking for Peek updates…");
        io.execute(() -> {
            try {
                var release = Release.check();
                var self = app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
                app.runOnUiThread(() -> {
                    busy = false;
                    if (app.isDestroyed() || app.isFinishing() || !manual && !app.homeVisible()) return;
                    prefs.edit().putLong("checked", System.currentTimeMillis()).apply();
                    if (release.version <= self.getLongVersionCode()) {
                        if (manual) app.toast("Peek " + self.versionName + " is up to date.");
                        return;
                    }
                    new AlertDialog.Builder(app).setTitle("Update Peek to " + release.name + "?")
                        .setMessage("Installing the signed update restarts Peek. Your paired machines stay on this phone.")
                        .setNegativeButton("Later", null).setPositiveButton("Update", (d, w) -> {
                            pending = release;
                            if (app.getPackageManager().canRequestPackageInstalls()) resume();
                            else try {
                                app.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.parse("package:" + app.getPackageName())));
                            } catch (RuntimeException unavailable) {
                                pending = null;
                                app.toast("Download the APK at peek.peculiarnewbie.com/android/ to update.");
                            }
                        }).show();
                });
            } catch (Exception failure) {
                app.runOnUiThread(() -> {
                    busy = false;
                    if (manual && !app.isDestroyed()) app.toast("Could not verify a release. Try again later.");
                });
            }
        });
    }

    void resume() {
        if (pending == null) return;
        var release = pending;
        pending = null;
        if (!app.getPackageManager().canRequestPackageInstalls()) {
            app.toast("Install permission was declined. You can also update from the download page.");
            return;
        }
        busy = true;
        app.toast("Downloading and verifying the update…");
        io.execute(() -> {
            try { InstallResult.install(app.getApplicationContext(), release); }
            catch (Exception failure) { app.runOnUiThread(() -> app.toast("Could not verify or install the update.")); }
            finally { app.runOnUiThread(() -> busy = false); }
        });
    }

    void close() { io.shutdownNow(); }
}
