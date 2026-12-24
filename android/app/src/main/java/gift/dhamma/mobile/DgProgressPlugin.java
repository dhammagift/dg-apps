package gift.dhamma.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Download progress in the status bar — the one thing the reader loses by backgrounding the app,
 * and the reason docs/OFFLINE_PWA_PLAN.md lists notifications among the five native items.
 *
 * The page already knows everything: dg-node's offline layer emits `dg:dl-progress` with
 * loaded/total/phase every ~200ms while the 509MB library crosses the connection
 * (public/offline/db-worker.js). Native cannot see that or WebView's console, so native-bridge.js
 * forwards each event here and this plugin mirrors it into an ONGOING notification with a real
 * progress bar. Nothing here downloads anything: the transfer still runs in the page's own worker
 * (workmanager cannot write OPFS — see the plan), so this is informational: with the app in the
 * background the reader at least sees that it is still moving, and Android is far less likely to
 * treat the process as idle.
 *
 * Android 13+ needs POST_NOTIFICATIONS at runtime; a denial is not an error (the app works, the
 * notification is simply absent), so every method resolves instead of rejecting.
 */
@CapacitorPlugin(
        name = "DgProgress",
        permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public class DgProgressPlugin extends Plugin {

    private static final String CHANNEL_ID = "dg_download_v2";
    static final int NOTIFICATION_ID = 4711;
    // Asked once per process: one prompt, not one per progress event.
    private boolean notificationsAsked = false;

    @PluginMethod
    public void update(PluginCall call) {
        // Post FIRST, ask second. The old order returned as soon as the permission was missing, so
        // the very progress event that triggered the dialog was swallowed and nothing appeared
        // until the next one — and if the reader granted the permission and then backgrounded the
        // app (exactly what someone does while a 509MB download runs), not a single notification
        // had been posted yet: "попросила доступ к нотификациям, но прогресс в трее не показывает"
        // (owner). Posting is harmless without the permission — the platform drops it — so this
        // tries on every event, which also recovers the moment the reader allows it.
        post(call);
        if (Build.VERSION.SDK_INT >= 33
                && !notificationsAsked
                && getPermissionState("notifications") != PermissionState.GRANTED) {
            // One prompt, on the first progress event (i.e. right after the reader agreed to the
            // download). Permission prompts that appear before anything is happening are the ones
            // people refuse.
            notificationsAsked = true;
            requestPermissionForAlias("notifications", call, "afterPermission");
        }
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        // Answered when the download is already over: posting now would start the service again, "Downloading" with nobody to end it.
        if (DgDownloadService.foreground) post(call); else call.resolve();
    }

    private void post(PluginCall call) {
        Context context = getContext();
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            call.resolve();
            return;
        }
        ensureChannel(manager);

        int percent = call.getInt("percent", -1);
        String text = call.getString("text", "");
        String title = call.getString("title", "Dhamma.gift");

        Notification built = buildNotification(context, title, text, percent);
        try {
            DgDownloadService.pagePosted = System.currentTimeMillis();
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, built);
            // Claim the foreground slot with the same notification, so the WebView process is not
            // treated as idle while 509MB are still crossing the connection. The first progress event
            // is that signal; once the service holds the slot, an update is only the notify() above
            // (starting the service on every event was needless work for the system).
            if (!DgDownloadService.foreground) {
                Intent service = new Intent(context, DgDownloadService.class);
                service.putExtra(DgDownloadService.EXTRA_NOTIFICATION, built);
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(service);
                else context.startService(service);
            }
            JSObject result = new JSObject();
            result.put("shown", true);
            call.resolve(result);
        } catch (Exception e) {
            // Permission revoked between the check and the post, or background-start restrictions:
            // the in-page card still shows progress, so this is not a failure.
            call.resolve();
        }
    }


    /** The ongoing progress notification (also used by DgDownloadService for the native download). */
    static Notification buildNotification(Context context, String title, String text, int percent) {
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) ensureChannel(manager);
        Intent open = new Intent(context, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pending = PendingIntent.getActivity(context, 0, open, flags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_tile)   // the white mark: a coloured launcher icon turns into a flat blob in the status bar
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(pending)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                // DEFAULT, not LOW: a LOW-importance channel lands in the shade's collapsed
                // "Silent notifications" section, which is where the owner looked and did not find
                // it. setSilent keeps it from making a sound on every update, which was the actual
                // reason for LOW.
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setSilent(true);
        if (Build.VERSION.SDK_INT >= 31) {
            // Without this Android may defer a foreground-service notification for ~10 seconds,
            // which reads as "the app shows no progress" on a download that is already running.
            builder.setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE);
        }

        if (percent >= 0) {
            builder.setProgress(100, Math.min(100, percent), false);
            builder.setSubText(percent + "%");
        } else {
            // No fraction yet (before Content-Length is known, or while the file is being opened):
            // an indeterminate bar, the same thing the page's own card shows.
            builder.setProgress(0, 0, true);
        }

        return builder.build();
    }

    /** Finished and installed: the progress notification gives way to a last, dismissible one that says it is ready. */
    @PluginMethod
    public void finish(PluginCall call) {
        Context context = getContext();
        try {
            if (!DgDownloadService.running) {   // a voice may be on its way behind the library, in the same service
                NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID);
                context.stopService(new Intent(context, DgDownloadService.class));
            }
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) ensureChannel(manager);
            Intent open = new Intent(context, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pending = PendingIntent.getActivity(context, 0, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0));
            Notification done = new NotificationCompat.Builder(context, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_tile)
                    .setContentTitle(call.getString("title", "Dhamma.gift"))
                    .setContentText(call.getString("text", ""))
                    .setContentIntent(pending)
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .build();
            NotificationManagerCompat.from(context).notify(DgDownloadService.DONE_NOTIFICATION_ID, done);
        } catch (Exception e) { /* no notification permission: nothing to say */ }
        call.resolve();
    }

    /** The download stopped being interesting: finished, cancelled, or failed. */
    @PluginMethod
    public void clear(PluginCall call) {
        try {
            NotificationManagerCompat.from(getContext()).cancel(NOTIFICATION_ID);
            NotificationManagerCompat.from(getContext()).cancel(DgDownloadService.DONE_NOTIFICATION_ID);
        } catch (Exception e) {
            // Nothing to cancel is not a problem.
        }
        // Not while the native download runs: it ends its own service, and stopping it from here cancels the transfer. The page asks
        // for this by itself (native-bridge.js, no progress of its own for 3 minutes) after a reload in the middle of a download.
        if (!DgDownloadService.running) try {
            getContext().stopService(new Intent(getContext(), DgDownloadService.class));
        } catch (Exception e) {
            // Already stopped.
        }
        call.resolve();
    }

    static void ensureChannel(NotificationManager manager) {
        if (Build.VERSION.SDK_INT < 26) return;
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Offline library download",
                // DEFAULT so the notification sits in the normal shade section (LOW put it under
                // "Silent notifications", where it was not found); the updates themselves stay
                // silent via setSilent/setOnlyAlertOnce, which is what LOW was really for.
                NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("Progress of the offline library download");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    /** Kept for the permission dialog's own bookkeeping (unused variables otherwise). */
    @SuppressWarnings("unused")
    private boolean hasNotificationPermission() {
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }
}
