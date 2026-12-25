using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

namespace InstinctDesktop
{
    /// <summary>
    /// Everything the agent can do on this computer. The rules are checked here, on the owner's own
    /// machine: which programs may be seen, which never, and that the owner's hand always wins.
    /// Only the front window of an allowed program is ever captured; the rest of the screen is black.
    /// </summary>
    class Pc
    {
        static readonly Regex LockedProgram = new Regex(
            @"^(powershell|powershell_ise|pwsh|cmd|conhost|openconsole|windowsterminal|wt|wsl|bash|git-bash|git-cmd|mintty|putty|kitty|node|pythonw?|py|perl|ruby|php|mysql|mysqlsh|psql|regedit|mmc|taskmgr|msiexec|wscript|cscript|mshta|rundll32|control|systemsettings|" +
            @"consent|credentialuibroker|logonui|lockapp|securityhealth.*|msmpeng|mstsc|teamviewer.*|anydesk|rustdesk|instinctdesktop|searchhost|searchapp|startmenuexperiencehost|" +
            @"keepass.*|1password|bitwarden|lastpass|dashlane|nordpass|authy.*|enpass|tailscale.*|openvpn.*)$", RegexOptions.IgnoreCase);
        static readonly Regex LockedTitle = new Regex(
            @"\bbank|بنك|instapay|انستا ?باي|paypal|payoneer|\bwallet|محفظ|binance|coinbase|bybit|metamask|fawry|فوري|password|كلمة (ال)?(مرور|سر)|كلمات المرور|authenticator|bitwarden|1password|lastpass", RegexOptions.IgnoreCase);
        static readonly HashSet<string> Browsers = new HashSet<string> { "chrome", "msedge", "firefox", "brave", "opera", "vivaldi", "chromium" };

        static readonly uint Self = (uint)Process.GetCurrentProcess().Id;
        readonly Settings settings;
        public volatile bool Paused, SessionLocked;
        public volatile bool Held;
        Rectangle shot; Size frame;
        /// <summary>The window the agent is working in.</summary>
        IntPtr target;

        public Pc(Settings s) { settings = s; }

        public static bool IsLocked(string program) => string.IsNullOrEmpty(program) || LockedProgram.IsMatch(program);
        string Access(string key) => IsLocked(key.StartsWith("app:") ? key.Substring(4).Split('_')[0].Split('.').Last() : key) ? "locked" : settings.Allowed.Contains(key) ? "allowed" : "ask";

        // -------------------------------------------------------------- rules
        void Ready()
        {
            if (Paused) throw new PcError("paused: the owner paused you on this computer. End your turn; do not retry.");
            if (Held) throw new PcError("human_in_control: the owner is doing a step. End your turn; you will be told when they finish.");
            if (SessionLocked) throw new PcError("pc_locked: Windows is locked. Call pc_takeover so the owner unlocks it.");
            if (!settings.Priority && Native.OwnerIdleMs < 3000) throw new PcError("owner_active: the owner is using the mouse or keyboard right now. Use wait with 15 seconds, then look again. After three times, end your turn and say so.");
        }

        /// <summary>
        /// With priority on, the agent's window comes back to the front when something else covers it.
        /// A window of the same program is left alone: it is usually a dialog the agent opened.
        /// </summary>
        void Regain()
        {
            if (!settings.Priority || target == IntPtr.Zero || !Native.Exists(target)) return;
            var h = Native.GetForegroundWindow();
            if (h == target || (h != IntPtr.Zero && Native.Pid(h) == Native.Pid(target))) return;
            Native.TakeFront(target);
        }

