#!/bin/bash
# Screens of the built Dhamma.Gift APK on an Android emulator (workflow android-screens.yml), so a
# change can be looked at on a real Android WebView before it reaches the owner or a store
# (owner, 2026-09-29: "сними себе сам ... проверь, пришли скриншоты").
# Usage: tools/emu-screens.sh <apk> <out-dir> [package] [screens|shortcuts|edgetoedge|tray|widget|icons|alarms|ownsound|notiftap|notifupdate|reader]
set -u
APK=$1; OUT=$2; PKG=${3:-gift.dhamma.mobile}
REPO=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$OUT"
adb install -r "$APK" || exit 1
# Widgets (Uposatha): the home-screen widgets, looked at on a real Android. A launcher cannot be driven reliably from adb, so the
# debug build carries WidgetPreviewActivity, which draws the REAL widgets (WidgetViews -> RemoteViews.apply, as a launcher does)
# for every case of WidgetSheet.cases(): each of the seven widgets at real cell sizes, a few scenarios and settings, light and
# dark, from a sample of the page's data. Needs the DEBUG apk.
if [ "$PKG" = gift.dhamma.uposatha ] && [ "${4:-}" = widget ]; then
  res="$OUT/widget-result.txt"; : > "$res"
  # One start per theme and group of cases (the activity draws them on the UI thread: a slow emulator answered "not responding"
  # to everything at once). The sheets (the card on a flat back, the case's name below) are pulled at the end.
  adb shell rm -rf /sdcard/Android/data/$PKG/files/widget-previews
  for theme in light dark; do
    adb shell cmd uimode night "$([ "$theme" = dark ] && echo yes || echo no)" > /dev/null 2>&1
    for only in 'moon.*' 'upo-.*' 'strip.*' 'upom.*' 'day.*' 'cal-298.*' 'cal-376.*' 'cal-276.*'; do
      name=$(echo "$only" | tr -cd 'a-z0-9')
      adb shell am force-stop "$PKG"
      adb shell am start -n "$PKG/.WidgetPreviewActivity" --es theme $theme --es only "'$only'" > "$OUT/start-$theme-$name.txt" 2>&1
      sleep 12
      if ! adb shell dumpsys activity activities | grep -q "WidgetPreviewActivity"; then echo "FAIL preview activity did not start ($theme $only)" >> "$res"; fi
      adb exec-out screencap -p > "$OUT/screen-$theme-$name.png" 2>/dev/null
    done
    adb logcat -d -s AndroidRuntime:E DgWidgetPreview:E > "$OUT/crash-$theme.txt" 2>/dev/null
    if [ -s "$OUT/crash-$theme.txt" ] && grep -q "FATAL\|render failed" "$OUT/crash-$theme.txt"; then echo "FAIL crash or a failed render while drawing ($theme)" >> "$res"; else echo "PASS drawn without a crash ($theme)" >> "$res"; fi
  done
  adb shell cmd uimode night no > /dev/null 2>&1
  mkdir -p "$OUT/sheets" && adb pull /sdcard/Android/data/$PKG/files/widget-previews/. "$OUT/sheets" > /dev/null 2>&1
  n=$(ls "$OUT/sheets" | wc -l); echo "$n sheets" >> "$res"
  [ "$n" -lt 100 ] && echo "FAIL too few sheets ($n): some cases were not drawn" >> "$res"
  cat "$res"
  grep -q "^FAIL" "$res" && exit 1
  exit 0
fi
# Reminders after a restore (owner's phone, 2026-10-25: "Uposatha keeps stopping" on every opening after the system asked for the
# notifications): the settings Android's backup brings back are seeded (tools/emu-upo-seed.js), the page schedules before the
# permission is given and plans again when the place arrives, the dialogs are answered as a person would, a few seconds each,
# and the app is opened once more. A crash, or 500 alarms (Android's limit per app), is a FAIL. Needs the DEBUG apk (DevTools).
if [ "$PKG" = gift.dhamma.uposatha ] && [ "${4:-}" = alarms ]; then
  res="$OUT/alarms-result.txt"; : > "$res"; fail=0
  ok() { echo "PASS $*" >> "$res"; }; ko() { echo "FAIL $*" >> "$res"; fail=1; }
  [ "${VIDEO:-0}" = 1 ] && { adb shell screenrecord --bit-rate 4000000 --time-limit 170 /sdcard/alarms.mp4 & RECPID=$!; }
  adb shell cmd location set-location-enabled true
  adb emu geo fix 37.62 55.75 > /dev/null   # Moscow: other sunrise and sunset minutes than the page's 06:00 / 18:00 without a place
  adb logcat -b crash -c
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 20
  # A fresh install, the reminders off (the page's defaults): no notification permission is asked at the start (7ffa8a9:
  # the empty plan goes only to a bridge that takes it, a plain plugin would ask). Android's own dialog is looked for on screen.
  adb shell uiautomator dump /sdcard/ui0.xml > /dev/null 2>&1; adb pull /sdcard/ui0.xml "$OUT/ui-start.xml" > /dev/null 2>&1
  adb exec-out screencap -p > "$OUT/alarms-0-start-reminders-off.png"
  if grep -q 'com.android.permissioncontroller' "$OUT/ui-start.xml" 2>/dev/null; then
    ko "reminders off: a permission dialog at the start ($(grep -oE 'permission_message"[^>]*text="[^"]*' "$OUT/ui-start.xml" | sed 's/.*text="//' | head -1))"
  elif [ -s "$OUT/ui-start.xml" ]; then ok "reminders off: no permission dialog at the start"
  else ko "reminders off: the screen could not be read (uiautomator)"; fi
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}')
  adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  node "$REPO/tools/emu-upo-seed.js" >> "$res" &   # stays connected: the place it gives holds while its session is open
  SEEDPID=$!; sleep 4
  # The permission dialogs, answered like a person: a few seconds of reading, then "While using the app" / "Allow".
  answer() {
    for i in 1 2 3 4 5 6; do
      sleep 8; adb emu geo fix 37.62 55.75 > /dev/null
      rm -f "$OUT/ui.xml"; adb shell rm -f /sdcard/ui.xml; adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/ui.xml" > /dev/null 2>&1
      # The system's own buttons only (the page's own "Allow" for Do Not Disturb opens a settings page, not part of this case)
      b=$(grep -oE 'resource-id="com.android.permissioncontroller:id/permission_allow(_foreground_only)?_button"[^>]*bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' "$OUT/ui.xml" | head -1 | grep -oE '\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]')
      [ -z "$b" ] && continue
      adb exec-out screencap -p > "$OUT/alarms-$1-dialog-$i.png"
      xy=$(echo "$b" | sed -E 's/\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]/\1 \2 \3 \4/' | awk '{print int(($1+$3)/2), int(($2+$4)/2)}')
      echo "$1: answered a dialog at $xy" >> "$res"; adb shell input tap $xy
    done
  }
  count() { adb shell dumpsys alarm | grep -cE "Alarm\{[^}]* $PKG\}"; }
  crashes() { adb logcat -b crash -d | grep -c "Process: $PKG"; }
  answer first; sleep 20
  adb exec-out screencap -p > "$OUT/alarms-1-after-permissions.png"
  wait "$SEEDPID"
  a1=$(count); c1=$(crashes); echo "after the permissions: $a1 alarms of the app, $c1 crash(es)" >> "$res"
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  node "$REPO/tools/emu-upo-seed.js" place | tee -a "$res"
  # Opened again (the owner's crash came at every later opening). Not force-stop: that would take the alarms away.
  adb shell input keyevent KEYCODE_HOME; sleep 2; adb shell am kill "$PKG"; sleep 2
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 25
  answer second; sleep 10
  adb exec-out screencap -p > "$OUT/alarms-2-opened-again.png"
  a2=$(count); c2=$(crashes); echo "opened again: $a2 alarms of the app, $c2 crash(es)" >> "$res"
  adb logcat -b crash -d > "$OUT/crash-buffer.txt"
  adb shell dumpsys alarm > "$OUT/dumpsys-alarm.txt"
  grep -q '^place: {' "$res" && ok "the place arrived: the page planned again with it" || ko "the place never arrived: the second plan of the case did not happen"
  [ "$a1" -ge 150 ] && ok "the reminders were set ($a1 alarms): the scenario ran" || ko "only $a1 alarms: the reminders were not set, the scenario did not run"
  [ "$c2" = 0 ] && ok "no crash" || ko "$c2 crash(es) of the app (crash-buffer.txt)"
  [ "$a2" -lt 500 ] && ok "under Android's 500 alarms per app ($a2)" || ko "$a2 alarms: Android's limit of 500 is reached"
  # A test reminder, then the sound source changed (840f3e2: the test became the plan replayed, the real reminders were dropped).
  if [ "${VIDEO:-0}" = 1 ]; then adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null; adb pull /sdcard/alarms.mp4 "$OUT/alarms.mp4" > /dev/null
    adb shell screenrecord --bit-rate 4000000 --time-limit 170 /sdcard/alarms2.mp4 & RECPID=$!; fi
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  src() { node "$REPO/tools/emu-eval.js" "(async function () { var s = document.getElementById('dg-stream'); if (!s) return 'no sound source row';
    s.value = '$1'; s.dispatchEvent(new Event('change', { bubbles: true })); await new Promise(function (r) { setTimeout(r, 8000); }); return 'source ' + s.value; })()" | tee -a "$res"; }
  node "$REPO/tools/emu-eval.js" "(async function () { var k = document.getElementById('tst-kind'), b = document.getElementById('tst-go'); if (!k || !b) return 'no test reminder button';
    k.value = 'upo'; b.click(); await new Promise(function (r) { setTimeout(r, 5000); }); return 'test reminder: ' + document.getElementById('tst-msg').textContent; })()" | tee -a "$res"
  # The test reminder "now" has to be in the shade, not only answered by the page (owner 2026-10-30: check what the reader gets).
  sleep 3; adb shell dumpsys notification --noredact > "$OUT/dumpsys-notification.txt"
  if grep -q "Uposatha (test)" "$OUT/dumpsys-notification.txt"; then ok "the test reminder 'now' is in the notification shade"; else ko "the test reminder 'now': no notification in the shade (dumpsys-notification.txt)"; fi
  adb shell cmd statusbar expand-notifications; sleep 2; adb exec-out screencap -p > "$OUT/alarms-3a-test-in-shade.png"; adb shell cmd statusbar collapse
  # The change takes back every alarm and sets them again, one by one: counted once the number has settled (run of 1.0.1: 13
  # at 8 s, 177 later), up to a minute. The old fault left none for good.
  settle() { local n=-1 m; for i in $(seq 12); do m=$(count); [ "$m" = "$n" ] && [ "$m" -gt 0 ] && break; n=$m; sleep 5; done; echo "$m"; }
  src notification; a3=$(settle)
  adb exec-out screencap -p > "$OUT/alarms-3-test-then-source.png"
  [ "$a3" -ge 150 ] && ok "a test reminder, then the source changed: the reminders are still set ($a3 alarms)" || ko "a test reminder, then the source changed: only $a3 alarms, the reminders were dropped"
  # Back on the alarm source, then every reminder turned off (each switch the page reads as on: on/day, rem/beg; run 93 left day and beg) (840f3e2 / 7ffa8a9: the sound alarms stayed armed and rang).
  src alarm; a4=$(settle)
  node "$REPO/tools/emu-eval.js" "(function () { ['dgUposathaRemind', 'dgUposathaMeal', 'dgUposathaParts'].forEach(function (k) { var v = JSON.parse(localStorage.getItem(k) || '{}');
    ['on', 'day', 'rem', 'beg'].forEach(function (f) { if (f in v) v[f] = false; }); localStorage.setItem(k, JSON.stringify(v)); }); setTimeout(function () { location.reload(); }, 100); return 'reminders off, reloading'; })()" | tee -a "$res"
  sleep 20; a5=$(count)
  adb exec-out screencap -p > "$OUT/alarms-4-turned-off.png"
  adb shell dumpsys alarm > "$OUT/dumpsys-alarm-off.txt"
  [ "$a4" -ge 50 ] && [ "$a5" -lt 10 ] && ok "turned off: $a4 alarms before, $a5 after" || ko "turned off: $a4 alarms before, $a5 after (want 50+ before and under 10 after)"
  if [ "${VIDEO:-0}" = 1 ]; then adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null; adb pull /sdcard/alarms2.mp4 "$OUT/alarms-2.mp4" > /dev/null; fi
  cat "$res"; exit $fail
