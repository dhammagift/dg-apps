package gift.dhamma.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.net.Uri;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * Files of the site that were downloaded after the app was built, served in place of the bundled copy.
 *
 * The page's updater (native-bridge.js, updateSite) fetches the files of the site that are verbatim copies in the bundle
 * (scripts, styles, icons: the list is www/site-manifest.json) and hands the ones that changed over:
 *
 *     Capacitor.Plugins.DgSite.put({ path: "/read/js/voice.js", data: "<base64>" })   (into the next round, files/site-next/)
 *     Capacitor.Plugins.DgSite.commit()    the round is complete: it serves from the next start of the app
 *     Capacitor.Plugins.DgSite.discard()   the round is dropped (a write failed)
 *     Capacitor.Plugins.DgSite.apply()     a committed round serves now (the "Update" bar, right before it reloads the page)
 *     Capacitor.Plugins.DgSite.list()   ->  { files: [ ... ] }
 *     Capacitor.Plugins.DgSite.clear()     everything downloaded, both rounds, gone
 *     Capacitor.Plugins.DgSite.restart()   the app starts afresh (the "Update installed" notice's button)
 *
 * A round is kept in files/site-next/ and moved into files/site/ when the plugin loads (the app starts, before the page), so a
 * running page never gets new files next to the old ones it started with. files/site/ is answered by {@link #serve}
 * (MainActivity's WebViewClient). Nothing else is served from here: a path that was not downloaded goes to Capacitor and the
 * bundle, as it always did.
 *
 * Same idea as the dictionary's plugin (dict/android/.../DgSitePlugin.java), without its proxy to the site.
 */
@CapacitorPlugin(name = "DgSite")
public class DgSitePlugin extends Plugin {

    private static final long MAX_BYTES = 32L * 1024 * 1024;   // the list itself is signed: only a guard against nonsense

    static File root(Context context) {
        return new File(context.getFilesDir(), "site");
    }

    static File next(Context context) {
        return new File(context.getFilesDir(), "site-next");
    }

    private static final String READY = ".ready";

    @Override
    public void load() {
        dropOlderVersions(getContext());
        promote(getContext());
    }

    private static final String VERSION_MARK = "site-app-version";
    static volatile boolean versionChecked;   // package-private: ReleaseChecksTest 16 starts the app again in the same process

    /**
     * A new version of the app brings a new bundle: what an older version downloaded (both rounds) goes here, before the first page
     * is served. The page's own versionGuard (site-updater.js) dropped it only after that first page had loaded on the old files:
     * crooked quick settings and «Запомнить» without text until a restart (owner 2026-11-17). The mark is the app's
     * versionName.versionCode, the same stamp the page's guard compares (build-assets.js appStamp), so the two agree.
     */
    static synchronized void dropOlderVersions(Context context) {
        if (versionChecked) return;
        versionChecked = true;
        String now;
        try {
            PackageInfo p = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long code = Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
            now = p.versionName + "." + code;
        } catch (Exception e) {
            return;
        }
        File mark = new File(context.getFilesDir(), VERSION_MARK);
        String was = null;
        if (mark.isFile()) {
            try (FileInputStream in = new FileInputStream(mark)) {
                byte[] b = new byte[(int) Math.min(mark.length(), 256)];
                int n = in.read(b);
                was = n > 0 ? new String(b, 0, n, StandardCharsets.UTF_8) : "";
            } catch (Exception e) { /* unreadable: treated as another version */ }
        }
        if (now.equals(was)) return;
        if (root(context).exists() || next(context).exists()) android.util.Log.i("DgSite", "app " + was + " -> " + now + ": the older version's downloads dropped");
        deleteTree(next(context));
        deleteTree(root(context));
        try (FileOutputStream out = new FileOutputStream(mark)) {
            out.write(now.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) { /* checked again at the next start */ }
    }

    /** A committed round takes over; an uncommitted one (the app stopped half-way through a check) is dropped. */
    private static synchronized void promote(Context context) {
        File next = next(context);
        if (!next.isDirectory()) return;
        if (new File(next, READY).isFile()) moveTree(next, root(context));
        deleteTree(next);
    }

    private static void moveTree(File from, File to) {
        File[] entries = from.listFiles();
        if (entries == null) return;
        for (File f : entries) {
            if (f.getName().equals(READY) || f.getName().endsWith(".part")) continue;
            File dest = new File(to, f.getName());
            if (f.isDirectory()) { moveTree(f, dest); continue; }
            File dir = dest.getParentFile();
            if (dir != null && !dir.isDirectory()) {
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
            }
            // renameTo replaces an existing file on Android (POSIX rename): a request in flight sees the old file or the new one.
            //noinspection ResultOfMethodCallIgnored
            f.renameTo(dest);
        }
    }

    /** A request path inside files/site/ (or another round's directory), or null when it would leave it. */
    static File resolve(Context context, String path) {
        return resolve(root(context), path);
    }

    static File resolve(File rootDir, String path) {
        if (path == null || !path.startsWith("/") || path.length() > 300 || path.indexOf('\0') >= 0) return null;
        try {
            File base = rootDir.getCanonicalFile();
            File file = new File(base, path).getCanonicalFile();
            return file.getPath().startsWith(base.getPath() + File.separator) ? file : null;
        } catch (Exception e) {
            return null;
        }
    }

    @PluginMethod
    public void put(PluginCall call) {
        String path = call.getString("path");
        String data = call.getString("data");
        File file = resolve(next(getContext()), path);
        if (file == null || data == null) {
            call.reject("bad path or no data");
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            if (bytes.length == 0 || bytes.length > MAX_BYTES) {
                call.reject("size out of range");
                return;
            }
            File dir = file.getParentFile();
            if (dir != null && !dir.isDirectory() && !dir.mkdirs()) {
                call.reject("could not create the directory");
                return;
            }
            // Written beside and renamed: a request that arrives half-way sees the old file or the new one, never half.
            File temp = new File(dir, file.getName() + ".part");
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(bytes);
            }
            if (!temp.renameTo(file)) {
                //noinspection ResultOfMethodCallIgnored
                temp.delete();
                call.reject("could not store the file");
                return;
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("DgSite.put failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void list(PluginCall call) {
        JSArray files = new JSArray();
        collect(root(getContext()), "", files);
        JSObject out = new JSObject();
        out.put("files", files);
        call.resolve(out);
    }

    @PluginMethod
    public void commit(PluginCall call) {
        try {
            File next = next(getContext());
            if (!next.isDirectory() && !next.mkdirs()) throw new java.io.IOException("no directory");
            try (FileOutputStream out = new FileOutputStream(new File(next, READY))) { out.write('1'); }
            call.resolve();
        } catch (Exception e) {
            call.reject("DgSite.commit failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void discard(PluginCall call) {
        deleteTree(next(getContext()));
        call.resolve();
    }

    @PluginMethod
    public void apply(PluginCall call) {
        promote(getContext());
        call.resolve();
    }

    // Swiping the app away leaves the process running (the read-aloud service keeps it), so "close and reopen" was not a way to
    // get a fresh start. A new task for the launcher activity, then this process ends; Android starts the activity in a new one.
    @PluginMethod
    public void restart(PluginCall call) {
        Context ctx = getContext();
        Intent launch = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        if (launch == null || launch.getComponent() == null) { call.reject("no launch activity"); return; }
        call.resolve();
        ctx.startActivity(Intent.makeRestartActivityTask(launch.getComponent()));
        Runtime.getRuntime().exit(0);
    }

    @PluginMethod
    public void clear(PluginCall call) {
        deleteTree(next(getContext()));
        deleteTree(root(getContext()));
        call.resolve();
    }

    private static void collect(File dir, String prefix, JSArray out) {
        File[] entries = dir.listFiles();
        if (entries == null) return;
        for (File f : entries) {
            if (f.isDirectory()) collect(f, prefix + "/" + f.getName(), out);
            else if (!f.getName().endsWith(".part")) out.put(prefix + "/" + f.getName());
        }
    }

    private static void deleteTree(File file) {
        File[] entries = file.listFiles();
        if (entries != null) for (File f : entries) deleteTree(f);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    // ---- serving ------------------------------------------------------------------------------

    private static final Map<String, String> TYPES = new HashMap<>();
    static {
        TYPES.put("js", "application/javascript");
        TYPES.put("mjs", "application/javascript");
        TYPES.put("css", "text/css");
        TYPES.put("json", "application/json");
        TYPES.put("svg", "image/svg+xml");
        TYPES.put("woff2", "font/woff2");
        TYPES.put("woff", "font/woff");
        TYPES.put("webp", "image/webp");
        TYPES.put("png", "image/png");
    }

    private static String typeOf(String path) {
        int dot = path.lastIndexOf('.');
        String ext = dot < 0 ? "" : path.substring(dot + 1).toLowerCase();
        String known = TYPES.get(ext);
        if (known != null) return known;
        String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return guessed == null ? "application/octet-stream" : guessed;
    }

    /** The downloaded copy of a file the app's own origin is asked for, or null to let Capacitor serve the bundled one. */
    static WebResourceResponse serve(Context context, WebResourceRequest request) {
        if (!"GET".equals(request.getMethod())) return null;
        dropOlderVersions(context);   // done in load() already; here too, should a request ever come first
        Uri uri = request.getUrl();
        if (!"localhost".equals(uri.getHost())) return null;
        String path = uri.getPath();
        if (path == null || path.startsWith("/_capacitor")) return null;
        // A page itself (the site's html, taken and made into the app's page by site-updater.js): a directory is its index.html,
        // and a route of the app's single page (/mn10, /ru/kacchapa) is the main page, as Capacitor answers it from the bundle.
        if (request.isForMainFrame()) {
            String last = path.substring(path.lastIndexOf('/') + 1);
            if (path.endsWith("/")) path = path + "index.html";
            else if (last.indexOf('.') < 0) path = "/index.html";
        }
        if (path.endsWith("/")) return null;
        try {
            File downloaded = resolve(context, path);
            if (downloaded == null || !downloaded.isFile()) return null;
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Cache-Control", "no-cache");
            return new WebResourceResponse(typeOf(path), "UTF-8", 200, "OK", headers, new FileInputStream(downloaded));
        } catch (Exception e) {
            return null;
        }
    }
}
