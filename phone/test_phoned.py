import importlib.util, os, pathlib, tempfile, unittest, unittest.mock
os.environ.update(PHONE_TOKEN="t", PHONE_STATE=tempfile.mkdtemp())
spec = importlib.util.spec_from_file_location("phoned", pathlib.Path(__file__).with_name("phoned.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class T(unittest.TestCase):
    def phone(self, focus="com.whatsapp/.Main", locked=False):
        p = m.Phone()
        p.info["launcher"] = "com.sec.android.app.launcher"
        p.connected = True
        p.sent = []
        def sh(*a, **k):
            if a == ("dumpsys", "power"):
                return "mWakefulness=Awake"
            if a[0] == "dumpsys":
                return f"mCurrentFocus=Window{{abc u0 {focus}}}\nisKeyguardShowing={'true' if locked else 'false'}\n"
            p.sent.append(a)
            return ""
        p.sh = sh
        p.look = lambda *a, **k: (p.check_screen(), {"ok": True})[1]
        p.size = ((1080, 2400), (576, 1280))
        return p

    def regaining(self, screens, after, work, allowed):
        """A phone whose foreground follows `screens`; returns it and the commands it was sent."""
        p = m.Phone.__new__(m.Phone)
        p.cfg = unittest.mock.Mock(data={})
        p.active = 0
        p.lock, p.connected, p.mode, p.after, p.work, sent = m.threading.RLock(), True, "agent", after, work, []
        p.launcher = lambda: "com.home.launcher"
        p.verdict = lambda x: "locked" if m.LOCKED.search(x or "") else "allowed" if x in allowed else "ask"
        p.foreground = lambda: (screens[0], False) if len(screens) == 1 else (screens.pop(0), False)
        p.sh = lambda *a, **k: "mWakefulness=Awake" if a == ("dumpsys", "power") else sent.append(" ".join(map(str, a))) or ""
        p.point = lambda v: v
        p.look = lambda *a: {"ok": True}
        return p, sent

    def test_wakes_only_a_lock_without_a_pin(self):
        for policy, wakes in (("secure=false", True), ("secure=true", False), ("", False), ("secure=false secure=true", False)):
            p, sent = self.regaining(["x.y"], None, None, set())
            p.foreground = lambda: ("x.y", True)
            p.sh = lambda *a, policy=policy: sent.append(a) or ("mWakefulness=Awake" if a[1:] == ("power",) else policy if a[0] == "dumpsys" else "")
            with unittest.mock.patch.object(m.time, "sleep"):
                p.unlock()
            self.assertEqual(("wm", "dismiss-keyguard") in sent, wakes)

    def test_puts_the_screen_timeout_back(self):
        p, sent = self.regaining(["x.y"], None, None, set())
        p.viewers, p.cfg.save = 1, lambda **k: p.cfg.data.update(k)
        p.sh = lambda *a, **k: sent.append(a[3:]) or "30000"
        p.tend_timeout(); p.tend_timeout()
        p.viewers = 0
        p.tend_timeout(); p.tend_timeout()
        self.assertEqual(sent, [("screen_off_timeout",), ("screen_off_timeout", 1_800_000), ("screen_off_timeout", "30000")])
        self.assertIsNone(p.cfg.data["timeout_was"])

    def test_takes_the_phone_back(self):
        with unittest.mock.patch.object(m.time, "sleep"):
            # Another app came to the front since the last step: ours returns and the stale tap is not made.
            p, sent = self.regaining(["com.game.x", "com.game.x", "com.app.mine"], "com.app.mine", "com.app.mine", {"com.app.mine"})
            r = p.act({"action": "tap", "at": [1, 1]})
            self.assertIn("com.game.x", r["note"])
            self.assertTrue(any(c.startswith("monkey -p com.app.mine") for c in sent))
            self.assertFalse(any("input tap" in c for c in sent))
            # What the agent's own last step opened is left for it to ask about.
            p, sent = self.regaining(["com.other.y"], "com.other.y", "com.app.mine", {"com.app.mine"})
            with self.assertRaisesRegex(m.PhoneError, "app_not_allowed"):
                p.act({"action": "tap", "at": [1, 1]})
            self.assertEqual(sent, [])

    def test_apps(self):
        p = self.phone()
        for x in ("com.egyptianbanks.instapay", "com.cib.cibapp", "com.google.android.apps.walletnfcrel", "com.google.android.apps.authenticator2", "com.android.settings", "com.google.android.permissioncontroller", "com.tailscale.ipn"):
            self.assertEqual(p.verdict(x), "locked", x)
            with self.assertRaises(m.PhoneError):
                p.allow(x, True)
        self.assertEqual(p.verdict("com.whatsapp"), "ask")
        p.allow("com.whatsapp", True)
        self.assertEqual(p.verdict("com.whatsapp"), "allowed")
        self.assertEqual(p.verdict("com.sec.android.app.launcher"), "allowed")
        p.allow("com.whatsapp", False)

    def test_refuses_screens_off_the_list(self):
        p = self.phone()
        for a in ({"action": "tap", "at": [1, 1]}, {"action": "screenshot"}, {"action": "type", "text": "x"}, {"action": "open_app", "package": "com.whatsapp"}):
            with self.assertRaisesRegex(m.PhoneError, "app_not_allowed"):
                p.act(a)
        self.assertEqual(p.sent, [])
        shade = self.phone(focus="NotificationShade")
        shade.cfg.data["allowed"] = ["com.whatsapp"]
        with self.assertRaisesRegex(m.PhoneError, "app_not_allowed"):
            shade.act({"action": "screenshot"})
        with self.assertRaisesRegex(m.PhoneError, "phone_locked"):
            self.phone(locked=True).act({"action": "screenshot"})

    def test_acts_and_waits_for_the_owner(self):
        p = self.phone()
        p.cfg.data["allowed"] = ["com.whatsapp"]
        p.act({"action": "tap", "at": [288, 640]})
        self.assertEqual(p.sent[-1], ("input", "tap", 540, 1200))
        p.mode = "human"
        with self.assertRaisesRegex(m.PhoneError, "human_in_control"):
            p.act({"action": "tap", "at": [1, 1]})
        p.act({"action": "tap", "at": [1, 1]}, owner=True)

    def test_address(self):
        for bad in ("127.0.0.1", "172.17.0.1", "8.8.8.8", "x"):
            with self.assertRaises(m.PhoneError):
                m.Phone.address(bad, 5555)
        self.assertEqual(m.Phone.address("100.100.1.2", "37001"), ("100.100.1.2", 37001))


unittest.main()