fi
# A tap on a reminder in the shade, in every state the app can be in (tools/emu-notiftap.sh); the release apk.
if [ "$PKG" = gift.dhamma.uposatha ] && [ "${4:-}" = notiftap ]; then exec bash "$REPO/tools/emu-notiftap.sh" "$OUT" "$PKG"; fi
if [ "$PKG" = gift.dhamma.uposatha ] && [ "${4:-}" = notifupdate ]; then exec bash "$REPO/tools/emu-notiftap.sh" "$OUT" "$PKG" "$(dirname "$APK")"; fi
# The reader's own sound deleted from the phone (f2a0c54): the gong rings instead of silence. As a person has it: a file picked in
# Android's own picker, a reminder heard with it, the file deleted, a reminder heard again - on both sound sources, and one set
# before the file was deleted, with the app closed. What sounds is told by how long the system plays it: the picked file is 6 s,
# the gong 16. Needs the DEBUG apk (DevTools, run-as).
if [ "$PKG" = gift.dhamma.uposatha ] && [ "${4:-}" = ownsound ]; then
  res="$OUT/ownsound-result.txt"; : > "$res"; fail=0
  ok() { echo "PASS $*" | tee -a "$res"; }; ko() { echo "FAIL $*" | tee -a "$res"; fail=1; }
  js() { node "$REPO/tools/emu-eval.js" "$1"; }
  link() { local pid; pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}" > /dev/null; }
  open() { adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1; sleep "${1:-25}"; link; }
  shot() { adb exec-out screencap -p > "$OUT/ownsound-$1.png"; }
  tap() { # the middle of the first thing on the screen whose text begins so
    adb shell rm -f /sdcard/ui.xml; adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/ui.xml" > /dev/null 2>&1
    local xy; xy=$(python3 - "$OUT/ui.xml" "$1" <<'PY'
import re, sys
t = open(sys.argv[1], encoding='utf-8', errors='replace').read()
for n in re.findall(r'<node [^>]*>', t):
    if re.search(r'(text|content-desc)="' + re.escape(sys.argv[2]), n):
        a = list(map(int, re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', n).groups())); print((a[0] + a[2]) // 2, (a[1] + a[3]) // 2); break
PY
)
    [ -n "$xy" ] && adb shell input tap $xy
  }
  heard() { # heard <USAGE_...> <seconds to listen>: how many seconds a player of that kind was playing
    local end=$(( $(date +%s) + $2 )) first='' last=''
    while [ "$(date +%s)" -lt "$end" ]; do
      if adb shell dumpsys audio | grep "state:started" | grep -q "usage=$1 "; then last=$(date +%s); [ -z "$first" ] && first=$last; fi
      sleep 0.4
    done
    [ -z "$first" ] && echo 0 || echo $((last - first + 1))
  }
  remind() { # a test reminder "now" through the page's own button: which channel it came on
    js "(async function () { document.getElementById('tst-kind').value = 'upo'; document.getElementById('tst-go').click(); return 'sent'; })()" > /dev/null
  }
  channel() { adb shell dumpsys notification --noredact | tr -d '\r' | grep -A40 "NotificationRecord.*$PKG" | grep -oE "channel=uposatha-[a-z0-9-]+" | head -1; }
  store() { js "(function () { var r = JSON.parse(localStorage.getItem('dgUposathaRemind') || '{}'); Object.assign(r, { on: true, lead: 24, d8: true, d14: true, d15: true, sound: 'own', ownChannel: window.__own.channelId, ownName: window.__own.name });
    localStorage.setItem('dgUposathaRemind', JSON.stringify(r)); localStorage.setItem('dgUposathaSoundStream', '$1'); return 'source $1'; })()"; }
  planned() { adb shell run-as "$PKG" cat shared_prefs/NOTIFICATION_STORE.xml | grep -oE "uposatha-(own-[0-9]+|gong-v1)" | sed 's/-[0-9]*$//' | sort | uniq -c | tr -s ' \n' ' '; }

  python3 - "$OUT/dg-own-bell.wav" <<'PY'
import math, struct, sys, wave
w = wave.open(sys.argv[1], 'w'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
w.writeframes(b''.join(struct.pack('<h', int(9000 * math.sin(i * 0.25))) for i in range(16000 * 6))); w.close()
PY
  adb push "$OUT/dg-own-bell.wav" /sdcard/Download/dg-own-bell.wav > /dev/null
  adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/dg-own-bell.wav > /dev/null
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
  adb logcat -b crash -c
  open 30
  # 1. picked in Android's own window
  js "(function () { window.Capacitor.Plugins.DgSound.pick().then(function (r) { window.__own = r; }, function (e) { window.__own = { error: String(e && e.message || e) }; }); return 'picker'; })()" > /dev/null
  own=null
  for i in $(seq 12); do   # a slow emulator: the file, else the Downloads of the open drawer, else the drawer
    sleep 5; own=$(js "JSON.stringify(window.__own || null)"); [ "$own" = null ] || break
    tap dg-own-bell || { grep -q 'text="Open from"' "$OUT/ui.xml" && tap Downloads; } || tap "Show roots" || true
  done
  shot 1-after-the-picker
  echo "picked: $own" | tee -a "$res"
  echo "$own" | grep -q channelId && ok "the file is picked in Android's window" || { ko "the file was not picked"; cat "$res"; exit 1; }
  uri=$(adb shell run-as "$PKG" cat shared_prefs/dg_sound.xml | grep -oE 'content://[^<"]+'); file=$(adb shell content query --uri "$uri" --projection _data | tr -d '\r' | sed -n 's/.*_data=//p')
  echo "kept as $uri = $file" | tee -a "$res"
  gone() { js "window.Capacitor.Plugins.DgSound.ownGone().then(function (r) { return String(r.gone); })"; }
  [ "$(gone)" = false ] && ok "the file is there: the app says so" || ko "the file is there, the app says: $(gone)"
  # 2. with the file: it sounds itself, on both sources
  store notification; js "location.reload()" > /dev/null; sleep 20; link
  echo "planned with the file: $(planned)" | tee -a "$res"
  planned | grep -q uposatha-own && ok "the planned reminders are on the own sound" || ko "the planned reminders are not on the own sound"
  # A built-in gong first (is this emulator heard at all on this source), then the own sound twice. "alert": what Android itself
  # decided for the notification, [key, buzz, beep, blink] of its event log.
  alert() { adb logcat -b events -d | grep notification_alert | grep "$PKG" | tail -1 | grep -oE "\[.*" | tr -d '\r'; }
  adb shell appops get com.android.systemui READ_MEDIA_AUDIO >> "$OUT/systemui.txt" 2>&1; adb shell dumpsys package com.android.systemui | grep -E "READ_MEDIA|READ_EXTERNAL|versionName" >> "$OUT/systemui.txt"
  js "(function () { var r = JSON.parse(localStorage.getItem('dgUposathaRemind')); r.sound = 'gong'; localStorage.setItem('dgUposathaRemind', JSON.stringify(r)); location.reload(); })()" > /dev/null; sleep 20; link
  remind; n=$(heard USAGE_NOTIFICATION 26); echo "control, the built-in gong on the notification source: $n s, $(channel), alert $(alert)" | tee -a "$res"
  js "(function () { var r = JSON.parse(localStorage.getItem('dgUposathaRemind')); r.sound = 'own'; localStorage.setItem('dgUposathaRemind', JSON.stringify(r)); location.reload(); })()" > /dev/null; sleep 20; link
  for t in 1 2; do adb logcat -c; remind; n=$(heard USAGE_NOTIFICATION 20); c=$(channel); echo "own sound, try $t: $n s, $c, alert $(alert)" | tee -a "$res"; adb logcat -d > "$OUT/logcat-own-notification-$t.txt"; [ "$n" -ge 3 ] && break; done
  [ "$n" -ge 3 ] && [ "$n" -le 10 ] && ok "notification source: the own sound rings ($n s, $c)" || ko "notification source: the own sound: $n s, $c"
  adb shell cmd statusbar expand-notifications; sleep 2; shot 2-own-in-shade; adb shell cmd statusbar collapse
  js "window.Capacitor.Plugins.DgAlarm.schedule({ items: [{ id: 7995, at: Date.now() + 4000, sound: 'own' }] }).then(function () { return 'armed'; })" > /dev/null
  n=$(heard USAGE_ALARM 28); [ "$n" -ge 3 ] && [ "$n" -le 10 ] && ok "alarm source: the own sound rings ($n s)" || ko "alarm source: the own sound: $n s"
  # 3. set with the file, then the file deleted and the app closed
  js "window.Capacitor.Plugins.DgAlarm.schedule({ items: [{ id: 7996, at: Date.now() + 25000, sound: 'own' }] }).then(function () { return 'armed'; })" > /dev/null
  adb shell rm "'$file'"; adb shell ls "'$file'" > /dev/null 2>&1 && ko "the file could not be deleted" || ok "the file is deleted from the phone"
  adb shell input keyevent KEYCODE_HOME; sleep 2; adb shell run-as "$PKG" kill -9 "$(adb shell pidof "$PKG" | tr -d '\r')"   # as Android ends it: its alarms stay
  sleep 1; echo "the app's process after it was closed: '$(adb shell pidof "$PKG" | tr -d '\r')'" | tee -a "$res"
  n=$(heard USAGE_ALARM 55); [ "$n" -ge 12 ] && ok "alarm source, the app closed, set before the file was deleted: the gong rings ($n s)" || ko "alarm source, the app closed: $n s of sound (the gong is 16)"
  # 4. opened again: planned anew, and a reminder rings the gong
  adb shell run-as "$PKG" kill -9 "$(adb shell pidof "$PKG" | tr -d '\r')" 2> /dev/null   # the alarm started the process again, without the page
  open 30; adb shell run-as "$PKG" cat shared_prefs/NOTIFICATION_STORE.xml > "$OUT/planned-after.xml"
  [ "$(gone)" = true ] && ok "the file is gone: the app says so" || ko "the file is gone, the app says: $(gone)"
  echo "planned without the file: $(planned) (the own one is the test reminder already shown)" | tee -a "$res"
  if [ "$(adb shell run-as "$PKG" cat shared_prefs/NOTIFICATION_STORE.xml | grep -v 'name="7990"' | grep -c uposatha-own-)" = 0 ] && planned | grep -q uposatha-gong; then ok "the reminders are planned on the gong"; else ko "the reminders are not all on the gong"; fi
  remind; n=$(heard USAGE_NOTIFICATION 30); c=$(channel)
  [ "$n" -ge 12 ] && ok "notification source: the gong rings ($n s, $c)" || ko "notification source: $n s, $c (the gong is 16)"
  adb shell cmd statusbar expand-notifications; sleep 2; shot 3-gong-in-shade; adb shell cmd statusbar collapse
  js "localStorage.setItem('dgUposathaSoundStream', 'alarm'); location.reload()" > /dev/null; sleep 20; link
  remind; n=$(heard USAGE_ALARM 30); [ "$n" -ge 12 ] && ok "alarm source: the gong rings ($n s)" || ko "alarm source: $n s (the gong is 16)"
  shot 4-end; adb shell dumpsys notification --noredact > "$OUT/dumpsys-notification.txt"
  adb logcat -b crash -d > "$OUT/crash-buffer.txt"; grep -q "Process: $PKG" "$OUT/crash-buffer.txt" && ko "a crash (crash-buffer.txt)" || ok "no crash"
  cat "$res"; exit $fail
fi
# Edge to edge (dg-apps#41): the Uposatha app must run UNDER the transparent system bars instead of
# showing the painted strips the DgBars plugin used to draw. Only a real device answers whether it
# does — the WebView's own env(safe-area-inset-*), the status bar's transparency and the window
# background are all native — so the question is settled here, by looking at the pixels of a
# screenshot, and the whole pass is recorded as flow.mp4 (workflow input "video").
if [ "$PKG" = gift.dhamma.uposatha ] && [ "${4:-}" = edgetoedge ]; then
  res="$OUT/edgetoedge-result.txt"; : > "$res"; fail=0
  ok() { echo "PASS $*" >> "$res"; }; ko() { echo "FAIL $*" >> "$res"; fail=1; }
  # screenrecord stops at 180 s: restarted in a loop while the flag file exists, joined at the end.
  [ "${VIDEO:-0}" = 1 ] && touch "$OUT/.rec"
  ( i=0; while [ -f "$OUT/.rec" ]; do adb shell screenrecord --bit-rate 4000000 --time-limit 170 "/sdcard/rec-$i.mp4"; i=$((i+1)); done ) &
  RECPID=$!
  stop_rec() {
    [ "${VIDEO:-0}" = 1 ] || return 0
    rm -f "$OUT/.rec"; adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null
    for f in $(adb shell ls /sdcard/ | tr -d '\r' | grep '^rec-.*\.mp4$' | sort -V); do adb pull "/sdcard/$f" "$OUT/$f" > /dev/null; echo "file '$f'" >> "$OUT/rec.txt"; done
    (cd "$OUT" && ffmpeg -loglevel error -y -f concat -safe 0 -i rec.txt -c copy flow.mp4 && rm -f rec-*.mp4 rec.txt) || true
  }
  launch() { adb shell am force-stop "$PKG"; adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep "${1:-14}"; }
  # Wait until the page has really painted. A cold start on a CI emulator is slow (the first paint
  # came at ~35-40 s in runs 18 and 19; before it the WebView shows the window background), and a
  # screenshot of that background "passes" every edge test while proving nothing. What decides is
  # the screenshot itself: tools/edge-pixels.py reports the share of the screen that is not the
  # page's background, and a painted page is well above 1% (a blank one is 0.0).
  wait_page() {
    local i
    for i in $(seq 1 "${1:-30}"); do
      adb exec-out screencap -p > "$OUT/.wait.png" 2>/dev/null
      if python3 "$REPO/tools/edge-pixels.py" "$OUT/.wait.png" light "$OUT/.wait.json" > /dev/null 2>&1 &&
         python3 -c "import json,sys; sys.exit(0 if json.load(open('$OUT/.wait.json'))['ink_ratio'] > 0.01 else 1)"; then
        echo "page painted after $((i * 5))s"
        return 0
      fi
      sleep 5
    done
    echo "page did not paint within $(( ${1:-30} * 5 ))s"
    return 1
  }
  # Rotate the emulator. `settings put system user_rotation` alone did nothing on API 36 (the
  # screenshots of the "landscape" pass were 1080x2400, run 20), so the window manager is asked
  # directly, and the result is confirmed by the screenshot's own shape.
  rotate() { # $1 = 1 landscape, 0 portrait
    adb shell settings put system accelerometer_rotation 0 > /dev/null 2>&1
    adb shell settings put system user_rotation "$1" > /dev/null 2>&1
    adb shell cmd window user-rotation lock "$1" > /dev/null 2>&1
    local i
    for i in $(seq 1 10); do
      sleep 3
      adb exec-out screencap -p > "$OUT/.rot.png" 2>/dev/null
      local shape
      shape=$(python3 -c "from PIL import Image; im=Image.open('$OUT/.rot.png'); print('land' if im.width > im.height else 'port')" 2>/dev/null)
      if [ "$1" = 1 ] && [ "$shape" = land ]; then return 0; fi
      if [ "$1" = 0 ] && [ "$shape" = port ]; then return 0; fi
    done
    return 1
  }
  measure() { # $1 = name, $2 = light|dark, $3 = port|land (the orientation the shot must be)
    adb shell cmd uimode night "$([ "$2" = dark ] && echo yes || echo no)" > /dev/null 2>&1
    launch 8
    # Rotate AFTER the launch: a fresh activity start put the emulator back to portrait in run 24,
    # so a rotation taken before it was gone by the time the screenshot was made (the light
    # landscape shot there is 1080x2400 and passed only because a portrait shot skips the left/right
    # checks). The orientation is then part of the verdict, not an assumption.
    if [ "${3:-port}" = land ] && ! rotate 1; then ko "$1: the emulator never turned landscape"; fi
    wait_page 30 || ko "$1: the page never painted"
    sleep 3
    adb exec-out screencap -p > "$OUT/edge-$1.png"
    python3 "$REPO/tools/edge-pixels.py" "$OUT/edge-$1.png" "$2" "$OUT/edge-$1.json" > /dev/null
    eval "$(python3 - "$OUT/edge-$1.json" <<'PY'
import json, sys
v = json.load(open(sys.argv[1]))
for k in ("edge_to_edge", "frame_top", "frame_bottom", "top_color", "bottom_color", "page_bg",
          "top_matches_page", "bottom_matches_page", "top_row_uniform", "frame_left", "frame_right",
          "landscape", "text_top", "status_rows", "empty_page", "ink_ratio"):
    print("v_%s=%s" % (k, str(v[k]).lower()))   # booleans as the shell compares them
PY
)"
    # No values: the screenshot could not be read (an emulator that died gives an empty file); say so instead of dying on set -u.
    [ -n "${v_page_bg:-}" ] || { ko "$1: no screenshot to judge (did the emulator stop answering?)"; return 0; }
    echo "$1: page_bg=$v_page_bg status_bar_rows=$v_status_rows top_bar_text=$v_text_top ink=$v_ink_ratio" >> "$res"
    # 0. The screenshot must be the page, not its background: a blank page would satisfy every edge
    #    test below (the only ink on it is the status bar's own clock). A cold start on a CI emulator
    #    painted its first frame after ~40 s in run 18.
    [ "$v_empty_page" = false ] && ok "$1: the page has painted (content, not just the background)" || ko "$1: the screenshot is an empty page ($v_page_bg) — nothing to judge"
    # 1. The page must reach both edges: no flat painted band at the top or the bottom, and the very
    #    first row of the screen must be the page's own background.
    [ "$v_frame_top" = 0 ] && ok "$1: the page reaches the top edge (no painted strip)" || ko "$1: $v_frame_top px of a strip at the top (top_color $v_top_color, page $v_page_bg)"
    [ "$v_frame_bottom" = 0 ] && ok "$1: the page reaches the bottom edge" || ko "$1: $v_frame_bottom px of a strip at the bottom (bottom_color $v_bottom_color, page $v_page_bg)"
    [ "$v_top_matches_page" = true ] && ok "$1: the first row of the screen is the page's own background ($v_page_bg)" || ko "$1: the first row is $v_top_color, not the page's $v_page_bg"
    [ "$v_edge_to_edge" = true ] && ok "$1: edge to edge (page background $v_page_bg)" || ko "$1: not edge to edge"
    # 2. The status bar shows the page and nothing but the system's own glyphs: its top rows are one
    #    colour (the page's background) all the way across. Page content there — a heading, the search
    #    field of a top bar that ignored the inset — breaks that up, and the clock covers it.
    [ "$v_top_row_uniform" = true ] && ok "$1: nothing of the page is drawn inside the status bar" || ko "$1: the status bar rows are not uniform — page content is under the clock"
    # 3. The status bar area carries the page's own colour: its white by day, its #111111 at night
    #    (the old build painted the navy #1b2836 there). The screenshot rounds 8-bit colours, so the
    #    comparison allows a few levels.
    case "$2" in
      light) want="#ffffff";;
      dark)  want="#111111";;
    esac
    python3 - "$v_top_color" "$want" <<'PY' && ok "$1: the status bar strip is the page's $want ($v_top_color)" || ko "$1: the status bar strip is $v_top_color, not $want"
