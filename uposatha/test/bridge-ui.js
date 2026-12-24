// Browser check for the Uposatha app's bridge (src/uposatha-bridge.js) and its launch screens: the
// real bridge, injected at document start over the real calendar page of a dg-node checkout, with the
// Capacitor plugins replaced by recorders. Nothing here can tell whether a notification arrives on a
// phone — that needs a device (the reminders are LocalNotifications, scheduled by the page).
//
//   (cd uposatha && node build.js) then:  node uposatha/test/bridge-ui.js
//   DG_SITE=http://localhost:3003 (dg-node-test) by default; screenshots go to DG_SHOTS.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('/usr/lib/node_modules/@playwright/cli/node_modules/playwright');

const ROOT = path.join(__dirname, '..');
const SITE = process.env.DG_SITE || 'http://localhost:3003';
const SHOTS = process.env.DG_SHOTS || '/var/www/html/dict-app';
const PAGE = SITE + '/uposatha-calendar?app=1';
const { bridgeSource } = require(path.join(ROOT, 'build.js'));

const results = [];
function check(name, actual, expected) {
    const pass = JSON.stringify(actual) === JSON.stringify(expected);
    results.push(pass);
    console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : `\n       expected ${JSON.stringify(expected)}\n       actual   ${JSON.stringify(actual)}`}`);
}

// The plugins, as recorders. window.__calls collects what the app asked of them.
function capacitorStub() {
    window.__calls = { shortcuts: [], channels: [], native: [], scheduled: [], picks: 0, exit: 0 };
    window.__back = null;
    window.Capacitor = {
        getPlatform: () => 'android',
        isNativePlatform: () => true,
        Plugins: {
            App: { addListener: (n, cb) => { if (n === 'backButton') window.__back = cb; return { remove() {} }; }, exitApp: () => { window.__calls.exit++; } },
            DgShortcuts: { set: (o) => { window.__calls.shortcuts.push(o.items); window.__calls.lastSet = o; return Promise.resolve({ count: o.items.length }); } },
            DgAlarm: {
                // window.__alarmArmed (a Set, set by a check): the sound alarms the system holds, as DgAlarm keeps them.
                schedule: (o) => { window.__calls.alarms = (window.__calls.alarms || []).concat(o.items); if (window.__alarmArmed) o.items.forEach((i) => window.__alarmArmed.add(i.id)); return Promise.resolve(); },
                cancel: (o) => { window.__calls.alarmCancels = (window.__calls.alarmCancels || []).concat(o.ids); if (window.__alarmArmed) o.ids.forEach((id) => window.__alarmArmed.delete(id)); return Promise.resolve(); },
                pending: () => Promise.resolve({ ids: window.__alarmArmed ? [...window.__alarmArmed] : [] }),
            },
            DgSound: {
                dndAccess: () => Promise.resolve({ granted: !!window.__dnd }),
                requestDndAccess: () => { window.__calls.dndAsked = (window.__calls.dndAsked || 0) + 1; return Promise.resolve(); },
                pick: () => { window.__calls.picks++; return Promise.resolve({ channelId: 'uposatha-own-1', name: 'My bell' }); },
                channel: (c) => { window.__calls.native.push(c); return Promise.resolve(); },
            },
            LocalNotifications: {
                requestPermissions: () => Promise.resolve({ display: 'granted' }),
                createChannel: (c) => { window.__calls.channels.push(c); return Promise.resolve(); },
                // window.__armed (a Map, set by a check): what the system holds, as the plugin keeps it - getPending reads it, cancel takes out.
                getPending: () => Promise.resolve({ notifications: window.__armed ? [...window.__armed.keys()].map((id) => ({ id })) : (window.__pendingNative || []) }),
                cancel: (o) => { window.__calls.cancelled = o.notifications.map((n) => n.id); if (window.__armed) o.notifications.forEach((n) => window.__armed.delete(n.id)); return Promise.resolve(); },
                getDeliveredNotifications: () => Promise.resolve({ notifications: window.__delivered || [] }),
                removeDeliveredNotifications: (o) => { window.__calls.removed = (window.__calls.removed || []).concat(o.notifications.map((n) => n.id)); return Promise.resolve(); },
                addListener: () => ({ remove() {} }),
                // The bridge's own "open the app to extend" notice (7989, U2) is recorded apart, so the checks below see the page's reminders.
                // window.__hold: the plugin waits for the person's answer to the notification permission before it sets anything.
                schedule: (o) => { const r = o.notifications.filter((n) => n.id === 7989); if (r.length) window.__calls.renew = r; window.__calls.scheduled.push(o.notifications.filter((n) => n.id !== 7989));
                    // window.__refuse: the plugin refuses this one (it asked for the permission while another dialog was open).
                    return Promise.resolve(window.__hold).then(() => { if (window.__refuse) { window.__refuse = false; throw new Error('permission'); } if (window.__armed) o.notifications.forEach((n) => window.__armed.set(n.id, n)); }); },
            },
        },
    };
}

(async () => {
    fs.mkdirSync(SHOTS, { recursive: true });
    const errorServer = spawn('python3', ['-m', 'http.server', '8106', '--bind', '127.0.0.1', '--directory', path.join(ROOT, 'www')], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 900));
    const browser = await chromium.launch({ args: ['--no-sandbox'] });
    const BRIDGE = bridgeSource();
    const ctxOf = (theme, lang, opts = {}) => browser.newContext({
        viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
        colorScheme: theme, locale: lang === 'ru' ? 'ru-RU' : 'en-US', ...opts,
    });
    try {
        // 1. Splash, then the page: tabs, sound option from the DgSound plugin, shortcuts pushed.
        {
            const ctx = await ctxOf('light', 'ru');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => { window.__DG_APP_VERSION__ = 'test'; });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            const errors = [];
            page.on('pageerror', (e) => errors.push(e.message));
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2500);
            check('no web splash (Android draws its own, natively)', await page.evaluate(() => !document.querySelector('.dgls')), true);
            const items = await page.evaluate(() => window.__calls.shortcuts.slice(-1)[0] || null);
            check('shortcuts: Calendar and the three upcoming Uposatha days pushed', items && items.length, 4);
            console.log('       shortcut labels:', JSON.stringify(items && items.map((i) => i.label)), '->', items && items[1].route);
            // U14: a day's id and route are its date (a pinned one stays that day); Calendar's id carries its moon (a pinned one keeps its icon).
            check('shortcuts: ids, route and icon', items && items.map((i, k) => k === 0 ? [i.id === 'dg-calendar-' + i.icon.slice(-1), i.route, /^shortcut_moon_[0-7]$/.test(i.icon)]
                : [/^dg-uposatha-\d{4}-\d\d-\d\d$/.test(i.id) && i.route === '/uposatha-calendar?app=1&tab=cal&day=' + i.id.slice(12), /^shortcut_moon_[0-7]$/.test(i.icon)]),
                [[true, '/uposatha-calendar?app=1&tab=cal', true], [true, true], [true, true], [true, true]]);
            check('shortcuts: stale pinned day shortcuts are named for disabling', await page.evaluate(() => window.__calls.lastSet && [window.__calls.lastSet.stalePrefix, !!window.__calls.lastSet.staleMessage]), ['dg-uposatha-', true]);
            check('page: no script errors', errors, []);
            // Back: drawer first, then a non-home tab goes home, then the app exits.
            await page.evaluate(() => document.querySelector('#appnav [data-tab="cal"]').click());
            await page.waitForTimeout(300);
            check('tab cal is open', await page.evaluate(() => document.body.getAttribute('data-app-tab')), 'cal');
            await page.evaluate(() => window.__back({ canGoBack: false }));
            await page.waitForTimeout(300);
            check('Back on a tab goes to the first tab', await page.evaluate(() => document.body.getAttribute('data-app-tab')), 'home');
            await page.evaluate(() => window.__back({ canGoBack: false }));
            check('Back on the first tab leaves the app', await page.evaluate(() => window.__calls.exit), 1);
            // The tab-change view transition must not touch any other transition (the theme reveal ghosted the page once): the names exist only while a tab changes.
            // the change itself takes 280 ms: on a slow runner it is still going here, so wait for its end (names left for good still fail)
            await page.waitForFunction(() => !document.documentElement.hasAttribute('data-vt'), null, { timeout: 5000 }).catch(() => {});
            check('no view-transition names while idle', await page.evaluate(() => [getComputedStyle(document.querySelector('main.page')).viewTransitionName, getComputedStyle(document.querySelector('.appnav')).viewTransitionName]), ['none', 'none']);
            await page.screenshot({ path: path.join(SHOTS, 'launch-upo-home-light.png') });
            await ctx.close();
        }

        // 1b. Today and tomorrow are named as such (time zone UTC: the 8th day's Uposatha begins on the evening of Oct 2).
        for (const [iso, first] of [['2026-10-01T09:00:00Z', 'Завтра · 8-й день'], ['2026-10-02T09:00:00Z', 'Сегодня · 8-й день']]) {
            const ctx = await ctxOf('light', 'ru');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => { localStorage.setItem('dgUposathaTz', 'UTC'); });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.clock.install({ time: new Date(iso) });
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2500);
            const labels = await page.evaluate(() => (window.__calls.shortcuts.slice(-1)[0] || []).slice(1).map((i) => i.label));
            console.log('       labels at', iso, JSON.stringify(labels));
            // The page decides its language itself (and the neighbour is editing it): the day words are what matter.
            const norm = (s) => String(s).replace('Tomorrow', 'Завтра').replace('Today', 'Сегодня').replace('Day', '').replace('-й день', '').replace(/\s+/g, ' ').replace(' 8', ' 8').trim();
            check(`shortcuts on ${iso.slice(0, 10)}: the first is ${first}`, norm(labels[0]).replace(/[^0-9А-Яа-я·]/g, ''), norm(first).replace(/[^0-9А-Яа-я·]/g, ''));
            await ctx.close();
        }

        // 1c. The widget's data reaches the app after the page has painted: with the bridge in from the start (document-start script),
        // and with the bridge put in AFTER the load, as a WebView without document-start scripts does it (before Chrome 105: the
        // "painted" event is over by then; on Android 11 in Test Lab every widget stayed "Open Uposatha").
        for (const late of [false, true]) {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => { window.Capacitor.Plugins.DgWidget = { put: (o) => { (window.__puts = window.__puts || []).push(o.json); return Promise.resolve(); } }; });
            if (!late) await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            if (late) { await page.waitForTimeout(800); await page.evaluate(BRIDGE); }
            // the hand-over waits for 1.5 s without a repaint and then for an idle moment of the page: wait for it, not for a fixed time
            await page.waitForFunction(() => window.__puts && window.__puts.length > 0, null, { timeout: 20000 }).catch(() => { /* the check below says it */ });
            await page.waitForTimeout(1500);
            const puts = await page.evaluate(() => (window.__puts || []).map((j) => { const d = JSON.parse(j); return [d.days.length, d.uposathas.length > 5, !!(d.moons && d.moons.lit)]; }));
            check(`widget data is handed over ${late ? 'with the bridge put in after the load (old WebViews)' : 'after the first paint'}: once, 31 days, Uposathas, the moon's percent`, puts, [[31, true, true]]);
            await ctx.close();
        }

        // 1d. How Android treats the app in the background is a row of the reminders' settings that is always there (a person may
        // restrict the app later and never learn why the reminders stopped): its state, a warning when "Restricted" (Android keeps
        // such an app's alarms until it is opened), and the way to the system page.
        {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => { window.__bg = { restricted: false, unrestricted: false }; const S = window.Capacitor.Plugins.DgSound; S.background = () => Promise.resolve(window.__bg); S.openBackground = () => { window.__bgOpened = (window.__bgOpened || 0) + 1; return Promise.resolve(); }; });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2500);
            const state = () => page.evaluate(() => { const r = document.querySelectorAll('#dg-bg-row'); return [r.length, r[0] && r[0].getAttribute('data-state'), r[0] && r[0].nextElementSibling && r[0].nextElementSibling.id, r[0] && /: restricted/i.test(r[0].querySelector('.dg-bg-state').textContent)]; });
            const back = async (v) => { await page.evaluate((x) => { window.__bg = x; document.dispatchEvent(new Event('visibilitychange')); }, v); await page.waitForTimeout(500); };
            check('background use: the row is in the reminders settings although nothing is wrong (optimised)', await state(), [1, 'optimized', 'rem-note', false]);
            await page.evaluate(() => document.getElementById('dg-bg-btn').click());
            check('its button opens the system page', await page.evaluate(() => window.__bgOpened), 1);
            await back({ restricted: true, unrestricted: false });
            check('restricted: the same row says so', await state(), [1, 'restricted', 'rem-note', true]);
            await back({ restricted: false, unrestricted: true });
            check('unrestricted: the row stays and says so', await state(), [1, 'unrestricted', 'rem-note', false]);
            await ctx.close();
        }

        {
            const ctx = await ctxOf('dark', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE + '&tab=cal', { waitUntil: 'load' });
            await page.waitForTimeout(1500);
            check('shortcut ?tab=cal opens the calendar tab', await page.evaluate(() => [document.body.getAttribute('data-app-tab'), localStorage.getItem('dgUposathaView')]), ['cal', 'cal']);
            check('text is not selectable on the page, but is in a field, a quote and a Pali word', await page.evaluate(() => {
                const us = (el) => getComputedStyle(el).userSelect;
                const probe = (html) => { const d = document.createElement('div'); d.innerHTML = html; document.body.appendChild(d); return d.firstElementChild; };
                return [us(document.body), us(document.querySelector('h1, h2, .dg-drawer-subtitle') || document.body), us(document.querySelector('input')), us(probe('<span class="pli-lang" lang="pi">satipaṭṭhāna</span>')), us(document.querySelector('#slides') || document.body), us(probe('<b class="selectable">AN 3.37</b>')), us(probe('<b data-selectable>MN 10</b>'))];
            }), ['none', 'none', 'text', 'text', 'text', 'text', 'text']);
            check('own sound: the picker plugin makes "own" an option', await page.evaluate(() => [...document.querySelectorAll('#rem-sound option')].some((o) => o.value === 'own')), true);
            await page.screenshot({ path: path.join(SHOTS, 'launch-upo-cal-dark.png') });
            await ctx.close();
        }

        // 3. The rating invitation appears on the calendar page only (day 61, never shown).
        {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => { localStorage.setItem('dgFirstRunAt', String(Date.now() - 61 * 86400000)); localStorage.removeItem('dgRatePromptShown'); });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(4200);
            check('rating invitation on day 61: the store link is the Uposatha listing', await page.evaluate(() => { const a = document.querySelector('#dgrAsk .dgr-primary'); return a && a.getAttribute('href'); }), 'https://play.google.com/store/apps/details?id=gift.dhamma.uposatha');
            await page.evaluate(() => window.__back({ canGoBack: false }));
            await page.waitForTimeout(400);
            check('Back closes the invitation and the app stays', await page.evaluate(() => [!document.getElementById('dgrAsk'), window.__calls.exit]), [true, 0]);
            await ctx.close();
        }

        // 3b. What the app sets is remembered: a reminder is never set — and so never rung — twice, and one the app never
        // managed to set (its time passed before any schedule held it) is shown once at the next launch, not on every one.
        {
            const seed = () => {
                localStorage.setItem('dgUposathaTz', 'UTC');
                localStorage.setItem('dgUposathaRemind', JSON.stringify({ on: true, lead: 24, d8: true, d14: true, d15: true, sound: 'gong', ownChannel: '', ownName: '' }));
            };
            const launch = async (ctx, iso) => {
                const page = await ctx.newPage();
                await page.clock.install({ time: new Date(iso) });
                await page.goto(PAGE, { waitUntil: 'load' });
                await page.waitForTimeout(2500);
                const got = await page.evaluate(() => (window.__calls.scheduled.flat() || [])
                    .filter((n) => new Date(n.schedule.at).getTime() < Date.now() + 20000).map((n) => n.title));
                const seen = await page.evaluate(() => JSON.parse(localStorage.getItem('dgUposathaNotified') || '[]'));
                await page.close();
                return { got, seen };
            };
            const freshCtx = async () => {
                const c = await ctxOf('light', 'ru');
                await c.addInitScript(capacitorStub);
                await c.addInitScript(seed);
                await c.addInitScript(BRIDGE);
                return c;
            };
            // 09:00 UTC on Oct 1: the 8th day's Uposatha begins the next evening, so its "24 h before" reminder (18:00 today)
            // is still ahead — armed, nothing is shown yet.
            const ctx = await freshCtx();
            const armed = await launch(ctx, '2026-10-01T09:00:00Z');
            check('a reminder still ahead is armed, nothing is shown early', armed.got, []);
            // A day later, in the same app: that reminder has come (the device delivered it, as it was set for 18:00). It must
            // not be set again — the 24 h the list keeps it for used to be 24 h of it ringing on every launch.
            const after = await launch(ctx, '2026-10-02T09:00:00Z');
            check('a reminder that was armed and has come is not shown again on the next launch', after.got, []);
            await ctx.close();
            // A reminder whose time passed while the app was never open before it: shown once, at the launch that finds it.
            const late = await freshCtx();
            const first = await launch(late, '2026-10-02T09:00:00Z');
            check('a reminder whose time passed before it was ever set is shown once', first.got.length, 1);
            console.log('       shown late:', JSON.stringify(first.got), '— remembered:', JSON.stringify(first.seen));
            const next = await launch(late, '2026-10-02T09:05:00Z');
            check('and not again on the launch after that', next.got, []);
            await late.close();
        }

        // 4. The sound source: the alarm stream or the notification stream, per the setting.
        for (const stream of ['notification', 'alarm']) {
            const ctx = await ctxOf('light', 'ru');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript((st) => {
                if (sessionStorage.getItem('seeded')) return;   // once: a reload must keep what the page set
                sessionStorage.setItem('seeded', '1');
                localStorage.setItem('dgUposathaRemind', JSON.stringify({ on: true, lead: 24, d8: true, d14: true, d15: true, sound: 'gong', ownChannel: '', ownName: '' }));
                if (st === 'alarm') localStorage.setItem('dgUposathaSoundStream', 'alarm'); else localStorage.removeItem('dgUposathaSoundStream');
            }, stream);
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2500);
            const got = await page.evaluate(() => ({
                plugin: window.__calls.channels.map((c) => c.id), native: window.__calls.native.map((c) => [c.id, c.stream, c.sound, c.bypass]),
                scheduled: [...new Set((window.__calls.scheduled.flat() || []).map((n) => n.channelId))],
                icons: [...new Set((window.__calls.scheduled.flat() || []).map((n) => n.largeIcon))],
                alarms: (window.__calls.alarms || []).map((a) => [a.sound, a.at > 0]),
            }));
            // The tray is left alone (owner: the sound came, the notification was gone), and the next reminder never takes
            // the id of one still there: its id is its own minute.
            const tray = await page.evaluate(async () => {
                window.__delivered = [{ id: 7000 }, { id: 7990 }, { id: 1 }]; window.__calls.removed = []; window.__calls.scheduled = [];
                const at = new Date(Math.ceil((Date.now() + 86400000) / 60000) * 60000);   // a day ahead: still ahead when the source is changed below
                await window.Capacitor.Plugins.LocalNotifications.schedule({ notifications: [
                    { id: 7000, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at } },
                    { id: 7001, title: 't2', body: 'b2', channelId: 'uposatha-gong-v1', schedule: { at } }] });
                return { removed: window.__calls.removed, ids: window.__calls.scheduled.flat().map((n) => n.id), minute: Math.floor(at.getTime() / 60000) % 1000000 };
            });
            const minute = tray.minute; delete tray.minute;
            check(`stream ${stream}: nothing of ours is taken out of the tray, each reminder has an id of its own minute`,
                tray, { removed: [], ids: [1000000 + minute * 10, 1000000 + minute * 10 + 1] });
            // U2: a minute after the last reminder, the quiet notice that they end there unless the app is opened.
            check(`stream ${stream}: the "open the app to extend" notice follows the last reminder, on a quiet channel`,
                await page.evaluate(() => (window.__calls.renew || []).map((n) => [n.channelId, n.schedule.at.getTime() % 60000 === 0 && n.schedule.at.getTime() > Date.now() + 86400000, /приложение|the app/.test(n.body)])),
                [['dg-renew', true, true]]);
            // The page cancels what is pending by its own range (7000-7899): getPending shows ours (and the renew notice) as that range, cancel maps back.
            check(`stream ${stream}: the page's own cancel still reaches the pending reminders`,
                await page.evaluate(async () => {
                    const LN = window.Capacitor.Plugins.LocalNotifications;
                    window.__pendingNative = [{ id: 1000123 }, { id: 5000456 }, { id: 7990 }, { id: 7989 }];
                    const seen = await LN.getPending();
                    await LN.cancel({ notifications: seen.notifications.filter((n) => n.id >= 7000 && n.id < 7900) });
                    return [seen.notifications.map((n) => n.id), window.__calls.cancelled];
                }), [[7000, 7001, 7990, 7002], [1000123, 7000, 5000456, 7001, 7989, 7002]]);
            // A plan that waits for the notification permission, and the next one the page makes meanwhile (the place arrived: other
            // minutes, other ids). Only the second may stay armed: both armed, with their sound alarms, went past Android's 500 alarms
            // per app and the plugin threw on every opening (owner's phone, 2026-10-25).
            check(`stream ${stream}: a plan made while the previous one waits for the permission replaces it`,
                await page.evaluate(async () => {
                    const LN = window.Capacitor.Plugins.LocalNotifications;
                    const day = Math.ceil((Date.now() + 86400000) / 60000) * 60000, plan = (at) => ({ notifications: [
                        { id: 7000, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date(at) } },
                        { id: 7001, title: 't2', body: 'b2', channelId: 'uposatha-gong-v1', schedule: { at: new Date(at + 60000) } }] });
                    let answer; window.__armed = new Map(); window.__hold = new Promise((r) => { answer = r; });
                    const first = LN.schedule(plan(day));
                    const seen = await LN.getPending();   // the page's own cancel before its next plan: nothing is armed yet
                    await LN.cancel({ notifications: seen.notifications.filter((n) => n.id >= 7000 && n.id < 7900) });
                    const second = LN.schedule(plan(day + 7 * 60000));
                    answer(); await Promise.all([first, second]);
                    const ids = [...window.__armed.keys()].filter((id) => id !== 7989).sort();
                    window.__armed = null; window.__hold = null;
                    const m = Math.floor((day + 7 * 60000) / 60000) % 1000000;
                    return JSON.stringify(ids) === JSON.stringify([1000000 + m * 10, 1000000 + (m + 1) * 10 + 1]) || ids;
                }), true);
            // The same, but the plugin refuses the first plan (the location dialog was open when it asked): its notifications were never
            // set, its sound alarms were. The next plan takes them back by DgAlarm's own list (the emulator run of 2026-10-25: 398 of them).
            if (stream === 'alarm') check('stream alarm: the sound alarms of a refused plan are taken back by the next one',
                await page.evaluate(async () => {
                    const LN = window.Capacitor.Plugins.LocalNotifications;
                    const day = Math.ceil((Date.now() + 86400000) / 60000) * 60000, plan = (at) => ({ notifications: [
                        { id: 7000, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date(at) } },
                        { id: 7001, title: 't2', body: 'b2', channelId: 'uposatha-gong-v1', schedule: { at: new Date(at + 60000) } }] });
                    window.__armed = new Map(); window.__alarmArmed = new Set(); window.__refuse = true;
                    await LN.schedule(plan(day)).catch(() => {});
                    await LN.schedule(plan(day + 7 * 60000));
                    const m = Math.floor((day + 7 * 60000) / 60000) % 1000000, want = [1000000 + m * 10, 1000000 + (m + 1) * 10 + 1];
                    const got = [[...window.__alarmArmed].sort(), [...window.__armed.keys()].filter((id) => id !== 7989).sort()];
                    window.__armed = null; window.__alarmArmed = null;
                    return JSON.stringify(got) === JSON.stringify([want, want]) || got;
                }), true);
            // A refused plan, then the reminders turned off: nothing of it is pending, so the page cancels nothing and schedules an
            // empty plan, which takes the sound alarms back (else the gong rang for months with no notification).
            if (stream === 'alarm') check('stream alarm: turned off after a refused plan, its sound alarms are taken back',
                await page.evaluate(async () => {
                    const LN = window.Capacitor.Plugins.LocalNotifications;
                    const day = Math.ceil((Date.now() + 86400000) / 60000) * 60000;
                    window.__armed = new Map(); window.__alarmArmed = new Set(); window.__refuse = true;
                    await LN.schedule({ notifications: [
                        { id: 7000, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date(day) } },
                        { id: 7001, title: 't2', body: 'b2', channelId: 'uposatha-gong-v1', schedule: { at: new Date(day + 60000) } }] }).catch(() => {});
                    const before = window.__alarmArmed.size;
                    const ours = (await LN.getPending()).notifications.filter((n) => n.id >= 7000 && n.id < 7900);
                    if (ours.length) await LN.cancel({ notifications: ours });
                    await LN.schedule({ notifications: [] });
                    const got = [before, window.__alarmArmed.size, window.__armed.size];
                    window.__armed = null; window.__alarmArmed = null;
                    return JSON.stringify(got) === '[0,0,0]' || got;
                }), true);
            // A test reminder (7990+) is not a plan: a change of the source then sets the real reminders again, not the test.
            if (stream === 'alarm') check('stream alarm: after a test reminder, a change of the source sets the real reminders again',
                await page.evaluate(async () => {
                    const LN = window.Capacitor.Plugins.LocalNotifications;
                    const day = Math.ceil((Date.now() + 86400000) / 60000) * 60000;
                    window.__armed = new Map();
                    await LN.schedule({ notifications: [
                        { id: 7000, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date(day) } },
                        { id: 7001, title: 't2', body: 'b2', channelId: 'uposatha-gong-v1', schedule: { at: new Date(day + 60000) } }] });
                    await LN.schedule({ notifications: [{ id: 7990, title: 'test', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date(Date.now() + 60000) } }] });
                    const n = window.__calls.scheduled.length, sel = document.getElementById('dg-stream');
                    sel.value = 'alarm'; sel.dispatchEvent(new Event('change', { bubbles: true }));
                    await new Promise((r) => setTimeout(r, 1500));
                    const again = window.__calls.scheduled.slice(n).flat().map((x) => x.title).sort();
                    window.__armed = null;
                    return JSON.stringify(again) === '["t","t2"]' || again;
                }), true);
            const suffix = stream === 'alarm' ? '-alarm' : '';
            check(`stream ${stream}: channels are made natively on the ${stream} stream, asking to sound through Do Not Disturb`,
                got.native.some((n) => n[0] === 'uposatha-gong-v1' + (stream === 'alarm' ? '-alarm' : '') && n[1] === stream && n[2] === (stream === 'alarm' ? '' : 'gong.mp3') && n[3] === true) && got.plugin.length === 0, true);
            check(`stream ${stream}: reminders are scheduled on the ${stream} channels`, got.scheduled.length > 0 && got.scheduled.every((id) => id.endsWith('-v1' + suffix)), true);
            check(`stream ${stream}: reminders carry the mirror picture`, got.icons, ['uposatha_notification']);
            check(`stream ${stream}: the sound is played by an alarm of its own only on the alarm source (its channel is then silent)`, stream === 'alarm' ? got.alarms.length > 0 && got.alarms.every((a) => a[0] === 'gong' && a[1]) : got.alarms.length === 0, true);
            check(`stream ${stream}: the settings drawer has the source row`, await page.evaluate(() => [!!document.getElementById('dg-stream-row'), document.getElementById('dg-stream').value]), [true, stream]);
            if (stream === 'notification') {
                // The page redraws its drawer (a clone has none of the old listeners): the row must still work.
                await page.evaluate(() => { const d = document.getElementById('dg-drawer'); const c = d.cloneNode(true); d.parentNode.replaceChild(c, d); });
                await page.waitForTimeout(400);
                check('the source row comes back after the page redraws its drawer', await page.evaluate(() => !!document.getElementById('dg-stream')), true);
                await page.evaluate(() => { window.__marker = 'same page'; window.__calls.cancelled = 0; window.__calls.scheduled.length = 0; });
                await page.evaluate(() => document.querySelector('.dg-menu-btn').click());
                await page.waitForTimeout(700);
                await page.selectOption('#dg-stream', 'alarm');
                await page.waitForTimeout(1200);
                check('changing the source moves the reminders to the alarm channels, on the same page (no reload)', await page.evaluate(() => [window.__marker, localStorage.getItem('dgUposathaSoundStream'), window.__calls.scheduled.length > 0 && window.__calls.scheduled.flat().every((n) => n.channelId.endsWith('-alarm')), window.__calls.native.some((c) => c.stream === 'alarm')]), ['same page', 'alarm', true, true]);
                await page.evaluate(() => document.getElementById('dg-stream-row').scrollIntoView());
                await page.screenshot({ path: path.join(SHOTS, 'launch-upo-stream-row-light.png') });
            }
            await ctx.close();
        }

        // 4a. Which res/raw file an alarm plays: the built-in sounds, the spoken parts, vikala.
        {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => { localStorage.setItem('dgUposathaSoundStream', 'alarm'); });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(1500);
            const names = await page.evaluate(async () => {
                const LN = window.Capacitor.Plugins.LocalNotifications;
                const at = new Date(Date.now() + 90000);
                const ids = ['uposatha-gong-v1', 'uposatha-bell-v1', 'uposatha-vikala-v1', 'uposatha-part-pubbanha-v1', 'uposatha-part-majjhima-v1', 'uposatha-none-v1', 'uposatha-own-123'];
                window.__calls.alarms = [];
                await LN.schedule({ notifications: ids.map((c, i) => ({ id: 7000 + i, title: 't', body: 'b', channelId: c, schedule: { at } })) });
                return { sounds: window.__calls.alarms.map((a) => a.sound), own: window.__calls.scheduled.flat().filter((n) => /own/.test(n.channelId)).map((n) => n.channelId),
                    made: window.__calls.native.filter((c) => c.id === 'uposatha-own-123-silent').map((c) => [c.sound, c.stream]) };
            });
            check('alarm: which sound file each channel plays', names.sounds, ['gong', 'church', 'vikala', 'pubbanha', 'majjhima', 'own']);
            // U9: the own sound is played by the alarm, so its notification goes on a silent channel (it rang twice), made natively.
            check('alarm: the own sound\'s notification is silent (DgAlarm plays it once)', [names.own, names.made], [['uposatha-own-123-silent'], [['', 'alarm']]]);
            await ctx.close();
        }

        // 4a-1. Reminders off: with the bridge the page schedules an empty plan (it clears what is armed); without it (the DG app's
        // plain plugin) it schedules nothing, as an empty schedule there asks for the notification permission.
        for (const withBridge of [true, false]) {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => {
                localStorage.setItem('dgUposathaRemind', JSON.stringify({ on: false, lead: 24, d8: true, d14: true, d15: true, sound: 'gong', ownChannel: '', ownName: '' }));
                window.__alarmArmed = new Set([1000120]);   // a sound alarm left by a refused plan, no notification of it pending
            });
            if (withBridge) await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2500);
            check(`reminders off, ${withBridge ? 'with the bridge: the empty plan takes back the sound alarm left armed' : 'no bridge: no schedule call'}`,
                await page.evaluate(() => [window.__calls.scheduled.length, [...window.__alarmArmed]]), withBridge ? [0, []] : [0, [1000120]]);
            await ctx.close();
        }

        // 4a0. iOS: the same page, the reminders go to DgNotify (with the sound of the channel) and quick actions to DgShortcuts.
        {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => {
                window.Capacitor.getPlatform = () => 'ios';
                window.__ios = { notify: [], cancel: [], listeners: {} };
                const P = window.Capacitor.Plugins;
                delete P.DgAlarm; delete P.DgSound;
                P.DgNotify = {
                    schedule: (o) => { window.__ios.notify = window.__ios.notify.concat(o.items); window.__ios.renew = o.renew; return Promise.resolve({ count: o.items.length }); },
                    cancel: (o) => { window.__ios.cancel = window.__ios.cancel.concat(o.ids); return Promise.resolve(); },
                    getPending: () => Promise.resolve({ notifications: [] }),
                };
                P.DgShortcuts.launchRoute = () => Promise.resolve({ route: '' });
                P.DgShortcuts.addListener = (n, cb) => { window.__ios.listeners[n] = cb; return { remove() {} }; };
            });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2000);
            const got = await page.evaluate(async () => {
                const LN = window.Capacitor.Plugins.LocalNotifications;
                const at = new Date(Date.now() + 90000);
                await LN.createChannel({ id: 'uposatha-gong-v1', name: 'x', sound: 'gong.mp3' });
                await LN.schedule({ notifications: [
                    { id: 7000, title: 'T', body: 'B', channelId: 'uposatha-gong-v1', schedule: { at } },
                    { id: 7001, title: 'T2', body: 'B2', channelId: 'uposatha-part-pubbanha-v1', schedule: { at } },
                    { id: 7002, title: 'T3', body: 'B3', channelId: 'uposatha-own-9', schedule: { at } },
                    { id: 7003, title: 'T4', body: 'B4', channelId: 'uposatha-vikala-v1', schedule: { at: new Date(Date.now() - 1000) } }] });
                await LN.cancel({ notifications: [{ id: 7000 }] });
                return { notify: window.__ios.notify.map((n) => [n.id, n.title, n.sound]), cancel: window.__ios.cancel, android: (window.__calls.scheduled || []).length, channels: (window.__calls.channels || []).length,
                    shortcuts: (window.__calls.shortcuts.slice(-1)[0] || []).map((i) => i.id), listener: typeof window.__ios.listeners.shortcut, renew: window.__ios.renew };
            });
            check('ios: reminders go to DgNotify with the sound of their channel (the reader\'s own sound is the default one; a past reminder is dropped by the native side)', got.notify.map((n) => n.slice(1)), [['T', 'gong'], ['T2', 'pubbanha'], ['T3', ''], ['T4', 'vikala']]);
            check('ios: ids are their own minute, not the place in the list', got.notify.every((n) => n[0] >= 1000000), true);
            check('ios: the text of the "open the app to extend" notice goes with the list (DgNotify sets it after the last one set)', !!(got.renew && got.renew.title && got.renew.body), true);
            check('ios: cancel goes to DgNotify; nothing goes to the Android paths', [got.cancel, got.android, got.channels], [[7000], 0, 0]);
            check('ios: quick actions are pushed and a tap is listened for', [got.shortcuts.length, got.listener], [4, 'function']);
            await ctx.close();
        }

        // 4a2. The status-bar icon of a reminder is the moon of its day (mirrored in the Southern Hemisphere).
        for (const [hemi, want] of [['north', 'ic_stat_moon_1'], ['south', 'ic_stat_moon_7']]) {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript((h) => { localStorage.setItem('dgUposathaHemisphere', h); }, hemi);
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(1500);
            // 3 days after the new moon of 10 Oct 2026: a waxing crescent
            const got = await page.evaluate(async () => {
                window.__calls.scheduled.length = 0;
                await window.Capacitor.Plugins.LocalNotifications.schedule({ notifications: [
                    { id: 7000, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date('2026-10-13T12:00:00Z') } },
                    { id: 7001, title: 't', body: 'b', channelId: 'uposatha-gong-v1', schedule: { at: new Date('2026-09-26T18:00:00Z') } }] });
                return window.__calls.scheduled.flat().map((n) => n.smallIcon);
            });
            check(`moon icon of the reminder's day (${hemi}): waxing crescent, and the full moon of 26 Sep`, got, [want, 'ic_stat_moon_4']);
            await ctx.close();
        }

        // 4b. Do Not Disturb: with the access, channels are made again under "-dnd" ids and reminders move to them.
        {
            const ctx = await ctxOf('light', 'en');
            await ctx.addInitScript(capacitorStub);
            await ctx.addInitScript(() => {
                localStorage.setItem('dgUposathaRemind', JSON.stringify({ on: true, lead: 24, d8: true, d14: true, d15: true, sound: 'gong', ownChannel: '', ownName: '' }));
                window.__dnd = false;
            });
            await ctx.addInitScript(BRIDGE);
            const page = await ctx.newPage();
            // a day with no reminder already past: on the eve of an Uposatha the 24-hour one is late and goes to the
            // silent "missed" channel (run 617, 2026-10-17: ["uposatha-none-v1", "uposatha-gong-v1"])
            await page.clock.setFixedTime(new Date('2026-10-12T12:00:00Z'));
            await page.goto(PAGE, { waitUntil: 'load' });
            await page.waitForTimeout(2500);
            check('DND: without access the channels are the plain ones', await page.evaluate(() => [...new Set(window.__calls.scheduled.flat().map((n) => n.channelId))]), ['uposatha-gong-v1']);
            check('DND: with reminders on and no access, the sheet asks in plain words (once)', await page.evaluate(async () => { await new Promise((r) => setTimeout(r, 1500)); const o = document.getElementById('dgrAsk'); return [!!o, o && o.querySelector('.dgr-title').textContent, localStorage.getItem('dgDndAskedAt') !== null]; }), [true, 'So that a reminder is heard', true]);
            check('DND: its button opens the system page', await page.evaluate(() => { document.querySelector('#dgrAsk .dgr-primary').click(); return [window.__calls.dndAsked, true]; }), [1, true]);
            await page.evaluate(() => { window.__calls.dndAsked = 0; });
            check('DND: the drawer has the row and the button asks for access', await page.evaluate(() => { document.getElementById('dg-dnd-btn').click(); return [!!document.getElementById('dg-dnd-row'), window.__calls.dndAsked]; }), [true, 1]);
            await page.evaluate(() => { window.__dnd = true; window.__calls.scheduled.length = 0; document.dispatchEvent(new Event('visibilitychange')); });
            await page.waitForTimeout(1200);
            check('DND: after the access is given, the reminders move to the "-dnd" channels', await page.evaluate(() => [...new Set(window.__calls.scheduled.flat().map((n) => n.channelId))]), ['uposatha-gong-v1-dnd']);
            check('DND: and the button says it is allowed', await page.evaluate(() => document.getElementById('dg-dnd-btn').textContent.includes('Allowed')), true);
            await ctx.close();
        }

        // 5. The offline page: the "no connection" screen with the extra line about the reminders.
        for (const [theme, lang] of [['light', 'ru'], ['dark', 'en']]) {
            const ctx = await ctxOf(theme, lang);
            await ctx.addInitScript((l) => { try { localStorage.setItem('dhammaLanguage', l); } catch (e) { /* first paint */ } }, lang);
            const page = await ctx.newPage();
            await page.route(/test\.dhamma\.gift|localhost:3003/, (r) => r.abort('internetdisconnected'));
            await page.goto('http://127.0.0.1:8106/error.html', { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(1800);
            // The small window over the page (launch-screens.js, 5eefc8e): what failed, the reminders line, Close and Try again.
            const txt = await page.evaluate(() => {
                const q = (c) => document.querySelector('#dglsErr .' + c);
                return { said: !!(q('dglsc-hd') && q('dglsc-hd').textContent.trim()), ex: q('dglsc-ex') && q('dglsc-ex').textContent,
                    buttons: [q('dglsc-close') && q('dglsc-close').textContent, q('dglsc-bt') && q('dglsc-bt').textContent] };
            });
            check(`offline page ${lang}: what failed, the reminders line, Close and Try again`, txt, { said: true,
                ex: lang === 'ru' ? 'Напоминания уже стоят на телефоне и придут без сети.' : 'Your reminders are set on this phone and will arrive without it.',
                buttons: lang === 'ru' ? ['Закрыть', 'Повторить'] : ['Close', 'Try again'] });
            await page.screenshot({ path: path.join(SHOTS, `launch-upo-error-${lang}-${theme}.png`) });
            await ctx.close();
        }
    } finally {
        await browser.close();
        errorServer.kill();
    }
    console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
    process.exit(results.every(Boolean) ? 0 : 1);
})();