        IntPtr Front(out string program)
        {
            var h = Native.GetForegroundWindow();
            program = h == IntPtr.Zero ? "" : Native.Program(h);
            if (h == IntPtr.Zero) throw new PcError("no window is in front; use open_app");
            if (program == "explorer") { if (!settings.Allowed.Contains("explorer")) throw new PcError("no allowed program is in front; use open_app"); }
            else if (IsLocked(program)) throw new PcError($"app_locked: {program} is closed to you for good. Use open_app to go to another program; do not try again.");
            else if (!settings.Allowed.Contains(program)) throw new PcError($"app_not_allowed: {program} is in front and is not on the owner's list, so you cannot see or touch it. Use open_app for an allowed program, or pc_request_app.");
            var title = Native.Title(h);
            if (Browsers.Contains(program))
            {
                if (LockedTitle.IsMatch(title)) throw new PcError("page_locked: this page looks like money or passwords and is closed to you. Ask the owner with pc_takeover, or press ctrl+w to close the tab.");
                var host = AddressHost(h);
                if (host != null && host == settings.Host) throw new PcError("page_locked: this is the owner's own Instinct dashboard, which you must not use. Press ctrl+w.");
            }
            return h;
        }

        /// <summary>The site in the address bar, or null when it cannot be read.</summary>
        static string AddressHost(IntPtr h)
        {
            string found = null;
            var t = new Thread(() =>
            {
                try
                {
                    var root = AutomationElement.FromHandle(h);
                    foreach (AutomationElement e in root.FindAll(TreeScope.Descendants, new AndCondition(
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit), new PropertyCondition(AutomationElement.IsValuePatternAvailableProperty, true))))
                    {
                        // The first edit box above the page is the address bar.
                        var v = ((ValuePattern)e.GetCurrentPattern(ValuePattern.Pattern)).Current.Value ?? "";
                        if (!v.Contains("://")) v = "https://" + v;
                        if (Uri.TryCreate(v, UriKind.Absolute, out var u)) found = u.Host.ToLowerInvariant();
                        return;
                    }
                }
                catch { }
            }) { IsBackground = true };
            t.SetApartmentState(ApartmentState.MTA); t.Start(); t.Join(1500);
            return found;
        }

        // -------------------------------------------------------------- seeing
        Dictionary<string, object> Look(bool elements = true)
        {
            for (var i = 0; i < 4; i++)
            {
                var h = Front(out var program);
                target = h;
                var image = Capture(h);
                var items = elements ? Elements(h) : new List<object>();
                if (Front(out _) != h) { Thread.Sleep(700); continue; }
                return new Dictionary<string, object> {
                    ["ok"] = true, ["program"] = program, ["title"] = Native.Title(h), ["image_b64"] = image, ["format"] = "jpeg", ["mime"] = "image/jpeg",
                    ["width"] = frame.Width, ["height"] = frame.Height, ["elements"] = items };
            }
            throw new PcError("the front window keeps changing; wait a few seconds and look again");
        }

        string Capture(IntPtr h)
        {
            var pid = Native.Pid(h);
            var all = Native.Windows();
            // The window with its own menus and dialogs, and whatever other programs put on top of them.
            var own = all.Where(w => w == h || (Native.Pid(w) == pid && all.IndexOf(w) < all.IndexOf(h))).Select(Native.Bounds).Where(r => r.Width > 4 && r.Height > 4).ToList();
            if (own.Count == 0) throw new PcError("the window is not visible");
            var area = own.Aggregate(Rectangle.Union);
            area.Intersect(System.Windows.Forms.SystemInformation.VirtualScreen);
            if (area.Width < 8 || area.Height < 8) throw new PcError("the window is not visible");
            using var full = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb);
            using (var g = Graphics.FromImage(full))
            {
                g.Clear(Color.Black);
                foreach (var r in own)
                {
                    var c = Rectangle.Intersect(r, area);
                    if (c.Width > 0 && c.Height > 0) g.CopyFromScreen(c.Location, new Point(c.X - area.X, c.Y - area.Y), c.Size);
                }
                foreach (var w in all.TakeWhile(w => w != h).Where(w => Native.Pid(w) != pid && Native.Pid(w) != Self && !Native.ClickThrough(w)))
                {
                    var r = Native.Bounds(w); r.Offset(-area.X, -area.Y);
                    g.FillRectangle(Brushes.Black, r);
                }
            }
            var scale = Math.Min(1.0, Math.Min(1280.0 / area.Width, 900.0 / area.Height));
            frame = new Size(Math.Max(1, (int)Math.Round(area.Width * scale)), Math.Max(1, (int)Math.Round(area.Height * scale)));
            shot = area;
            using var small = new Bitmap(frame.Width, frame.Height, PixelFormat.Format24bppRgb);
            using (var g = Graphics.FromImage(small)) { g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.DrawImage(full, 0, 0, frame.Width, frame.Height); }
            using var ms = new MemoryStream();
            var q = new EncoderParameters(1); q.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
            small.Save(ms, ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg"), q);
            return Convert.ToBase64String(ms.ToArray());
        }