import sys
c = [int(sys.argv[1][i:i+2], 16) for i in (1, 3, 5)]
w = [int(sys.argv[2][i:i+2], 16) for i in (1, 3, 5)]
sys.exit(0 if all(abs(a - b) <= 8 for a, b in zip(c, w)) else 1)
PY
    [ "$v_bottom_matches_page" = true ] && ok "$1: the bottom edge is the page's own background too" || ko "$1: the bottom edge is $v_bottom_color, not the page's $v_page_bg"
    # 3b. ... and not far below it either: the padding must be the status bar's height, not more
    #     (that is the owner's "отступ слишком большой" — the plugin had reported 52 CSS px for a
    #     22 px drawn bar). The bar's own text starts right under it: 10px of its padding plus the
    #     glyph's ascent, so a gap over ~45 device px means the page was over-padded.
    if [ -n "$v_text_top" ] && [ "$v_text_top" != None ] && [ -n "$v_status_rows" ]; then
      gap=$((v_text_top - v_status_rows))
      if [ "$gap" -le 45 ]; then
        ok "$1: the top bar sits right below the status bar (gap ${gap}px), not a strip lower"
      else
        ko "$1: the top bar starts ${gap}px below the status bar — over-padded"
      fi
    fi

    # 4. Landscape: the camera cutout is on a side there, so the left and right edges are checked
    #    too. A landscape pass whose screenshot is portrait is not evidence of anything: it is a
    #    failure of the rotation, never a pass.
    if [ "${3:-port}" = land ]; then
      if [ "$v_landscape" = true ]; then
        ok "$1: the shot really is landscape ($(python3 -c "from PIL import Image;im=Image.open('$OUT/edge-$1.png');print(f'{im.width}x{im.height}')"))"
        [ "$v_frame_left" = 0 ] && ok "$1: the page reaches the left edge (no cutout strip)" || ko "$1: $v_frame_left px of a strip at the left"
        [ "$v_frame_right" = 0 ] && ok "$1: the page reaches the right edge" || ko "$1: $v_frame_right px of a strip at the right"
      else
        ko "$1: the screenshot is NOT landscape — the emulator did not rotate, nothing was proved"
      fi
    fi
  }
  adb shell settings put system accelerometer_rotation 0 > /dev/null 2>&1
  adb shell cmd window user-rotation lock 0 > /dev/null 2>&1
  adb logcat -c 2>/dev/null || true
  adb shell settings put system accelerometer_rotation 0
  adb shell settings put system user_rotation 0
  adb shell pm clear "$PKG" > /dev/null 2>&1 || true   # first run: the default light theme, no stored state
  measure light light
  measure dark dark
  # Landscape, on the owner's word ("собери сразу с пейзаж портрет"): the wide layout is measured
  # again, sides included (a cutout or a side navigation bar moves the insets there).
  adb shell cmd uimode night no > /dev/null 2>&1
  measure landscape-light light land
  rotate 0 || true
  launch 8; wait_page 30 || true
  adb shell cmd uimode night yes > /dev/null 2>&1
  sleep 3
  measure landscape-dark dark land
  rotate 0 || true
  adb shell cmd uimode night no > /dev/null 2>&1
  #
  # The tablet case (owner: "а андроид с планшетный сможешь сделать?") is taken on THIS emulator by
  # resizing its display to a tablet's CSS size — 1600x2560 at density 2 (800x1280 CSS px is what a
  # 10" tablet gives a page). The pixel_tablet system image never came up on the runner twice (a
  # corrupt download, "Error on ZipFile unknown archive"), and the layout question is about the
  # page's CSS width, not about the machine.
  tablet_pass() {
    adb shell wm size 1600x2560 > /dev/null 2>&1
    adb shell wm density 320 > /dev/null 2>&1
    sleep 6
    measure tablet-light light
    # the burger menu at tablet width: the same page's-own-numbers check as on the phone
    adb shell am force-stop "$PKG"
    adb shell am start -W -n "$PKG/gift.dhamma.uposatha.MainActivity" -a android.intent.action.MAIN --es route "/?drawer=1" > /dev/null
    wait_page 30 || true
    sleep 3
    adb exec-out screencap -p > "$OUT/edge-tablet-drawer.png"
    adb shell run-as "$PKG" cat files/site/dg-edgetoedge.json > "$OUT/dg-edgetoedge-tablet.json" 2>/dev/null || true
    if [ -s "$OUT/dg-edgetoedge-tablet.json" ]; then
      if python3 - "$OUT/dg-edgetoedge-tablet.json" <<'TEOF' | tee -a "$res"
import json, sys
d = json.load(open(sys.argv[1]))
ok = True
def check(cond, text):
    global ok
    print(("PASS " if cond else "FAIL ") + text)
    ok = ok and cond
check(d.get("drawerOpen") is True, "tablet: the burger menu is really open")
# dg-apps#54: the inset reaches the page only where SystemBars passes it through (WebView 140+); on an older
# WebView the window is padded natively and the page rightly gets 0 (the pixel checks above see the bar clear
# of the clock either way). What must hold in both: the menu's content is not above the inset the page has.
top, drawer = d.get("topInset"), d.get("drawerContentTop")
check(top == 0 or (top or 0) >= 20, "tablet: the page's inset is the status bar's or none (window padded): %s px" % top)
check(drawer is not None and top is not None and drawer >= top,
      "tablet: the drawer's content starts at %s px, at or below the inset %s px" % (drawer, top))
sys.exit(0 if ok else 1)
TEOF
      then :; else fail=1; fi
    else
      ko "tablet: no report from the page"
    fi
    adb shell wm size reset > /dev/null 2>&1
    adb shell wm density reset > /dev/null 2>&1
    sleep 4
  }
  tablet_pass || ko "tablet: the resized pass did not run"
  TABLET=yes

  # A short tour for the video: the app layer, a tab, then the dark theme (the page follows the
  # system appearance through prefers-color-scheme, so the same path a reader takes is exercised).
  launch 8; wait_page 30 || true
  adb shell input tap 250 1790; sleep 4     # the Calendar tab
  adb shell input swipe 540 700 540 1500 300; sleep 3
  adb shell cmd uimode night yes > /dev/null 2>&1; sleep 3
  adb exec-out screencap -p > "$OUT/edge-light-to-dark.png"
  launch 8; wait_page 30 || true
  adb shell input tap 250 1790; sleep 4     # the Calendar tab, on the dark page
  adb shell input keyevent KEYCODE_HOME; sleep 2
  stop_rec
  [ -s "$OUT/flow.mp4" ] && echo "video: flow.mp4 ($(du -h "$OUT/flow.mp4" | cut -f1))" >> "$res"
  echo "tablet_profile=$TABLET" >> "$res"
  adb logcat -d -s Capacitor/Console:* Capacitor:* > "$OUT/logcat.txt" 2>/dev/null || true
  grep -iE "Uncaught|TypeError|ReferenceError" "$OUT/logcat.txt" | head -5 >> "$res" || true
  cat "$res"; exit $fail
