// The shared site updater (src/site-updater.js) as the apps use it: nothing is taken without a good signature on the site's
// list, from a site that is not newer than the bundle, or whose bytes differ from the list; a write that fails takes the
// round back; the boot guard counts starts of the app, not page loads. Run: node test/site-updater.test.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const nodeCrypto = require('crypto');

const KEY = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const OTHER = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PUB = KEY.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'site-updater.js'), 'utf8');
const sha = (text) => nodeCrypto.createHash('sha256').update(text).digest('hex');
const ORIGIN = 'https://dhamma.gift';

function signed(list, key = KEY.privateKey) {
    const text = JSON.stringify(list);
    return { signed: text, sig: nodeCrypto.sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }).toString('base64') };
}

function page({ ls = {}, ss = {}, plugin, fetchFn, config = {}, readyState = 'complete', version, reloads = [] }) {
    const timers = [], docListeners = {};
    const win = { __DG_APP_VERSION__: version || ls.dgAppVersion || '1.0.1', crypto: nodeCrypto.webcrypto, addEventListener() {},
        location: { hostname: '127.0.0.1', reload: () => reloads.push(1) }, __dgSiteKey: PUB };   // the updater's test hook: this file's key in place of the site's
    const localStorage = { setItem: (k, v) => { ls[k] = String(v); }, removeItem: (k) => { delete ls[k]; }, getItem: (k) => (k in ls ? ls[k] : null) };
    const sessionStorage = { setItem: (k, v) => { ss[k] = String(v); }, removeItem: (k) => { delete ss[k]; }, getItem: (k) => (k in ss ? ss[k] : null) };
    const document = { readyState, visibilityState: 'visible', getElementById: () => null, addEventListener: (t, f) => { (docListeners[t] = docListeners[t] || []).push(f); } };
    const body = new Function('Cap', 'store', 'SITE_CONFIG', 'window', 'document', 'navigator', 'fetch', 'localStorage', 'sessionStorage', 'crypto',
        'TextDecoder', 'TextEncoder', 'btoa', 'atob', 'console', 'setTimeout', code + '\nreturn updateSite;');
    const update = body({ Plugins: { DgSite: plugin } }, (k) => localStorage.getItem(k),
        Object.assign({ site: ORIGIN, urlFor: (p) => p, silent: true }, config), win, document, { onLine: true }, fetchFn,
        localStorage, sessionStorage, nodeCrypto.webcrypto, TextDecoder, TextEncoder, (s) => Buffer.from(s, 'binary').toString('base64'),
        (s) => Buffer.from(s, 'base64').toString('binary'), { log() {} }, (f, ms) => { timers.push(f); return timers.length; });
    return { update, ls, ss, timers, hide: () => { document.visibilityState = 'hidden'; (docListeners.visibilitychange || []).forEach((f) => f()); },
        show: () => { document.visibilityState = 'visible'; (docListeners.visibilitychange || []).forEach((f) => f()); } };
}

function dgPlugin(log, { failPut = 0 } = {}) {
    let puts = 0;
    return {
        put: async (o) => { if (++puts === failPut) throw new Error('ENOSPC'); log.push('put ' + o.path); },
        commit: async () => { log.push('commit'); }, discard: async () => { log.push('discard'); },
        apply: async () => { log.push('apply'); }, clear: async () => { log.push('clear'); },
    };
}

async function check({ siteFiles, list, env, bundleCommit = 'b0', bundleTime = 1000, gateOpen = true, failPath, plugin, manual, force = true, twice = false, ls = { dgAppVersion: '1.0.1' }, pages, own, bundleHashes, listStatus, version, reloads }) {
    const log = [];
    const bundleFiles = { '/read/js/voice.js': 'old voice', '/read/css/voice.css': 'same css' };
    const site = siteFiles || { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'same css' };
    const hashes = {};
    for (const [p, t] of Object.entries(site)) hashes[p] = sha(t);
    const theList = list || { origin: ORIGIN, commit: 'c2', commitTime: 2000, contains: ['c2', 'c1', 'b0'], hashes };
    const bundle = { files: Object.keys(bundleFiles), hashes: Object.fromEntries(Object.entries(bundleFiles).map(([p, t]) => [p, sha(t)])), ids: ['a'], own };
    Object.assign(bundle.hashes, bundleHashes);
    if (bundleCommit) bundle.commit = bundleCommit; else bundle.built = new Date(bundleTime * 1000).toISOString();
    const fetchFn = async (url) => {
        log.push('fetch ' + url.replace(ORIGIN, ''));
        if (url === '/site-manifest.json') return { ok: true, json: async () => bundle };
        if (url === ORIGIN + '/app-site-manifest.json') return listStatus ? { ok: false, status: listStatus } : env === null ? { ok: false, status: 404 } : { ok: true, json: async () => env || signed(theList) };
        const p = url.replace(ORIGIN, '');
        if (p === failPath) throw new Error('offline');
        const served = (failPath === 'tamper:' + p) ? 'tampered' : site[p];
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(Buffer.from(served)).buffer };
    };
    const pg = page({ ls, plugin: plugin ? plugin(log) : dgPlugin(log), fetchFn, config: { manual, gate: async () => gateOpen, pages }, version, reloads });
    const [res, res2] = await Promise.all([pg.update(force), twice ? pg.update(true) : null]);
    return { res, res2, log, ls: pg.ls, pg };
}

