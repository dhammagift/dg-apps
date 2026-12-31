#!/bin/bash
# Uposatha: a tap on a reminder in the shade has to open the app (owner 2026-12-31: it falls over instead, sometimes "keeps
# stopping", since he cleared the app's memory). The STORE build (R8) is what is tested: a google_apis image is a userdebug
# Android, so its WebView answers DevTools and adb is root there. Called by emu-screens.sh (mode notiftap).
# Usage: tools/emu-notiftap.sh <out-dir> <package>
set -u
OUT=$1; PKG=$2; REPO=$(cd "$(dirname "$0")/.." && pwd)
res="$OUT/notiftap-result.txt"; : > "$res"; fail=0
say() { echo "$*" | tee -a "$res"; }; ok() { say "PASS $*"; }; ko() { say "FAIL $*"; fail=1; }
adb root > /dev/null; sleep 4; adb wait-for-device
js() { timeout 60 node "$REPO/tools/emu-eval.js" "$1"; }
link() { local pid; pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}" > /dev/null; }
open() { adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1; sleep "${1:-25}"; link; }
shot() { adb exec-out screencap -p > "$OUT/tap-$1.png"; }
seed() { KEEP_MS=20000 timeout 60 node "$REPO/tools/emu-upo-seed.js" | tee -a "$res"; sleep 15; link; }
alarms() { adb shell dumpsys alarm | grep -cE "Alarm\{[^}]* $PKG\}"; }
bad() { adb logcat -d -b crash,main,system | grep -cE "Process: $PKG|ANR in $PKG|Force finishing activity .*$PKG|Bad notification.*$PKG"; }
front() { adb shell dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity|ResumedActivity:" | grep -c "$PKG/.MainActivity"; }
die() { adb shell input keyevent KEYCODE_HOME; sleep 2; adb shell "kill -9 \$(pidof $PKG)"; sleep 2; }   # as Android ends it: the alarms and the shade stay
bounds() { # the middle of the first thing on the screen whose text begins so
  adb shell rm -f /sdcard/ui.xml; adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/ui.xml" > /dev/null 2>&1
  python3 - "$OUT/ui.xml" "$1" <<'PY'
import re, sys
t = open(sys.argv[1], encoding='utf-8', errors='replace').read()
for n in re.findall(r'<node [^>]*>', t):
    if re.search(r'text="' + sys.argv[2], n):
        a = list(map(int, re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', n).groups())); print((a[0] + a[2]) // 2, (a[1] + a[3]) // 2); break
PY
}
remind() { js "(async function () { document.getElementById('tst-kind').value = 'upo'; document.getElementById('tst-go').click(); await new Promise(function (r) { setTimeout(r, 4000); }); return 'sent: ' + document.getElementById('tst-msg').textContent; })()" | tee -a "$res"; sleep 3; }
tapit() { # tapit <case> [text]: tap the reminder in the shade, then see what is in front
  local name=$1 xy; adb logcat -c; adb logcat -b crash -c
  adb shell cmd statusbar expand-notifications; sleep 3; shot "$name-shade"
  xy=$(bounds "${2:-Uposatha \\(test\\)}")
  if [ -z "$xy" ]; then ko "$name: no reminder in the shade"; adb shell cmd statusbar collapse; return; fi
  adb shell input tap $xy; sleep 4; shot "$name-4s"; sleep 16; shot "$name-20s"
  adb logcat -d > "$OUT/logcat-$name.txt"; adb logcat -b crash -d > "$OUT/crash-$name.txt"
  local b f; b=$(bad); f=$(front)
  [ "$b" = 0 ] && [ "$f" -ge 1 ] && ok "$name: the app is open, no crash ($(alarms) alarms)" || { ko "$name: crash or ANR lines $b, app in front $f"; grep -hE -A14 "FATAL EXCEPTION|ANR in" "$OUT/crash-$name.txt" "$OUT/logcat-$name.txt" | head -40 | tee -a "$res"; }
}
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
say "$(adb shell getprop ro.build.version.release | tr -d '\r'), API $(adb shell getprop ro.build.version.sdk | tr -d '\r'), $(adb shell dumpsys package "$PKG" | grep -m1 versionName | tr -d ' \r')"
open 40; seed; say "reminders set: $(alarms) alarms"
remind; adb shell input keyevent KEYCODE_HOME; sleep 2; tapit 1-alive
remind; die; tapit 2-killed
link; remind; die; adb shell "rm -rf /data/data/$PKG/cache/* /data/data/$PKG/code_cache/*"; tapit 3-cache-cleared
link; remind; adb shell am force-stop "$PKG"; sleep 2; say "force-stopped: $(alarms) alarms left"
adb logcat -c; adb logcat -b crash -c; open 25; b=$(bad); [ "$b" = 0 ] && ok "4-force-stopped: opens from the icon ($(alarms) alarms)" || ko "4-force-stopped: crash or ANR lines $b"
adb logcat -d > "$OUT/logcat-4-force-stopped.txt"; shot 4-force-stopped
remind; die; tapit 5-after-force-stop
# "Clear storage" in Android's settings, then everything from the start
adb shell pm clear "$PKG" > /dev/null; adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS; say "storage cleared: $(alarms) alarms left"
open 40; seed; say "reminders set again: $(alarms) alarms"
remind; adb shell input keyevent KEYCODE_HOME; sleep 2; tapit 6-cleared-alive
remind; die; tapit 7-cleared-killed
# A reminder that comes with the app closed: the alarm starts the process (the sound), the tap comes while it plays
soon() { js "(async function () { var P = window.Capacitor.Plugins, at = Date.now() + 25000; await P.DgAlarm.schedule({ items: [{ id: 7996, at: at, sound: 'gong' }] });
  await P.LocalNotifications.schedule({ notifications: [{ id: 7996, title: 'Tap me', body: 'closed app', channelId: 'uposatha-gong-v1', schedule: { at: new Date(at), allowWhileIdle: true }, extra: { url: '/uposatha-calendar' } }] }); return 'armed'; })()" | tee -a "$res"; }
link; soon; die; sleep 26; tapit 8-came-while-closed "Tap me"
link; soon; adb shell input keyevent KEYCODE_HOME; sleep 27; tapit 9-came-in-background "Tap me"
adb shell dumpsys notification --noredact > "$OUT/dumpsys-notification.txt"
say "---"; exit $fail