fi
if [ "$PKG" = gift.dhamma.uposatha ]; then
  # Uposatha: the long-press menu is dynamic shortcuts the page's bridge pushes, so what proves it is the
  # system's own list after one launch (and the version row the bridge fills in).
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null
  # 90 s in the foreground: DgSite stores the update only after every file has come, and a backgrounded WebView stops.
  sleep 90; adb exec-out screencap -p > "$OUT/uposatha-home.png"
  adb shell input keyevent KEYCODE_HOME; sleep 3
  adb shell dumpsys shortcut "$PKG" > "$OUT/shortcuts.txt"
  # The page updates itself from the site (DgSite, files/site/): what arrived, and whether it is the current page.
  # run-as needs the debuggable APK; on a release one these two files stay empty.
  # Opened again: the page must now be the downloaded one. The screen's own text (uiautomator reads a WebView too).
  adb shell am force-stop "$PKG"; adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null
  sleep 25; adb exec-out screencap -p > "$OUT/uposatha-reopened.png"
  adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1; adb shell cat /sdcard/ui.xml > "$OUT/ui-reopened.xml" 2>/dev/null || true
  adb shell run-as "$PKG" find files/site -type f > "$OUT/site-files.txt" 2>&1 || true
  adb shell run-as "$PKG" cat files/site/assets/js/uposatha-calendar.js > "$OUT/site-uposatha-calendar.js" 2>/dev/null || true
  adb logcat -d -s Capacitor/Console:* Capacitor:* > "$OUT/logcat.txt" 2>/dev/null || true
  grep -cE "Shortcut: *dg-|id=dg-" "$OUT/shortcuts.txt"; exit 0
