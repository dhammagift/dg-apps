// Bridges "leave the app" links to the device's real browser via @capacitor/browser (Chrome
// Custom Tabs on Android) instead of the app's own WebView. Two reasons this can't just be a
// plain navigation/window.open like on the real site:
//
// 1. Capacitor's WebView only navigates within its own local origin (https://localhost on Android,
//    capacitor://localhost on iOS — this app's static asset server) by default — a plain `location.href`/`<a href>` to an external
//    https:// URL is silently swallowed (no server.allowNavigation configured, and adding one
//    would still leave the user "trapped" in the app's WebView with no obvious way back).
// 2. /login specifically is Firebase/Google auth — Google actively rejects OAuth sign-in
//    attempted inside an embedded WebView ("disallowed_useragent"), it must run in a real browser
//    context. Custom Tabs count as a real browser to Google; this app's WebView does not.
//
// Loaded on both index.html and settings/index.html (the only two pages this app has with links
// of this kind) — NOT part of app.js, which is the data-shim only (see its own header comment)
// and isn't loaded on the settings page at all.
// The app's own words come from the site (owner 2026-11-12 «отвязать от сборок»): /assets/js/app-texts.json, a dg-node file the
// app bundles and refreshes from the site like its other files. A key it lacks (or no file) = the words built in here.
(function () {
    var DG_APP_TEXTS = (function () {
        try { var x = new XMLHttpRequest(); x.open('GET', '/assets/js/app-texts.json', false); x.send(); return x.status === 200 ? JSON.parse(x.responseText) : {}; }
        catch (e) { return {}; }
    })();
    function dgAppText(key, ru, ruText, enText) {
        var lang = DG_APP_TEXTS[ru ? 'ru' : 'en'] || {};
        return typeof lang[key] === 'string' ? lang[key] : (ru ? ruText : enText);
    }
    window.dgAppText = dgAppText;
})();