        static readonly HashSet<ControlType> Useful = new HashSet<ControlType> { ControlType.Button, ControlType.CheckBox, ControlType.ComboBox, ControlType.Edit, ControlType.Document, ControlType.Hyperlink, ControlType.ListItem, ControlType.MenuItem,
            ControlType.RadioButton, ControlType.TabItem, ControlType.TreeItem, ControlType.DataItem, ControlType.SplitButton, ControlType.Text, ControlType.Slider };

        /// <summary>Names and places of what is in the window. Reads for at most 2.5 seconds; some programs answer slowly.</summary>
        List<object> Elements(IntPtr h)
        {
            var list = new List<object>();
            var stop = Environment.TickCount + 2500;
            var t = new Thread(() =>
            {
                try
                {
                    var req = new CacheRequest { AutomationElementMode = AutomationElementMode.Full, TreeScope = TreeScope.Element };
                    foreach (var p in new[] { AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsOffscreenProperty, AutomationElement.IsPasswordProperty }) req.Add(p);
                    var walker = TreeWalker.ControlViewWalker;
                    var queue = new Queue<AutomationElement>();
                    using (req.Activate()) queue.Enqueue(AutomationElement.FromHandle(h));
                    while (queue.Count > 0 && list.Count < 90 && unchecked(stop - Environment.TickCount) > 0)
                    {
                        var e = queue.Dequeue();
                        var c = e.Cached;
                        var r = c.BoundingRectangle;
                        if (!c.IsOffscreen && Useful.Contains(c.ControlType) && !r.IsEmpty && r.Width > 2 && r.Height > 2)
                        {
                            var name = (c.Name ?? "").Trim();
                            var kind = c.ControlType.ProgrammaticName.Replace("ControlType.", "");
                            var x = (int)Math.Round((r.X + r.Width / 2 - shot.X) * frame.Width / shot.Width);
                            var y = (int)Math.Round((r.Y + r.Height / 2 - shot.Y) * frame.Height / shot.Height);
                            if (x >= 0 && y >= 0 && x <= frame.Width && y <= frame.Height && (name != "" || kind is "Edit" or "Document" or "ComboBox"))
                            {
                                var item = new Dictionary<string, object> { ["text"] = c.IsPassword ? "(password field)" : name.Length > 120 ? name.Substring(0, 120) : name, ["type"] = kind, ["at"] = new[] { x, y } };
                                if (!c.IsPassword && (kind is "Edit" or "Document"))
                                {
                                    var v = "";
                                    if (e.TryGetCurrentPattern(ValuePattern.Pattern, out var vp)) v = ((ValuePattern)vp).Current.Value ?? "";
                                    // Editors such as Notepad and Word give their text this way instead.
                                    else if (e.TryGetCurrentPattern(TextPattern.Pattern, out var tp)) v = ((TextPattern)tp).DocumentRange.GetText(300) ?? "";
                                    if (v != "") item["value"] = v.Length > 300 ? v.Substring(0, 300) : v;
                                }
                                lock (list) list.Add(item);
                            }
                        }
                        using (req.Activate())
                            for (var k = walker.GetFirstChild(e, req); k != null && queue.Count < 1500; k = walker.GetNextSibling(k, req)) queue.Enqueue(k);
                    }
                }
                catch { }
            }) { IsBackground = true };
            t.SetApartmentState(ApartmentState.MTA); t.Start(); t.Join(3500);
            lock (list) return new List<object>(list);
        }