fi
# The library download in the background (issue #62): start it, send the app away, and read the foreground service's own
# notification while the page cannot run. PASS when the byte count grows between samples (or the "downloaded" message
# appears) with the app in the background; the app is then reopened so the import by the page can be seen.
if [ "${4:-}" = download ] && [ "$PKG" = gift.dhamma.mobile ]; then
  res="$OUT/download-result.txt"; : > "$res"; fail=0
  ok() { echo "PASS $*" >> "$res"; }; ko() { echo "FAIL $*" >> "$res"; fail=1; }
  adb logcat -c
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS 2>/dev/null
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 18
  adb exec-out screencap -p > "$OUT/download-0-consent.png"
  # The first-launch sheet's Download, through DevTools (a debug APK; with packs it names what downloads), else by its
  # place on the screen.
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}" > /dev/null 2>&1
  picked=$(node "$REPO/tools/emu-eval.js" "(function () { var b = document.querySelector('#dgConsentSheet .dgc-primary'); if (!b) return 'no sheet';
    var c = document.querySelector('#dgConsentSheet .dgc-cd'); var t = c ? c.textContent : ''; b.click(); return 'sheet: ' + t; })()" 2>/dev/null)
  echo "first launch: ${picked:-no answer}" >> "$res"
  case "$picked" in sheet:*) sleep 3 ;; *) adb shell input tap 768 2184; sleep 3 ;; esac
  adb shell input keyevent KEYCODE_HOME; sleep 2              # the app is in the background from here on
  # "ready" too: with packs the page imports them while still in the background and says so itself (dg-node app.js).
  state() { adb shell dumpsys notification --noredact | grep -oE "(Downloading the offline library[^\"]*|The library is downloaded[^\"]*|The library is ready[^\"]*)" | tail -1; }
  prev=""; grew=0; finished=0
  # Up to 6 minutes in the background, sampled every 3 s (the default packs, ~150 MB, take seconds on a CI emulator - every
  # 10 s saw one sample of progress and then nothing).
  for i in $(seq 1 120); do
    sleep 3; cur=$(state); echo "t+$((i*3+5))s background: ${cur:-<no notification>}" >> "$res"
    case "$cur" in *downloaded*|*ready*) finished=1; break ;; esac
    mb=$(echo "$cur" | grep -oE "[0-9]+ of" | grep -oE "[0-9]+"); pmb=$(echo "$prev" | grep -oE "[0-9]+ of" | grep -oE "[0-9]+")
    if [ -n "$mb" ] && [ -n "$pmb" ] && [ "$mb" -gt "$pmb" ]; then grew=1; fi
    prev="$cur"
  done
  adb shell cmd statusbar expand-notifications; sleep 2; adb exec-out screencap -p > "$OUT/download-1-shade-in-background.png"
  adb shell cmd statusbar collapse
  if [ "$grew" = 1 ]; then ok "the download goes on with the app in the background"; else ko "no progress in the background"; fi
  if [ "$finished" = 1 ]; then ok "the closing notification (\"The library is downloaded\" or \"ready\") arrived with the app in the background"; else ko "no closing notification within 6 minutes"; fi
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 45
  adb exec-out screencap -p > "$OUT/download-2-reopened.png"
  # The page unpacks the archive into its storage; when it is done the notification says the library is ready.
  ready=0
  for i in $(seq 1 24); do
    sleep 10; cur=$(adb shell dumpsys notification --noredact | grep -oE "(Unpacking and applying[^\"]*|The library is ready[^\"]*|damaged[^\"]*)" | tail -1)
    echo "after reopening +$((i*10))s: ${cur:-<none>}" >> "$res"
    case "$cur" in *ready*) ready=1; break ;; *damaged*) break ;; esac
  done
  adb exec-out screencap -p > "$OUT/download-3-ready.png"
  if [ "$ready" = 1 ]; then ok "the library was installed and the notification says it is ready"; else ko "no 'The library is ready' notification (see the lines above)"; fi
  # The library has to answer with the network off (owner 2026-10-30: "это базовый функционал, CI должна проходить всё время"):
  # Wi-Fi and mobile data off, then a search through the page's own fetch (the worker answers it) over DevTools - debug APK.
  if [ "$ready" = 1 ]; then
    adb shell svc wifi disable; adb shell svc data disable; sleep 3
    pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}" > /dev/null
    hits=$(node "$REPO/tools/emu-eval.js" "fetch('/search?q=kacchapa&langs=ru').then(r => r.json()).then(j => j.metadata.totalFiles).catch(e => 'ERR ' + e.message)")
    # In a translation the device holds: with packs the first download is the Mahāsaṅgīti + the interface language's pack, and
    # a text in a language not on the device says it needs the internet (dg-node app.js langNeedsOnline) - ?lang=ru failed on
    # an English emulator (run 41285132777). The single library holds ru and en.
    text=$(node "$REPO/tools/emu-eval.js" "(function () { var p = []; try { p = JSON.parse(localStorage.getItem('dg.offline.state') || '{}').packs || []; } catch (e) {}
      var tr = p.filter(function (x) { return /^tr-[a-z]{2,3}$/.test(x); })[0], l = Array.isArray(p) && p.length ? (tr ? tr.slice(3) : '') : 'ru';
      return fetch('/api/text/sn56.11' + (l ? '?lang=' + l : '')).then(r => r.json()).then(j => (j.segments || []).length + ' (' + (l || 'pli') + ')'); })().catch(e => 'ERR ' + e.message)")
    echo "offline: search kacchapa -> ${hits}; text sn56.11 -> ${text} segments" >> "$res"
    adb exec-out screencap -p > "$OUT/download-4-offline.png"
    adb shell svc wifi enable; adb shell svc data enable
    if [ "${hits:-0}" -gt 0 ] 2>/dev/null; then ok "offline search answers (kacchapa: $hits texts)"; else ko "offline search: $hits"; fi
    if [ "${text%% *}" -gt 0 ] 2>/dev/null; then ok "offline text opens (sn56.11: $text segments)"; else ko "offline text: $text"; fi
  fi
  adb logcat -d | grep -iE "dg-offline|DgDownload|FATAL" | tail -40 > "$OUT/download-logcat.txt"
  grep -qi "FATAL" "$OUT/download-logcat.txt" && ko "a crash is in the log" || ok "no crash in the log"
  cat "$res"; exit $fail