(function () {
    // A sign-in comes back in an address (dhammagift://auth?id_token=…, #dg_google=…&state=…): the token is never written down
    function maskToken(text) { return String(text || '').replace(/((?:id_token|dg_google|dg_apple)=)[^&\s'"<>]+/g, '$1…'); }

    // iOS zooms the page in when a field with text under 16px gets focus, and leaves it zoomed: the
    // Settings page (15px selects and inputs) then sat wider than the phone and slid sideways (owner,
    // 2026-10-04). maximum-scale=1 stops that automatic zoom; iOS still lets the reader pinch-zoom.
    // iOS only: Android honours maximum-scale as "no pinch zoom", and has no focus zoom to stop.
    (function noFocusZoomOnIos() {
        var C = window.Capacitor;
        if (!(C && C.getPlatform && C.getPlatform() === 'ios')) return;
        function apply() {
            var meta = document.querySelector('meta[name="viewport"]');
            if (meta && !/maximum-scale/.test(meta.content)) meta.content += ', maximum-scale=1';
            return !!meta;
        }
        // On Settings this file is the first thing in <head>, before the viewport tag exists.
        if (!apply()) document.addEventListener('DOMContentLoaded', apply);
    })();

    // ---------------------------------------------------------------------------------------
    // Error reports to the site (dg-node POST /api/app-log)
    // ---------------------------------------------------------------------------------------

    // What broke on a reader's phone, seen without adb. Here rather than in platform.js because
    // this file is on every bundled page (/assets/lbl.html, Settings, ...), platform.js only on
    // the home page. Nothing waits on it: reports collect in memory, repeats are dropped, one
    // sendBeacon carries the batch a few seconds later or when the app is hidden, and reports made
    // offline stay in localStorage until the next flush.
    (function installErrorReports() {
        var KEY = 'dg.app.errorQueue';
        var ENDPOINT = (window.DG_ONLINE_ORIGIN || 'https://dhamma.gift') + '/api/app-log';
        var seen = {};
        var seenCount = 0;
        var queue = [];
        var version = '';
        var timer = null;
        try { queue = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { queue = []; }
        function save() {
            try { localStorage.setItem(KEY, JSON.stringify(queue.slice(-50))); } catch (e) { /* storage blocked or full */ }
        }
        function flush() {
            timer = null;
            // Empty: leave storage alone — another page of the app may have queued reports there.
            if (!queue.length) return;
            if (navigator.onLine === false || !navigator.sendBeacon) return save();
            var batch = queue.splice(0, 50);
            // Stamped at send time: an error during startup is queued before app-version.json is read.
            batch.forEach(function (r) { if (!r.app) r.app = version; });
            var sent = navigator.sendBeacon(ENDPOINT, new Blob([JSON.stringify(batch)], { type: 'text/plain' }));
            if (!sent) queue = batch.concat(queue);
            save();
        }
        // Where it broke, without what the reader searched for (the privacy policy: queries are not stored): the SPA puts
        // the search word in the PATH (/kacchapa, /dn22:2.2/kacchapa), so only a text id or a page of the app's own is kept.
        function pageForReport() {
            var p = location.pathname;
            if (/\.html?$/.test(p)) return p;
            var seg = p.split('/').filter(Boolean), out = [];
            if (seg[0] === 'ru') out.push(seg.shift());
            if (seg.length) {
                var first = seg.shift();
                out.push(/^(toc|settings|memo|login|assets|read|reader|offline|api)$/.test(first) || /^[a-z]+(?:-[a-z]+)*\d[\w.:-]*$/i.test(first) ? first : '<search>');
                if (seg.length) out.push('…');
            }
            return '/' + out.join('/');
        }
        // URLs inside a message keep their path but not their query (?q=…, ?langs=…).
        function scrub(text) { return maskToken(text).replace(/(\/[^\s'"()<>?]*)\?[^\s'"()<>]+/g, '$1?…'); }
        function report(kind, msg, where) {
            msg = scrub(String(msg || '')).slice(0, 800);
            var key = kind + '|' + msg;
            if (seen[key] || seenCount >= 30) return; // one page load never sends more than 30 distinct reports
            seen[key] = true;
            seenCount++;
            queue.push({ kind: kind, msg: msg, where: scrub(where || ''), page: pageForReport(),
                app: version, ua: navigator.userAgent, t: Date.now() });
            if (!timer) timer = setTimeout(flush, 5000);
        }
        fetch('/app-version.json').then(function (r) { return r.json(); })
            .then(function (v) { version = v.version + ' (' + v.build + ')'; }, function () {});
        window.addEventListener('error', function (e) {
            var el = e.target;
            if (el && el !== window && (el.src || el.href)) return report('resource', el.src || el.href); // a <script>/<link>/<img> that failed
            report('error', e.message, (e.filename || '') + ':' + (e.lineno || 0) + ':' + (e.colno || 0));
        }, true);
        window.addEventListener('unhandledrejection', function (e) {
            var r = e.reason;
            report('rejection', (r && (r.stack || r.message)) || r);
        });
        var consoleError = console.error;
        console.error = function () {
            try {
                report('console', Array.prototype.map.call(arguments, function (a) {
                    if (a && a.stack) return a.stack;
                    try { return typeof a === 'object' ? JSON.stringify(a) : String(a); } catch (e) { return String(a); }
                }).join(' '));
            } catch (e) { /* never let reporting break logging */ }
            return consoleError.apply(console, arguments);
        };
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden') flush();
        });
        if (queue.length) timer = setTimeout(flush, 5000);
    })();

    // ---------------------------------------------------------------------------------------
    // PDF export (the reader footer's PDF icon)
    // ---------------------------------------------------------------------------------------

    // pdfmake's download() is a blob download, and Android's WebView drops those silently: the icon
    // did nothing (tablet test). In the app the file goes to the cache directory and the system share
    // sheet opens with it — "save to Files", Drive, a messenger, a PDF viewer. pdfmake is loaded on
    // demand (settings.js), so its global is patched the moment the library assigns it.
    // Site configs (/config/sync-config.json — Firebase for cloud sync, /config/tts-config.json — Google
    // voices) are read from the site, not bundled: owner wants a changed key to reach the app without
    // an app release. Both features need the network anyway. The literal default, not ONLINE_ORIGIN:
    // that var is declared further down and is still undefined here.
    (function siteConfigsFromSite() {
        var origin = window.DG_ONLINE_ORIGIN || 'https://dhamma.gift';
        var pageFetch = window.fetch;
        window.fetch = function (input, init) {
            var raw = typeof input === 'string' ? input : (input && input.url) || '';
            try {
                var u = new URL(raw, location.href);
                if (u.origin === location.origin && /^\/config\/[\w.-]+\.json$/.test(u.pathname)) {
                    var fromSite = pageFetch.call(window, origin + u.pathname + u.search, init);
                    // iOS pages run on capacitor://localhost, and Google's website restriction on the web
                    // key cannot allow that scheme (dg-apps#43: every Firebase call from the iOS app came
                    // back "Requests from referer capacitor://localhost are blocked"). The site's config
                    // carries a second key for the iOS app (API-restricted, no website restriction).
                    if (u.pathname === '/config/sync-config.json' && window.Capacitor && window.Capacitor.getPlatform &&
                            window.Capacitor.getPlatform() === 'ios') {
                        return fromSite.then(function (r) {
                            if (!r.ok) return r;
                            return r.json().then(function (cfg) {
                                if (cfg && cfg.apiKeyIos) cfg.apiKey = cfg.apiKeyIos;
                                return new Response(JSON.stringify(cfg), { status: 200, headers: { 'Content-Type': 'application/json' } });
                            });
                        });
                    }
                    return fromSite;
                }
                // The dictionary data is not bundled (dictionaryFromSite below): ai-search.js fetches it as
                // text, so the same cached-or-site copy answers here.
                if (u.origin === location.origin && u.pathname.indexOf('/assets/js/standalone-dpd/') === 0 &&
                    typeof window.dgDictScript === 'function') {
                    return window.dgDictScript(u.pathname).then(function (text) {
                        return new Response(text, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
                    });
                }
                // Google voices with the site's trial key: Google only accepts it from dhamma.gift pages,
                // so the call goes through the site (dg-fastify /api/tts/*), which adds the key. A reader's
                // own key still goes straight to Google. text/plain keeps the POST a simple CORS request.
                if (u.host === 'texttospeech.googleapis.com' && window.TRIAL_KEY && u.searchParams.get('key') === window.TRIAL_KEY) {
                    if (u.pathname === '/v1/voices') {
                        u.searchParams.delete('key');
                        return pageFetch.call(window, origin + '/api/tts/voices' + u.search);
                    }
                    if (u.pathname === '/v1/text:synthesize') {
                        return pageFetch.call(window, origin + '/api/tts/synthesize', {
                            method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: init && init.body,
                        });
                    }
                }
            } catch (e) { /* not a URL: leave it to the page's fetch */ }
            return pageFetch.apply(window, arguments);
        };
    })();

    // The lookup popup's Pali dictionary (DPD: dpd_i2h, dpd_deconstructor, dpd_ebts, ru/dpd_ebts, ~24MB) is not
    // in the APK: it is updated regularly, so it comes from the site like the library (owner). It lives in the
    // Cache API for offline use; with a network the first use per launch revalidates it (ETag — a 304 costs
    // nothing) and a changed file replaces the cached copy. paliLookup.js asks through window.dgDictScript.
    (function dictionaryFromSite() {
        if (!window.caches) {
            // Without CacheStorage window.dgDictScript does not exist, so paliLookup falls back to a
            // plain <script src> — which in the app resolves inside the bundle, where the 24MB of DPD
            // data is deliberately absent. One line here says that, instead of guessing later.
            console.warn('[dg-dict] no CacheStorage in this webview: the dictionary would be loaded as bundle <script> tags');
            return;
        }
        var origin = window.DG_ONLINE_ORIGIN || 'https://dhamma.gift';
        var CACHE = 'dg-dict';
        var FILES = ['/assets/js/standalone-dpd/dpd_i2h.js', '/assets/js/standalone-dpd/dpd_deconstructor.js',
                     '/assets/js/standalone-dpd/dpd_ebts.js', '/assets/js/standalone-dpd/ru/dpd_ebts.js'];
        var checked = {};
        // Cache API only accepts http(s) keys: a bare path would resolve against capacitor://localhost on
        // iOS and every put() would throw "Request url is not HTTP/HTTPS".
        function key(src) { return origin + src; }

        // The page runs these files as scripts, and nobody signs them (unlike what site-updater.js takes): kept only when the file
        // is what it should be, `var name = <pure JSON>` or JSON, so nothing in it can act.
        function dataOnly(text) {
            JSON.parse(text.replace(/^\s*(?:var \w+\s*=)?/, '').replace(/;\s*$/, ''));
        }

        // Resolves to the newest Response available: the site's when it changed, else the cached one.
        function fromSite(cache, src, cached) {
            if (checked[src] || navigator.onLine === false) {
                // Two different situations, one silent outcome — the popup says "Couldn't load the
                // dictionary" for both, so say which one it was in the log the screenshot run keeps.
                if (navigator.onLine === false && !checked[src]) {
                    console.warn('[dg-dict] navigator.onLine is false, not fetching ' + src);
                }
                return Promise.resolve(cached);
            }
            checked[src] = true;
            return fetch(origin + src, { cache: 'no-cache' }).then(function (res) {
                if (!res.ok) {
                    console.warn('[dg-dict] ' + res.status + ' from ' + origin + src + (cached ? ' — keeping the cached copy' : ' (no cached copy)'));
                    return cached;
                }
                var etag = res.headers.get('etag');
                if (cached && etag && cached.headers.get('etag') === etag) return cached;
                return res.clone().text().then(dataOnly).then(function () { return cache.put(key(src), res.clone()); }).then(function () { return res; });
            }).catch(function (e) {
                checked[src] = false;
                console.warn('[dg-dict] fetch failed for ' + origin + src + ': ' + (e && e.message) + ' (onLine=' + navigator.onLine + ')');
                return cached;
            });
        }

        window.dgDictScript = function (src) {
            return caches.open(CACHE).then(function (cache) {
                return cache.match(key(src)).then(function (hit) {
                    if (hit) {
                        fromSite(cache, src, hit.clone()); // refresh in the background; this tap uses the cached copy
                        return hit.text();
                    }
                    return fromSite(cache, src, null).then(function (res) {
                        if (!res) throw new Error('dictionary is not downloaded yet and there is no network: ' + src);
                        return res.text();
                    });
                });
            });
        };

        // The dictionary travels with the offline library (owner: not "library ready, now tap a word"): it is
        // fetched alongside the library's download as soon as that starts, and at every launch where the
        // library is already installed — which is also the moment a changed dictionary on the site is picked
        // up. Once per launch; files already current cost a revalidation each.
        var prepared = false;
        function prepare() {
            if (prepared) return;
            prepared = true;
            caches.open(CACHE).then(function (cache) {
                return FILES.reduce(function (chain, src) {
                    return chain.then(function () {
                        return cache.match(key(src)).then(function (hit) { return fromSite(cache, src, hit || null); });
                    });
                }, Promise.resolve());
            }).catch(function (e) { prepared = false; console.warn('[dg-dict] could not cache the dictionary:', e && e.message); });
        }
        window.addEventListener('dg:dl-progress', prepare); // the library's download has started
        if (window.dgOfflineLibrary && typeof window.dgOfflineLibrary.then === 'function') {
            window.dgOfflineLibrary.then(function (state) {
                if (state && state.local) setTimeout(prepare, 3000); // after the page itself has settled
            }, function () { /* no library: the dictionary still loads on first use */ });
        }
    })();

    (function sharePdfDownloads() {
        var Plugins = window.Capacitor && window.Capacitor.Plugins;
        if (!Plugins || !Plugins.Filesystem || !Plugins.Share) return;
        function patch(pm) {
            if (!pm || typeof pm.createPdf !== 'function' || pm.__dgShared) return pm;
            var create = pm.createPdf;
            pm.createPdf = function () {
                var doc = create.apply(pm, arguments);
                doc.download = function (name) {
                    var file = String(name || 'document.pdf').replace(/[\\/:*?"<>|]+/g, '_');
                    doc.getBase64(function (data) {
                        Plugins.Filesystem.writeFile({ path: file, data: data, directory: 'CACHE' })
                            .then(function (written) { return Plugins.Share.share({ title: file, files: [written.uri] }); })
                            .catch(function (e) {
                                var msg = (e && e.message) || String(e);
                                if (!/cancel/i.test(msg)) console.error('[dg-pdf] could not share the PDF:', msg);
                            });
                    });
                };
                return doc;
            };
            pm.__dgShared = true;
            return pm;
        }
        var current = patch(window.pdfMake);
        try {
            Object.defineProperty(window, 'pdfMake', {
                configurable: true,
                get: function () { return current; },
                set: function (v) { current = patch(v); },
            });
        } catch (e) { /* a non-configurable global: leave pdfmake as it is */ }
    })();

    // The Memo page's "download audio": it makes a blob and clicks <a download>, which an Android WebView ignores (nothing happens).
    // Same answer as for the PDFs above: the file goes to the cache and the system share sheet opens, where it is saved to Files,
    // Drive, sent to a chat. memo.js declares saveMemoMp3 as a global function; it is replaced once the page has loaded.
    (function shareMemoMp3() {
        var Plugins = window.Capacitor && window.Capacitor.Plugins;
        if (!Plugins || !Plugins.Filesystem || !Plugins.Share) return;
        function patch() {
            if (typeof window.saveMemoMp3 !== 'function' || window.saveMemoMp3.__dgShared) return;
            var wrapped = function (blob, text) {
                var clean = String(text || '').trim().replace(/[\/\\?%*:|"<>.,;!\u2014]/g, '');
                var name = (clean ? clean.split(/\s+/).slice(0, 4).join('_') : 'meditation') + '.mp3';
                var reader = new FileReader();
                reader.onload = function () {
                    var data = String(reader.result).split(',')[1];
                    Plugins.Filesystem.writeFile({ path: name, data: data, directory: 'CACHE' })
                        .then(function (written) { return Plugins.Share.share({ title: name, files: [written.uri] }); })
                        .catch(function (e) {
                            var msg = (e && e.message) || String(e);
                            if (!/cancel/i.test(msg)) console.error('[dg-memo] could not share the audio:', msg);
                        });
                };
                reader.readAsDataURL(blob);
            };
            wrapped.__dgShared = true;
            window.saveMemoMp3 = wrapped;
        }
        if (document.readyState === 'complete') patch();
        else window.addEventListener('load', patch);
    })();

    // ---------------------------------------------------------------------------------------
    // Native route handoff: App Shortcuts and dhamma.gift deep links
    // ---------------------------------------------------------------------------------------

    // MainActivity cannot loadUrl() a deep path: Capacitor's asset server has no file behind
    // /toc/pli-tv-bu-pm (only index.html at the root — the same reason a raw reload of a
    // pushState'd URL 404s). It passes the real target as ?_nativeRoute=... on the root URL
    // instead, and this rewrites the visible location to it BEFORE the page's own bootstrap
    // script reads window.location (that runs on DOMContentLoaded, this runs at parse time).
    // Lives here rather than in dg-node's app.js because it is native-only glue — on the site
    // nothing ever produces this parameter.
    // Set right before a reload that a live shortcut/deep-link tap causes (followLiveDeepLinks
    // below), and cleared at the end of this function once that reload's own parse-time handling
    // is done — declared up here, not down by its other use, so both can see it. It exists only to
    // survive Capacitor's own known redelivery of the SAME appUrlOpen event to the page the FIRST
    // delivery just opened (see followLiveDeepLinks) — a moment, not the rest of the session. Left
    // to linger for the whole session (as it used to, never cleared), a SECOND, perfectly ordinary
    // tap of the identical shortcut later on matched the same stamp and was silently swallowed —
    // "шорткаты работают через раз" (dg-node #51): the first tap after launch worked, every later
    // tap of that same one quietly did nothing.
    var HANDLED_KEY = 'dg.deeplink.handled';

    (function rewriteNativeShortcutRoute() {
        var params = new URLSearchParams(location.search);
        var route = params.get('_nativeRoute');
        if (!route) return;
        // A tapped link may be one of the site's legacy reader URLs (/read/?q=MN1 from
        // SuttaCentral, /d/?q=mn5 from Gemini). On the site a 301 turns those into real routes;
        // here there is no server to issue one, so the same table does it before anything else
        // looks at the route — otherwise EXTERNAL_ROUTES below sends /memorize/?q=mn1 out to the
        // browser, and everything else lands on a path the SPA cannot render.
        // MainActivity builds this parameter itself from the intent's URL, so this is the only
        // point Android's App Links pass through; src/deep-link.js owns the mapping and covers
        // iOS, where the same link arrives as a Universal Link instead.
        if (typeof window.dgLegacyRoute === 'function') route = window.dgLegacyRoute(route);
        // One leading slash: "//x/y" (https://dhamma.gift//x/y, dhammagift://route//x) is another ORIGIN to replaceState, which
        // throws, and the throw stopped this whole file (Back, links, sign-in) until the next page load.
        route = route.replace(/^[\/\\]+/, '/');
        // Two of the four App Shortcuts (Dictionary, Memo — same set as dg-twa's and the site
        // manifest's) name pages this app does not contain: /dict and /memo are rendered by the
        // server, /login and /docs were never bundled. Rewriting the URL for them would land the
        // reader on the search page (a path Capacitor cannot resolve falls back to index.html), so
        // they go to the real site in the device's own browser — the same treatment their links get
        // when tapped inside the page (NOT_BUNDLED_RE below). /uposatha-calendar is the same case:
        // the calendar has its own app (gift.dhamma.uposatha) and its own page, this bundle has
        // neither — a dhamma.gift/uposatha-calendar link (the bot's calendar button) opened search.
        // The literal origin, not ONLINE_ORIGIN: that var is declared further down and would still
        // be undefined here, since this runs at parse time.
        // Settings are a sheet of the home page, not a page here: dhamma.gift/settings/ opened the search for "settings"
        // (owner 2026-11-07). The home page with #dg-settings opens the sheet (dg-node home.js).
        var settingsRoute = /^\/(ru\/)?settings\/?(?:[?#]|$)/.exec(route);
        if (settingsRoute) {
            var ru = settingsRoute[1] || /[?&]lang=ru\b/.test(route);
            try { history.replaceState(history.state, '', '/' + (ru ? '?lang=ru' : '') + '#dg-settings'); } catch (e) { /* stays home */ }
            return;
        }
        var EXTERNAL_ROUTES = /^\/(ru\/)?(dict|memorize|docs|uposatha-calendar|apps)(\/|\?|$)/; // login is bundled now (below)
        var first = /^\/(?:ru\/)?([^\/?#]+)/.exec(route);   // or any page the site serves itself (DG_SITE_PREFIXES, build-assets.js)
        if (EXTERNAL_ROUTES.test(route) || (first && (window.DG_SITE_PREFIXES || []).indexOf(first[1]) !== -1)) {
            openExternal((window.DG_ONLINE_ORIGIN || 'https://dhamma.gift') + route);
            return;
        }
        // A page under /assets (the line-by-line editor, the trainers, a materials page) is a file, not an SPA route: the bundled
        // ones open as themselves, the rest on the site. Put on the search page's address instead, its query was read as a
        // text id - the editor's link (…/assets/lbl.html?…mn10) opened mn10 in the reader (owner, 2026-10-31).
        var asset = /^\/(?:ru\/)?(assets\/[^?#]*)/.exec(route);
        if (asset) {
            var file = '/' + asset[1] + (/\/$/.test(asset[1]) ? 'index.html' : '');
            if ((window.DG_BUNDLED_PAGES || []).indexOf(file) !== -1) location.replace(file + route.slice(asset[0].length));
            else openExternal((window.DG_ONLINE_ORIGIN || 'https://dhamma.gift') + route);
            return;
        }
        // The memorisation app IS bundled now (build-assets.js copies siteroot/memo), and it is a
        // real file: Capacitor cannot resolve the /memo/ directory, so the shortcut points at it.
        // Pages of their own (not SPA routes) are loaded as files. replaceState only renamed the address
        // and left the home page on screen: the Memo shortcut and a dhamma.gift/memo link opened search.
        // Settings is a page of its own too (settings/index.html, no /ru/ copy): without it,
        // dhammagift://route/settings reached the router as the search word "settings".
        // /memo, /memo/ and /memo/index.html alike, with the query and hash kept: the site's own memo links are
        // /memo/index.html?text=… (the reader's "Memorize", a shared card), and the old /\/?$/ matched none of them —
        // the link opened search and the text was lost (owner 2026-11-04, Trello 4T39JhsG).
        var page = /^\/(?:(ru\/)?(memo|login)|(settings))(?:\/(?:index\.html)?)?(?=[?#]|$)/.exec(route);
        if (page) {
            location.replace((page[3] ? '/settings/index.html' : '/' + (page[1] || '') + page[2] + '/index.html') + route.slice(page[0].length));
            return;
        }
        try {
            history.replaceState(null, '', route);
        } catch (e) {
            console.log('[dg-route] not a route of this page: ' + route);
        }
        // Past the one moment a redelivered event could land on THIS same reload (see HANDLED_KEY
        // above) — safe now to let the next distinct tap of the same shortcut through.
        try { sessionStorage.removeItem(HANDLED_KEY); } catch (e) { /* private mode */ }
    })();

    // ---------------------------------------------------------------------------------------
    // dhammagift:// — the app's own URL scheme (docs/DEEP_LINKS.md)
    // ---------------------------------------------------------------------------------------

    // Two ways one arrives, one mapping for both (src/deep-link.js, loaded before this file):
    //
    //   * Android's MainActivity cannot hand a custom-scheme URL to the page directly (the asset
    //     server has no file behind /mn1), so it loads the root with ?_deepLink=<the url> and this
    //     rewrites the location to what the mapping returns — same trick as _nativeRoute above, and
    //     the same reason it has to happen at parse time, before the SPA's bootstrap reads
    //     window.location. Android's Google-login return does NOT come through here: it travels in
    //     intent extras, which no URL carries (see MainActivity.handleIntent).
    //   * iOS has no such handoff: a custom scheme arrives through the SceneDelegate, and Capacitor's
    //     App plugin turns it into an appUrlOpen event. That covers both a cold launch and a link
    //     tapped while the app is already running, which is why the listener below uses
    //     location.replace() — the app is up and the SPA is already initialised.
    (function followIncomingDeepLink() {
        if (!window.dgDeepLinkToLocalUrl) return;
        var raw = new URLSearchParams(location.search).get('_deepLink');
        if (!raw) return;
        var target = window.dgDeepLinkToLocalUrl(raw);
        // Not ours, or an auth return without its token: leave the page where it is rather than
        // navigating somewhere meaningless.
        if (target) location.replace(target);
    })();

    // The offline layer's progress card is driven by dg:dl-progress events, and while
    // DgDownloadPlugin does the transfer and the unpacking (src/platform.js's prepareArchive) those
    // bytes cross on the native side — so the plugin's own events are forwarded in the same shape:
    // "progress" is the download, "unpack" is the card's import phase ("Unpacking and applying").
    // Deliberately NOT the plugin's "done": the library is usable once the worker has opened the
    // file, and the worker reports that itself a moment later.
    (function bridgeNativeDownloadProgress() {
        var Plugins = window.Capacitor && window.Capacitor.Plugins;
        var D = Plugins && Plugins.DgDownload;
        if (!D || typeof D.addListener !== 'function') return;
        function forward(phase) {
            return function (e) {
                var detail = e || {};
                window.dispatchEvent(new CustomEvent('dg:dl-progress', { detail: {
                    phase: phase,
                    loaded: detail.loaded || 0,
                    total: detail.total || 0,
                    done: false,
                } }));
            };
        }
        D.addListener('progress', forward('download'));
        D.addListener('unpack', forward('import'));
    })();

    (function followLiveDeepLinks() {
        var CapApp = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
        if (!CapApp || typeof CapApp.addListener !== 'function' || !window.dgDeepLinkToLocalUrl) return;
        CapApp.addListener('appUrlOpen', function (event) {
            // An https link is a Universal Link (iOS) or a verified App Link (Android). Android's
            // MainActivity has already turned that intent into a load of its own (its VIEW filter,
            // MainActivity.handleIntent); acting on the same event here too would navigate twice to
            // the same route. On iOS nothing else handles it, so this is where it must be acted on.
            if (/^https?:/i.test((event && event.url) || '') &&
                window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'android') return;
            // Remembered before anything else: the page the mapping opens is a NEW load, so this is
            // the only place that sees the raw URL, and a test that cannot tell "never arrived" from
            // "arrived and mapped to nothing" is a test nobody can act on.
            try {
                var seen = JSON.parse(localStorage.getItem('dg.deeplink.seen') || '[]');
                seen.push(maskToken(event && event.url));
                localStorage.setItem('dg.deeplink.seen', JSON.stringify(seen.slice(-10)));
            } catch (e) { /* private mode */ }
            var target = window.dgDeepLinkToLocalUrl(event && event.url);
            if (!target) return;
            // Capacitor retains the event until a listener consumes it, so the page the mapping just
            // opened is handed the SAME url again — navigating again would be a reload loop.
            // The stamp counts for a moment only: a shortcut to Memo or Settings leaves this page before the clean-up above, and a
            // second tap of it later in the same run did nothing.
            var stamp = maskToken(event && event.url), now = Date.now();
            try {
                var last = (sessionStorage.getItem(HANDLED_KEY) || '').split(' ');
                if (last[1] === stamp && now - last[0] < 10000) return;
                sessionStorage.setItem(HANDLED_KEY, now + ' ' + stamp);
            } catch (e) { /* private mode: worst case one extra navigation */ }
            // location.href, not location.replace(): .replace() also REPLACES the current history
            // entry, so wherever the reader was reading was simply gone, with nothing a back-swipe
            // could return to (dg-node #51: "не работает назад"). A real navigation still reloads
            // the document (rewriteNativeShortcutRoute above then runs on it, same as a cold
            // start), but pushes a new entry instead of erasing the one before it.
            location.href = target;
        });
    })();

    // The reader pushState's clean URLs like /sn22.56. Going Back to one from another document
    // (Log in, Memo) or reloading it makes Capacitor load that path as a file: the dot reads as an
    // extension and the WebView shows ERR_INVALID_RESPONSE. On the way out, park the entry on the
    // root with the same _nativeRoute handoff, which the page rewrites back on load (above).
    window.addEventListener('pagehide', function () {
        var last = location.pathname.split('/').pop();
        if (last.indexOf('.') === -1 || /\.html?$/.test(last)) return;
        history.replaceState(history.state, '', '/?_nativeRoute=' + encodeURIComponent(location.pathname + location.search + location.hash));
    });

    // ---------------------------------------------------------------------------------------
    // Dynamic shortcuts: "recently read" in the launcher's long-press menu
    // ---------------------------------------------------------------------------------------

    // The one capability the web platform does not have (see docs/OFFLINE_PWA_PLAN.md and
    // docs/PWA_SHORTCUTS.md): a web manifest's shortcuts are static and a TWA/PWA cannot reach
    // ShortcutManager at all. Native cannot read localStorage, so the page reads its own history
    // and hands over a ready list — one small bridge (android/.../DgShortcutsPlugin.java).
    // Three slots (owner, 2026-09-24). The launcher's long-press menu shows four entries in total,
    // and res/xml/shortcuts.xml now declares exactly ONE static one (Favorites & History) so three
    // "recently read" texts fit — with four statics only two did, which is the report this answers
    // ("должны быть 3 пункта под историю... почему-то всё ещё два"). iOS the same since 2026-10-12: it
    // shows four quick actions in total, and Info.plist now declares the one static entry too.
    var SHORTCUTS_MAX = window.DG_SHORTCUTS_MAX = 3;
    // Settings switch "Recent texts in app shortcuts" (dg-app-full#4). 'off' disables them; any
    // other value (including none) keeps the default, on. Static shortcuts are unaffected.
    var SHORTCUTS_FLAG = 'dgDynamicShortcuts';

    function isRu() {
        return (localStorage.getItem('dhammaLanguage') || localStorage.getItem('siteLanguage') || 'en') === 'ru';
    }

    function readJson(key) {
        try { return JSON.parse(localStorage.getItem(key)) || []; } catch (e) { return []; }
    }

    // Any same-site URL becomes an in-app route (path + query + hash). History entries store a
    // full or relative URL; the app's own origin is https://localhost, so the check is on the
    // real host, not on location.
    function toRoute(url) {
        if (!url) return null;
        try {
            var u = new URL(url, 'https://dhamma.gift/');
            if (!/(^|\.)dhamma\.gift$/.test(u.hostname)) return null;
            return u.pathname + u.search + u.hash;
        } catch (e) { return null; }
    }

    // Is this route a text (or a book inside the navigator), i.e. something worth putting in the
    // launcher? Deliberately strict: a shortcut must reopen something the reader was READING.
    // Excluded, with the owner's own examples: search queries (/?q=…), SPA commands typed into the
    // search box (which land in history as "/toc", "/bupm"), the quick modal (/4as), the memo app
    // (/memo, whose recordings showed up as "запись1") and every static page under /assets.
    // Searches count too now (owner, 2026-09-30: "в шорткатах нет истории поиска"). They were left out
    // while the history also caught commands and failed queries ("toc / bupm / запись1"); since
    // settings.js writes only a search that found something or a text that loaded, a one-segment
    // route in the history (/metta, /kāyagatā) is a real search. Bare commands stay out.
    var NOT_A_SEARCH = /^\/(toc|bupm|history|dict|random|4as)$/i;
    function isTextRoute(route) {
        var path = String(route || '').split('?')[0].split('#')[0];
        if (/^\/(assets|memo|memorize|settings|offline|login|search|reader)\b/.test(path)) return false;
        if (path === '/' || path === '/4as' || /^\/4as\/\d$/.test(path)) return false;
        // A text id starts with letters and carries digits somewhere: /dn22, /sn56.11,
        // /pli-tv-bu-vb-pj1, /dn22:2.2 — and /toc/<book> for a whole book.
        if (/^\/toc\/[a-z0-9-]+$/i.test(path)) return true;
        if (/^\/[a-z][a-z-]*\d/i.test(path)) return true;
        // A search: one path segment that is not a command.
        return /^\/[^\/]+$/.test(path) && !NOT_A_SEARCH.test(path);
    }

    // The three entries the settings switch turns off when it is on. They used to be STATIC
    // shortcuts in res/xml/shortcuts.xml, and three statics there cost exactly the slots the recent
    // texts need: the launcher counts DECLARED shortcuts against its four-entry menu even when they
    // are disabled at runtime, which is why "three recently read" kept coming out as two. One static
    // entry is declared there now (Favorites & History) and this trio is pushed instead — each with
    // the drawable it had while it was static (res/drawable-*/shortcut_N.png, the files dg-twa
    // shipped), because a dynamic shortcut must be handed an icon and without one every entry got
    // the app's own mark. Owner: "если опция выключена то были правильные иконки".
    //
    // Labels are not translated, same as the site manifest and as these were in strings.xml before.
    var PROGRAMMED = [
        { id: 'toc', label: 'Table of Contents', route: '/toc', icon: 'shortcut_2' },
        { id: 'memo', label: 'Memo', route: '/memo', icon: 'shortcut_3' },
        { id: 'dictionary', label: 'Dictionary', route: '/dict', icon: 'shortcut_1' }
    ];

    function collectRecent() {
        var items = [];
        var seen = {};
        function push(id, label, route, rank) {
            if (!route || seen[route]) return;
            seen[route] = 1;
            items.push({ id: id, label: String(label || route), route: route, rank: rank });
        }

        // Only "recently read". Contents and Favorites used to be pinned here with ranks 0/1, on the
        // assumption that Android lists dynamic shortcuts above static ones — on the owner's launcher
        // it is the other way round, so the pinned pair ended up below Dictionary/Memo instead of
        // above them. They are static shortcuts now (res/xml/shortcuts.xml, in the owner's order);
        // this list adds the texts the reader actually opened, up to SHORTCUTS_MAX, after them.
        readJson('dg_favorites').forEach(function (fav) {
            if (!fav) return;
            var route = (fav.path && fav.search) ? (fav.path + fav.search) : ('/' + (fav.slug || ''));
            if (fav.id && fav.id !== fav.slug && route.indexOf('#') === -1) route += '#' + fav.id;
            if (!isTextRoute(route)) return;
            push('dg-recent-fav-' + items.length, fav.title || fav.slug, route, 10 + items.length);
        });
        // History entries are [displayText, url, timestamp] (settings-bundle.js).
        readJson('localSearchHistory').forEach(function (entry) {
            if (!entry || !entry[1]) return;
            var route = toRoute(entry[1]);
            if (!isTextRoute(route)) return;
            push('dg-recent-' + items.length, entry[0], route, 10 + items.length);
        });
        // Lowest rank first; the pinned two carry 0/1 and everything else starts at 10.
        items.sort(function (a, b) { return (a.rank || 0) - (b.rank || 0); });
        return items.slice(0, SHORTCUTS_MAX);
    }

    // Whichever set the settings switch asks for — one function, so the menu can never show a
    // mixture and there is one place to read what the switch actually does.
    function collectShortcuts() {
        if (localStorage.getItem(SHORTCUTS_FLAG) === 'off') {
            return PROGRAMMED.map(function (p, i) {
                return { id: 'dg-programmed-' + p.id, label: p.label, route: p.route, icon: p.icon, rank: i };
            });
        }
        return collectRecent();
    }

    function pushDynamicShortcuts() {
        var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.DgShortcuts;
        if (!plugin || typeof plugin.set !== 'function') return; // plain browser / older build
        // Pushed even when empty ON PURPOSE: that is what clears the junk already on the device.
        // Shortcuts set by an earlier build (bare commands, memo recordings) stay in the launcher
        // until setDynamicShortcuts() replaces the list, so skipping the call when there is nothing
        // new left the owner staring at "toc / bupm / история / запись1" forever.
        //
        // No "programmed" flag any more: the one static entry is always visible and never disabled,
        // and everything else is this list — which is what gives the recent texts all three slots.
        var items = collectShortcuts();
        Promise.resolve(plugin.set({ items: items })).catch(function (e) {
            console.log('[dg-shortcuts] set failed:', (e && e.message) || e);
        });
    }

    var CapAppForShortcuts = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
    if (CapAppForShortcuts) {
        pushDynamicShortcuts();
        // Refreshed when the reader leaves the app: cheap, and by then the session's history is
        // complete — pushing on every navigation would rewrite the launcher menu constantly.
        CapAppForShortcuts.addListener('appStateChange', function (state) {
            if (!state.isActive) pushDynamicShortcuts();
        });
        // Also once shortly after load: the first visit of a session has nothing in history yet,
        // so the appStateChange above would only ever fire with an empty list.
        setTimeout(pushDynamicShortcuts, 4000);
    }

    // ---------------------------------------------------------------------------------------
    // Sharing out: the Web Share API, backed by the native share sheet
    // ---------------------------------------------------------------------------------------

    // A link shared or copied out of the app has to work for whoever receives it. The page's own
    // origin is https://localhost, which exists only inside this app (issue #8: a shared
    // "https://localhost/an3.1:1.1?s=…"). Every way out — the share sheet, the clipboard API and a
    // plain copy — carries the real site's address instead.
    var APP_ORIGIN_RE = new RegExp(location.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    function toSiteUrls(text) {
        return typeof text === 'string' ? text.replace(APP_ORIGIN_RE, 'https://dhamma.gift') : text;
    }

    // The WebView's own navigator.share is preferred when it exists (it was unreliable across
    // builds, hence the fallback); either way the shared data is rewritten first. Capacitor's Share
    // plugin goes through the platform's own sheet (Android ACTION_SEND chooser).
    (function installWebShare() {
        var Share = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Share;
        var nativeShare = typeof navigator.share === 'function' ? navigator.share.bind(navigator) : null;
        if (!nativeShare && !(Share && typeof Share.share === 'function')) return;
        try {
            Object.defineProperty(navigator, 'share', {
                configurable: true,
                writable: true,
                value: function (data) {
                    var p = data || {};
                    var out = { title: p.title, text: toSiteUrls(p.text), url: toSiteUrls(p.url) };
                    if (nativeShare) return nativeShare(out);
                    return Share.share({ title: out.title, text: out.text, url: out.url, dialogTitle: out.title })
                        .then(function () { return undefined; });
                },
            });
        } catch (e) {
            console.log('[dg-share] could not install navigator.share:', (e && e.message) || e);
        }
    })();

    (function rewriteCopiedLinks() {
        var cb = navigator.clipboard;
        if (cb && typeof cb.writeText === 'function') {
            var write = cb.writeText.bind(cb);
            try { cb.writeText = function (text) { return write(toSiteUrls(text)); }; } catch (e) { /* read-only */ }
        }
        // copyToClipboard.js falls back to execCommand('copy') on a selection: fixed on the way out.
        document.addEventListener('copy', function (e) {
            var el = document.activeElement;
            var sel = (el && /^(TEXTAREA|INPUT)$/.test(el.tagName) && typeof el.selectionStart === 'number')
                ? el.value.slice(el.selectionStart, el.selectionEnd)
                : String(window.getSelection ? window.getSelection() : '');
            var fixed = toSiteUrls(sel);
            if (!sel || fixed === sel || !e.clipboardData) return;
            e.clipboardData.setData('text/plain', fixed);
            e.preventDefault();
        }, true);
    })();

    // ---------------------------------------------------------------------------------------
    // Download progress in the status bar
    // ---------------------------------------------------------------------------------------

    // Backgrounding the app is exactly when the reader loses the progress card (and when Android
    // is most willing to consider the process idle), so the same numbers the page already has go
    // to an ongoing notification with a real progress bar — DgProgressPlugin.java. Nothing is
    // downloaded here: the transfer still runs in the page's own worker (WorkManager cannot write
    // to OPFS — see docs/OFFLINE_PWA_PLAN.md), this only mirrors dg:dl-progress natively.
    (function bridgeDownloadProgress() {
        var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.DgProgress;
        if (!plugin || typeof plugin.update !== 'function') return;

        var lastSent = 0;
        var active = false;

        function mb(bytes) { return Math.round((bytes || 0) / 1048576) + ' MB'; }
        function isRu() {
            return (localStorage.getItem('dhammaLanguage') || localStorage.getItem('siteLanguage') || 'en') === 'ru';
        }

        function clear() {
            if (!active) return;
            active = false;
            Promise.resolve(plugin.clear()).catch(function () { /* nothing to clear */ });
        }

        window.addEventListener('dg:dl-progress', function (event) {
            var detail = event.detail || {};
            if (detail.done) {
                // Installed: say so instead of just making the notification vanish.
                if (typeof plugin.finish === 'function') {
                    active = false;
                    Promise.resolve(plugin.finish({ title: 'Dhamma.gift', text: window.dgAppText('the-library-is-ready-read-offline', isRu(), 'Библиотека готова. Читайте без сети.', 'The library is ready. Read offline.') })).catch(function () {});
                } else clear();
                return;
            }
            // The native download (DgDownloadService) posts its own notification, also with the page frozen: no second one.
            if (window.dgNativeDownload) return;
            var percent = detail.total ? Math.min(100, Math.round((detail.loaded / detail.total) * 100)) : -1;
            var now = Date.now();
            // The worker posts every ~200ms; that is right for a smooth in-page bar and far too
            // often for the notification manager. ~1/s, plus always the last one (100%).
            if (percent >= 0 && percent < 100 && now - lastSent < 900) return;
            lastSent = now;
            active = true;
            var text;
            if (detail.phase === 'apply' && percent >= 0) {   // the packs on the device, one bar over all of them (db-worker.js applyPacks)
                text = isRu() ? 'Распаковка и применение — ' + percent + '%' : 'Unpacking and applying — ' + percent + '%';
            } else if (detail.phase === 'import' || detail.phase === 'apply') {
                text = window.dgAppText('unpacking-and-applying', isRu(), 'Распаковка и применение…', 'Unpacking and applying…');
            } else if (percent >= 0) {
                text = isRu()
                    ? 'Загрузка офлайн-библиотеки — ' + percent + '% (' + mb(detail.loaded) + ' из ' + mb(detail.total) + ')'
                    : 'Downloading the offline library — ' + percent + '% (' + mb(detail.loaded) + ' of ' + mb(detail.total) + ')';
            } else {
                text = isRu()
                    ? 'Загрузка офлайн-библиотеки — ' + mb(detail.loaded)
                    : 'Downloading the offline library — ' + mb(detail.loaded);
            }
            Promise.resolve(plugin.update({ title: 'Dhamma.gift', text: text, percent: percent }))
                .catch(function () { /* permission denied — the page's own card still shows it */ });
        });

        // The ways a transfer stops without a `done` event: the reader pressed ×, the copy turned
        // out unusable, the library was deleted, or the download was declined. app.js dispatches
        // all four.
        ['dg:offline-cancelled', 'dg:offline-invalid', 'dg:offline-deleted', 'dg:download-declined']
            .forEach(function (name) { window.addEventListener(name, clear); });

        // Safety net for a page that went away mid-transfer (process killed): a stale
        // "downloading" notification the reader cannot dismiss is worse than none at all.
        setInterval(function () { if (active && Date.now() - lastSent > 180000) clear(); }, 60000);
    })();

    // ---------------------------------------------------------------------------------------
    // "This needs the internet" — warn, and hand the reader to a browser that has it
    // ---------------------------------------------------------------------------------------

    // Reader modes such as ?mode=devanagari transform the script ON THE SERVER, and the app has no
    // server: its origin is https://localhost. The offline shim therefore forwards that request to
    // dhamma.gift, and with no connection it fails — which used to be a toast ("Failed to fetch")
    // and nothing else. Owner's ask: "сможешь его пробрасывать в браузер и предупреждать если кто в
    // оффлайн откроет, что нужен интернет для этого режима?" — so: say which mode needs what, and
    // offer to open the same text in the device's own browser, where the site is online and the
    // conversion works.
    //
    // Once per URL: the reader is looking at one text, and a dialog that reappears on every retry
    // (the reader may hit it for language and script in the same view) would be worse than the
    // original problem.
    // /api/text/<id>?<query> -> <origin>/<id>?<query>. Anything else is passed through unchanged.
    function readerUrlFor(url) {
        try {
            var u = new URL(url);
            var m = u.pathname.match(/^\/api\/text\/(.+)$/);
            if (!m) return url;
            return u.origin + '/' + m[1] + (u.search || '');
        } catch (e) {
            return url;
        }
    }

    (function offerBrowserForOnlineModes() {
        var Dialog = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Dialog;
        var seen = {};
        window.addEventListener('dg:online-only', function (event) {
            var detail = event.detail || {};
            var url = detail.url || '';
            if (!url || seen[url]) return;
            seen[url] = true;
            var ru = (localStorage.getItem('dhammaLanguage') || localStorage.getItem('siteLanguage') || 'en') === 'ru';
            // A data URL is not something a browser can show: /api/text/sn56.11?mode=devanagari
            // would open raw JSON in the reader's face. The reader's own address is derived from it
            // (same query, path = the sutta id), which is the page they actually asked for — and the
            // site applies the mode itself there.
            url = readerUrlFor(url);
            var what = detail.reason === 'script'
                ? (window.dgAppText('script-conversion-is-done-on-the-server', ru, 'Конвертация системы письма выполняется на сервере', 'Script conversion is done on the server'))
                : (window.dgAppText('this-language-is-not-part-of-the-offline', ru, 'Этот язык не входит в офлайн-библиотеку', 'This language is not part of the offline library'));
            var message = what + '. ' + (window.dgAppText('it-needs-an-internet-connection-open-thi', ru, 'Нужен интернет. Открыть этот текст в браузере?', 'It needs an internet connection. Open this text in the browser?'));
            // No Dialog plugin (plain browser, or an older build): fall back to opening it — the
            // reader asked for a mode that only the site can serve.
            if (!Dialog || typeof Dialog.confirm !== 'function') { openExternal(url); return; }
            Dialog.confirm({
                title: window.dgAppText('internet-required', ru, 'Нужен интернет', 'Internet required'),
                message: message,
                okButtonTitle: window.dgAppText('open-in-browser', ru, 'Открыть в браузере', 'Open in browser'),
                cancelButtonTitle: window.dgAppText('stay-here', ru, 'Остаться', 'Stay here'),
            }).then(function (res) {
                if (res && res.value) openExternal(url);
            }).catch(function () { /* dismissed */ });
        });
    })();

    // The status-bar strip is the site's own dark navbar band, always (issue #15): it is the
    // window background now (android/app/src/main/res/values/{colors,styles}.xml), so there is
    // nothing for this file to switch — the old per-theme StatusBar calls repainted it white in
    // the light theme and set dark icons on it, both wrong for a band that never changes.

    function openExternal(url) {
        var Browser = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser;
        // A Custom Tab only shows web pages. An app link (the lookup popup's dttp://, goldendict://,
        // dpd://, mdict:// dictionaries, mailto:) is an Android intent: a plain navigation hands it
        // to Capacitor, which launches it.
        // Never a script, a file or another app's intent: a link in a text must not reach those.
        var scheme = '';
        try { scheme = new URL(url, location.href).protocol; } catch (e) { return; }
        if (/^(javascript|data|file|content|intent):$/.test(scheme)) { console.warn('[dg-link] refused: ' + scheme); return; }
        if (!/^https?:/i.test(url)) { window.location.href = url; return; }
        if (Browser) Browser.open({ url: url });
        else window.location.href = url; // plain-browser fallback (local dev/testing, no Capacitor runtime)
    }

    // memo/login/docs are same-ORIGIN paths (https://localhost/docs/...) but not actually
    // bundled content — a plain origin check alone calls them "not external" and lets
    // window.open() below try to open them locally, 404ing silently in a blank new tab/window.
    // Shared with the click listener further down so both agree on what "not bundled" means.
    // /memo is NOT here any more: it ships inside the app (see copyMemoApp in build-assets.js).
    // /memorize is: that is the legacy PHP reader in memorisation mode, and it cannot run here.
    // read/d/rev/frev/ml, r.php, history.php: the legacy PHP reading modes the menus link to, never bundled.
    // documents (PDFs), legacy.suttacentral.net, th, assets/br and the timers are site-only too.
    // theravada.ru / tipitaka.theravada.su: the site's local mirrors behind the results' "Ru" links (openRu.js).
    // uposatha-calendar: a page of the site (and of its own app), never bundled here.
    // apps: the site's store links page (all three apps), where its Google Play links point.
    var NOT_BUNDLED_RE = /^\/(ru\/)?(dict|memorize|docs|uposatha-calendar|apps|read|d|rev|frev|ml|documents|legacy\.suttacentral\.net|th|theravada\.ru|theravada\.rf|tipitaka\.theravada\.su)(\/|$)|^\/(ru\/)?(r|history)\.php$|^\/(ru\/)?assets\/(br|repeat-timer|pomodoro-timer)(\/|$)/;

    // Where a link has to go outside this WebView, or null when it opens here. /4nt (the edition
    // comparison) is never bundled; its online copy is s.dhamma.gift without the /4nt prefix, the
    // mapping megareader.js and search-render.js already use — the reader's and the results'
    // "Compare" menus keep the local /4nt path on https://localhost and opened nothing.
    function onlineUrlFor(url) {
        try {
            var u = new URL(url, location.href);
            if (u.origin !== location.origin) return /^javascript:/i.test(u.href) ? null : u.href;
            if (/^\/4nt(\/|$)/.test(u.pathname)) return 'https://s.dhamma.gift' + u.pathname.replace(/^\/4nt/, '') + u.search + u.hash;
            if (NOT_BUNDLED_RE.test(u.pathname)) return ONLINE_ORIGIN + u.pathname + u.search + u.hash;
            // Any other page the site serves itself, read from dg-node at build time (/api-docs, /research, /help ...): the
            // search would take its name for a query (owner, 2026-10-29: dhamma.gift/api-docs/ opened the search).
            var first = /^\/(?:ru\/)?([^\/]+)/.exec(u.pathname);
            if (first && (window.DG_SITE_PREFIXES || []).indexOf(first[1]) !== -1) return ONLINE_ORIGIN + u.pathname + u.search + u.hash;
            // Old help pages the site redirects to the docs (list baked in by build-assets.js).
            if ((window.DG_SITE_ONLY_PATHS || []).indexOf(u.pathname) !== -1) return ONLINE_ORIGIN + u.pathname + u.search + u.hash;
        } catch (e) { /* not a URL */ }
        return null;
    }

    function isExternal(url) {
        return onlineUrlFor(url) !== null;
    }
    // Reachable from a test: whether a link leaves this WebView (the browser, or the site) is the
    // app's own decision — NOT_BUNDLED_RE plus the baked site-only list — and a link checker that
    // re-implements it would either duplicate the rule or, worse, call a correctly-routed link
    // broken (its first version reported /r.php, which this predicate sends to the site on purpose).
    window.dgIsExternalUrl = isExternal;

    // mirror-link.js (public/overrides/js/mirror-link.js) already resolves 4nt/TBW/Th.ru/Th.su
    // etc. to the right URL (local mirror vs. online fallback — this app never bundles the local
    // mirrors, so it always resolves online, see TODO.md) — it just does the actual opening via
    // A same-origin destination must be navigated INSIDE this WebView, the SPA way: pushState and
    // let index.html's own popstate handler render the view. Doing it as a real navigation
    // (target="_blank", window.open, location.href) asks Capacitor for a second WebView or a fresh
    // document, and this app's origin has no server behind those paths: the reader got Chrome's
    // "Webpage not available — https://localhost/sn56.48:1.4 could not be loaded because
    // net::ERR_INVALID_RESPONSE", and that window had no back handling at all, so the only way out
    // was killing the app (owner, screenshots). Every search result link is target="_blank", so
    // this was the normal way to open a text, not an edge case.
    function openInPlace(url) {
        var ext = onlineUrlFor(url);
        if (ext) { openExternal(ext); return true; }
        var dirIndex = bundledIndexFor(url);
        if (dirIndex) { location.href = dirIndex; return true; }
        try {
            var pm = /^\/(ru\/)?(bi)?pm\.php$/.exec(new URL(url, location.href).pathname);
            if (pm) url = '/toc/' + (pm[2] ? 'bipm' : 'pm');
            var u = new URL(url, location.href);
            // A real file (a bundled page such as /assets/common/history.html or
            // /settings/index.html) is an ordinary navigation: the file exists, Capacitor serves
            // it, and back works because it is a normal history entry in the same WebView. A
            // pushState here would hand "assets/common/history.html" to the SPA router as a search
            // keyword instead.
            if (/\.html?$/i.test(u.pathname) || /^\/(assets|settings)\//.test(u.pathname)) {
                location.href = u.pathname + u.search + u.hash;
                return true;
            }
            // An open window (quick modal, drawer, sheet) owns a history entry in the app, and the
            // page treats ANY popstate as "back" and only closes it - the 4AS link in the quick
            // window ended on the page it was opened from. The router's own entry point routes
            // without a popstate (the settings sheet still needs the popstate to close itself).
            var sheet = window.DgHome && window.DgHome.isSettingsSheetOpen && window.DgHome.isSettingsSheetOpen();
            if (!sheet && typeof window.dgNavigateInternal === 'function' &&
                    window.dgNavigateInternal(u.pathname + u.search + u.hash)) return true;
            history.pushState({ dgNativeNav: true }, '', u.pathname + u.search + u.hash);
            window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
            return true;
        } catch (e) {
            return false;
        }
    }

    // target="_blank" on a same-origin link: capture phase, so no other handler navigates first.
    document.addEventListener('click', function (e) {
        // Opened already by the page's own capture handler on document (the results' text link, search-render.js):
        // a second open pushed a second history entry, and Back from the text needed two swipes (owner 2026-11-07).
        if (e.defaultPrevented) return;
        var a = e.target.closest ? e.target.closest('a[target="_blank"][href]') : null;
        if (!a) return;
        var href = a.getAttribute('href');
        if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
        // Cross-origin, /4nt and not-bundled sections go outside (openInPlace decides); a
        // target="_blank" link left to the WebView opened nothing — the lookup popup's
        // dict.dhamma.gift links were exactly that.
        e.preventDefault();
        // Immediate: stopPropagation leaves the other capture listeners on document, and the results' link handler
        // then opened the same text again.
        e.stopImmediatePropagation();
        openInPlace(href);
    }, true);

    // window.open()/location.href, which hits problem #1 above. Patching window.open here, rather
    // than editing mirror-link.js, keeps that file identical to the one the live site uses.
    // No realOpen any more: nothing is allowed to open a browser window inside the app's own
    // WebView (see openInPlace). External destinations go through the Browser plugin, same-origin
    // ones through the SPA router.
    window.open = function (url, target, features) {
        if (!url) {
            // mirror-link.js's openMirrorLink() opens a blank window SYNCHRONOUSLY first (so the
            // eventual navigation still counts as a direct response to the click, not a popup),
            // then sets its .location once the async local-vs-online check resolves — emulate
            // just enough of that shape for its own code to work unmodified.
            return { closed: false, set location(url) { openExternal(url); } };
        }
        if (isExternal(url)) {
            // mirror-link.js's own targets are already absolute (real cross-origin URLs); a
            // not-bundled path like "/docs/multitool" is same-origin and relative, so it has to
            // be resolved against the REAL site, not this app's own https://localhost, or the
            // Browser plugin would just try to open a Custom Tab on a host that doesn't exist
            // outside this app's own WebView.
            openExternal(onlineUrlFor(url));
            return null;
        }
        // Same-origin and bundled: in place, never a second WebView (see openInPlace).
        openInPlace(url);
        return null;
    };

    // memo (/memo/, /ru/memo/), login (/login, /ru/login) and the Help/Docs portal
    // (/docs/..., /ru/docs/...) are real site sections this app doesn't bundle — memo/login
    // never were part of the SPA this app copies (see TODO.md); docs (dg-docs, Docusaurus)
    // deliberately stays online-only too (owner: "докс — отдельная опция, скачивать/онлайн при
    // онбординге, чтобы АПК был меньше" — baking the ~23MB build into the APK for content that's
    // read occasionally, not offline-critical like search/reader, was the wrong tradeoff; a real
    // downloadable-docs option is a bigger separate feature — packaging+extracting a whole static
    // site at runtime, not a simple asset-list addition like everything else in build-assets.js —
    // left for later if actually wanted). All three have no local version to even attempt, unlike
    // mirror-link.js's targets, so they always go straight to the live site via a real browser
    // (target="_blank" on these same-origin-relative links would otherwise just try to navigate
    // the WebView to a path that doesn't exist locally — see build-assets.js/app.js's "/toc/..."
    // 404 comments).
    // Shared/copied links (toSiteUrls) stay on dhamma.gift; only the app's own trips follow a test origin.
    var ONLINE_ORIGIN = window.DG_ONLINE_ORIGIN || 'https://dhamma.gift';
    // Recordings (/assets/audio/..., the Pātimokkha recitations and others) are the site's, never bundled - half a gigabyte
    // in the legacy tree. Here a site-relative src asked the app's own origin, got index.html back and the player sat at
    // 0:00 (owner 2026-11-12, bhikkhunī Pātimokkha). Every audio/source pointing there is sent to the site instead.
    function siteAudio(root) {
        if (!root.querySelectorAll) return;
        root.querySelectorAll('audio[src^="/assets/audio/"], source[src^="/assets/audio/"]').forEach(function (el) {
            el.setAttribute('src', ONLINE_ORIGIN + el.getAttribute('src'));
            // the Pātimokkha's sources say audio/mp4 for mp3 files: the type is a hint the player may trust over the bytes
            if (el.tagName === 'SOURCE' && /\.mp3(\?|$)/i.test(el.getAttribute('src'))) el.setAttribute('type', 'audio/mpeg');
            var player = el.tagName === 'SOURCE' ? el.parentNode : el;
            // the player picks its address as soon as it is on the page - before this rewrite - and keeps it: pick again
            // (preload="none" stays: load() downloads nothing until play)
            if (player && player.load) player.load();
        });
    }
    (function watchAudio() {
        if (!document.body) { document.addEventListener('DOMContentLoaded', watchAudio); return; }
        siteAudio(document);
        // one query per batch of changes: the selector matches only the site-relative recordings, so it stays cheap
        new MutationObserver(function () { siteAudio(document); }).observe(document.body, { childList: true, subtree: true });
    })();
    window.dgSiteAudio = siteAudio;   // a test hook: the rule, not a copy of it

    // The place for the next start, on EVERY page of the app (the site's own scripts keep it only where they are loaded: the main
    // page, Memo, the tools; owner 2026-11-12: «открывать с последнего места, где бы человек ни остался»). The return itself is
    // the site's (smoothScroll.js resumeLastPlace, with Settings' «При запуске открывать»). Home when left on home.
    (function keepPlace() {
        if (window.top !== window) return;   // a preview over the page shares its storage, and is not the place
        function save() {
            if (!/^(https?|capacitor):$/.test(location.protocol) || /^\/(ru\/)?(login|settings)\//.test(location.pathname)) return;
            var home = /^\/(ru\/?)?$/.test(location.pathname) && !/[?&]q=/.test(location.search) && !location.hash;
            try { localStorage.setItem('dgLastRoute', JSON.stringify({ route: home ? '' : location.pathname + location.search + location.hash, at: Date.now() })); } catch (e) { /* private mode */ }
        }
        document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') save(); });
        window.addEventListener('pagehide', save);
    })();

    // A bundled directory (/memo/) is a folder with an index.html; Capacitor answers the folder URL
    // itself with the app's root index.html, so the reader got a search for "memo" instead.
    var BUNDLED_DIRS = ['/memo/', '/assets/diff/', '/login/'];
    function bundledIndexFor(url) {
        try {
            var u = new URL(url, location.href);
            if (u.origin !== location.origin) return null;
            var dir = u.pathname.replace(/^\/ru\//, '/').replace(/\/?$/, '/');
            if (BUNDLED_DIRS.indexOf(dir) === -1) return null;
            var ru = /^\/ru\/(memo|login)\b/.test(u.pathname) ? '/ru' : '';   // both have a Russian copy: the page's language is in its path
            return ru + dir + 'index.html' + u.search + u.hash;
        } catch (e) { return null; }
    }

    // Late, bubble-phase twin of the capture handler above: openDicts.js's openWithQuery() swaps a
    // javascript:void(0) href for the real one INSIDE the click, after the capture handler already
    // let the link go, and the WebView then opened nothing (the home sheets' dictionary rows).
    window.addEventListener('click', function (e) {
        if (e.defaultPrevented || !e.target.closest) return;
        var a = e.target.closest('a[target="_blank"][href]');
        var href = a && a.getAttribute('href');
        if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
        e.preventDefault();
        openInPlace(href);
    });

    document.addEventListener('click', function (e) {
        if (e.defaultPrevented) return; // already routed by the capture handler above (/docs opened twice)
        var a = e.target.closest('a[href]');
        if (a) {
            var href = a.getAttribute('href');
            var dirIndex = bundledIndexFor(href);
            if (dirIndex) {
                e.preventDefault();
                location.href = dirIndex;
                return;
            }
            if (/^\/(ru\/)?(bi)?pm\.php(\?|$)/.test(href)) {
                e.preventDefault();
                openInPlace(href);
                return;
            }
            // By pathname, not the raw href: the reading-mode menus build absolute
            // https://localhost/read/ links, which a regex on the raw href never matched.
            var mapped = onlineUrlFor(href), u;
            try { u = new URL(href, location.href); } catch (err) { return; }   // not an address ("http://[bad")
            if (mapped && u.origin === location.origin) {
                e.preventDefault();
                openExternal(mapped);
                return;
            }
            // Capacitor falls back to index.html only when the last path segment has no dot, so a
            // plain link to /an3.57:1.3 (the Favorites/History sheet rows) was looked up as a file:
            // "Webpage not available ... net::ERR_INVALID_RESPONSE". Reload through the root with
            // the same _nativeRoute handoff MainActivity uses (rewriteNativeShortcutRoute above).
            if (u.origin === location.origin && /\.[^/]*$/.test(u.pathname) && !/\.[a-z]{2,5}$/i.test(u.pathname)) {
                e.preventDefault();
                location.href = '/?_nativeRoute=' + encodeURIComponent(u.pathname + u.search + u.hash);
            }
            return;
        }
        // settings/index.html's "Log in" button navigates via `location.href = ...` from its own
        // .onclick, set after this listener runs (capture phase) — same target as the anchors
        // above, but NOT sent externally like them: opening /login in a Custom Tab is a dead end
        // for this specific button (owner-reported "sends you somewhere you can't get into") —
        // that tab's resulting Firebase session lives in a different browser on a different
        // origin, it can never reach back into this app's own WebView storage (see quickModal.js
        // override's dgOfflineLoginWithPhrase() for the actual fix — a passphrase, entered right
        // here in the app, no browser handoff needed). Route to the real working control instead
        // of the dead-end external one: home + auto-open the Quick Modal on its default tab
        // (settings-bundle.js's own "?sacca=true" trigger, no tab argument — same as the plain
        // modal-open shortcut used to be before it went through app.js) where that sync button
        // lives.
        if (e.target.closest('#cloudBtn')) {
            e.preventDefault();
            e.stopPropagation();
            // Owner: "Log in" opens the sign-in page, as on the site — now bundled (build-assets.js), so
            // it runs in this WebView and its passphrase sign-in reaches this app's own storage.
            var ruLogin = (localStorage.getItem('dhammaLanguage') || localStorage.getItem('siteLanguage') || 'en') === 'ru';
            (window.top || window).location.href = ruLogin ? '/ru/login/index.html' : '/login/index.html'; // settings is an iframe sheet
        }
        // settings/index.html's "Voice and reading speed" -> "Open" button: same
        // location.href-from-onclick shape as #cloudBtn above, pointed at /read/ (or /ru/read/)
        // — the legacy standalone reader page, real and working on the live site (verified: 200),
        // but never bundled into this app (same reason the "DG Read" App Shortcut was dropped —
        // see shortcuts.xml's own comment: its logic was never ported to the offline shim). Left
        // unhandled, this just silently loaded a blank 404 in the app's own WebView with nothing
        // in the console to explain why — no fetch involved, so app.js's shim never even sees it.
        // #voiceBtn is no longer intercepted: settings/index.html opens the reader's own voice panel
        // (the legacy /read/ page it used to send the reader to redirects to the home page now).
    }, true);

    // Owner (real usage): "не работают переходы назад — кнопка Android назад или свайп назад".
    // Capacitor 6 moved hardware-back handling out of the core Bridge and into the optional
    // @capacitor/app plugin — with it absent (as it was), Android's back dispatcher has nothing
    // registered at all, so both the back button and the edge-swipe-back gesture (same dispatch
    // path) just fall through to the default Activity behavior and exit/background the app
    // instead of going back within the SPA's own pushState history. @capacitor/app's `canGoBack`
    // is computed from the native WebView's own back/forward list, which faithfully tracks every
    // pushState navigation the SPA already does (search → reader → TOC, etc.) — so this is
    // exactly "go back one step in the app", not a full page reload.
    // ---------------------------------------------------------------------------------------
    // Google sign-in through the system browser
    // ---------------------------------------------------------------------------------------

    // Google refuses OAuth inside an app's WebView, so settings.js's signInWithPopup cannot work here.
    // The app opens <site>/login/app-google.html in the system browser with a one-time state; that page
    // signs in normally and hands the Google ID token back (intent:// naming this app's package ->
    // MainActivity -> /login/index.html#dg_google=...&state=...), and here the same Firebase account is
    // signed in with it. The merge/overwrite choice made before leaving is kept with the state: the
    // login page reloads on the way back.
    // One shape, two providers: app-google.html and app-apple.html are the same page (bar which
    // Firebase provider they call), the return handoff is the same three values under a
    // provider-specific fragment key (dg_google / dg_apple, deep-link.js), and the credential
    // Firebase wants back differs only in shape (a bare Google token string vs. an Apple
    // {idToken} object). App Review 4.8 is why Apple exists here at all: a third-party sign-in
    // (Google) demands Apple as an equally-offered option, not Google hidden away instead — an
    // earlier version of this file hid the Google button on iOS to dodge that; now Apple is real,
    // both stay visible everywhere.
    // Native sign-in, off until its console setup exists (dg-apps#43):
    //  - GOOGLE_WEB_CLIENT_ID: the Firebase project's WEB OAuth client ID (Firebase console ->
    //    Authentication -> Google -> Web SDK configuration). Android: the ID token is issued for it.
    //    Also needs an Android OAuth client for gift.dhamma.mobile with the upload and Play signing SHA-1s.
    //  - GOOGLE_IOS_CLIENT_ID: an iOS OAuth client of the same project (bundle ID gift.dhamma.mobile).
    //  - APPLE_NATIVE_IOS: true once the App ID has "Sign in with Apple" (and App.entitlements the
    //    matching entitlement) and the Firebase project knows the iOS app (bundle ID gift.dhamma.mobile).
    // Each resolves to { idToken, rawNonce? }; anything unset keeps the browser page for that provider.
    var GOOGLE_WEB_CLIENT_ID = '777733337986-6k09gc88abcajbc749mjrhvjq8ljqhl8.apps.googleusercontent.com';
    var GOOGLE_IOS_CLIENT_ID = '777733337986-rbnaheovnq438pgseumc5s799js6rrhu.apps.googleusercontent.com';
    var APPLE_NATIVE_IOS = true;
    var nativeSignIn = {};
    (function () {
        var C = window.Capacitor;
        var P = (C && C.Plugins) || {};
        var platform = C && C.getPlatform && C.getPlatform();
        var has = function (n) { return !!(P[n] && C.isPluginAvailable && C.isPluginAvailable(n)); };
        if (platform === 'android' && GOOGLE_WEB_CLIENT_ID && has('DgGoogleSignIn')) {
            nativeSignIn.google = function () { return P.DgGoogleSignIn.signIn({ serverClientId: GOOGLE_WEB_CLIENT_ID }); };
        }
        if (platform === 'ios' && has('DgSignIn')) {
            if (GOOGLE_IOS_CLIENT_ID) nativeSignIn.google = function () { return P.DgSignIn.google({ clientId: GOOGLE_IOS_CLIENT_ID }); };
            if (APPLE_NATIVE_IOS) nativeSignIn.apple = function () { return P.DgSignIn.apple(); };
        }
    })();

    // The same native sign-in for settings.js's account deletion (dg-apps#43): Firebase deletes an
    // account only after a recent sign-in, and Apple's token revocation takes a fresh authorization
    // code. Resolves to { idToken, rawNonce?, authorizationCode? }, or null where there is no native
    // path for that provider (Android + Apple, or an older build).
    window.dgNativeSignIn = function (provider) {
        return nativeSignIn[provider] ? nativeSignIn[provider]() : null;
    };

    function wireBrowserSignIn(name, page, credentialFromToken) {
        var KEY = 'dg.app.' + name + 'SignIn';
        var origin = window.DG_ONLINE_ORIGIN || 'https://dhamma.gift';
        var Plugins = (window.Capacitor && window.Capacitor.Plugins) || {};

        // The URL the system browser is sent to, built in one place and reachable from a test:
        // whether the handoff is right (a one-time state, the package the page validates, the
        // language, and the platform that decides how the token comes back) is a contract with a page
        // on the site, and a contract nobody can call is a contract nobody checks.
        function signInUrl(state, pkg) {
            var ru = /^\/ru\//.test(location.pathname) ||
                (localStorage.getItem('dhammaLanguage') || localStorage.getItem('siteLanguage') || 'en') === 'ru';
            // &plat: the page must return through intent:// on Android and dhammagift:// on iOS, and
            // only the app knows which it is — a user-agent guess would be a second thing to keep
            // correct on every iOS release.
            var plat = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || 'web';
            return origin + '/login/' + page + '?state=' + state +
                '&pkg=' + encodeURIComponent(pkg || 'gift.dhamma.mobile') + '&lang=' + (ru ? 'ru' : 'en') +
                '&plat=' + encodeURIComponent(plat);
        }
        if (name === 'google') {
            window.dgSignInUrl = function (state, pkg) { return signInUrl(state || 'a1b2c3d4e5f60718293a4b5c6d7e8f90', pkg); };
        }

        // Native first where the app has it (dg-apps#43): the system account sheet, then straight into
        // Firebase with the token — no browser page with a second "Sign in with Google" button. The
        // browser detour below stays as the fallback (no client ID yet, an older app build, a
        // phone without Google Play services, or any error that is not the reader closing the sheet).
        // Everything after the sheet has no natural deadline of its own: if the Firebase scripts
        // never finish loading, or the credential exchange stalls, the promise simply sits there —
        // no error, no report, no fallback, and the app keeps showing the page it already had
        // (owner's tester on 435: the Apple sheet came up, the sign-in finished, then nothing at all,
        // with an empty log). The sheet itself is NOT timed: a reader typing a password is not a hang.
        function withDeadline(promise, ms, what) {
            return Promise.race([promise, new Promise(function (_, reject) {
                setTimeout(function () { reject(new Error(what + ' did not finish within ' + ms + ' ms')); }, ms);
            })]);
        }

        function startNative() {
            var plugin = nativeSignIn[name];
            if (!plugin) return null;
            return plugin().then(function (r) {
                return withDeadline(Promise.resolve(typeof window.initFirebase === 'function' && window.initFirebase()).then(function () {
                    // Apple's native token carries the nonce the plugin hashed into the request: Firebase
                    // wants the raw one alongside it.
                    var credential = r.rawNonce
                        ? new firebase.auth.OAuthProvider('apple.com').credential({ idToken: r.idToken, rawNonce: r.rawNonce })
                        : credentialFromToken(r.idToken);
                    return firebase.auth().signInWithCredential(credential);
                }), 20000, 'Firebase sign-in');
            }).then(function () {
                localStorage.setItem('dg_cloud_session', 'true');
            }, function (e) {
                if (e && e.code === 'cancelled') return;
                // Both halves: DgSignInPlugin.apple() rejects with a bare code ("apple") for every
                // non-cancel ASAuthorizationError, so `code || message` threw away the only text that
                // says WHICH failure it was (notHandled, invalidResponse, a rate limit, entitlement).
                var why = e ? (e.code ? e.code + ': ' : '') + (e.message || '') : e;
                console.error('[dg-' + name + '] native sign-in failed, falling back to the browser:', why);
                return startBrowser();
            });
        }

        function start() {
            return startNative() || startBrowser();
        }

        function startBrowser() {
            var bytes = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            var state = Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
            try {
                localStorage.setItem(KEY, JSON.stringify({ state: state, overwrite: window.pendingOverwrite === true, at: Date.now() }));
            } catch (e) { /* no storage: the state check on return fails closed */ }
            var info = Plugins.App && Plugins.App.getInfo ? Plugins.App.getInfo() : Promise.resolve({});
            return info.catch(function () { return {}; }).then(function (i) {
                openExternal(signInUrl(state, i.id));
            });
        }
        // settings.js defines its own syncLoginGoogle/syncLoginApple, and on some pages it loads
        // after this file.
        var prop = 'syncLogin' + name.charAt(0).toUpperCase() + name.slice(1);
        try {
            Object.defineProperty(window, prop, { configurable: true, get: function () { return start; }, set: function () {} });
        } catch (e) { window[prop] = start; }

        function finish() {
            var re = new RegExp('^#dg_' + name + '=([^&]+)&state=([a-f0-9]+)$');
            var m = re.exec(location.hash);
            if (!m) return;
            history.replaceState(history.state, '', location.pathname + location.search);
            var saved = null;
            try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); localStorage.removeItem(KEY); } catch (e) { /* unreadable: rejected below */ }
            if (!saved || saved.state !== m[2] || Date.now() - saved.at > 15 * 60 * 1000) {
                console.error('[dg-' + name + '] sign-in reply does not match a request from this app; ignored');
                return;
            }
            window.pendingOverwrite = saved.overwrite === true;
            Promise.resolve(typeof window.initFirebase === 'function' && window.initFirebase()).then(function () {
                return firebase.auth().signInWithCredential(credentialFromToken(decodeURIComponent(m[1])));
            }).then(function () {
                localStorage.setItem('dg_cloud_session', 'true');
            }).catch(function (e) {
                console.error('[dg-' + name + '] Firebase sign-in with the ' + name + ' token failed:', e && (e.code || e.message));
                if (typeof window.showBubbleNotification === 'function') {
                    var ru = /^\/ru\//.test(location.pathname);
                    var label = name === 'google' ? 'Google' : 'Apple';
                    window.showBubbleNotification(
                        ru ? 'Не получилось войти через ' + label + '. Попробуйте ещё раз' : label + ' sign-in failed. Please try again',
                        6000, 'error');
                }
            });
        }
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', finish);
        else finish();
        window.addEventListener('hashchange', finish);
    }
    wireBrowserSignIn('google', 'app-google.html', function (token) { return firebase.auth.GoogleAuthProvider.credential(token); });
    wireBrowserSignIn('apple', 'app-apple.html', function (token) { return new firebase.auth.OAuthProvider('apple.com').credential({ idToken: token }); });

    var CapApp = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
    if (CapApp) {
        CapApp.addListener('backButton', function (ev) {
            // Closing an open overlay first is the expected mobile pattern — otherwise "back"
            // while the Quick Modal (Favorites/History/compass) is open exits the app instead of
            // just closing the modal.
            if (closeRatePrompt()) return;
            // The loading-failed window (launch-screens.js) is never a dead end (owner: "only closing
            // the app got me out"): Back closes it and the reader stays on the page under it.
            var lsErr = document.getElementById('dglsErr');
            if (lsErr) { lsErr.remove(); return; }
            // Any other open overlay of the page — sheets, popovers, the drawer, the quick window
            // and its subscription form — top one first (dg-node home.js; owner: "шторки не
            // сворачиваются по свайпу назад, приложение просто выходит").
            if (typeof window.dgCloseTopOverlay === 'function' && window.dgCloseTopOverlay()) return;
            if (window.quickModalIsOpen && typeof window.toggleQuickModal === 'function') {
                window.toggleQuickModal();
                return;
            }
            if (ev.canGoBack) window.history.back();
            else CapApp.exitApp();
        });
    }

    // ---------------------------------------------------------------------------------------
    // App version row (settings → "App version")
    // ---------------------------------------------------------------------------------------

    // Owner: "в app версии в настройках версия не отображалась". Two reasons it could be blank,
    // both handled here:
    //  1. this file is injected into <head> on some pages and at </body> on others, so the row may
    //     not exist yet when the script runs — hence the DOM-ready wait;
    //  2. it used to be filled ONLY from Capacitor's App.getInfo(), inside the `if (CapApp)` block,
    //     so any failure (or the plain browser used for testing) left the row as "&nbsp;".
    // The build now also writes www/app-version.json (from android/app/build.gradle), so the row
    // always has a real answer — and it still prefers the plugin, which is the authoritative source
    // on a device (it reads the installed package's versionName/versionCode).
    function fillVersionRow() {
        var row = document.getElementById('dgAppVersionRow');
        if (!row) return;
        var desc = document.getElementById('dgAppVersionDesc');

        function show(text) {
            if (desc) desc.textContent = text;
            row.style.cursor = 'pointer';
            row.addEventListener('click', function () {
                navigator.clipboard.writeText(text).catch(function (e) {
                    console.error('[dg-version] clipboard write failed', e);
                });
            });
            addCheckButton(text);
        }

        // The dictionary's version row has this button: the site files are refreshed by the page that owns the updater (the home page; settings is a
        // sheet over it), so the button asks that window. No updater there (a browser, or settings opened alone): no button.
        function addCheckButton(text) {
            var top = window.top || window;
            var check = top.__dgSiteCheckSay;
            if (!check || document.getElementById('dgAppVersionCheck')) return;
            var ru = isRu();
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn';
            btn.id = 'dgAppVersionCheck';
            btn.innerHTML = '<svg viewBox="0 0 512 512" width="12" height="12" aria-hidden="true" style="flex:none;margin-right:6px"><path fill="currentColor" d="M65.9 228.5c13.3-93 93.4-164.5 190.1-164.5 53 0 101 21.5 135.8 56.2 .2 .2 .4 .4 .6 .6l7.6 7.2-47.9 0c-17.7 0-32 14.3-32 32s14.3 32 32 32l128 0c17.7 0 32-14.3 32-32l0-128c0-17.7-14.3-32-32-32s-32 14.3-32 32l0 53.4-11.3-10.7C390.5 28.6 326.5 0 256 0 127 0 20.3 95.4 2.6 219.5 .1 237 12.2 253.2 29.7 255.7s33.7-9.7 36.2-27.1zm443.5 64c2.5-17.5-9.7-33.7-27.1-36.2s-33.7 9.7-36.2 27.1c-13.3 93-93.4 164.5-190.1 164.5-53 0-101-21.5-135.8-56.2-.2-.2-.4-.4-.6-.6l-7.6-7.2 47.9 0c17.7 0 32-14.3 32-32s-14.3-32-32-32L32 320c-8.5 0-16.7 3.4-22.7 9.5S-.1 343.7 0 352.3l1 127c.1 17.7 14.6 31.9 32.3 31.7S65.2 496.4 65 478.7l-.4-51.5 10.7 10.1c46.3 46.1 110.2 74.7 180.7 74.7 129 0 235.7-95.4 253.4-219.5z"/></svg>';
            btn.appendChild(document.createTextNode(window.dgAppText('check', ru, 'проверить', 'check')));
            btn.style.cssText = 'display:inline-flex;align-items:center';
            var ctl = document.createElement('div');
            ctl.className = 'row-control';
            ctl.appendChild(btn);
            row.appendChild(ctl);
            var busy = false, next = 'check';
            // The result in one or two words after the version, and the button says what to do next (owner 2026-11-13, mockup):
            // Актуально -> Проверить, Есть обновление (green) -> Обновить, Не удалось / Нет сети (orange) -> Повторить,
            // Нужна новая версия (orange: information, not an error) -> В магазин.
            var label = btn.lastChild, icon = btn.firstChild;
            function said(m, state) {
                if (!desc) return;
                desc.textContent = text + ' · ';
                var w = document.createElement('span');
                w.textContent = m;
                if (state === 'new') w.style.color = '#2fae7f';
                else if (state === 'failed' || state === 'offline' || state === 'needsApp') w.style.color = '#e8962e';
                desc.appendChild(w);
                next = state === 'new' ? 'apply' : state === 'needsApp' ? 'store' : 'check';
                label.textContent = next === 'apply' ? window.dgAppText('update', ru, 'Обновить', 'Update')
                    : next === 'store' ? window.dgAppText('to-store', ru, 'В магазин', 'Store')
                    : (state === 'failed' || state === 'offline') ? window.dgAppText('retry', ru, 'Повторить', 'Retry')
                    : window.dgAppText('check', ru, 'проверить', 'check');
                icon.style.display = next === 'check' ? '' : 'none';
                btn.style.background = next === 'apply' ? '#139b7b' : '';
                btn.style.color = next === 'apply' ? '#fff' : '';
                btn.style.borderColor = next === 'apply' ? '#139b7b' : '';
            }
            btn.addEventListener('click', function (e) {
                e.stopPropagation();   // the row itself copies the version
                if (busy) return;
                if (next === 'apply' && top.__dgSiteApply) { busy = true; top.__dgSiteApply(); return; }
                if (next === 'store') { top.location.href = rateUsUrl().replace(/\?action=write-review$/, ''); return; }
                busy = true;
                var spin = icon.animate ? icon.animate([{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }], { duration: 800, iterations: Infinity }) : null;
                check(said).then(function () { busy = false; if (spin) spin.cancel(); });
            });
        }

        function fromBuildFile() {
            fetch('/app-version.json', { cache: 'no-store' })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (info) {
                    if (info && info.version) show('v' + info.version + ' (' + info.build + ')');
                })
                .catch(function () { /* nothing to show; the row stays empty */ });
        }

        // Only the build file: settings opens in an iframe over the page, where App.getInfo() never
        // answered and the row stayed blank on a device. The file is written from the same
        // build.gradle versionName/versionCode, so it is the same answer.
        fromBuildFile();
    }

    // Settings → "Recent texts in app shortcuts" switch (row injected by build-assets.js).
    //
    // Android only. The row used to appear on both platforms, and on iOS it governed nothing:
    // quick actions there are capped at four IN TOTAL, all four of ours are static in Info.plist,
    // and static ones win — so no dynamic entry ever reaches the screen whatever this switch says.
    // A switch that changes nothing is worse than a missing one: it teaches the reader that the
    // setting is broken rather than absent.
    //
    // The count comes from SHORTCUTS_MAX rather than being typed into the sentence: it went from
    // two to three the moment the static order changed, and a number written twice is a number
    // that will disagree with itself.
    function wireShortcutsToggle() {
        var box = document.getElementById('dgDynShortcuts');
        if (!box) return;
        if ((window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) === 'ios') {
            var row = document.getElementById('dgDynShortcutsRow');
            if (row) row.style.display = 'none';
            return;
        }
        var ru = isRu();
        var n = SHORTCUTS_MAX;
        document.getElementById('dgDynShortcutsTitle').textContent = window.dgAppText('recent-texts-in-app-shortcuts', ru, 'Недавние тексты в ярлыках', 'Recent texts in app shortcuts');
        document.getElementById('dgDynShortcutsDesc').textContent = ru
            ? 'До ' + n + (n === 1 ? ' текста' : ' текстов') + ' в меню долгого нажатия на значок приложения.'
            : 'Up to ' + n + (n === 1 ? ' text' : ' texts') + ' in the long-press menu of the app icon.';
        box.checked = localStorage.getItem(SHORTCUTS_FLAG) !== 'off';
        box.addEventListener('change', function () {
            localStorage.setItem(SHORTCUTS_FLAG, box.checked ? 'on' : 'off');
            pushDynamicShortcuts();
        });
    }

    // @rate-prompt-begin (shared with dict/src/dict-bridge.js: dict/build.js inlines it there)
    // the site's words when the app has them (DG: window.dgAppText); this block is pasted into the dictionary's bridge too, which does not
    var dgText = window.dgAppText || function (key, ru, ruText, enText) { return ru ? ruText : enText; };
    // ---------------------------------------------------------------------------------------
    // The rating invitation (owner, 2026-09-25 — mockups agreed first: docs/rate-prompt/)
    // ---------------------------------------------------------------------------------------

    // Shown on the 60th day after the FIRST RUN, once more 90 days after that showing if the reader chose "later",
    // and never again after that. Never shown at all once Rate Us has been tapped — in settings or
    // in this sheet, both write dgRateUsTapped.
    //
    // Days are counted from the first run rather than from the install: an app cannot read its own
    // install date, and the sheet can only exist in a process that has already run.
    //
    // The sheet is the offline-library download consent's design (same layout, same colours, same
    // two buttons — the owner asked to reuse it), but its styles travel WITH this file rather than
    // coming from the offline layer: the dictionary app's pages are the remote site's and have no
    // such stylesheet, and one prompt that looks right in one app and unstyled in the other is
    // worse than a few duplicated lines.
    var RATE_FIRST_RUN = 'dgFirstRunAt';
    var RATE_SHOWN = 'dgRatePromptShown';   // absent/'0' = never shown, '1' = day-60 done, '2' = done
    var RATE_SHOWN_AT = 'dgRatePromptShownAt';   // when the last showing was closed (ms)
    var RATE_DAY_FIRST = 60;
    var RATE_DAY_GAP = 90;   // second showing: this many days after the first one

    var RATE_PROMPT_CSS = [
        '#dgrAsk{position:fixed;inset:0;z-index:10002;display:flex;align-items:flex-end;justify-content:center;',
        'background:rgba(8,20,17,.5);opacity:0;transition:opacity .18s ease}',
        '#dgrAsk.show{opacity:1}',
        '#dgrAsk .dgr-sheet{--s:#fff;--sunk:#f1f5f4;--rule:#dde5e2;--ink:#141a18;--muted:#5b6b66;--faint:#8a9994;--accent:#136857;',
        'width:min(420px,calc(100% - 28px));margin:0 0 14px;background:var(--s);color:var(--ink);',
        'border:1px solid var(--rule);border-radius:20px;padding:20px 18px 16px;box-shadow:0 24px 64px -16px rgba(9,30,25,.45);',
        'display:flex;flex-direction:column;gap:12px;transform:translateY(14px);transition:transform .2s cubic-bezier(.2,.8,.3,1);',
        'font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
        '#dgrAsk.show .dgr-sheet{transform:translateY(0)}',
        '[data-bs-theme="dark"] #dgrAsk .dgr-sheet,body.dark-mode #dgrAsk .dgr-sheet{--s:#171f1d;--sunk:#101816;--rule:#27332f;',
        '--ink:#e8efec;--muted:#9aaba6;--faint:#6d7f7a;--accent:#3f9d86;box-shadow:0 24px 64px -16px rgba(0,0,0,.7)}',
        '#dgrAsk .dgr-eyebrow{font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;font-weight:600;color:var(--accent)}',
        '#dgrAsk .dgr-stars{font-size:26px;line-height:1;letter-spacing:3px;color:#f5c518}',
        '#dgrAsk .dgr-title{margin:0;font-size:17px;font-weight:600;line-height:1.3}',
        '#dgrAsk .dgr-body{margin:0;font-size:13.5px;line-height:1.45;color:var(--muted)}',
        '#dgrAsk .dgr-figs{display:grid;grid-template-columns:1fr 1fr;gap:1px;margin:0;background:var(--rule);',
        'border:1px solid var(--rule);border-radius:14px;overflow:hidden}',
        '#dgrAsk .dgr-fig{background:var(--sunk);padding:10px 12px}',
        '#dgrAsk .dgr-fig dt{font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--faint);margin:0 0 2px}',
        '#dgrAsk .dgr-fig dd{margin:0;font-size:13.5px;font-weight:500;line-height:1.35;color:var(--ink)}',
        '#dgrAsk .dgr-fig:last-child{grid-column:1/-1}',
        '#dgrAsk .dgr-actions{display:flex;gap:9px;margin-top:2px}',
        '#dgrAsk .dgr-actions button,#dgrAsk .dgr-actions a{flex:1;font:inherit;font-size:14px;font-weight:600;padding:11px 14px;',
        'border-radius:13px;cursor:pointer;border:1px solid transparent;text-align:center;text-decoration:none;',
        'display:flex;align-items:center;justify-content:center;transition:background .16s ease,border-color .16s ease}',
        '#dgrAsk .dgr-ghost{background:transparent;border-color:var(--rule);color:var(--muted)}',
        '#dgrAsk .dgr-primary{background:var(--accent);color:#fff}',
        '#dgrAsk button:focus-visible,#dgrAsk a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    ].join('');

    function ratePromptStore() {
        return (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) === 'ios' ? 'App Store' : 'Google Play';
    }

    // The app's own name. Dict and Uposatha paste this block into their bridges and may set RATE_APP_NAME there; without
    // one the title names no app rather than the wrong one (the dictionary asked "How is Dhamma.Gift for you?").
    // dgOfflineReady is set by Dhamma.Gift's platform.js only.
    function rateAppName() {
        if (typeof RATE_APP_NAME === 'string' && RATE_APP_NAME) return RATE_APP_NAME;
        return window.dgOfflineReady ? 'Dhamma.Gift' : '';
    }

    function ratePromptCopy(ru) {
        var name = rateAppName();
        return {
            eyebrow: dgText('rate-this-app', ru, 'Оценить приложение', 'Rate this app'),
            title: name ? (ru ? 'Как вам ' + name + '?' : 'How is ' + name + ' for you?') : (dgText('how-do-you-like-the-app', ru, 'Как вам приложение?', 'How do you like the app?')),
            body: dgText('your-opinion-matters-to-us-feedback-tell', ru, 'Нам важно ваше мнение: по обратной связи мы понимаем, что вам нравится, а что улучшить. Рейтинг и комментарии помогают приложению.', 'Your opinion matters to us: feedback tells us what you like and what to improve. Ratings and comments help the app.'),
            figs: ru
                ? [['Займёт', '30 сек – 2 мин'], ['Где', ratePromptStore()], ['Что оставить', 'звёзды и комментарий']]
                : [['Takes', '30 sec – 2 min'], ['Where', ratePromptStore()], ['What to leave', 'stars and a comment']],
            later: dgText('later', ru, 'Позже', 'Later'),
            laterLast: ru ? 'Не спрашивать' : "Don't ask",
            go: dgText('rate', ru, 'Оценить', 'Rate'),
        };
    }

    // Which showing, if any, is due. 0 = nothing (either too early or already finished with), 1 =
    // the first one, 2 = the second one (90 days after the first).
    function ratePromptDue(now) {
        try {
            if (localStorage.getItem(RATE_FLAG) === '1') return 0;
            var first = parseInt(localStorage.getItem(RATE_FIRST_RUN) || '0', 10);
            if (!first) {
                localStorage.setItem(RATE_FIRST_RUN, String(now));
                return 0;
            }
            var shown = parseInt(localStorage.getItem(RATE_SHOWN) || '0', 10);
            if (shown === 0 && (now - first) / 86400000 >= RATE_DAY_FIRST) return 1;
            var at = parseInt(localStorage.getItem(RATE_SHOWN_AT) || '0', 10);
            if (shown === 1 && at && (now - at) / 86400000 >= RATE_DAY_GAP) return 2;
        } catch (e) { /* private mode: no storage, no prompt */ }
        return 0;
    }

    function showRatePrompt(showing) {
        // The download consent sheet has the same z-index and the same look: never stack on it (not
        // counted as a showing, so the next launch tries again).
        // ...nor on the offline library's picker, which a first launch with packs opens in the settings sheet (dg-apps
        // platform.js askConsent): the same "next launch tries again".
        if (document.getElementById('dgrAsk') || document.getElementById('dgConsent')) return;
        if (window.DgHome && typeof window.DgHome.isSettingsSheetOpen === 'function' && window.DgHome.isSettingsSheetOpen()) return;
        // Counted when it OPENS, not when it closes: back button, swipe-away or a kill while it is up
        // must not bring it back on every launch. Closing it any way but "Rate" is "later".
        try {
            localStorage.setItem(RATE_SHOWN, String(showing));
            localStorage.setItem(RATE_SHOWN_AT, String(Date.now()));
        } catch (e) { /* private mode */ }
        var t = ratePromptCopy(isRu());
        function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }   // the words come from app-texts.json
        var style = document.createElement('style');
        style.textContent = RATE_PROMPT_CSS;
        document.head.appendChild(style);

        var figs = t.figs.map(function (f) {
            return '<div class="dgr-fig">'
                + '<dt>' + esc(f[0]) + '</dt><dd>' + esc(f[1]) + '</dd></div>';
        }).join('');
        var overlay = document.createElement('div');
        overlay.id = 'dgrAsk';
        overlay.innerHTML =
            '<div class="dgr-sheet" role="alertdialog" aria-modal="true" aria-labelledby="dgrTitle">'
            + '<div class="dgr-eyebrow">' + esc(t.eyebrow) + '</div>'
            + '<div class="dgr-stars" aria-hidden="true">★★★★★</div>'
            + '<p class="dgr-title" id="dgrTitle">' + esc(t.title) + '</p>'
            + '<p class="dgr-body">' + esc(t.body) + '</p>'
            + '<dl class="dgr-figs">' + figs + '</dl>'
            + '<div class="dgr-actions">'
            + '<button type="button" class="dgr-ghost">' + esc(showing === 2 ? t.laterLast : t.later) + '</button>'
            + '<a class="dgr-primary" href="' + esc(rateUsUrl()) + '" target="_top" rel="noopener">' + esc(t.go) + '</a>'
            + '</div></div>';
        document.body.appendChild(overlay);
        requestAnimationFrame(function () { overlay.classList.add('show'); });

        var settled = false;
        function close() {
            if (settled) return;
            settled = true;
            document.removeEventListener('keydown', onKey, true);
            overlay.classList.remove('show');
            setTimeout(function () { overlay.remove(); }, 200);
        }
        function onKey(ev) {
            if (ev.key === 'Escape') { ev.preventDefault(); close(); }
        }
        overlay.addEventListener('click', function (ev) { if (ev.target === overlay) close(); });
        overlay.querySelector('.dgr-ghost').addEventListener('click', function () { close(); });
        document.addEventListener('keydown', onKey, true);
        overlay.querySelector('.dgr-primary').addEventListener('click', function () {
            // No preventDefault: the navigation is what opens the store (see the Rate Us row). This
            // tap is a rating as far as the app is concerned, so nothing is asked again.
            try { localStorage.setItem(RATE_FLAG, '1'); } catch (e) { /* private mode */ }
            close();
        });
        overlay.querySelector('.dgr-primary').focus();
    }

    // Android "Back" while the sheet is up means "later": true when it consumed the press.
    function closeRatePrompt() {
        var later = document.querySelector('#dgrAsk .dgr-ghost');
        if (later) later.click();
        return !!later;
    }

    function maybeAskForRating() {
        // Only on the app's own first screen: a nudge that interrupts a reader mid-text is the
        // reason these things get a bad name.
        if (!RATE_HOME.test(location.pathname)) return;
        var showing = ratePromptDue(Date.now());
        if (showing) setTimeout(function () { showRatePrompt(showing); }, 1500);
    }
    // @rate-prompt-end

    // ---------------------------------------------------------------------------------------
    // Rate Us row (settings → "Rate Us", injected by build-assets.js)
    // ---------------------------------------------------------------------------------------

    // Owner (2026-09-24): the app had no way to ask for a review, and a reader no way to find the
    // listing. One row, one tap, the store page.
    //
    // Android: the Play listing is gift.dhamma.twa — the package the store already knows, which
    // this Capacitor app replaced. The test/sideload build installs as gift.dhamma.mobile and has
    // no listing of its own, so the id is a constant here and NOT App.getInfo().id. The https URL
    // rather than market://: play.google.com is an App Link, so Android opens the Play app when it
    // is installed and a browser when it is not, while a market:// intent fails outright on a
    // device without Play.
    // iOS: the numeric App Store id (live on the store since 2026-09-30). Should it ever be
    // emptied, the row falls back to the App Store search for the app's name.
    var DG_PLAY_PACKAGE = 'gift.dhamma.twa';
    var DG_IOS_APP_ID = '6813706217';

    // The invite itself: three emoji at one size, the same label the dictionary app's Rate Us row
    // wears (owner: "такой же пункт Меню... с таким же дизайном"). 16px, not the 19px this page's
    // icon buttons use: emoji render taller than their font size, and at 22px the dictionary's
    // first cut read as larger than the switch beside it (owner: "нужно чтобы они были помельче").
    var RATE_LABEL = '5️⃣⭐️🙏';
    var RATE_LABEL_SIZE = '16px';
    // Set when the reader taps the button — NOT what hides the row, which stays where it is
    // (owner: "пункт Меню остаётся не исчезает"). It is what the "please rate us five stars"
    // invitation will read when it exists; the dictionary app writes the same key for the same
    // reason (dict/src/dict-bridge.js).
    var RATE_FLAG = 'dgRateUsTapped';
    // The app's home page only: settings/, memo/ and login/ are index.html pages too.
    var RATE_HOME = /^\/(ru\/)?(index\.html)?$/;

    function rateUsUrl() {
        var plat = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || 'web';
        if (plat === 'ios') {
            return DG_IOS_APP_ID
                ? 'https://apps.apple.com/app/id' + DG_IOS_APP_ID + '?action=write-review'
                : 'https://apps.apple.com/search?term=' + encodeURIComponent('Dhamma.gift');
        }
        return 'https://play.google.com/store/apps/details?id=' + DG_PLAY_PACKAGE;
    }

    function wireRateUsRow() {
        var row = document.getElementById('dgRateUsRow');
        if (!row) return;
        var ru = isRu();
        document.getElementById('dgRateUsTitle').textContent = window.dgAppText('rate-us', ru, 'Оценить приложение', 'Rate Us');
        document.getElementById('dgRateUsDesc').textContent = window.dgAppText('open-the-store-page-and-leave-a-review', ru, 'Открыть страницу в магазине и оставить отзыв.', 'Open the store page and leave a review.');
        var btn = document.getElementById('dgRateUsBtn');
        if (!btn) return;
        // Set from here rather than left to the injected markup: the label is the same three emoji
        // the dictionary app builds, and one place that decides what it says is one place to change.
        btn.textContent = RATE_LABEL;
        btn.style.fontSize = RATE_LABEL_SIZE;
        // A real link, and the reason is the owner's report: "не работает кнопка rate us ... не
        // открывается store". This row used to call the Browser plugin; a top-frame navigation to
        // the store host is what Capacitor's own shouldOverrideUrlLoading turns into "open this
        // outside the app" (launchIntent -> ACTION_VIEW), the same path every external link in this
        // app takes, and it does not depend on a plugin call arriving from whatever frame the
        // settings page happens to be in. The href in the markup is the Android default, so the
        // platform's own URL is written here for both platforms.
        btn.setAttribute('href', rateUsUrl());
        btn.setAttribute('target', '_top');
        btn.setAttribute('rel', 'noopener');
        // An <a> in this page inherits the site's link underline, and it lands under the emoji:
        // "в DG app есть подчеркивания под эмодзи" (owner, from a device screenshot). The row is a
        // button in this menu, so it is styled as one.
        btn.style.textDecoration = 'none';
        btn.addEventListener('click', function () {
            // Only a note for the future invitation (RATE_FLAG above) — no preventDefault, the
            // navigation is what opens the store.
            try { localStorage.setItem(RATE_FLAG, '1'); } catch (e) { /* private mode: the prompt asks later */ }
        });
        // dg-apps issue #38: only the emoji opened the store, not the title/description beside
        // them — a small, easy-to-miss target for what is meant to be a one-tap row. A tap on the
        // emoji itself still goes through btn's own listener above (and its real <a> navigation);
        // this only forwards a tap elsewhere in the row to that same button, so there is exactly
        // one path to the store, not two competing ones.
        row.style.cursor = 'pointer';
        row.addEventListener('click', function (e) {
            if (btn.contains(e.target)) return;
            btn.click();
        });
    }

    // Privacy policy row (injected by build-assets.js above the version): the site's one policy
    // page for every app, opened in the in-app browser tab.
    function wirePrivacyRow() {
        var row = document.getElementById('dgPrivacyRow');
        if (!row) return;
        var ru = isRu();
        document.getElementById('dgPrivacyTitle').textContent = window.dgAppText('privacy-policy', ru, 'Политика конфиденциальности', 'Privacy Policy');
        row.addEventListener('click', function () {
            openExternal((window.DG_ONLINE_ORIGIN || 'https://dhamma.gift') + (isRu() ? '/ru' : '') + '/docs/policies');
        });
    }

    function onReady() { fillVersionRow(); wireShortcutsToggle(); wireRateUsRow(); wirePrivacyRow(); maybeAskForRating(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady);
    else onReady();
})();

// Status and gesture bar icons (dg-apps#40). The page runs edge to edge under transparent bars
// (viewport-fit=cover, build-page.js), so there is no strip to paint — only the icons have to stay
// readable on what the page shows there: light on the navy home navbar and on the dark theme, dark
// on the light theme. Decided by the view and the theme (two classes, no colour sampling), sent only
// when it changes, and again when the app comes back to the front (a system dialog may have reset it).
(function syncBarIcons() {
  var Cap = window.Capacitor;
  var Bars = Cap && Cap.Plugins && Cap.Plugins.SystemBars;
  if (!Bars || typeof Bars.setStyle !== 'function') return;
  var last = '';
  // The colour the page paints at the very top: the first opaque background from the element there up to <html>, then <body>
  // (a page's background often sits on a wrapper, or on <body> alone, where it also fills the canvas).
  function clear(c) { return !c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c); }
  function topColour() {
    // The home page and its views paint the strip themselves (home.css, html.dg-app body::before, above every layer): that is
    // what the bar sits on. elementFromPoint cannot see a pseudo-element and found the settings sheet's dark scrim under it, so
    // the clock went white on the white strip of the light theme (run 598's simulator video).
    if (document.documentElement.classList.contains('dg-app')) {
      var strip = getComputedStyle(document.body, '::before');
      if (strip.content !== 'none' && !clear(strip.backgroundColor)) return strip.backgroundColor;
    }
    var el = document.elementFromPoint(Math.round(window.innerWidth / 2), 2);
    for (; el; el = el.parentElement) { var c = getComputedStyle(el).backgroundColor; if (!clear(c)) return c; }
    var b = getComputedStyle(document.body).backgroundColor;
    return clear(b) ? '#ffffff' : b;
  }
  function run(force) {
    if (!document.body) return;
    var root = document.documentElement;
    var dark = root.getAttribute('data-bs-theme') === 'dark' || root.getAttribute('data-theme') === 'dark';
    var topBg = topColour();
    if (!dark) {
      // A page that keeps its theme under another name (Settings, Memo, sign-in): read what it paints behind the bars.
      var bg = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(topBg);
      if (bg) dark = (0.299 * bg[1] + 0.587 * bg[2] + 0.114 * bg[3]) < 128;
    }
    // The strip behind the status bar. The home page and its views have their own (home.css, body::before, above every
    // layer); a page the app carries as a file (Memo, sign-in, the tools) gets one here, in the colour the page paints.
    if (!root.classList.contains('dg-app')) {
      var strip = document.getElementById('dg-edge-strip');
      if (!strip) {
        strip = document.createElement('div');
        strip.id = 'dg-edge-strip';
        strip.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;pointer-events:none;' +
          'height:max(env(safe-area-inset-top,0px),var(--safe-area-inset-top,0px))';
        document.body.appendChild(strip);
      }
      strip.style.background = topBg;
      clearTopBars();
    }
    var top = (dark || document.body.classList.contains('dg-state-home')) ? 'DARK' : 'LIGHT';
    var bottom = dark ? 'DARK' : 'LIGHT';
    if (!force && top + bottom === last) return;
    last = top + bottom;
    Bars.setStyle({ style: top, bar: 'StatusBar' }).catch(function () { last = ''; });
    Bars.setStyle({ style: bottom, bar: 'NavigationBar' }).catch(function () { last = ''; });
  }
  // The page must start below the strip, whatever its markup does. The build gives the html element a top margin (build-assets.js);
  // here the rest: (1) the margin itself when the page took the style out of reach, (2) position:fixed/sticky bars at top:0, which a
  // margin does not move (only bars, a small share of the screen, not full-screen overlays), (3) a last guard: if anything visible
  // still starts above the strip's bottom (a negative margin in the page), the whole page goes down by the difference.
  function clearTopBars() {
    var strip = document.getElementById('dg-edge-strip');
    var h = strip ? strip.offsetHeight : 0;
    if (!h) return;
    var root = document.documentElement;
    var base = parseFloat(getComputedStyle(root).marginTop) || 0;
    if (base < h - 1) { root.style.position = 'relative'; root.style.marginTop = h + 'px'; base = h; }
    // The page moved down by h, so anything sized to the whole screen (100vh: login.css's body) is taller than the screen by h: it loses
    // that much (once). Found by what the browser resolved, not by selector: any element whose min-height or height is the screen's.
    var vh = window.innerHeight, fit = [document.documentElement, document.body].concat([].slice.call(document.body.getElementsByTagName('*')));
    fit.forEach(function (el) {
      if (el === strip || el.getAttribute('data-dg-vh')) return;
      var c = getComputedStyle(el);
      if (c.position === 'fixed' || c.position === 'sticky') return;
      if (Math.abs(parseFloat(c.minHeight) - vh) < 1) { el.setAttribute('data-dg-vh', '1'); el.style.minHeight = (vh - h) + 'px'; }
      else if (Math.abs(parseFloat(c.height) - vh) < 1 && el !== document.body && (el !== root || c.height !== 'auto')) { el.setAttribute('data-dg-vh', '1'); el.style.height = (vh - h) + 'px'; }
    });
    var all = document.body.getElementsByTagName('*'), min = Infinity;
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el === strip) continue;
      var cs = getComputedStyle(el), r = el.getBoundingClientRect();
      var bar = cs.position === 'fixed' || cs.position === 'sticky';
      if (bar && !el.getAttribute('data-dg-top') && parseFloat(cs.top) === 0 && r.height > 0 && r.height <= window.innerHeight * 0.3) {
        el.setAttribute('data-dg-top', '1');
        el.style.top = h + 'px';
        continue;
      }
      if (bar || r.height < 4 || r.width < 4 || cs.visibility === 'hidden' || cs.display === 'none' || r.bottom <= 0 || r.top < -1) continue;
      if (r.top < min) min = r.top;
    }
    if (window.scrollY === 0 && min < h - 1 && !clearTopBars.pushed) {
      clearTopBars.pushed = true;
      root.style.marginTop = (base + (h - min)) + 'px';
    }
  }
  function watch() {
    var mo = new MutationObserver(function () { run(false); });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-bs-theme', 'data-theme', 'class', 'style'] });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver(function () { clearTimeout(clearTopBars.t); clearTopBars.t = setTimeout(clearTopBars, 300); }).observe(document.body, { childList: true, subtree: true });
    run(true);
    // The page's own script may set its theme a moment after this one runs.
    window.addEventListener('load', function () { run(true); setTimeout(function () { run(true); }, 600); });
  }
  if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') run(true); });
  window.addEventListener('focus', function () { run(true); });
})();

// ---------------------------------------------------------------------------------------------
// The site's own files, kept current without a new build (owner, 2026-10-09: "эти новые сборки меня утомили").
// The bundle holds copies of the site's scripts, styles and icons; www/site-manifest.json (build-assets.js) lists the ones that
// are VERBATIM copies. Online, at most every 6 hours, the site's signed file list is read and, when the site's build is newer
// than this bundle, the changed files go to the DgSite plugin, which serves them in front of the bundled copies from the next
// start of the app. Pages (html), this app's own files, the offline layer, the generated files and the sources of the generated
// bundles are never part of it. Same machinery as the dictionary app (src/site-updater.js).
// ---------------------------------------------------------------------------------------------
(function siteFiles() {
    var Cap = window.Capacitor;
    if (!Cap || !Cap.getPlatform || Cap.getPlatform() === 'web') return;
    if (window.top !== window || /^\/settings\b/.test(location.pathname)) return;   // once per start, in the top page (any route it was opened on); settings is a sheet over it
    function store(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
    function ids(html) {
        var found = {}, m, re = /\sid="([^"]+)"/g;
        while ((m = re.exec(html))) found[m[1]] = 1;
        return found;
    }
    // The site this build talks to (a test APK: https://test.dhamma.gift), never a fixed one: a test build took the live site's files.
    var SITE_CONFIG = {
        site: window.DG_ONLINE_ORIGIN || 'https://dhamma.gift',
        urlFor: function (path) { return path; },
        // The main page from the site too, not only its files (owner 2026-11-12, «отвязать от сборок»): its source as it is on disk
        // (the signed list's raw copy of dg-node search/index.html), made the app's page by page-transforms.js; the native side
        // (DgSitePlugin serve/answer) hands it out for the app's own address and its routes.
        // The two bundles it calls are made from the site's sources with it, in one piece (ultra's review 2026-11-12).
        pages: [
            { path: '/index.html', source: '/app-src/search/index.html', make: function (html) { return window.dgMakeAppPage(html); } },
            { path: '/assets/js/home-bundle.js', sources: ['/assets/js/randPlaceholder.js', '/nodejs/res/js/home.js'],
              make: function (t) { return window.dgMakeBundle('/assets/js/home-bundle.js', [{ name: 'public/overrides/js/randPlaceholder.js', text: t[0] }, { name: 'search/js/home.js', text: t[1] }]); } },
            { path: '/assets/js/settings-bundle.js', sources: ['/assets/js/settings.js', '/assets/js/dg-text-router.js'],
              make: function (t) { return window.dgMakeBundle('/assets/js/settings-bundle.js', [{ name: 'public/overrides/js/settings.js', text: t[0] }, { name: 'public/overrides/js/dg-text-router.js', text: t[1] }]); } },
            // Settings and Memo, each a piece of its own: the same edits the build makes (makeSubPage, checked against the build)
            { group: 'settings', path: '/settings/index.html', source: '/app-src/settings/index.html', make: function (h) { return window.dgMakeSubPage('/settings/index.html', h); } },
            { group: 'memo', path: '/memo/index.html', source: '/app-src/memo/index.html', make: function (h) { return window.dgMakeSubPage('/memo/index.html', h); } },
            { group: 'memo', path: '/ru/memo/index.html', source: '/app-src/memo/index.html', make: function (h) { return window.dgMakeSubPage('/ru/memo/index.html', h); } }
        ],
        // up = the page's router and one global of each bundle (the router is an inline script, there even when a bundle throws)
        ready: function () { return typeof window.dgNavigateInternal === 'function' && !!window.DgHome && typeof window.removeAllHighlights === 'function'; },
        // The site's scripts were written against the site's page. Asked only when the phone could not make the page from the site's
        // source (site-updater.js mainKept): then, if the site's home page has an element the app's page does not, a new script may
        // reach for it, and the files wait for a new build. A page made from the site carries its new ids itself.
        gate: function (manifest) {
            if (!manifest.ids) return false;
            return fetch(SITE_CONFIG.site + '/', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (html) {
                if (!html) return false;
                var site = ids(html), mine = {};
                manifest.ids.forEach(function (i) { mine[i] = 1; });
                for (var i in site) if (!mine[i]) { console.log('[dg-site] the site page has #' + i + ', the bundled one does not: no update'); return false; }
                return true;
            }).catch(function () { return false; });
        }
    };
    // @site-updater (inlined from src/site-updater.js by build-assets.js)

    // The bridge sets a few menu strings once, under the language active at build time: the version row's "check"
    // button and the recent-texts-in-shortcuts row. Re-label them when the page language is switched so they do not
    // keep the launch language (the site's own rows already follow it through i18n).
    document.addEventListener('dhamma:languagechange', function () {
        var ru = document.documentElement.lang === 'ru';
        var btn = document.getElementById('dgAppVersionCheck');
        if (btn && btn.lastChild && btn.lastChild.nodeType === 3) btn.lastChild.textContent = window.dgAppText('check', ru, 'проверить', 'check');
        var st = document.getElementById('dgDynShortcutsTitle');
        if (st) st.textContent = window.dgAppText('recent-texts-in-app-shortcuts', ru, 'Недавние тексты в ярлыках', 'Recent texts in app shortcuts');
        var sd = document.getElementById('dgDynShortcutsDesc'), n = window.DG_SHORTCUTS_MAX;   // the first part's SHORTCUTS_MAX (another function scope)
        if (sd) sd.textContent = ru
            ? 'До ' + n + (n === 1 ? ' текста' : ' текстов') + ' в меню долгого нажатия на значок приложения.'
            : 'Up to ' + n + (n === 1 ? ' text' : ' texts') + ' in the long-press menu of the app icon.';
    });

    function afterLoad() { setTimeout(function () { updateSite(); }, 8000); }
    if (document.readyState === 'complete') afterLoad();
    else window.addEventListener('load', afterLoad, { once: true });
})();
