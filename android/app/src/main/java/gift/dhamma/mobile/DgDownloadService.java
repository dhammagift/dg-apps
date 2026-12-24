package gift.dhamma.mobile;

import android.app.Notification;
import android.app.Service;
import android.net.wifi.WifiManager;
import android.os.PowerManager;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationManagerCompat;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Keeps the process alive while the offline library is downloading, so the transfer the page
 * started actually finishes when the reader switches away or turns the screen off.
 *
 * Why a service and not just a notification: backgrounding the app is when Android starts treating
 * the WebView process as idle, and a 509MB download is minutes of work — the owner's report was
 * "свернута в нитку, там вообще нет процентов". A foreground service with an ongoing notification
 * is the platform's own answer to "this is still doing something the user asked for", and it is
 * exactly what the plan called for (docs/OFFLINE_PWA_PLAN.md: «уведомление о прогрессе» among the
 * five native items).
 *
 * The service owns no download logic and no timers: the page keeps transferring in its own worker
 * (WorkManager/DownloadManager cannot write to OPFS — see the plan), DgProgressPlugin pushes each
 * progress event in as an updated notification, and this class only holds the foreground slot.
 * Every failure to claim that slot is ignored on purpose: the download then simply runs with the
 * app in the background for as long as Android allows, which is what the app did before.
 */
public class DgDownloadService extends Service {

    static final String EXTRA_NOTIFICATION = "notification";
    static final int NOTIFICATION_ID = DgProgressPlugin.NOTIFICATION_ID;
    static final int DONE_NOTIFICATION_ID = NOTIFICATION_ID + 1;
    static final int VOICE_NOTIFICATION_ID = NOTIFICATION_ID + 2;

    // The native download (owner: "загрузка в бекграунде замораживается ... это не настоящий foreground"). A WebView's
    // JavaScript and workers are frozen once the app is not visible, so the transfer itself runs HERE, on a service
    // thread, into the app's files directory; the page only imports the finished archive (db-worker.js, from the local
    // file URL) and shows progress from the events. Resumes by Range after any break, checks the sha256 the manifest
    // publishes. Statics, not a binder: the plugin and the service share one process and the page may come and go.
    static final String ACTION_DOWNLOAD = "gift.dhamma.mobile.DOWNLOAD";
    static final String EXTRA_BASE = "base";
    static final String EXTRA_FRESH = "fresh";
    static final String EXTRA_FILES = "files";
    static final String EXTRA_ID = "id";       // a voice's id; the library has none
    static final String EXTRA_TEXT = "text";   // a voice's words for the notification, in the page's language
    static final String EXTRA_DONE = "done";
    static final String LIBRARY_DIR = "dg-library";
    static final String VOICES_DIR = "dg-voices";
    static final String MANIFEST = "db-manifest.json";

    interface Listener {
        void onProgress(String id, long loaded, long total);
        void onFinished(String id, String error);   // null = the files are in place
    }
    static final CopyOnWriteArrayList<Listener> listeners = new CopyOnWriteArrayList<>();
    // One queue for the library and the offline voices (dg-node read/js/voice-offline.js): one after another, so that all that was
    // asked for arrives while the page sleeps. Its first job is the one under way; guarded by itself.
    static final class Job {
        final String id, base, files, text, done;   // id: "" = the library
        final boolean fresh;
        volatile boolean cancelled;                 // by the reader: what is here goes too
        volatile boolean stopped;                   // by the system: the rest is fetched another time
        volatile boolean transferred;               // bytes really crossed the network (not files already in place)
        Job(String id, String base, boolean fresh, String files, String text, String done) {
            this.id = id == null ? "" : id; this.base = base; this.fresh = fresh; this.files = files == null ? "" : files;
            this.text = text; this.done = done;
        }
        void check() throws Exception {
            if (cancelled) throw new Exception("cancelled");
            if (stopped) throw new Exception("stopped by the system");
        }
    }
    static final java.util.ArrayList<Job> queue = new java.util.ArrayList<>();
    static volatile boolean running = false;       // the queue is not empty
    static volatile long pagePosted = 0;           // when DgProgressPlugin last wrote the notification (the page unpacks a library)
    static volatile boolean foreground = false;    // the service holds the foreground slot (DgProgressPlugin then only notifies)
    private int lastStart = 0;