fi
# "A text a day" with a reminder on a schedule (owner 2026-10-30: check what the reader gets, not the page): a random-text
# subscription reminding in about two minutes is made through the page's own subUpsert, the app is sent Home, and the
# notification (the page schedules it with LocalNotifications, ids 8100+) must be in the shade. Debug APK (DevTools).
if [ "${4:-}" = subs ] && [ "$PKG" = gift.dhamma.mobile ]; then
  res="$OUT/subs-result.txt"; : > "$res"; fail=0
  ok() { echo "PASS $*" >> "$res"; }; ko() { echo "FAIL $*" >> "$res"; fail=1; }
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS > /dev/null 2>&1
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 20
  adb shell input tap 309 2184; sleep 2                       # "Not now" on the offline-library sheet
  adb logcat -c
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}" > /dev/null
  made=$(node "$REPO/tools/emu-eval.js" "(async function () {
    if (typeof window.subUpsert !== 'function') return 'no subUpsert on the page';
    var at = new Date(Date.now() + 120000), hm = ('0' + at.getHours()).slice(-2) + ':' + ('0' + at.getMinutes()).slice(-2);
    window.subUpsert({ type: 'random', title: 'CI daily', suttaIds: ['sn56.11', 'mn10', 'dn22'], remind: { app: { when: 'schedule', times: [hm], days: 'every' } } });
    await new Promise(function (r) { setTimeout(r, 20000); });   // the page names the texts (/api/text) before it schedules
    var LN = window.Capacitor && window.Capacitor.Plugins.LocalNotifications; if (!LN) return 'no LocalNotifications';
    var p = await LN.getPending(), ours = (p.notifications || []).filter(function (n) { return n.id >= 8100 && n.id < 8200; });
    var all = (p.notifications || []).map(function (n) { return n.id; }).join(',');
    // The page swallows the plugin's answer (.catch(function () {})): the same call made here shows it.
    var direct;
    // inexact, as the page asks since dg-node 5ad8fc2: an exact request without the permission never answers (hence the race)
    try { direct = JSON.stringify(await Promise.race([LN.schedule({ notifications: [{ isExactNotification: false, id: 8199, title: 'CI direct check, inexact', body: 'x', schedule: { at: new Date(Date.now() + 60000), allowWhileIdle: true } }] }),
      new Promise(function (r) { setTimeout(function () { r('no answer in 15 s'); }, 15000); })])); }
    catch (e) { direct = 'ERROR ' + (e && (e.message || e.code)) ; }
    var p2 = await LN.getPending(); all += ' | direct schedule: ' + direct + ', pending after: ' + (p2.notifications || []).map(function (n) { return n.id; }).join(',');
    return hm + ' ' + ours.length + ' pending' + (ours[0] ? ': ' + ours[0].title : '') + ' | all pending ids: ' + (all || 'none') +
      ' | refreshSubscriptionsUI ' + typeof window.refreshSubscriptionsUI + ', dgNativeLN ' + typeof window.dgNativeLN + ', subs ' + window.subGetAll().length +
      ', next ' + JSON.stringify(window.subProgress(window.subGetAll()[0], at.getTime()));
  })()")
  echo "made: $made" >> "$res"
  case "$made" in *" pending"*) n=$(echo "$made" | awk '{print $2}');; *) n=0;; esac
  [ "${n:-0}" -gt 0 ] && ok "the reminder is scheduled ($made)" || ko "nothing scheduled: $made"
  adb shell input keyevent KEYCODE_HOME
  got=0
  adb shell dumpsys alarm | grep -B2 -A6 "$PKG" > "$OUT/dumpsys-alarm.txt"
  for i in $(seq 1 60); do   # up to 10 minutes: an inexact alarm (no exact-alarm permission) may come late
    sleep 10
    if adb shell dumpsys notification --noredact | grep -q "pkg=$PKG.*" && adb shell dumpsys notification --noredact | grep -E "android.title=String \(.*\* " | grep -vq "CI direct"; then got=1; break; fi   # the page's reminder, not the check's own 8199
  done
  adb shell dumpsys notification --noredact > "$OUT/dumpsys-notification.txt"
  adb shell cmd statusbar expand-notifications; sleep 2; adb exec-out screencap -p > "$OUT/subs-shade.png"; adb shell cmd statusbar collapse
  adb logcat -d -s Capacitor/Console:* Capacitor:* Capacitor/Plugin:* > "$OUT/logcat.txt" 2>/dev/null || true
  [ "$got" = 1 ] && ok "the daily-text reminder arrived with the app in the background (after about $((i*10)) s)" || ko "no daily-text reminder in the shade within 10 minutes (dumpsys-notification.txt, dumpsys-alarm.txt)"
  cat "$res"; exit $fail
