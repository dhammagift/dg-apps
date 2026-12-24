package gift.dhamma.mobile;

import android.app.UiAutomation;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.speech.tts.TextToSpeech;
import android.util.Log;
import android.webkit.WebView;

import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.UiObject2;
import androidx.test.uiautomator.Until;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.FileInputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

import static org.junit.Assert.assertTrue;

/**
 * Three defects of the native review of 2026-12-23, in one run; each logs "DgNativeReview PASS|FAIL|SKIP name - detail".
 * Android 13 or newer, and the notification permission must not be granted beforehand (Test Lab: --grant-permissions none).
 */
@RunWith(AndroidJUnit4.class)
public class NativeReviewTest {
    private static final String TAG = "DgNativeReview";
    private final List<String> failed = new ArrayList<>();

    private static String js(ActivityScenario<MainActivity> s, String code) throws InterruptedException {
        AtomicReference<String> out = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        s.onActivity(a -> {
            WebView w = a.getBridge().getWebView();
            w.evaluateJavascript(code, v -> { out.set(v); done.countDown(); });
        });
        done.await(20, TimeUnit.SECONDS);
        String v = out.get();
        return v != null && v.length() >= 2 && v.startsWith("\"") ? v.substring(1, v.length() - 1) : v;
    }

    /** Runs a promise in the page: "ok" or "error: why", or "timeout". */
    private static String promise(ActivityScenario<MainActivity> s, String expr, long ms) throws InterruptedException {
        js(s, "window.__nr='';Promise.resolve().then(function(){return " + expr + "}).then(function(){window.__nr='ok'},function(e){window.__nr='error: '+((e&&e.message)||e)});1");
        for (long end = System.currentTimeMillis() + ms; System.currentTimeMillis() < end; Thread.sleep(300)) {
            String r = js(s, "window.__nr");
            if (r != null && !r.isEmpty() && !"null".equals(r)) return r;
        }
        return "timeout";
    }

    private static String sh(String cmd) {
        UiAutomation ua = InstrumentationRegistry.getInstrumentation().getUiAutomation();
        StringBuilder out = new StringBuilder();
        try (ParcelFileDescriptor pfd = ua.executeShellCommand(cmd); FileInputStream in = new FileInputStream(pfd.getFileDescriptor())) {
            byte[] buf = new byte[4096]; int n;
            while ((n = in.read(buf)) > 0) out.append(new String(buf, 0, n));
        } catch (Exception e) { out.append("(failed: ").append(e.getMessage()).append(')'); }
        return out.toString().trim();
    }

    private void check(String name, boolean ok, String detail) {
        Log.i(TAG, (ok ? "PASS " : "FAIL ") + name + " - " + detail);
        if (!ok) failed.add(name + ": " + detail);
    }