    /** The library's pack list on its way or in the queue ("" = the single archive); null = the library is not in it. */
    static String libraryFiles() {
        synchronized (queue) { for (Job j : queue) if (j.id.isEmpty() && !j.cancelled) return j.files; }
        return null;
    }

    /** Takes a job off the queue, and says so at once: asked for again while the one under way is still ending, it is a new job. */
    static void cancel(String id) {
        boolean any = false;
        synchronized (queue) {
            for (int i = queue.size() - 1; i >= 0; i--) {
                Job j = queue.get(i);
                if (!j.id.equals(id) || j.cancelled) continue;
                any = j.cancelled = true;
                if (i > 0) queue.remove(i);
            }
        }
        if (any) for (Listener l : listeners) l.onFinished(id, "cancelled");
    }

    /** Where a job's files land: the library's directory, or the voices' (nothing in it is ever taken for a library). */
    static File dirOf(android.content.Context context, String id) {
        if (id.isEmpty()) return libraryDir(context);
        File dir = new File(context.getFilesDir(), VOICES_DIR);
        if (!dir.isDirectory()) dir.mkdirs();
        return dir;
    }

    static File libraryDir(android.content.Context context) {
        File dir = new File(context.getFilesDir(), LIBRARY_DIR);
        if (!dir.isDirectory()) dir.mkdirs();
        return dir;
    }

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_DOWNLOAD.equals(intent.getAction())) {
            startDownload(new Job(intent.getStringExtra(EXTRA_ID), intent.getStringExtra(EXTRA_BASE), intent.getBooleanExtra(EXTRA_FRESH, false),
                    intent.getStringExtra(EXTRA_FILES), intent.getStringExtra(EXTRA_TEXT), intent.getStringExtra(EXTRA_DONE)), startId);
            return START_NOT_STICKY;
        }
        synchronized (queue) { lastStart = startId; }
        Notification notification = null;
        if (intent != null && Build.VERSION.SDK_INT >= 33) {
            notification = intent.getParcelableExtra(EXTRA_NOTIFICATION, Notification.class);
        } else if (intent != null) {
            //noinspection deprecation — the typed overload only exists from API 33.
            notification = intent.getParcelableExtra(EXTRA_NOTIFICATION);
        }
        if (notification == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            // The foreground slot alone keeps the PROCESS alive, not the CPU: with the screen off the
            // device suspends and the transfer stops mid-file (owner: "качает и со свёрнутым, но как
            // только выключается экран — останавливается"). A partial wake lock is the platform's
            // answer for exactly this: screen may go off, the CPU and the network read loop stay up.
            acquireLocks();
            foreground = true;
        } catch (Exception e) {
            // Foreground services are refused in a few states (permission revoked, background
            // start restrictions after the app was killed). Not fatal: the download continues.
            stopSelf();
        }
        return START_NOT_STICKY;
    }


    private static String words(Job job) { return job.text == null ? "Downloading the offline library" : job.text; }

    private void startDownload(final Job job, int startId) {
        String refused = null;
        // In one piece with the end of the queue below: a job that comes as the last one ends must find the service up.
        synchronized (queue) {
            lastStart = startId;
            try {
                Notification first = DgProgressPlugin.buildNotification(this, "Dhamma.gift", words(queue.isEmpty() ? job : queue.get(0)), -1);
                if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, first, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
                else startForeground(NOTIFICATION_ID, first);
                acquireLocks();
                foreground = true;
            } catch (Exception e) {
                refused = "could not start the foreground service: " + e.getMessage();
                if (queue.isEmpty()) stopSelf(lastStart);
            }
            if (refused == null) {
                for (Job j : queue) if (j.id.equals(job.id) && !j.cancelled) return;   // asked for again (a reload): joins
                queue.add(job);
                running = true;
                if (queue.size() == 1) new Thread(new Runnable() { @Override public void run() { work(); } }, "dg-library-download").start();
            }
        }
        if (refused != null) for (Listener l : listeners) l.onFinished(job.id, refused);
    }

    private void work() {
        for (boolean more = true; more; ) {
            Job job;
            synchronized (queue) { job = queue.get(0); }
            String error = null;
            try {
                if (job.files.isEmpty()) download(job);
                else downloadFiles(job, new org.json.JSONArray(job.files));
            }
            catch (Exception e) { error = String.valueOf(e.getMessage() != null ? e.getMessage() : e); }
            synchronized (queue) {
                queue.remove(job);
                more = running = !queue.isEmpty();
                if (!more) try {
                    foreground = false;
                    stopForeground(true);
                    NotificationManagerCompat.from(this).cancel(NOTIFICATION_ID);
                } catch (Exception e) { /* already gone */ } finally { stopSelf(lastStart); }
            }
            if (job.cancelled) continue;   // said when it was cancelled
            for (Listener l : listeners) l.onFinished(job.id, error);
            lastWord(job, error);
        }
    }

    // Always a last word: the reader may be anywhere but in the app (the page cannot say it - it is frozen).
    private void lastWord(Job job, String error) {
        if (error == null && !job.transferred) return;
        try {
            String text = error == null
                    ? (job.done == null ? "The library is downloaded. Open the app to finish." : job.done)
                    : (job.text == null ? "The download stopped (" : job.text + ": stopped (") + error + "). Open the app to continue.";
            Notification done = new androidx.core.app.NotificationCompat.Builder(this, "dg_download_v2")
                    .setSmallIcon(R.drawable.ic_tile)
                    .setContentTitle("Dhamma.gift")
                    .setContentText(text)
                    .setContentIntent(android.app.PendingIntent.getActivity(this, 0,
                            new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP),
                            android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE))
                    .setPriority(androidx.core.app.NotificationCompat.PRIORITY_DEFAULT)
                    .setAutoCancel(true).build();
            NotificationManagerCompat.from(this).notify(job.id.isEmpty() ? DONE_NOTIFICATION_ID : VOICE_NOTIFICATION_ID, done);
        } catch (Exception e) { /* no notification permission: the page still gets the result */ }
    }

    private void progress(Job job, long loaded, long total) {
        int percent = (int) Math.min(100, loaded * 100 / total);
        String text = words(job) + " \u2014 " + percent + "% (" + (loaded / 1048576) + " of " + (total / 1048576) + " MB)";
        // not over the page's own words: a library just downloaded is being unpacked while a voice comes
        if (System.currentTimeMillis() - pagePosted > 3000) try {
            NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, DgProgressPlugin.buildNotification(this, "Dhamma.gift", text, percent));
        } catch (Exception e) { /* no permission */ }
        for (Listener l : listeners) l.onProgress(job.id, loaded, total);
    }

    private static String readAll(InputStream in) throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192]; int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toString("UTF-8");
    }

    private void download(Job job) throws Exception {
        final String base = job.base;
        File dir = libraryDir(this);
        HttpURLConnection mc = (HttpURLConnection) new URL(base + "/" + MANIFEST).openConnection();
        mc.setConnectTimeout(20000); mc.setReadTimeout(30000); mc.setUseCaches(false);
        String manifestText = readAll(mc.getInputStream());
        JSONObject manifest = new JSONObject(manifestText);
        String file = manifest.getString("file_gz");
        long total = manifest.getLong("bytes_gz");
        String build = manifest.optString("build_id", "");
        String sha = manifest.optString("sha256", "");
        File archive = new File(dir, file);
        File part = new File(dir, file + ".part");
        File partBuild = new File(dir, file + ".part.build");
        File localManifest = new File(dir, MANIFEST);

        // Already here (the same build, complete): nothing to fetch.
        if (!job.fresh && archive.isFile() && archive.length() == total && localManifest.isFile()
                && manifestText.trim().equals(readAll(new FileInputStream(localManifest)).trim())) {
            return;
        }
        archive.delete();
        // A partial file from another build is not continued.
        if (part.exists()) {
            String prev = partBuild.isFile() ? readAll(new FileInputStream(partBuild)).trim() : "";
            if (!prev.equals(build)) part.delete();
        }
        try (OutputStream os = new FileOutputStream(partBuild)) { os.write(build.getBytes("UTF-8")); }

        int attempt = 0;
        long lastNotify = 0;
        while (part.length() < total) {
            if (job.cancelled) { part.delete(); partBuild.delete(); }
            job.check();
            long have = part.length();
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(base + "/" + file).openConnection();
                c.setConnectTimeout(20000); c.setReadTimeout(30000); c.setUseCaches(false);
                if (have > 0) c.setRequestProperty("Range", "bytes=" + have + "-");
                int code = c.getResponseCode();
                if (code == 200 && have > 0) { part.delete(); have = 0; }          // the server ignored Range: from the start
                else if (code != 200 && code != 206) throw new java.io.IOException("HTTP " + code);
                try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(part, have > 0)) {
                    byte[] buf = new byte[65536]; int n; long loaded = have;
                    while ((n = in.read(buf)) > 0) {
                        job.check();
                        out.write(buf, 0, n); loaded += n;
                        long now = System.currentTimeMillis();
                        if (now - lastNotify > 700) {
                            lastNotify = now;
                            progress(job, loaded, total);
                        }
                    }
                }
                attempt = 0;
            } catch (java.io.IOException e) {
                stopIfDiskFull(e);
                // A drop of the connection is not the end: wait and continue from where the file stops.
                if (++attempt > 40) throw e;
                pause(job, Math.min(30000, 2000L * attempt));
            } finally { if (c != null) c.disconnect(); }
        }
        // too long: dropped, or every later start finds the same file and stops here again
        if (part.length() != total) { part.delete(); partBuild.delete(); throw new Exception("the downloaded file has the wrong size"); }
        if (!sha.isEmpty()) {
            // The manifest's sha256 is the one of the UNPACKED database (bytes), not of the archive: hash what the archive unpacks to.
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (InputStream in = new java.util.zip.GZIPInputStream(new FileInputStream(part), 65536)) {
                byte[] buf = new byte[65536]; int n;
                while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            } catch (java.io.IOException e) { part.delete(); partBuild.delete(); throw new Exception("the downloaded file is damaged (cannot be unpacked)"); }
            StringBuilder hex = new StringBuilder(); for (byte b : md.digest()) hex.append(String.format("%02x", b));
            if (!hex.toString().equalsIgnoreCase(sha)) { part.delete(); partBuild.delete(); throw new Exception("the downloaded file is damaged (checksum)"); }
        }
        if (!part.renameTo(archive)) throw new Exception("could not store the downloaded file");
        partBuild.delete();
        try (OutputStream os = new FileOutputStream(localManifest)) { os.write(manifestText.getBytes("UTF-8")); }
        job.transferred = true;
        for (Listener l : listeners) l.onProgress(job.id, total, total);
    }

    // Packs: each file of the list to <library dir>/<its relative path>, one after another, with the same resume, retries,
    // progress (over the sum of the list) and checks as the single archive - sha256 of the .gz file itself here.
    // A voice's files likewise, into the voices' directory; each names its servers itself (`urls`, tried in order).
    private void downloadFiles(Job job, org.json.JSONArray list) throws Exception {
        File dir = dirOf(this, job.id);
        long total = 0;
        for (int i = 0; i < list.length(); i++) total += list.getJSONObject(i).optLong("bytes", 0);
        long done = 0, lastNotify = 0;
        for (int i = 0; i < list.length(); i++) {
            org.json.JSONObject f = list.getJSONObject(i);
            String rel = f.getString("path");
            if (rel.contains("..") || rel.startsWith("/")) throw new Exception("bad pack path " + rel);
            long size = f.optLong("bytes", 0);
            String sha = f.optString("sha256", "");
            File target = new File(dir, rel), part = new File(dir, rel + ".part");
            File parent = target.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            if (!(target.isFile() && size > 0 && target.length() == size)) {
                target.delete();
                if (size <= 0) part.delete();   // no size to tell a whole leftover from half of one: from the start
                org.json.JSONArray urls = f.optJSONArray("urls");
                java.util.Set<Integer> gone = new java.util.HashSet<>();
                int attempt = 0, server = 0;
                while (size <= 0 || part.length() < size) {
                    if (job.cancelled) part.delete();
                    job.check();
                    // nothing to check it with, and the rest may come from another server: from the start
                    if (urls != null && sha.isEmpty()) part.delete();
                    long have = part.length();
                    int at = urls == null ? 0 : server % urls.length();
                    HttpURLConnection c = null;
                    try {
                        c = (HttpURLConnection) new URL(urls == null ? job.base + "/" + rel : urls.getString(at)).openConnection();
                        c.setConnectTimeout(20000); c.setReadTimeout(30000); c.setUseCaches(false);
                        if (have > 0) c.setRequestProperty("Range", "bytes=" + have + "-");
                        int code = c.getResponseCode();
                        if (code == 200 && have > 0) { part.delete(); have = 0; }
                        // gone from the server (an old pack is removed a day after a new build): no use retrying for minutes
                        else if (code == 404 || code == 403 || code == 410) {
                            gone.add(at);
                            if (urls == null || gone.size() >= urls.length()) throw new Exception("HTTP " + code + " for " + rel);
                            throw new java.io.IOException("HTTP " + code);
                        }
                        else if (code != 200 && code != 206) throw new java.io.IOException("HTTP " + code);
                        try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(part, have > 0)) {
                            byte[] buf = new byte[65536]; int n; long loaded = have;
                            while ((n = in.read(buf)) > 0) {
                                job.check();
                                out.write(buf, 0, n); loaded += n; job.transferred = true;
                                long now = System.currentTimeMillis();
                                if (total > 0 && now - lastNotify > 700) {
                                    lastNotify = now;
                                    progress(job, done + loaded, total);
                                }
                            }
                        }
                        attempt = 0;
                        if (size <= 0) break;   // no size published: one whole response is the file
                    } catch (java.io.IOException e) {
                        stopIfDiskFull(e);
                        if (part.length() <= have || sha.isEmpty()) server++;   // the next one, unless this one was on the way
                        if (++attempt > 40) throw e;
                        if (gone.contains(at)) continue;       // there is another server: no need to wait
                        pause(job, Math.min(30000, 2000L * attempt));
                    } finally { if (c != null) c.disconnect(); }
                }
                // too long (a server answering a different file): dropped, so the next start fetches it afresh
                if (size > 0 && part.length() != size) { part.delete(); throw new Exception("the downloaded pack has the wrong size: " + rel); }
                if (!sha.isEmpty()) {
                    MessageDigest md = MessageDigest.getInstance("SHA-256");
                    try (InputStream in = new FileInputStream(part)) { byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) md.update(buf, 0, n); }
                    StringBuilder hex = new StringBuilder(); for (byte b : md.digest()) hex.append(String.format("%02x", b));
                    if (!hex.toString().equalsIgnoreCase(sha)) { part.delete(); throw new Exception("the downloaded pack is damaged (checksum): " + rel); }
                }
                if (!part.renameTo(target)) throw new Exception("could not store the downloaded pack " + rel);
            }
            done += size > 0 ? size : target.length();
        }
        for (Listener l : listeners) l.onProgress(job.id, total, total);
    }

    // Before the next try; a cancelled job does not keep the queue behind it waiting
    private static void pause(Job job, long ms) {
        for (long end = System.currentTimeMillis() + ms; System.currentTimeMillis() < end && !job.cancelled && !job.stopped; ) {
            try { Thread.sleep(200); } catch (InterruptedException e) { return; }
        }
    }

    // A full disk does not get better by waiting: retried like a dropped connection, the bar stood still for a quarter of an hour.
    private static void stopIfDiskFull(java.io.IOException e) throws Exception {
        if (String.valueOf(e.getMessage()).contains("ENOSPC")) throw new Exception("no space left on the device");
    }

    private void acquireLocks() {
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dg:offline-download");
                // No timeout on purpose: the lock lives exactly as long as this service, and the
                // service is stopped by DgProgressPlugin.clear() when the download ends (finished,
                // cancelled, failed). A timed lock would silently expire under a slow connection.
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        }
        if (wifiLock == null) {
            // Keeps the Wi-Fi radio out of power save while the screen is off; without it a large
            // transfer on some devices stalls until the next packet the radio wakes for.
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            if (wm != null) {
                try {
                    wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "dg:offline-download");
                    wifiLock.setReferenceCounted(false);
                    wifiLock.acquire();
                } catch (Exception e) {
                    wifiLock = null; // not fatal: the download just runs on the normal radio policy
                }
            }
        }
    }

    private void releaseLocks() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Exception e) { /* already gone */ }
        wakeLock = null;
        try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Exception e) { /* already gone */ }
        wifiLock = null;
    }

    @Override
    public void onDestroy() {
        stopAll();   // ended from outside
        foreground = false;
        releaseLocks();
        super.onDestroy();
    }

    // Android 15+: a dataSync foreground service has 6 hours a day. When they are used up the system calls this and the app
    // must stop the service at once, or it is killed with an error. Only a very slow network gets here.
    @Override
    public void onTimeout(int startId, int fgsType) {
        stopAll();
        foreground = false;
        stopForeground(true);
        stopSelf();
    }

    // The queue empties itself: every job says that it was stopped, and what it has got stays for the next time
    private static void stopAll() {
        synchronized (queue) { for (Job j : queue) j.stopped = true; }
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
