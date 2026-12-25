"""CI only: runs the phone image against an Android emulator and checks the real behaviour."""
import base64, json, re, subprocess, time, urllib.request

T = "ci-token"
def sh(*a, **k): return subprocess.run(a, check=True, capture_output=True, text=True, **k).stdout
def adb(*a): return sh("adb", "-s", "emulator-5554", *a)
def call(path, body=None):
    r = urllib.request.Request("http://127.0.0.1:5921" + path, data=None if body is None else json.dumps(body).encode(), headers={"authorization": f"Bearer {T}"})
    with urllib.request.urlopen(r, timeout=90) as f: return json.load(f)
def act(**a): return call("/action", a)
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name, "" if ok else detail, flush=True)
    if not ok:
        print(sh("docker", "logs", "phone-ci")); raise SystemExit(1)

subprocess.run(["docker", "rm", "-f", "phone-ci"], capture_output=True)
# Its own adb server port, so it does not meet the one of the emulator runner.
sh("docker", "run", "-d", "--name", "phone-ci", "--network", "host", "--cap-drop", "ALL", "-e", f"PHONE_TOKEN={T}", "-e", "PHONE_DIRECT=1", "-e", "ANDROID_ADB_SERVER_PORT=5099", "phone:ci")
for _ in range(40):
    try:
        call("/health"); break
    except OSError: time.sleep(1)
adb("shell", "settings", "put", "global", "hide_error_dialogs", "1")  # the runner is slow enough for "not responding" boxes
adb("shell", "input", "keyevent", "82"); adb("shell", "input", "keyevent", "3")
r = call("/connect", {"host": "127.0.0.1", "port": 5555}); check("connects", "error" not in r, r)
s = call("/status"); check("reports the phone", s["connected"] and s["android"] == "14", s)
apps = {a["package"]: a["access"] for a in call("/apps")["apps"]}
check("lists apps and locks settings", apps.get("com.android.settings") == "locked" and len(apps) > 4, apps)
contacts = next(p for p in apps if p.endswith(".contacts"))
r = act(action="screenshot"); check("sees the home screen", r.get("width", 0) > 300 and len(base64.b64decode(r["image_b64"])) > 3000, str(r)[:300])
r = act(action="open_app", package=contacts); check("refuses an app off the list", "app_not_allowed" in r.get("error", ""), r)
r = act(action="open_app", package="com.android.settings"); check("never opens settings", "app_locked" in r.get("error", ""), r)
r = call("/allow", {"package": "com.android.settings", "allowed": True}); check("settings cannot be allowed", r.get("is_error"), r)
call("/allow", {"package": contacts, "allowed": True})
r = act(action="open_app", package=contacts)
if "permission_request" in r.get("error", ""):
    print("PASS leaves a permission question to the owner")
    adb("shell", "pm", "grant", contacts, "android.permission.POST_NOTIFICATIONS"); act(action="key", key="home")
    r = act(action="open_app", package=contacts)
check("opens an allowed app", r.get("app") == contacts, str({k: v for k, v in r.items() if k != "image_b64"})[:600])
adb("shell", "am", "start", "-a", "android.intent.action.INSERT", "-t", "vnd.android.cursor.dir/contact", "-p", contacts); time.sleep(5)
for _ in range(6):
    r = act(action="screenshot")
    skip = next((e for e in r.get("elements", []) if e["text"] in ("Skip", "Wait", "Cancel")), None)
    if any(e["type"] == "EditText" for e in r.get("elements", [])): break
    if skip: act(action="tap", at=skip["at"])
    adb("shell", "am", "start", "-a", "android.intent.action.INSERT", "-t", "vnd.android.cursor.dir/contact", "-p", contacts); time.sleep(6)
field = next((e for e in r.get("elements", []) if e["type"] == "EditText" or "First name" in e["text"]), None)
check("reads the elements on screen", field is not None, str({k: v for k, v in r.items() if k != "image_b64"})[:1500])
act(action="tap", at=field["at"])
r = act(action="type", text="طارق سعد ٢٠٢٦!"); seen = json.dumps(r.get("elements"), ensure_ascii=False)
check("types Arabic", "طارق سعد" in seen, str({k: v for k, v in r.items() if k != "image_b64"})[:1500])
r = act(action="key", key="tab"); r = act(action="type", text="Ali 123"); check("types English", "Ali 123" in json.dumps(r.get("elements")), str(r.get("elements"))[:800])
adb("shell", "am", "start", "-a", "android.settings.SETTINGS"); time.sleep(3)
r = act(action="screenshot"); check("takes the phone back from a locked app, unseen", r.get("app") == contacts and "com.android.settings" in r.get("note", ""), str({k: v for k, v in r.items() if k != "image_b64"})[:500])
r = act(action="key", key="home"); check("can always go home", "image_b64" in r, str(r)[:300])
adb("shell", "cmd", "statusbar", "expand-notifications"); time.sleep(2)
r = act(action="screenshot"); check("closes the notifications, unread", "note" in r and r.get("app") != "com.android.systemui", str({k: v for k, v in r.items() if k != "image_b64"})[:500])
adb("shell", "cmd", "statusbar", "collapse"); time.sleep(1)
call("/takeover", {"reason": "x"}); r = act(action="screenshot"); check("stops while the owner holds it", "human_in_control" in r.get("error", ""), r)
r = call("/owner/action", {"action": "key", "key": "home"}); check("the owner can act", r.get("ok"), r)
call("/release", {})
adb("shell", "input", "keyevent", "223"); time.sleep(3)
awake = lambda: "mWakefulness=Awake" in adb("shell", "dumpsys", "power")
check("the screen is off", not awake())
r = act(action="screenshot"); check("wakes a sleeping phone that has no PIN", "image_b64" in r and awake(), str({k: v for k, v in r.items() if k != "image_b64"})[:400])
# Locks with a PIN: the agent must ask, not try.
adb("shell", "locksettings", "set-pin", "1234"); adb("shell", "input", "keyevent", "223"); time.sleep(6); adb("shell", "input", "keyevent", "224"); time.sleep(2)
state = lambda: [l.strip()[:200] for l in str(adb("shell", "dumpsys window; dumpsys window policy")).splitlines() if re.search(r"secure=|eyguardShowing|DreamingLock|mCurrentFocus|showing=", l)][:30]
before = state()
for i in range(3):
    r = act(action=("screenshot", "tap", "screenshot")[i], at=[300, 600]); check("stops at a locked phone", "phone_locked" in r.get("error", "") and "image_b64" not in r, str({k: v for k, v in r.items() if k != "image_b64"})[:400] + f"\nBEFORE {before}\nAFTER {state()}")
sh("docker", "rm", "-f", "phone-ci")