(async () => {
    let r = await check({ gateOpen: false });
    assert.ok(!r.log.some((l) => l.startsWith('put')), 'gate closed: nothing applied');
    assert.strictEqual(r.res.state, 'needsApp', 'gate closed: said as a refused update, not «Актуально»');

    r = await check({});
    assert.deepStrictEqual(r.log.filter((l) => /^(put|commit|fetch \/read)/.test(l)), ['fetch /read/js/voice.js', 'put /read/js/voice.js', 'commit'],
        'only the changed file is fetched (the list says the css is the same) and stored, then committed');
    assert.strictEqual(r.res.state, 'new');
    assert.strictEqual(r.ls.dgSiteFresh, 'pending', 'serving from the next start');
    assert.ok(r.ls.dgSiteCheckedAt, 'a complete check is stamped');

    r = await check({ failPath: '/read/js/voice.js' });
    assert.ok(!r.log.some((l) => l.startsWith('put')), 'a failed fetch: all or nothing');
    assert.strictEqual(r.res.state, 'failed');
    assert.ok(!r.ls.dgSiteCheckedAt, 'a failed check is not stamped');

    r = await check({ manual: true, force: false });
    assert.deepStrictEqual(r.log, [], 'manual mode: a check nobody asked for fetches nothing');
    r = await check({ manual: true, force: true });
    assert.ok(r.log.includes('put /read/js/voice.js'), 'manual mode: the person asks, the changed file is put');

    r = await check({ env: { signed: JSON.stringify({ origin: ORIGIN, commitTime: 2000, hashes: {} }) } });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)) && r.res.state === 'failed', 'an unsigned list: nothing');
    r = await check({ env: null });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)) && r.res.state === 'failed', 'no list on the site: nothing');
    const sh = { '/read/js/voice.js': sha('new voice'), '/read/css/voice.css': sha('same css') };
    r = await check({ env: signed({ origin: ORIGIN, commit: 'x', commitTime: 2000, hashes: sh }, OTHER.privateKey) });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)) && r.res.state === 'failed', 'signed with another key: nothing');
    r = await check({ list: { origin: 'https://test.dhamma.gift', commit: 'x', commitTime: 2000, hashes: sh } });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)) && r.res.state === 'failed', "another site's list: nothing");
    r = await check({ bundleCommit: 'c2' });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)) && r.res.state === 'current', 'the site is at the bundle\'s own commit: nothing');
    r = await check({ bundleCommit: 'f9' });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)) && r.res.state === 'current', 'the site does not descend from the bundle (it is older or elsewhere): nothing');
    r = await check({ bundleCommit: null, bundleTime: 1000 });
    assert.ok(r.log.includes('put /read/js/voice.js'), 'no commit in the bundle (Dict, Uposatha): a site commit after the build is newer');
    r = await check({ bundleCommit: null, bundleTime: 2000 });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)), 'no commit in the bundle: a site commit before the build is not newer');
    r = await check({ bundleCommit: null, bundleTime: 0 });
    assert.ok(!r.log.some((l) => /^(put|fetch \/read)/.test(l)), 'a bundle of unknown age: nothing');
    r = await check({ failPath: 'tamper:/read/js/voice.js' });
    assert.ok(!r.log.some((l) => l.startsWith('put')) && r.res.state === 'failed', 'bytes that differ from the signed list: nothing');

    // Two changed files, the second write fails: the round is taken back.
    const two = { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'new css' };
    r = await check({ siteFiles: two, plugin: (log) => dgPlugin(log, { failPut: 2 }) });
    assert.ok(r.log.includes('discard') && !r.log.includes('commit'), 'Dhamma.Gift: the kept-apart round is discarded');
    assert.ok(!r.ls.dgSiteHashes && r.res.state === 'failed', 'nothing recorded as applied');
    r = await check({ siteFiles: two, plugin: (log) => { let n = 0; return { put: async (o) => { if (++n === 2) throw new Error('ENOSPC'); log.push('put ' + o.path); }, clear: async () => { log.push('clear'); } }; } });
    assert.ok(r.log.includes('clear'), 'a DgSite without rounds (Dict, Uposatha): everything downloaded goes');

    // The boot guard: loads within one run of the app are one start; three starts that never ran for a few seconds roll back.
    const log = [];
    const ls = { dgSiteFresh: 'pending', dgAppVersion: '1.0.1' };
    const noFetch = async () => { throw new Error('no network in this test'); };
    let ss = {};
    for (let i = 0; i < 5; i++) page({ ls, ss, plugin: dgPlugin(log), fetchFn: noFetch, readyState: 'loading' });   // a run with reloads, all < 4 s
    assert.strictEqual(ls.dgSiteBoots, '1', 'five page loads in one run are one start');
    ss = {}; page({ ls, ss, plugin: dgPlugin(log), fetchFn: noFetch, readyState: 'loading' });
    assert.strictEqual(ls.dgSiteBoots, '2');
    ss = {}; const run3 = page({ ls, ss, plugin: dgPlugin(log), fetchFn: noFetch, readyState: 'loading' });
    await new Promise((res) => setImmediate(res));
    assert.ok(log.includes('clear') && ls.dgSiteBroke === '1', 'the third start that never settled puts the bundle back');
    void run3;

    const ls2 = { dgSiteFresh: 'pending', dgAppVersion: '1.0.1' }, log2 = [];
    const ok = page({ ls: ls2, ss: {}, plugin: dgPlugin(log2), fetchFn: noFetch });
    ok.timers.forEach((f) => f());   // the page ran for a few seconds
    assert.strictEqual(ls2.dgSiteFresh, '0', 'a page that ran for a few seconds proves the files');
    const ls3 = { dgSiteFresh: '1', dgSiteBoots: '1', dgAppVersion: '1.0.1' };
    page({ ls: ls3, ss: {}, plugin: dgPlugin([]), fetchFn: noFetch, readyState: 'loading' }).hide();
    assert.strictEqual(ls3.dgSiteFresh, '0', 'leaving the app (hidden) proves them too');

    // A person's check while the start's own check is under way joins it: its answer, not 'busy' at once (the version row's
    // icon stopped and "Checking…" stayed, owner 2026-11-01)
    r = await check({ twice: true });
    assert.strictEqual(r.res2.state, r.res.state, 'the second check answers what the running one found');
    assert.notStrictEqual(r.res2.state, 'busy');
    assert.strictEqual(r.log.filter((l) => l === 'commit').length, 1, 'and the round runs once');

    // The main page from the site (SITE_CONFIG.pages): its source as the list names it, made the app's page by make(); a make()
    // that cannot do its edits keeps the app's page and takes the round's files all the same; an unchanged source is not fetched again
    {
        const withPage = { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'same css', '/app-src/search/index.html': '<html>site page</html>' };
        const pages = [{ path: '/index.html', source: '/app-src/search/index.html', make: (h) => h.replace('site page', 'app page') }];
        r = await check({ siteFiles: withPage, pages });
        assert.ok(r.log.includes('put /index.html') && r.log.includes('put /read/js/voice.js'), 'page and files stored: ' + r.log);
        assert.strictEqual(JSON.parse(r.ls.dgSiteHashes)['page:/index.html'], sha('<html>site page</html>'), 'the source hash is kept');
        r = await check({ siteFiles: withPage, pages: [{ ...pages[0], make: () => { throw new Error('viewport meta not found'); } }] });
        assert.ok(!r.log.includes('put /index.html') && r.log.includes('put /read/js/voice.js'), 'a page that cannot be made is kept: ' + r.log);
        r = await check({ siteFiles: withPage, pages, ls: { dgAppVersion: '1.0.1', dgSiteHashes: JSON.stringify({ 'page:/index.html': sha('<html>site page</html>') }) } });
        assert.ok(!r.log.some((l) => l.includes('/app-src/')), 'an unchanged page source is not fetched: ' + r.log);
    }
    // The gate with pages (Dhamma.Gift, owner 2026-11-17): a page made from the site's source carries the site's new ids, so the gate
    // is not asked; asked (and its no refuses the whole round) only when the page could not be made; without pages (Uposatha) as before
    {
        const withPage = { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'same css', '/app-src/search/index.html': '<html>site page</html>' };
        const pages = [{ path: '/index.html', source: '/app-src/search/index.html', make: (h) => h }];
        r = await check({ siteFiles: withPage, pages, gateOpen: false });
        assert.ok(r.log.includes('put /index.html') && r.log.includes('put /read/js/voice.js') && r.res.state === 'new', 'page made: the gate is not asked: ' + r.log);
        const broken = [{ ...pages[0], make: () => { throw new Error('viewport meta not found'); } }];
        r = await check({ siteFiles: withPage, pages: broken, gateOpen: false });
        assert.ok(!r.log.some((l) => l.startsWith('put')) && r.res.state === 'needsApp', 'page not made + gate closed: nothing taken, needsApp: ' + r.log + ' ' + r.res.state);
        assert.ok(!r.ls.dgSiteCheckedAt, 'a refused round is not stamped: asked again next time');
        r = await check({ siteFiles: withPage, pages: broken, gateOpen: true });
        assert.ok(r.log.includes('put /read/js/voice.js') && !r.log.includes('put /index.html'), 'page not made + gate open: the files, the app keeps its page: ' + r.log);
        r = await check({ siteFiles: { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'same css' }, pages, gateOpen: false });
        assert.ok(!r.log.some((l) => l.startsWith('put')) && r.res.state === 'needsApp', 'the site does not vouch for the page source + gate closed: refused: ' + r.log);
    }
    // A page that does not come up (SITE_CONFIG.ready stays false) with files not yet proven: the bundle's copy goes back in the same
    // run (ultra's review 2026-11-12); one that comes up is marked good
    for (const up of [false, true]) {
        const log = [];
        const plugin = { put: async () => {}, clear: async () => { log.push('clear'); }, list: async () => ({ paths: [] }) };
        const pg = page({ ls: { dgSiteFresh: '1', dgSiteBoots: '0', dgAppVersion: '1.0.1' }, ss: { dgSiteRun: '1' }, plugin, fetchFn: async () => ({ ok: false }), config: { ready: () => up } });
        for (let i = 0; i < 30 && pg.timers.length; i++) { const f = pg.timers.shift(); f(); await new Promise((r) => setImmediate(r)); }
        if (up) assert.ok(!log.includes('clear') && pg.ls.dgSiteFresh === '0', 'a page that came up is marked good: ' + log + ' ' + pg.ls.dgSiteFresh);
        else assert.ok(log.includes('clear') && pg.ls.dgSiteBroke === '1', 'a page that never came up is taken back: ' + log);
    }
    // The page and its bundles are one piece: a bundle that cannot be made keeps the page too
    {
        const files = { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'same css', '/app-src/search/index.html': 'page', '/a.js': 'A', '/b.js': 'B' };
        const pages = [{ path: '/index.html', source: '/app-src/search/index.html', make: (h) => h },
            { path: '/assets/js/home-bundle.js', sources: ['/a.js', '/b.js'], make: (t) => t.join(';') }];
        r = await check({ siteFiles: files, pages });
        assert.ok(r.log.includes('put /index.html') && r.log.includes('put /assets/js/home-bundle.js'), 'page and bundle together: ' + r.log);
        r = await check({ siteFiles: files, pages: [pages[0], { ...pages[1], make: () => { throw new Error('no'); } }] });
        assert.ok(!r.log.includes('put /index.html') && !r.log.includes('put /assets/js/home-bundle.js') && r.log.includes('put /read/js/voice.js'), 'neither without the other: ' + r.log);
    }
    // A stored update takes over on a return after a long break (the app lives for days; owner 2026-11-27), not after a short one
    {
        const now = Date.now;
        try {
            for (const [mins, applied] of [[5, false], [31, true]]) {
                let t = 1e12; Date.now = () => t;
                r = await check({});
                r.pg.hide(); t += mins * 60000; r.pg.show();
                await new Promise((res) => setImmediate(res));
                assert.strictEqual(r.log.includes('apply'), applied, 'back after ' + mins + ' min: ' + (applied ? 'applied' : 'waits') + ' ' + r.log);
            }
            r = await check({ failPath: '/read/js/voice.js' });
            let t = 1e12; Date.now = () => t; r.pg.hide(); t += 60 * 60000; r.pg.show();
            await new Promise((res) => setImmediate(res));
            assert.ok(!r.log.includes('apply'), 'nothing stored: nothing to apply');
        } finally { Date.now = now; }
    }
    // The review of 2026-12-14
    {
        const src = '/app-src/search/index.html';
        const files = { '/read/js/voice.js': 'new voice', '/read/css/voice.css': 'same css', [src]: '<script src="/assets/js/new.js?v=2"></script><script src="/assets/js/home-bundle.js"></script><!-- <script src="/assets/js/off.js"></script> --><script>x="/assets/js/huge.js"</script>',
            '/assets/js/new.js': 'N', '/assets/js/home-bundle.js': 'the site\'s', '/assets/js/off.js': 'O', '/assets/js/huge.js': 'H' };
        const pages = [{ path: '/index.html', source: src, make: (h) => h }];
        // a page source that did not come, or came with other bytes: a failed round, not the site's scripts under the old page
        for (const failPath of [src, 'tamper:' + src]) {
            r = await check({ siteFiles: files, pages, failPath });
            assert.ok(!r.log.some((l) => l.startsWith('put')) && r.res.state === 'failed' && !r.ls.dgSiteCheckedAt, failPath + ': all or nothing: ' + r.log);
        }
        // a new file the page loads comes with it; the app's own bundle, a commented tag and a path in a script do not
        r = await check({ siteFiles: files, pages, own: ['/assets/js/home-bundle.js'] });
        assert.deepStrictEqual(r.log.filter((l) => l.startsWith('put /assets')), ['put /assets/js/new.js'], 'the new file comes with the page: ' + r.log);
        // a fresh install whose page was made from this very source does not take it again
        r = await check({ siteFiles: files, pages, bundleHashes: { [src]: sha(files[src]) } });
        assert.ok(!r.log.some((l) => l.includes('/app-src/')), 'the bundle was made from this source: ' + r.log);
        // an older list with a good signature
        r = await check({ ls: { dgAppVersion: '1.0.1', dgSiteTime: '3000' } });
        assert.ok(!r.log.some((l) => l.startsWith('put')) && r.res.state === 'current', 'older than what was taken last: nothing');
        r = await check({});
        assert.strictEqual(r.ls.dgSiteTime, '2000', 'the time of the taken list is kept');
        r = await check({ listStatus: 503 });
        assert.ok(r.res.state === 'failed' && !r.ls.dgSiteCheckedAt, 'a restarting site is asked again');
        r = await check({ listStatus: 404 });
        assert.ok(r.ls.dgSiteCheckedAt, 'no list at all: not asked again for a while');
        // a plugin that writes the live files: the next page already runs on them
        r = await check({ plugin: (log) => ({ put: async (o) => { log.push('put ' + o.path); }, clear: async () => {} }) });
        assert.strictEqual(r.ls.dgSiteFresh, '1');
        // a new version of the app: the check waits for the drop; the page reloads only when the older version's files were there
        for (const left of [[], ['/x.js']]) {
            const reloads = [];
            r = await check({ version: '1.0.2', reloads, ls: { dgAppVersion: '1.0.1', dgSiteHashes: '{"/read/js/voice.js":"old"}' },
                plugin: (log) => Object.assign(dgPlugin(log), { list: async () => ({ files: left }), clear: () => new Promise((ok) => setTimeout(() => { log.push('clear'); ok(); }, 20)) }) });
            assert.ok(r.log[0] === 'clear' && r.log.includes('commit') && r.ls.dgSiteHashes && r.ls.dgAppVersion === '1.0.2', 'cleared, then checked: ' + r.log);
            assert.strictEqual(reloads.length, left.length);
        }
        const reloads = [];
        page({ ls: { dgSiteFresh: '1', dgSiteBoots: '2', dgAppVersion: '1.0.1' }, plugin: dgPlugin([]), fetchFn: noFetch, readyState: 'loading', reloads });
        await new Promise((res) => setImmediate(res));
        assert.strictEqual(reloads.length, 1, 'the third start that did not work reloads on the bundle');
    }
    console.log('site-updater: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
