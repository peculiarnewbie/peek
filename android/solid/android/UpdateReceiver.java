package dev.peek.app;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;
import java.util.concurrent.TimeUnit;

/** The old app hears the installer's questions. The new one opens Peek again after it was replaced. */
public final class UpdateReceiver extends BroadcastReceiver {
    static final String RESULT = "dev.peek.app.INSTALL_RESULT";
    private static final String CHANNEL = "updates";
    private static final int NOTIFICATION = 1;

    @Override public void onReceive(Context context, Intent intent) {
        if (RESULT.equals(intent.getAction())) {
            Updates.installResult(context,
                    intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE),
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class),
                    intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
        } else if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
            replaced(context);
        }
    }

    static boolean canNotify(Context context) {
        return context.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    /** HyperOS does not start an updated app unless it was allowed to autostart, so no notice would come. */
    static boolean canOfferNotice(Context context) {
        return !canNotify(context) && !"Xiaomi".equalsIgnoreCase(Build.MANUFACTURER);
    }

    static void opened(Context context) {
        context.getSystemService(NotificationManager.class).cancel(NOTIFICATION);
    }

    private static void replaced(Context context) {
        PackageManager manager = context.getPackageManager();
        String app = context.getPackageName();
        try {
            // Peek must not open by itself when adb or a store updated it.
            long age = System.currentTimeMillis()
                    - manager.getPackageInfo(app, PackageManager.PackageInfoFlags.of(0)).lastUpdateTime;
            if (!app.equals(manager.getInstallSourceInfo(app).getInitiatingPackageName())
                    || age < 0 || age > TimeUnit.MINUTES.toMillis(2)) return;
        } catch (PackageManager.NameNotFoundException gone) {
            return;
        }
        Intent launch = manager.getLaunchIntentForPackage(app);
        if (launch == null) return;
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        // Android can ignore a start from the background without saying so. Leave a way back until Peek opens.
        if (canNotify(context)) {
            NotificationManager notifications = context.getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(
                    new NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_LOW));
            notifications.notify(NOTIFICATION, new Notification.Builder(context, CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("Peek is updated")
                    .setContentText("Tap to open it")
                    .setContentIntent(PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE))
                    .setAutoCancel(true)
                    .setTimeoutAfter(TimeUnit.MINUTES.toMillis(15))
                    .build());
        }
        if (!context.getSystemService(PowerManager.class).isInteractive()
                || context.getSystemService(KeyguardManager.class).isKeyguardLocked()) return;
        try {
            context.startActivity(launch);
            Log.i(Updates.TAG, "Reopening after the update");
        } catch (SecurityException blocked) {
            Log.i(Updates.TAG, "Android kept Peek closed after the update");
        }
    }
}
