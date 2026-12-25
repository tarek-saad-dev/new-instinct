import importlib.util, os, pathlib, tempfile, unittest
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
            if a[0] == "dumpsys":
                return f"mCurrentFocus=Window{{abc u0 {focus}}}\nisKeyguardShowing={'true' if locked else 'false'}\n"
            p.sent.append(a)
            return ""
        p.sh = sh
        p.look = lambda *a, **k: (p.check_screen(), {"ok": True})[1]
        p.size = ((1080, 2400), (576, 1280))
        return p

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