fi
if [ "${4:-}" = reader ] && [ "$PKG" = gift.dhamma.mobile ]; then
  # The reader fixes of dg-node 8309381 in the app's WebView (tools/emu-reader.js, debug APK, DevTools; a test-origin build).
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS > /dev/null 2>&1
  [ "${VIDEO:-0}" = 1 ] && adb shell screenrecord --bit-rate 6000000 --time-limit 175 /sdcard/reader.mp4 &
  RECPID=$!
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 20
  adb shell input tap 309 2184; sleep 2
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}')
  adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  node "$REPO/tools/emu-reader.js" "$OUT" | tee "$OUT/reader-result.txt"; code=${PIPESTATUS[0]}
  if [ "${VIDEO:-0}" = 1 ]; then adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null; adb pull /sdcard/reader.mp4 "$OUT/reader.mp4" > /dev/null; fi
  adb logcat -d -s Capacitor/Console:* chromium:* > "$OUT/logcat.txt" 2>/dev/null || true
  exit $code
fi
if [ "${4:-}" = compare ] && [ "$PKG" = gift.dhamma.mobile ]; then
  # "Compare" opens with the Differences on, in the app, recorded (tools/emu-compare.js, debug APK, DevTools; a test-origin build).
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS > /dev/null 2>&1
  adb shell screenrecord --bit-rate 6000000 --time-limit 175 /sdcard/compare.mp4 &
  RECPID=$!
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 20
  adb shell input tap 309 2184; sleep 2
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}')
  adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  node "$REPO/tools/emu-compare.js" "$OUT" | tee "$OUT/compare-result.txt"; code=${PIPESTATUS[0]}
  adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null; adb pull /sdcard/compare.mp4 "$OUT/compare.mp4" > /dev/null
  adb logcat -d -s Capacitor/Console:* chromium:* > "$OUT/logcat.txt" 2>/dev/null || true
  exit $code
fi
if [ "${4:-}" = icons ] && [ "$PKG" = gift.dhamma.mobile ]; then
  # Reader toolbar icons after the dictionary / variants toggles (tools/emu-icons.js, debug APK, DevTools).
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS > /dev/null 2>&1   # the player asks; the dialog would cover the page
  [ "${VIDEO:-0}" = 1 ] && adb shell screenrecord --bit-rate 6000000 --time-limit 170 /sdcard/icons.mp4 &
  RECPID=$!
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 20
  adb shell input tap 309 2184; sleep 2
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}')
  adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  node "$REPO/tools/emu-icons.js" "$OUT"; code=$?
  if [ "${VIDEO:-0}" = 1 ]; then adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null; adb pull /sdcard/icons.mp4 "$OUT/icons.mp4" > /dev/null; fi
  adb logcat -d -s Capacitor/Console:* chromium:* > "$OUT/logcat.txt" 2>/dev/null || true
  exit $code
fi
if [ "${4:-}" = tray ] && [ "$PKG" = gift.dhamma.mobile ]; then
  # The notification player (Pause / Play on the shade) end to end, on the debug APK (tools/emu-tray.js reads the page over DevTools).
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS > /dev/null 2>&1
  adb logcat -c
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 20
  adb shell input tap 309 2184; sleep 2
  adb shell am start -W -a android.intent.action.VIEW -d "https://dhamma.gift/sn56.11" "$PKG" > /dev/null; sleep 14
  pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}')
  adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  adb shell cat /proc/net/unix | grep -o 'webview_devtools_remote_[0-9]*' | head -3 > "$OUT/sockets.txt"
  adb exec-out screencap -p > "$OUT/tray-start.png"
  if [ "${TRAY_ENGINE:-audio}" = switch ]; then node "$REPO/tools/emu-switch.js" "$OUT"; code=$?   # another sutta opened in place while reading
  else node "$REPO/tools/emu-tray.js" "$OUT" "${TRAY_ENGINE:-audio}"; code=$?; fi
  adb logcat -d -s Capacitor/Console:* Capacitor:* DgTts:* > "$OUT/logcat.txt" 2>/dev/null || true
  adb logcat -d | grep -iE "DgTts|MEDIA_|mediasession|NotificationService.*dg|gift.dhamma.mobile.*(Exception|FATAL)" | head -60 > "$OUT/logcat-tray.txt" || true
  exit $code
