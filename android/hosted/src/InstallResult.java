package dev.peek.hosted;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.util.Log;
import android.widget.Toast;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Arrays;

/** A signed feed alone cannot authorize a change of Android package or signer. */
public final class InstallResult extends BroadcastReceiver {
    private static void verify(Context app, File file, Release release) throws IOException {
        var manager = app.getPackageManager();
        var flags = PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES);
        var apk = manager.getPackageArchiveInfo(file.getPath(), flags);
        try {
            var self = manager.getPackageInfo(app.getPackageName(), flags);
            if (apk == null || !self.packageName.equals(apk.packageName)
                    || apk.getLongVersionCode() != release.version || release.version <= self.getLongVersionCode()
                    || apk.signingInfo == null || self.signingInfo == null
                    || !Arrays.equals(self.signingInfo.getApkContentsSigners(), apk.signingInfo.getApkContentsSigners()))
                throw new IOException("APK identity mismatch");
        } catch (PackageManager.NameNotFoundException e) {
            throw new IOException(e);
        }
    }

    static void install(Context app, Release release) throws Exception {
        byte[] bytes = release.download();
        File file = new File(app.getCacheDir(), "update.apk");
        try {
            Files.write(file.toPath(), bytes);
            verify(app, file, release);
        } finally {
            file.delete();
        }
        Log.i("PeekUpdate", "Verified APK " + release.version);
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        var params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(app.getPackageName());
        params.setSize(bytes.length);
        params.setInstallReason(PackageManager.INSTALL_REASON_USER);
        params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED);
        int id = installer.createSession(params);
        try (var session = installer.openSession(id)) {
            try (var output = session.openWrite("base.apk", 0, bytes.length)) {
                output.write(bytes);
                session.fsync(output);
            }
            Intent callback = new Intent(app, InstallResult.class);
            var result = PendingIntent.getBroadcast(app, id, callback,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
            session.commit(result.getIntentSender());
        } catch (Exception e) {
            installer.abandonSession(id);
            throw e;
        }
    }

    @Override public void onReceive(Context context, Intent intent) {
        int result = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        Log.i("PeekUpdate", "Installer result " + result);
        if (result == PackageInstaller.STATUS_SUCCESS) return;
        if (result == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
            if (confirm != null) {
                context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                return;
            }
        }
        Toast.makeText(context, "App update didn’t complete. You can retry by holding the app icon and choosing Check for updates.", Toast.LENGTH_LONG).show();
    }
}
