package gift.dhamma.uposatha;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import androidx.core.splashscreen.SplashScreen;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.Arrays;
import java.util.HashSet;

/**
 * The Uposatha calendar as a Capacitor app.
 *
 * The page is the site's own calendar page, bundled in the APK: www/ is a snapshot of it and of
 * everything it loads (uposatha/tools/bundle-from-repo.js, from dg-node at build time), so the app opens with no network
 * at all. When the phone is online the bridge fetches what the site has changed since and DgSitePlugin
 * serves those files in place of the bundled ones. What this file adds is the part a web page cannot do:
 *
 *   - the bridge (www/uposatha-bridge.js, injected below): back button, the next Uposatha days as
 *     launcher shortcuts, the sound source, the rating sheet, the updater;
 *   - DgShortcuts, DgSound and DgSite, three plugins of this package (LocalNotifications, the reminders
 *     themselves, is an npm plugin and needs nothing here);
 *   - the launch routes of the App Shortcuts (res/xml/shortcuts.xml, DgShortcutsPlugin).
 */
public class MainActivity extends BridgeActivity {

    // The injected bridge runs on the app's own origin only: the page it shows is bundled in the APK (www/, a
    // snapshot of the site's calendar page taken at build time) and served from there; links to the site itself
    // open in the browser. Taken from the bridge (server.hostname in capacitor.config.json), not written here:
    // it was a hard-coded https://localhost, and when the hostname became uposatha.dhamma.gift (538a62e, for the
    // iOS location dialog) the bridge silently stopped running on Android: no shortcuts, no version, no updates.
    // Where `cap sync` puts src/uposatha-bridge.js (see uposatha/build.js).
    private static final String BRIDGE_ASSET = "public/uposatha-bridge.js";

    // Guards against handling the same launch twice: BridgeActivity.load() — called from its
    // onCreate — ends with this.onNewIntent(getIntent()), so the launch intent already arrives
    // through the override below and no explicit call belongs in onCreate.
    private Intent handledIntent;

    // How long the animated splash mark is held on screen: its own length (890 ms), so a warm start plays
    // the whole pass and is not made to wait any longer than that.
    private static final long SPLASH_HOLD_MS = 890;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Before super.onCreate(): Capacitor collects the registered plugins while the bridge is
        // being created.
        registerPlugin(DgShortcutsPlugin.class);
        registerPlugin(DgSoundPlugin.class);
        registerPlugin(DgSitePlugin.class);
        registerPlugin(DgAlarmPlugin.class);
        // The bar icons and the window colour follow the page's theme (DgInsetsPlugin.setTheme).
        registerPlugin(DgInsetsPlugin.class);
        // The system share sheet behind the page's navigator.share (the WebView has none).
        registerPlugin(DgSharePlugin.class);
        // The home-screen widget's data (WidgetProvider draws it, uposatha/widget/WIDGET.md).
        registerPlugin(DgWidgetPlugin.class);
        // Pull to refresh holds the page on screen while it reloads (DgPullHoldPlugin, src/pull-refresh.js).
        registerPlugin(DgPullHoldPlugin.class);
        // No DgBars any more (dg-apps#41): the page runs edge to edge under transparent system bars
        // (viewport-fit=cover, set by uposatha-bridge.js; capacitor.config.json -> SystemBars passes
        // the insets through to the page).
        // The launch splash is the animated mark (res/drawable/dg_splash_icon.xml, 890 ms). The system takes the
        // splash down the moment the first frame is ready, which on a warm start is before the mark has drawn;
        // holding it for the length of the animation is what lets it play, and costs a cold start nothing it
        // was not going to spend loading anyway.
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        final long shownAt = SystemClock.uptimeMillis();
        // A tap on a widget is on its way to a screen of the app: it is not made to wait for the mark's animation.
        final boolean fromWidget = WidgetOpenActivity.waiting();
        splash.setKeepOnScreenCondition(() -> !fromWidget && SystemClock.uptimeMillis() - shownAt < SPLASH_HOLD_MS);
        // Recreated after the system let the process go (savedInstanceState): getIntent() is the ORIGINAL launch, handled long
        // ago - acting on it again put the first day in place of the last one (owner 2026-12-24).
        if (savedInstanceState != null) handledIntent = getIntent();
        super.onCreate(savedInstanceState);

