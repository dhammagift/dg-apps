package gift.dhamma.mobile;

import android.content.Context;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The offline library download, moved off the WebView (the Android twin of ios/.../DgDownloadPlugin.swift).
 *
 * A WebView's JavaScript and workers are frozen once the app is not on screen, so a transfer that runs in the page stops
 * in the background and goes on only when the reader comes back (owner, issue #62). The transfer here runs in
 * DgDownloadService, a real foreground service, into the app's files directory, and resumes after any break.
 *
 *   start({base, files})   -> {path}   packs instead (dg-node app.js prepareArchive): `files` is a JSON list of
 *                                      {path, bytes, sha256} relative to `base`; each lands at the same relative path in
 *                                      the library directory, which the page then imports them from.
 *   start({base}[, fresh]) -> {path}   the directory holding db-manifest.json and the archive (dg.db.gz), once both are in
 *                                      place; "progress" events {loaded, total} meanwhile. A second start joins the running
 *                                      transfer. `fresh` ignores an archive of the same build already on disk.
 *   voice({id, files, text, done}) -> {path}   an offline voice (dg-node read/js/voice-offline.js) through the same service and
 *                                      its queue: `files` = JSON [{path, bytes, sha256, urls}], into the voices' directory;
 *                                      "voice" events {id, loaded, total}. The page tells by this method that the app can do it.
 *   voiceClear({keep})    -> ends every voice whose files are not all in `keep` (JSON names) and deletes the other files
 *   existing()            -> {path} | {path: null}
 *   cancel()              -> stops it and drops the partial file
 *   clear()               -> deletes the archive (the manifest stays: it is only a few hundred bytes)
 *
 * The page then reads both files through Capacitor's file URL (dgPlatform.distBase), exactly as it reads them from the
 * site, and imports the archive into its own storage: nothing else in the offline layer changes.
 */
@CapacitorPlugin(name = "DgDownload")
public class DgDownloadPlugin extends Plugin {

    // What a job of the service (id: "" = the library, else a voice's) will answer when it ends
    private final Map<String, List<PluginCall>> waiting = new HashMap<>();

    private final DgDownloadService.Listener listener = new DgDownloadService.Listener() {
        @Override public void onProgress(String id, long loaded, long total) {
            JSObject data = new JSObject();
            data.put("loaded", loaded);
            data.put("total", total);
            if (!id.isEmpty()) data.put("id", id);
            // a voice's own event: the page draws every "progress" as the library's card
            notifyListeners(id.isEmpty() ? "progress" : "voice", data);
        }
        @Override public void onFinished(String id, String error) {
            List<PluginCall> calls;
            synchronized (waiting) { calls = waiting.remove(id); }
            if (calls != null) for (PluginCall call : calls) {
                if (error == null) {
                    JSObject r = new JSObject();
                    r.put("path", DgDownloadService.dirOf(getContext(), id).getAbsolutePath());
                    call.resolve(r);
                } else call.reject("download failed: " + error);
            }
        }
    };

    @Override
    public void load() { DgDownloadService.listeners.add(listener); }

    @Override
    protected void handleOnDestroy() { DgDownloadService.listeners.remove(listener); }

    @PluginMethod
    public void start(PluginCall call) {
        String base = call.getString("base");
        if (base == null || base.isEmpty()) { call.reject("no base"); return; }
        // A list of packs while another list is on its way would join it and get its files, not these (ultra's review): refused,
        // and the page downloads them itself. The same list (a reload while it runs: pull to refresh, the page coming back)
        // joins it, as the single archive does. Voices on the way are waited for.
        String files = call.getString("files", ""), now = DgDownloadService.libraryFiles();
        if (files != null && !files.isEmpty() && now != null && !files.equals(now)) {
            call.reject("a download is already running"); return;
        }
        enqueue(call, "", new Intent()
                .putExtra(DgDownloadService.EXTRA_BASE, base)
                .putExtra(DgDownloadService.EXTRA_FRESH, Boolean.TRUE.equals(call.getBoolean("fresh", false)))
                .putExtra(DgDownloadService.EXTRA_FILES, files));
    }

    @PluginMethod
    public void voice(PluginCall call) {
        String id = call.getString("id", ""), files = call.getString("files", "");
        if (id == null || id.isEmpty() || files == null || files.isEmpty()) { call.reject("no voice"); return; }
        enqueue(call, id, new Intent()
                .putExtra(DgDownloadService.EXTRA_ID, id)
                .putExtra(DgDownloadService.EXTRA_FILES, files)
                .putExtra(DgDownloadService.EXTRA_TEXT, call.getString("text"))
                .putExtra(DgDownloadService.EXTRA_DONE, call.getString("done")));
    }

    private void enqueue(PluginCall call, String id, Intent intent) {
        synchronized (waiting) {
            if (!waiting.containsKey(id)) waiting.put(id, new ArrayList<PluginCall>());
            waiting.get(id).add(call);
        }
        call.setKeepAlive(true);
        Context context = getContext();
        intent.setClass(context, DgDownloadService.class).setAction(DgDownloadService.ACTION_DOWNLOAD);
        try {
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
            else context.startService(intent);
        } catch (Exception e) {
            synchronized (waiting) { if (waiting.containsKey(id)) waiting.get(id).remove(call); }
            call.reject("could not start the download service: " + e.getMessage());
        }
    }

    @PluginMethod
    public void voiceClear(PluginCall call) {
        try {
            Set<String> keep = new HashSet<>();
            JSONArray names = new JSONArray(call.getString("keep", "[]"));
            for (int i = 0; i < names.length(); i++) keep.add(names.getString(i));
            List<String> drop = new ArrayList<>();
            synchronized (DgDownloadService.queue) {
                for (DgDownloadService.Job j : DgDownloadService.queue) {
                    if (j.id.isEmpty()) continue;
                    JSONArray files = new JSONArray(j.files);
                    for (int i = 0; i < files.length(); i++) if (!keep.contains(files.getJSONObject(i).getString("path"))) { drop.add(j.id); break; }
                }
            }
            for (String id : drop) DgDownloadService.cancel(id);
            File[] files = DgDownloadService.dirOf(getContext(), "voices").listFiles();
            if (files != null) for (File f : files) if (!keep.contains(f.getName().replaceFirst("\\.part$", ""))) f.delete();
            NotificationManagerCompat.from(getContext()).cancel(DgDownloadService.VOICE_NOTIFICATION_ID);   // the page is here and has seen it
            call.resolve();
        } catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
    }

    @PluginMethod
    public void existing(PluginCall call) {
        JSObject r = new JSObject();
        File dir = DgDownloadService.libraryDir(getContext());
        File manifest = new File(dir, DgDownloadService.MANIFEST);
        try {
            if (manifest.isFile()) {
                StringBuilder sb = new StringBuilder();
                try (FileInputStream in = new FileInputStream(manifest)) {
                    byte[] buf = new byte[4096]; int n;
                    while ((n = in.read(buf)) > 0) sb.append(new String(buf, 0, n, "UTF-8"));
                }
                JSONObject m = new JSONObject(sb.toString());
                File archive = new File(dir, m.getString("file_gz"));
                if (archive.isFile() && archive.length() == m.getLong("bytes_gz")) {
                    r.put("path", dir.getAbsolutePath());
                    call.resolve(r);
                    return;
                }
            }
        } catch (Exception e) { /* unreadable: the same as absent */ }
        r.put("path", JSObject.NULL);
        call.resolve(r);
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        DgDownloadService.cancel("");
        deleteUnder(DgDownloadService.libraryDir(getContext()), true);
        call.resolve();
    }

    @PluginMethod
    public void clear(PluginCall call) {
        deleteUnder(DgDownloadService.libraryDir(getContext()), false);
        call.resolve();
    }

    // The packs sit in a subdirectory (packs/…): `partsOnly` = only unfinished downloads, else everything but the archive's
    // manifest (a few hundred bytes the single-library path reads).
    private static void deleteUnder(File dir, boolean partsOnly) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isDirectory()) { deleteUnder(f, partsOnly); if (!partsOnly) f.delete(); }
            else if (partsOnly ? f.getName().contains(".part") : !f.getName().equals(DgDownloadService.MANIFEST)) f.delete();
        }
    }
}