    @Test
    public void nativeReview() throws Exception {
        UiDevice d = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());
        try (ActivityScenario<MainActivity> s = ActivityScenario.launch(MainActivity.class)) {
            Thread.sleep(15000);
            js(s, "localStorage.setItem('dg.app.downloadDeclined','1');1");

            // 1. The reading ends while the notification permission is still being asked for: nothing may be left "playing".
            if (Build.VERSION.SDK_INT >= 33) {
                js(s, "Capacitor.Plugins.DgTts.setPlaybackState({state:'playing'});1");
                UiObject2 allow = d.wait(Until.findObject(By.res(Pattern.compile(".*:id/permission_allow_button"))), 10000);
                if (allow == null) Log.i(TAG, "SKIP late-permission - no dialog (granted at install?)");
                else {
                    js(s, "Capacitor.Plugins.DgTts.setPlaybackState({state:'none'});1");
                    Thread.sleep(1000);
                    allow.click();
                    Thread.sleep(4000);
                    check("late-permission", !DgTtsService.running, "the read-aloud service after the reading had ended: running=" + DgTtsService.running);
                    js(s, "Capacitor.Plugins.DgTts.setPlaybackState({state:'none'});1");
                }
            }

            // 2. The page's own "clear" (it comes by itself 3 minutes after a reload) must not cancel a running native download.
            String got = promise(s, "fetch('https://dhamma.gift/mobile-data/packs-manifest.json').then(function(r){return r.json()}).then(function(m){"
                    + "var p=m.packs.filter(function(x){return x.main})[0],D=Capacitor.Plugins.DgDownload,once=false;"
                    + "D.addListener('progress',function(){if(!once){once=true;Capacitor.Plugins.DgProgress.clear()}});"
                    + "return D.start({base:'https://dhamma.gift/mobile-data',files:JSON.stringify([{path:p.url||p.file,bytes:p.bytes_gz,sha256:p.sha256_gz||''}])})"
                    + ".then(function(){if(!once)throw new Error('no progress event: the case was not reached')})})", 240000);
            check("clear-while-downloading", "ok".equals(got), "the download ended with: " + got);
            js(s, "Capacitor.Plugins.DgDownload.clear();1");

            // 3. The speech engine is updated or stopped while the app is open: the next phrase must be spoken again.
            String speak = "Capacitor.Plugins.DgTts.speak({id:'t',text:'one',lang:'en-US',rate:1})";
            String before = promise(s, speak, 20000);
            AtomicReference<String> engine = new AtomicReference<>();
            s.onActivity(a -> { TextToSpeech t = new TextToSpeech(a, st -> { }); engine.set(t.getDefaultEngine()); t.shutdown(); });
            if (!"ok".equals(before) || engine.get() == null) Log.i(TAG, "SKIP engine-restart - this device does not speak: " + before + ", engine " + engine.get());
            else {
                sh("am force-stop " + engine.get());
                Thread.sleep(3000);
                String after = promise(s, speak, 20000);
                check("engine-restart", "ok".equals(after), engine.get() + " stopped, the next phrase: " + after);
            }
        }
        assertTrue("failed: " + failed, failed.isEmpty());
    }

    /** What the voices' directory holds, in bytes. */
    private static long voiceBytes(ActivityScenario<MainActivity> s) {
        AtomicReference<Long> sum = new AtomicReference<>(0L);
        s.onActivity(a -> {
            java.io.File[] files = DgDownloadService.dirOf(a, "voices").listFiles();
            if (files != null) for (java.io.File f : files) sum.set(sum.get() + f.length());
        });
        return sum.get();
    }

    /** Waits until `expr` is true in the page. */
    private static boolean until(ActivityScenario<MainActivity> s, String expr, long ms) throws InterruptedException {
        for (long end = System.currentTimeMillis() + ms; System.currentTimeMillis() < end; Thread.sleep(500)) {
            if ("true".equals(js(s, "!!(" + expr + ")"))) return true;
        }
        return false;
    }

    /** An offline voice (2026-12-24): downloaded by the native service, the page reloaded in the middle of it, then it speaks with no network. ~80 MB. */
    @Test
    public void offlineVoice() throws Exception {
        // (the whole address: code given by evaluateJavascript has no base of its own to resolve a path against)
        final String module = "import(location.origin+'/read/js/voice-offline.js').then(function(m){return ";
        try (ActivityScenario<MainActivity> s = ActivityScenario.launch(MainActivity.class)) {
            Thread.sleep(15000);
            js(s, "localStorage.setItem('dg.app.downloadDeclined','1');1");
            check("voice-ability", "true".equals(js(s, "typeof Capacitor.Plugins.DgDownload.voice==='function'")), "the plugin offers voice()");
            promise(s, module + "m.enqueue('pratham','Pratham')})", 20000);
            boolean moving = until(s, "/\"p\":0\\.[1-6]/.test(localStorage.dg_voice_queue)", 180000);
            long before = voiceBytes(s);
            check("voice-native", moving && before > 1000000 && DgDownloadService.running, "in the service: " + DgDownloadService.running + ", its files " + before + " bytes, queue " + js(s, "localStorage.dg_voice_queue"));
            js(s, "location.reload();1");
            Thread.sleep(10000);
            long after = voiceBytes(s);
            boolean stored = until(s, "/pratham/.test(localStorage.dg_voice_offline)&&!localStorage.dg_voice_queue", 420000);
            check("voice-after-reload", stored, "before the reload " + before + " bytes, 10 s after it " + after + " (0 = already stored), queue " + js(s, "localStorage.dg_voice_queue"));
            Thread.sleep(3000);
            check("voice-nothing-left", voiceBytes(s) == 0 && !DgDownloadService.running, voiceBytes(s) + " bytes in the voices' directory, the service runs: " + DgDownloadService.running);
            String spoke = promise(s, module + "(window.fetch=function(){return Promise.reject(new Error('no network'))},m.speak('Katama\u00f1ca bhikkhave dukkha\u1e41',1,'pratham'))}"
                    + ").then(function(b){if(atob(b.slice(0,8)).slice(0,4)!=='RIFF'||b.length<20000)throw new Error('no sound: '+b.length)})", 90000);
            check("voice-speaks-offline", "ok".equals(spoke), spoke);
            promise(s, module + "m.remove('pratham')})", 20000);
        }
        assertTrue("failed: " + failed, failed.isEmpty());
    }
}
