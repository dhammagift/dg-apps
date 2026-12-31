#!/bin/bash
# Uposatha: a tap on a reminder in the shade has to open the app (owner 2026-12-31: it falls over instead, sometimes "keeps
# stopping", since he cleared the app's memory). The STORE build (R8) is what is tested: a google_apis image is a userdebug
# Android, so its WebView answers DevTools and adb is root there. Called by emu-screens.sh (mode notiftap).
# Usage: tools/emu-notiftap.sh <out-dir> <package> [<dir of apks>]
# With a directory of the store's APKs (<versionCode>.apk, workflow play-apks.yml): the update instead (mode notifupdate) - each older
# version sets its reminders, the newest is installed over it as Play does, and what the old one left in the shade and on the clock is tapped.
set -u
OUT=$1; PKG=$2; APKS=${3:-}; REPO=$(cd "$(dirname "$0")/.." && pwd)
res="$OUT/notiftap-result.txt"; : > "$res"; fail=0
say() { echo "$*" | tee -a "$res"; }; ok() { say "PASS $*"; }; ko() { say "FAIL $*"; fail=1; }
adb root > /dev/null; sleep 4; adb wait-for-device
js() { timeout 60 node "$REPO/tools/emu-eval.js" "$1"; }
link() { local pid; pid=$(adb shell pidof "$PKG" | tr -d '\r' | awk '{print $1}'); adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}" > /dev/null; }
open() { adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1; sleep "${1:-25}"; link; }
shot() { adb exec-out screencap -p > "$OUT/tap-$1.png"; }
seed() { KEEP_MS=20000 timeout 60 node "$REPO/tools/emu-upo-seed.js" | tee -a "$res"; sleep 15; link; }
alarms() { adb shell dumpsys alarm | grep -cE "Alarm\{[^}]* $PKG\}"; }
bad() { adb logcat -d -b crash,main,system | grep -cE "Process: $PKG|ANR in $PKG|Force finishing activity .*$PKG|Bad notification.*$PKG|LicenseCheckException|cmp=$PKG/com.pairip"; }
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
  xy=$(bounds "${2:-Uposatha \\(test\\)}"); sleep 2; xy=$(bounds "${2:-Uposatha \\(test\\)}")   # the second look: the shade has settled
  if [ -z "$xy" ]; then ko "$name: no reminder in the shade"; adb shell cmd statusbar collapse; return; fi
  adb shell input tap $xy; sleep 4; shot "$name-4s"; sleep 16; shot "$name-20s"
  adb logcat -d > "$OUT/logcat-$name.txt"; adb logcat -b crash -d > "$OUT/crash-$name.txt"
  local b f; b=$(bad); f=$(front)
  [ "$b" = 0 ] && [ "$f" -ge 1 ] && ok "$name: the app is open, no crash ($(alarms) alarms)" || { ko "$name: crash or ANR lines $b, app in front $f"; grep -hE -A14 "FATAL EXCEPTION|ANR in" "$OUT/crash-$name.txt" "$OUT/logcat-$name.txt" | head -40 | tee -a "$res"; }
}
grant() { for p in POST_NOTIFICATIONS ACCESS_COARSE_LOCATION ACCESS_FINE_LOCATION; do adb shell pm grant "$PKG" android.permission.$p; done; }
# A reminder that comes with the app closed: the alarm starts the process (the sound), the tap comes while it plays
soon() { js "(async function () { var P = window.Capacitor.Plugins, at = Date.now() + 25000; await P.DgAlarm.schedule({ items: [{ id: 7996, at: at, sound: 'gong' }] });
  await P.LocalNotifications.schedule({ notifications: [{ id: 7996, title: 'Tap me', body: 'closed app', channelId: 'uposatha-gong-v1', schedule: { at: new Date(at), allowWhileIdle: true }, extra: { url: '/uposatha-calendar' } }] }); return 'armed'; })()" | tee -a "$res"; }