        serveUpdatedFiles();
        injectBridge();
        // What the WebView shows before the site's first paint. Edge to edge (dg-apps#41): the page
        // itself reaches under the transparent bars, so this is only the page's own background
        // (light/dark by the system theme) — not a navy frame round it. The splash keeps
        // @color/dg_splash_bg, which is the same pair of colours.
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setBackgroundColor(getColor(R.color.dg_navbar));
            // No scrollbars, no overscroll glow: the WebView draws its own scroll indicator ABOVE the page
            // (and above the splash), which showed as a strip down the launch screen. The page is the app's
            // whole interface here, and a phone app has no scrollbars on it.
            WebView bare = getBridge().getWebView();
            bare.setVerticalScrollBarEnabled(false);
            bare.setHorizontalScrollBarEnabled(false);
            bare.setOverScrollMode(View.OVER_SCROLL_NEVER);
        }
        // Deliberately no handleIntent(getIntent()) here — see handledIntent above.
    }

    @Override
    public void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // Identity check, not equals(): two separate taps on the same shortcut produce
        // equal-but-distinct Intents and both must work.
        if (intent == handledIntent) return;
        handledIntent = intent;
        handleIntent(intent);
    }

    /**
     * Files the page bridge has downloaded since the APK was built (DgSitePlugin) are served in place of
     * the bundled copy; everything else is Capacitor's own.
     */
    private void serveUpdatedFiles() {
        final Bridge bridge = getBridge();
        if (bridge == null) return;
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                WebResourceResponse updated = DgSitePlugin.serve(MainActivity.this, bridge, request);
                return updated != null ? updated : super.shouldInterceptRequest(view, request);
            }
        });
    }

    /**
     * Injects www/uposatha-bridge.js into the loaded site, plus the installed version as a global so
     * the "App version" row never has to ask the site for something only the package manager knows.
     * Document-start injection runs before the page's own scripts (Chrome 105+); on anything older
     * the listener below injects on every page load instead, a little later but the same.
     */
    private void injectBridge() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        final String script = "window.__DG_APP_VERSION__=" + JSONObject.quote(versionString()) + ";\n"
                + readAsset(BRIDGE_ASSET);
        WebView webView = getBridge().getWebView();
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                WebViewCompat.addDocumentStartJavaScript(webView, script, new HashSet<>(Arrays.asList(getBridge().getLocalUrl())));
                return;
            } catch (IllegalArgumentException e) {
                // Falls through to the listener: an injection that cannot be registered must not
                // cost the reader the bridge.
            }
        }
        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView view) {
                view.evaluateJavascript(script, null);
            }
        });
    }

    /** versionName (versionCode), the string the "App version" row shows. */
    private String versionString() {
        try {
            android.content.pm.PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
            // versionName already ends in " (code)" (build.gradle); older builds had the bare version
            String name = info.versionName == null ? "" : info.versionName;
            return name.endsWith(")") ? name : name + " (" + code + ")";
        } catch (Exception e) {
            return "";
        }
    }

    private String readAsset(String path) {
        StringBuilder out = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(getAssets().open(path), "UTF-8"))) {
            String line;
            while ((line = reader.readLine()) != null) out.append(line).append('\n');
        } catch (Exception e) {
            // An unreadable bridge is not worth failing the launch over; the page simply gets the
            // version global and none of the app-only extras.
            return "";
        }
        return out.toString();
    }

    /**
     * A shortcut's "route" extra (res/xml/shortcuts.xml statics, DgShortcutsPlugin's dynamics)
     * turned into a URL and loaded into the WebView. A route starting with "/" is on the app's own
     * (bundled) page; a full URL is used as it is.
     */
    /** A tap on a widget left a route (WidgetOpenActivity): the app is in front now, go there. */
    @Override
    public void onResume() {
        super.onResume();
        openRoute(WidgetOpenActivity.take());
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        // Opened from Recents: Android hands back the intent that created the task, not a new request.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        openRoute(intent.getStringExtra("route"));
    }

    private void openRoute(String route) {
        if (route == null || route.isEmpty()) return;
        // Only a path of the app's own page. This activity is the launcher's, so any app can start it with any extra: an
        // address ("http...", "//host") used to be loaded into this window as it came - somebody else's page in Uposatha's frame.
        if (!WidgetPlan.ownPath(route)) { android.util.Log.w("DgWidget", "route refused: not a path of the page"); return; }
        if (getBridge() == null) return;
        final String finalUrl = getBridge().getLocalUrl() + route;   // the bundled page
        final WebView webView = getBridge().getWebView();
        if (webView == null) return;
        // The page that is already open goes there itself (window.__upoRoute, uposatha-calendar.js). Loading the address
        // again showed the page, then an empty WebView, then the page once more (owner, 2026-10-10: a tap on a widget
        // "opens, goes black, opens again"). At a cold start, or with a page that has no __upoRoute, it is loaded as before.
        final String ask = "(function(){try{if(typeof window.__upoRoute==='function'){window.__upoRoute(" + JSONObject.quote(route)
                + ");return 1}}catch(e){}return 0})()";
        webView.post(() -> webView.evaluateJavascript(ask, done -> {
            android.util.Log.i("DgWidget", "1".equals(done) ? "route: the open page went there" : "route: the page is loaded");
            if (!"1".equals(done)) webView.loadUrl(finalUrl);
        }));
    }
}