        // -------------------------------------------------------------- acting
        Point At(object v, string name)
        {
            if (v is not System.Collections.IList l || l.Count != 2) throw new PcError($"{name} must be [x, y]");
            if (frame.IsEmpty) throw new PcError("take a screenshot first");
            double x = Convert.ToDouble(l[0]), y = Convert.ToDouble(l[1]);
            if (x < 0 || y < 0 || x > frame.Width || y > frame.Height) throw new PcError($"{name} is outside the {frame.Width}x{frame.Height} picture");
            return new Point(shot.X + (int)(x * shot.Width / frame.Width), shot.Y + (int)(y * shot.Height / frame.Height));
        }
        /// <summary>A click must land on the window the agent was shown, not on something that popped up over it.</summary>
        static void OnTarget(IntPtr h, Point p)
        {
            var root = Native.RootAt(p);
            if (root != h && Native.Pid(root) != Native.Pid(h)) throw new PcError("another program covers that spot; look again");
        }

        static readonly Dictionary<string, ushort> Keys = BuildKeys();
        static Dictionary<string, ushort> BuildKeys()
        {
            var k = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) { ["ctrl"] = 0x11, ["control"] = 0x11, ["shift"] = 0x10, ["alt"] = 0x12, ["enter"] = 0x0D, ["return"] = 0x0D, ["escape"] = 0x1B, ["esc"] = 0x1B,
                ["tab"] = 9, ["space"] = 0x20, ["backspace"] = 8, ["delete"] = 0x2E, ["insert"] = 0x2D, ["home"] = 0x24, ["end"] = 0x23, ["pageup"] = 0x21, ["pagedown"] = 0x22, ["up"] = 0x26, ["down"] = 0x28, ["left"] = 0x25, ["right"] = 0x27,
                ["plus"] = 0xBB, ["minus"] = 0xBD, ["comma"] = 0xBC, ["period"] = 0xBE, ["slash"] = 0xBF };
            for (var c = 'a'; c <= 'z'; c++) k[c.ToString()] = (ushort)(c - 32);
            for (var c = '0'; c <= '9'; c++) k[c.ToString()] = c;
            for (var i = 1; i <= 12; i++) k["f" + i] = (ushort)(0x6F + i);
            return k;
        }
        public static ushort[] ParseKeys(string s)
        {
            var parts = (s ?? "").ToLowerInvariant().Split('+').Select(p => p.Trim()).ToArray();
            if (parts.Length is 0 or > 4 || parts.Any(p => !Keys.ContainsKey(p))) throw new PcError("keys must look like enter, ctrl+s or ctrl+shift+t. The Windows key is not available.");
            var ctrl = parts.Any(p => p is "ctrl" or "control"); var alt = parts.Contains("alt");
            // These leave the window for the Start menu, the task switcher or the window menu.
            if ((ctrl && parts.Any(p => p is "esc" or "escape")) || (alt && parts.Any(p => p is "tab" or "esc" or "escape" or "space"))) throw new PcError("that shortcut is not available; use open_app to change program");
            return parts.Select(p => Keys[p]).ToArray();
        }

        public Dictionary<string, object> Act(Dictionary<string, object> a)
        {
            string S(string k) => a.TryGetValue(k, out var v) ? v as string : null;
            object O(string k) => a.TryGetValue(k, out var v) ? v : null;
            var action = S("action") ?? "";
            if (action == "wait")
            {
                var until = Environment.TickCount + (int)(1000 * Math.Max(0, Math.Min(30, Convert.ToDouble(O("seconds") ?? 1))));
                while (unchecked(until - Environment.TickCount) > 0) Thread.Sleep(100);
                Ready(); Regain(); return Look();
            }
            Ready();
            if (action == "open_app") { Open(S("app")); return Look(); }
            using var hold = settings.Priority ? Native.Exclusive() : null;
            Regain();
            // Closing a tab is the way out of a page that is closed to the agent.
            if (action == "key" && (S("keys") ?? "").Replace(" ", "").ToLowerInvariant() is "ctrl+w" && Browsers.Contains(Native.Program(Native.GetForegroundWindow())) && settings.Allowed.Contains(Native.Program(Native.GetForegroundWindow())))
            {
                Native.Chord(ParseKeys("ctrl+w")); Thread.Sleep(800); return Look();
            }
            var h = Front(out var program);
            switch (action)
            {
                case "screenshot": break;
                case "click": case "right_click": case "double_click":
                    var p = At(O("at"), "at"); OnTarget(h, p); Native.Move(p); Thread.Sleep(60);
                    Native.Click(action == "right_click", action == "double_click" ? 2 : 1); break;
                case "drag":
                    Point from = At(O("from"), "from"), to = At(O("to"), "to"); OnTarget(h, from); OnTarget(h, to); Native.Drag(from, to); break;
                case "scroll":
                    var s = O("at") != null ? At(O("at"), "at") : new Point(shot.X + shot.Width / 2, shot.Y + shot.Height / 2);
                    OnTarget(h, s); Native.Move(s); Native.Wheel((S("direction") == "up" ? 1 : -1) * Math.Max(1, Math.Min(30, Convert.ToInt32(O("amount") ?? 5)))); break;
                case "type":
                    // An address typed into File Explorer runs programs, which only pc_command may do.
                    if (program == "explorer") throw new PcError("typing in File Explorer is not available; use pc_command for work with files");
                    var text = S("text"); if (string.IsNullOrEmpty(text) || text.Length > 5000) throw new PcError("text is required, up to 5000 characters");
                    Native.Text(text, () => { if (Paused) return false; if (Native.GetForegroundWindow() == h) return true; return settings.Priority && Native.TakeFront(h); }); break;
                case "key":
                    if (program == "explorer" && Regex.IsMatch(S("keys") ?? "", "enter|return", RegexOptions.IgnoreCase)) throw new PcError("use double_click to open things in File Explorer");
                    Native.Chord(ParseKeys(S("keys"))); break;
                default: throw new PcError("unknown action");
            }
            // Give the click time to open what it opens before deciding whose window is in front.
            if (action != "screenshot") Thread.Sleep(action == "scroll" ? 400 : 900);
            if (NotMine()) Regain();
            return Look();
        }

        /// <summary>The window in front is one the agent may not use, so it was not the result of its own step.</summary>
        bool NotMine() { var h = Native.GetForegroundWindow(); var p = h == IntPtr.Zero ? "" : Native.Program(h); return IsLocked(p) || !settings.Allowed.Contains(p); }

        // -------------------------------------------------------------- programs
        class App { public string Name, Id, Key; }
        List<App> apps; int appsAt;
        List<App> Apps()
        {
            if (apps != null && unchecked(Environment.TickCount - appsAt) < 120_000) return apps;
            var found = new List<App>();
            var t = new Thread(() =>
            {
                try
                {
                    dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
                    dynamic links = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
                    var targets = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var dir in new[] { Environment.SpecialFolder.CommonPrograms, Environment.SpecialFolder.Programs })
                        foreach (var lnk in Safe(Environment.GetFolderPath(dir)))
                            try { string target = links.CreateShortcut(lnk).TargetPath; if (target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) targets[Path.GetFileNameWithoutExtension(lnk)] = target; } catch { }
                    foreach (dynamic i in shell.NameSpace("shell:AppsFolder").Items())
                    {
                        string name = i.Name, id = i.Path; string key = null;
                        if (id.Contains("!")) key = "app:" + id.Split('!')[0].ToLowerInvariant();
                        else if (id.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) key = Path.GetFileNameWithoutExtension(id).ToLowerInvariant();
                        else if (targets.TryGetValue(name, out var target)) key = Path.GetFileNameWithoutExtension(target).ToLowerInvariant();
                        if (key != null && !Regex.IsMatch(name, "uninstall|إلغاء", RegexOptions.IgnoreCase)) found.Add(new App { Name = name, Id = id, Key = key });
                    }
                }
                catch { }
            }) { IsBackground = true };
            t.SetApartmentState(ApartmentState.STA); t.Start(); t.Join(20_000);
            appsAt = Environment.TickCount;
            return apps = found.GroupBy(x => x.Name, StringComparer.OrdinalIgnoreCase).Select(g => g.First()).OrderBy(x => x.Name).ToList();
        }
        static IEnumerable<string> Safe(string dir) { try { return Directory.GetFiles(dir, "*.lnk", SearchOption.AllDirectories); } catch { return new string[0]; } }
        App Find(string name) => Apps().FirstOrDefault(x => string.Equals(x.Name, name?.Trim(), StringComparison.OrdinalIgnoreCase)) ?? throw new PcError("no program with that name; pc_apps lists them");

        void Open(string name)
        {
            var app = Find(name);
            var access = Access(app.Key);
            if (access != "allowed") throw new PcError(access == "locked" ? $"app_locked: {app.Name} can never be opened" : $"app_not_allowed: ask with pc_request_app for {app.Name} first");
            var program = app.Key;
            if (app.Key.StartsWith("app:"))
            {
                program = Native.Activate(app.Id);
                if (IsLocked(program)) throw new PcError("app_locked: this app can never be used");
                // Approving a Store app covers the program it runs as.
                if (!settings.Allowed.Contains(program)) settings.Allow(program, true);
            }
            else
            {
                var open = Native.Windows().FirstOrDefault(w => Native.Program(w) == program && Native.Title(w) != "");
                if (open != IntPtr.Zero) Native.TakeFront(open);
                else Process.Start(new ProcessStartInfo("explorer.exe", "\"shell:AppsFolder\\" + app.Id + "\"") { UseShellExecute = false });
            }
            for (var i = 0; i < 40; i++)
            {
                Thread.Sleep(300);
                if (Native.Program(Native.GetForegroundWindow()) == program) { Thread.Sleep(900); target = Native.GetForegroundWindow(); return; }
                var w = Native.Windows().FirstOrDefault(x => Native.Program(x) == program && Native.Title(x) != "");
                if (i > 3 && w != IntPtr.Zero) Native.TakeFront(w);
            }
            throw new PcError($"{app.Name} did not come to the front");
        }

        public Dictionary<string, object> ListApps() => new Dictionary<string, object> { ["apps"] = Apps().Select(a => (object)new Dictionary<string, object> { ["app"] = a.Name, ["access"] = Access(a.Key) }).ToList() };
        public Dictionary<string, object> Allow(string name, bool allowed)
        {
            var app = Find(name);
            if (allowed && Access(app.Key) == "locked") throw new PcError("this kind of program stays locked");
            settings.Allow(app.Key, allowed);
            return new Dictionary<string, object> { ["ok"] = true };
        }

        // -------------------------------------------------------------- commands
        public Dictionary<string, object> Command(string command, int timeout)
        {
            if (Paused) throw new PcError("paused: the owner paused you on this computer. End your turn.");
            if (!settings.Commands) throw new PcError("commands_off: commands are switched off on this computer. The owner can switch them on in the Instinct Desktop window.");
            if (string.IsNullOrWhiteSpace(command) || command.Length > 8000) throw new PcError("command is required, up to 8000 characters");
            var script = "$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + command;
            var info = new ProcessStartInfo("powershell.exe", "-NoLogo -NoProfile -NonInteractive -EncodedCommand " + Convert.ToBase64String(Encoding.Unicode.GetBytes(script)))
            { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) };
            using var p = Process.Start(info);
            var output = new StringBuilder(); long skipped = 0;
            void Take(object _, DataReceivedEventArgs e) { if (e.Data == null) return; lock (output) { if (output.Length < 24_000) output.AppendLine(e.Data); else skipped++; } }
            p.OutputDataReceived += Take; p.ErrorDataReceived += Take; p.BeginOutputReadLine(); p.BeginErrorReadLine();
            var ms = Math.Max(1, Math.Min(300, timeout)) * 1000; var start = Environment.TickCount;
            while (!p.WaitForExit(200)) if (unchecked(Environment.TickCount - start) > ms || Paused)
                {
                    try { Process.Start(new ProcessStartInfo("taskkill", $"/T /F /PID {p.Id}") { UseShellExecute = false, CreateNoWindow = true })?.WaitForExit(5000); } catch { }
                    p.WaitForExit(3000);
                    lock (output) return new Dictionary<string, object> { ["exit_code"] = -1, ["timed_out"] = !Paused, ["output"] = output.ToString() };
                }
            p.WaitForExit(2000);
            lock (output) return new Dictionary<string, object> { ["exit_code"] = p.ExitCode, ["output"] = output + (skipped > 0 ? $"[... {skipped} more lines ...]" : "") };
        }
    }
}