fi
if [ "${4:-}" = shortcuts ]; then
  # Dhamma.Gift launcher shortcuts, end to end, with a verdict (owner, 2026-09-30: "не работают шорткаты
  # в андроид ... авто тесты"). Reads texts, leaves the app (that is when the page pushes its list),
  # then asks the system what it holds and launches each shortcut the way the launcher does.
  # Writes $OUT/shortcuts-result.txt; exits 1 when a check fails, so the workflow run goes red.
  fail=0; res="$OUT/shortcuts-result.txt"; : > "$res"
  # The whole scenario as a video (owner: "запиши весь ролик"). screenrecord stops at 180 s, so it is
  # restarted in a loop while the flag file exists, and the parts are joined at the end.
  # Only when asked for (VIDEO=1, the workflows' "video" input): the screenshots are the default.
  [ "${VIDEO:-0}" = 1 ] && touch "$OUT/.rec"
  ( i=0; while [ -f "$OUT/.rec" ]; do adb shell screenrecord --bit-rate 4000000 --time-limit 170 "/sdcard/rec-$i.mp4"; i=$((i+1)); done ) &
  RECPID=$!
  stop_rec() {
    [ "${VIDEO:-0}" = 1 ] || return 0
    rm -f "$OUT/.rec"; adb shell pkill -2 screenrecord; sleep 4; wait "$RECPID" 2>/dev/null
    for f in $(adb shell ls /sdcard/ | tr -d '\r' | grep '^rec-.*\.mp4$' | sort -V); do adb pull "/sdcard/$f" "$OUT/$f" > /dev/null; echo "file '$f'" >> "$OUT/rec.txt"; done
    (cd "$OUT" && ffmpeg -loglevel error -y -f concat -safe 0 -i rec.txt -c copy flow.mp4 && rm -f rec-*.mp4 rec.txt) || true
  }
  ok() { echo "PASS $*" >> "$res"; }; ko() { echo "FAIL $*" >> "$res"; fail=1; }
  # The page is a WebView: uiautomator sees no text inside a release build, so the screen is read with OCR.
  screen_has() { adb exec-out screencap -p > "$OUT/ocr.png"; tesseract "$OUT/ocr.png" - 2>/dev/null | tee -a "$OUT/ocr.txt" | grep -qiE "$1"; }
  # Start the app and wait until its window has the focus. Run 565: the cold start right after the launcher's
  # long-press menu left the launcher in front, the blind "Not now" tap below then opened Google's search, and
  # its "search history" text passed the Favorites & History check while every check after it failed.
  start_app() {
    local i s
    for i in 1 2 3; do
      adb shell am start -W "$@" > /dev/null
      for s in 1 2 3 4 5 6; do
        sleep 2; adb shell dumpsys window | grep -E "mCurrentFocus=.*$PKG/" > /dev/null && return 0
      done
    done
    return 1
  }
  # The universal APK (gift.dhamma.twa) asks for notifications once the library download posts its progress
  # (DgProgressPlugin); the system dialog then covered the history rows and the reader (run 565). The
  # notification player scenario grants it the same way.
  adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS > /dev/null 2>&1
  adb logcat -c
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null; sleep 15
  adb exec-out screencap -p > "$OUT/first-launch.png"
  adb shell input tap 309 2184; sleep 2
  for r in mn8 metta sn56.11 dukkha dn22; do adb shell am start -W -a android.intent.action.VIEW -d "https://dhamma.gift/$r" "$PKG" > /dev/null; sleep 10; done
  adb shell run-as "$PKG" true 2>/dev/null && echo "(debuggable)" >> "$res"
  adb shell input keyevent KEYCODE_HOME; sleep 5
  adb shell dumpsys shortcut "$PKG" > "$OUT/shortcuts.txt"
  grep -q "favorites_history" "$OUT/shortcuts.txt" && ok "static shortcut favorites_history declared" || ko "static shortcut favorites_history missing"
  n=$(grep -oE "id=dg-recent[-a-z0-9]*" "$OUT/shortcuts.txt" | sort -u | wc -l)
  [ "$n" -ge 1 ] && ok "dynamic recent-text shortcuts: $n" || ko "no dynamic recent-text shortcuts pushed"
  # The last five opened were dn22, dukkha, sn56.11, metta, mn8: the three slots must hold a search too.
  grep -qiE "shortLabel=(dukkha|metta)" "$OUT/shortcuts.txt" && ok "a recent search is among the shortcuts" || ko "no recent search among the shortcuts"
  # The launcher's own long-press menu, as the reader sees it: open the app drawer, long-press the icon,
  # screenshot, and read the menu (the launcher is native, so uiautomator sees its text).
  adb shell input keyevent KEYCODE_HOME; sleep 2
  # The swipe up to the app drawer does not always take on the first try: up to three. It starts on the
  # empty workspace, not on the dock row (run 563: the swipe from a dock icon left the drawer shut).
  for try in 1 2 3; do
  adb shell input swipe 540 1500 540 300 $((300 * try)); sleep 3
  adb shell uiautomator dump /sdcard/l.xml > /dev/null 2>&1; adb shell cat /sdcard/l.xml > "$OUT/launcher.xml"
  xy=$(python3 - "$OUT/launcher.xml" << 'PY'
import re, sys
x = open(sys.argv[1], encoding='utf-8', errors='ignore').read()
# Only the drawer's A-Z list. Run 563: the drawer had not opened, the home screen's dock held a launcher
# prediction of the app ("Predicted app: Dhamma.gift"), and a long press on that one shows the
# launcher's own hint, not the app's shortcuts.
if 'id/apps_list_view' not in x:
    sys.exit()
for label in ('DGift', 'Dhamma.gift', 'Dhamma.Gift'):
    m = re.search(r'text="%s"(?![^>]*content-desc="Predicted)[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"' % re.escape(label), x)
    if m:
        a, b, c, d = map(int, m.groups()); print((a + c) // 2, (b + d) // 2); break
PY
)
  [ -n "$xy" ] && break
  adb shell input keyevent KEYCODE_HOME; sleep 2
  done
  if [ -n "$xy" ]; then
    adb shell input swipe $xy $xy 1500; sleep 2
    adb exec-out screencap -p > "$OUT/launcher-menu.png"
    adb shell uiautomator dump /sdcard/m.xml > /dev/null 2>&1; adb shell cat /sdcard/m.xml > "$OUT/launcher-menu.xml"
    grep -qiE 'text="(dukkha|metta)' "$OUT/launcher-menu.xml" && ok "launcher menu shows a recent search" || ko "launcher menu: no recent search"
    grep -qi 'text="Favorites' "$OUT/launcher-menu.xml" && ok "launcher menu shows Favorites & History" || ko "launcher menu: no Favorites & History"
    adb shell input keyevent KEYCODE_BACK; sleep 1; adb shell input keyevent KEYCODE_HOME; sleep 3
  else
    ko "launcher: app icon not found in the drawer"
  fi
  # Launch them the way the launcher does: the static one (MAIN + route extra), one recent text (SHORTCUT action).
  adb shell am force-stop "$PKG"
  start_app -n "$PKG/gift.dhamma.mobile.MainActivity" -a android.intent.action.MAIN --es route /4as || ko "static shortcut: the app did not come to the front"
  sleep 8
  adb shell input tap 309 2184; sleep 2   # "Not now" on the offline-library sheet a force-stop brings back
  adb exec-out screencap -p > "$OUT/shortcut-static.png"
  # Words of the app's own window only: Google's search page says "search history" too (run 565).
  screen_has "Subscriptions|All history|No favorites" && ok "static shortcut opens Favorites & History" || ko "static shortcut: Favorites & History not on screen"
  cp "$OUT/ocr.png" "$OUT/history.png"; tesseract "$OUT/history.png" - 2>/dev/null > "$OUT/history.txt"
  # Searches (not only texts) must be in the history too (owner, 2026-09-30: "поиски не сохраняются в историю").
  for q in metta dukkha; do grep -qi "$q" "$OUT/history.txt" && ok "search '$q' is in the history" || ko "search '$q' missing from the history"; done
  adb shell am force-stop "$PKG"
  start_app -n "$PKG/gift.dhamma.mobile.MainActivity" -a gift.dhamma.mobile.SHORTCUT --es route /sn56.11 || ko "recent-text shortcut: the app did not come to the front"
  sleep 8
  adb shell input tap 309 2184; sleep 2
  adb exec-out screencap -p > "$OUT/shortcut-recent.png"
  screen_has "sn56.11|Samyutta|Saṁyutta" && ok "recent-text shortcut opens sn56.11" || ko "recent-text shortcut: sn56.11 not on screen"
  adb logcat -d -s Capacitor/Console:* Capacitor:* > "$OUT/logcat.txt" 2>/dev/null || true
  grep -iE "dg-shortcuts|Uncaught|TypeError|ReferenceError" "$OUT/logcat.txt" | head -20 >> "$res"
  # Favorites from the history, then the quick window reopened a few times, for the video
  # (owner, 2026-10-01: in a favorite's row the subscribe bell turned into a trash can or a pencil
  # ~0.3 s after the window opened, on a phone; builds 427 and 430).
  for r in mn7 mn9 mn10 mn11 mn12; do adb shell am start -W -a android.intent.action.VIEW -d "https://dhamma.gift/$r" "$PKG" > /dev/null; sleep 8; done
  open_quick() {
    adb shell am force-stop "$PKG"
    start_app -n "$PKG/gift.dhamma.mobile.MainActivity" -a android.intent.action.MAIN --es route /4as || echo "quick window: the app did not come to the front" >> "$res"
    sleep 6
    adb shell input tap 309 2184; sleep 2
  }
  # A history row's star sits at the right edge; its height is found with OCR (the page is a WebView,
  # uiautomator sees no text in a release build). The LAST match is the history row: favorites come first.
  star_of() {
    adb exec-out screencap -p > "$OUT/fav-ocr.png"
    tesseract "$OUT/fav-ocr.png" - tsv 2>/dev/null | awk -F'\t' -v t="$1" 'NR > 1 && $12 == t { y = $8 + int($10 / 2) } END { if (y) print y }'
  }
  open_quick
  for t in mn9 mn11 mn12; do
    y=$(star_of "$t")
    if [ -n "$y" ]; then adb shell input tap 930 "$y"; sleep 2; ok "favorite added from the history: $t"; else ko "history row not found on screen: $t"; fi
  done
  adb exec-out screencap -p > "$OUT/fav-after-adding.png"
  for n in 1 2 3; do
    adb shell input keyevent KEYCODE_BACK; sleep 2
    open_quick
    for d in 0 1 3; do sleep "$d"; adb exec-out screencap -p > "$OUT/fav-open-$n-${d}s.png"; done
  done
  # A basic flow on top, for the video: settings, then home.
  adb shell am start -W -a android.intent.action.VIEW -d "https://dhamma.gift/settings/" "$PKG" > /dev/null; sleep 8
  adb shell input swipe 540 1900 540 600 400; sleep 3
  adb shell input keyevent KEYCODE_HOME; sleep 2
  stop_rec
  [ -s "$OUT/flow.mp4" ] && echo "video: flow.mp4 ($(du -h "$OUT/flow.mp4" | cut -f1))" >> "$res"
  cat "$res"; exit $fail
fi
adb shell dumpsys package com.google.android.webview | grep -m1 versionName > "$OUT/webview-version.txt" || true
shot() { sleep "${2:-6}"; adb exec-out screencap -p > "$OUT/$1.png"; echo "shot $1"; }
# App Links (https://dhamma.gift/...), the way a tapped link arrives: explicit package, so no
# domain verification is needed on the emulator.
route() { adb shell am start -W -a android.intent.action.VIEW -d "https://dhamma.gift/$1" "$PKG" > /dev/null; }
up() { for i in $(seq 1 "$1"); do adb shell input swipe 540 1900 540 400 60; done; }

adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 0
for theme in light dark; do
  if [ "$theme" = dark ]; then adb shell cmd uimode night yes; else adb shell cmd uimode night no; fi
  adb shell am force-stop "$PKG"
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null
  shot "$theme-1-home" 15
  # The first-run "download the offline library?" sheet: "Not now" (Pixel 7 coordinates).
  adb shell input tap 309 2184; sleep 2
  route metta;        shot "$theme-2-results" 10
  route mn8;          shot "$theme-3-reader" 10
  up 40;              shot "$theme-4-reader-end" 4
  route mn8
  adb shell settings put system user_rotation 1
  shot "$theme-5-reader-landscape" 8
  adb shell settings put system user_rotation 0
  sleep 3
  # Settings (the Cloud row). The Uposatha calendar is not bundled here: the app opens it on the site.
  route settings/;           shot "$theme-6-settings" 10
  up 2;                      shot "$theme-7-settings-scrolled" 4
  # The site pages the app carries itself (not the SPA): they must clear the status and gesture bars, in step with the theme.
  route memo/;               shot "$theme-8-memo" 8
  route login/;              shot "$theme-9-login" 8
  route assets/diff/;        shot "$theme-10-compare" 8
  route 4as;                 shot "$theme-11-quick-window" 8
  # The burger drawer over the home page: the clock and notification icons must stay on the strip (docs/ANDROID_INSETS.md).
  adb shell am force-stop "$PKG"; adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null
  sleep 12; adb shell input tap 309 2184; sleep 2
  adb shell input tap 990 203;  shot "$theme-12-drawer" 3
done
adb logcat -d -t 400 > "$OUT/logcat.txt" 2>/dev/null || true
ls -la "$OUT"