# Google puts its own licence check into the APKs Play hands out (pairip): one that did not come from Play closes itself with a
# dialog. Our own app on our own emulator: installed in the name of the Play Store, as a phone has it.
initiator() { adb shell dumpsys package "$PKG" | tr -d '\r' | grep -oE "(initiating|installInitiating|installerPackageName|installInitiator)[A-Za-z]*=[^ ]*" | sort -u | tr '\n' ' '; }
asplay() { # asplay <apk>
  local uid; uid=$(adb shell pm list packages -U com.android.vending | tr -d '\r' | sed -n 's/^package:com.android.vending uid://p' | head -1)
  adb push "$1" /data/local/tmp/a.apk > /dev/null; adb shell chmod 644 /data/local/tmp/a.apk
  adb shell "su $uid pm install -r -i com.android.vending /data/local/tmp/a.apk" 2>&1 | tr -d '\r' | tail -2 | tee -a "$OUT/installs.txt"
  echo "$1 by uid $uid: $(initiator)" >> "$OUT/installs.txt"
}
installed() { adb shell dumpsys package "$PKG" | tr -d '\r' | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -1; }
if [ -n "$APKS" ]; then
  new=$(ls "$APKS" | sed 's/.apk$//' | sort -n | tail -1)
  say "$(adb shell getprop ro.build.version.release | tr -d '\r'), API $(adb shell getprop ro.build.version.sdk | tr -d '\r'), to $new"
  for old in $(ls "$APKS" | sed 's/.apk$//' | sort -rn | sed -n '2p;$p' | uniq); do
    adb uninstall "$PKG" > /dev/null; asplay "$APKS/$old.apk" > /dev/null; [ "$(installed)" = "$old" ] || { ko "$old did not install as Play's: $(tail -2 "$OUT/installs.txt")"; continue; }; grant; say "$old: $(initiator)"
    open 40; seed; say "$old: $(alarms) alarms"
    remind; soon; adb shell input keyevent KEYCODE_HOME
    adb logcat -c; adb logcat -b crash -c
    asplay "$APKS/$new.apk" > /dev/null; [ "$(installed)" = "$new" ] || { ko "$old: $new did not install over it: $(tail -2 "$OUT/installs.txt")"; continue; }
    say "$old updated to $new: $(alarms) alarms"
    sleep 45; b=$(bad); [ "$b" = 0 ] && ok "$old-$new, a reminder due after the update, the app not opened: no crash" || ko "$old-$new, after the update: crash or ANR lines $b"
    adb logcat -d > "$OUT/logcat-$old-after-update.txt"; adb logcat -b crash -d > "$OUT/crash-$old-after-update.txt"
    tapit "$old-due-after-update" "Tap me"
    sleep 20; link; say "opened: $(alarms) alarms"
    remind; adb shell input keyevent KEYCODE_HOME; sleep 2; tapit "$old-then-alive"
    link; remind; die; tapit "$old-then-killed"
    link; soon; die; sleep 40; tapit "$old-then-came-while-closed" "Tap me"
    # once more, the old version's reminder tapped straight after the update
    adb uninstall "$PKG" > /dev/null; asplay "$APKS/$old.apk" > /dev/null; grant; open 40; seed; remind; adb shell input keyevent KEYCODE_HOME
    asplay "$APKS/$new.apk" > /dev/null; sleep 5; tapit "$old-in-shade-over-update"
    adb shell dumpsys activity exit-info "$PKG" > "$OUT/exit-info-$old.txt"; grep -E "reason=" "$OUT/exit-info-$old.txt" | sed 's/^ *//' | cut -c1-150 | sort | uniq -c | tee -a "$res"
  done
  say "---"; exit $fail
fi
grant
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
adb shell pm clear "$PKG" > /dev/null; grant; say "storage cleared: $(alarms) alarms left"
open 40; seed; say "reminders set again: $(alarms) alarms"
remind; adb shell input keyevent KEYCODE_HOME; sleep 2; tapit 6-cleared-alive
remind; die; tapit 7-cleared-killed
link; soon; die; sleep 26; tapit 8-came-while-closed "Tap me"
link; soon; adb shell input keyevent KEYCODE_HOME; sleep 27; tapit 9-came-in-background "Tap me"
adb shell dumpsys notification --noredact > "$OUT/dumpsys-notification.txt"
say "---"; exit $fail
