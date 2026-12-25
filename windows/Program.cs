using System;
using System.Drawing;
using System.Linq;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace InstinctDesktop
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            using var one = new Mutex(true, "InstinctDesktop", out var first);
            if (!first) { MessageBox.Show("البرنامج شغال بالفعل. هتلاقيه جنب الساعة.", "Instinct"); return; }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new Main(args));
        }
    }

    /// <summary>The strip at the bottom of the screen while the agent works or needs the owner.</summary>
    class Banner : Form
    {
        readonly Label text = new Label { AutoSize = true, ForeColor = Color.White, Font = new Font("Segoe UI", 11F), Margin = new Padding(6, 9, 6, 6) };
        public readonly Button Done = new Button { AutoSize = true, Text = "خلصت، كمّل", BackColor = Color.White, ForeColor = Color.Black, FlatStyle = FlatStyle.Flat };
        public readonly Button Stop = new Button { AutoSize = true, Text = "وقّفه", BackColor = Color.White, ForeColor = Color.Black, FlatStyle = FlatStyle.Flat };
        public Banner()
        {
            FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; TopMost = true; AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink; StartPosition = FormStartPosition.Manual; Text = "Instinct"; RightToLeft = RightToLeft.Yes;
            var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Padding = new Padding(10, 5, 10, 5), FlowDirection = FlowDirection.LeftToRight };
            row.Controls.AddRange(new Control[] { text, Done, Stop }); Controls.Add(row);
        }
        // Left out of the agent's pictures, so it never hides what is under it.
        protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); Native.SetWindowDisplayAffinity(Handle, 0x11); }
        protected override bool ShowWithoutActivation => true;
        protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x80; return p; } }
        public void Tell(string s, bool step)
        {
            text.Text = s; BackColor = step ? Color.FromArgb(138, 75, 0) : Color.FromArgb(15, 92, 77); Done.Visible = step; Stop.Visible = !step;
            if (!Visible) Show();
            var a = Screen.PrimaryScreen.WorkingArea; Location = new Point(a.X, a.Bottom - Height);
        }
    }

    class Main : Form
    {
        readonly Settings settings = Settings.Load(); readonly Pc pc; readonly Link link; readonly Banner banner = new Banner();
        readonly NotifyIcon tray; readonly Label status = new Label { AutoSize = true, Font = new Font("Segoe UI", 13F, FontStyle.Bold) };
        readonly TextBox server = new TextBox { Width = 330, RightToLeft = RightToLeft.No }, code = new TextBox { Width = 330, RightToLeft = RightToLeft.No, CharacterCasing = CharacterCasing.Upper, Font = new Font("Consolas", 14F) };
        readonly Label error = new Label { AutoSize = true, MaximumSize = new Size(340, 0), ForeColor = Color.FromArgb(164, 38, 44) };
        readonly Button connect = new Button { Text = "وصّل", AutoSize = true, Padding = new Padding(14, 4, 14, 4) }, pause = new Button { AutoSize = true, Padding = new Padding(8, 4, 8, 4) }, unlink = new Button { Text = "افصل الجهاز ده", AutoSize = true, Padding = new Padding(8, 4, 8, 4) };
        readonly CheckBox auto = new CheckBox { Text = "شغّله مع فتح ويندوز", AutoSize = true }, priority = new CheckBox { Text = "الوكيل له الأولوية: ياخد الشاشة وهو شغال", AutoSize = true }, commands = new CheckBox { Text = "اسمح بأوامر PowerShell (كل أمر بموافقتك من الموقع)", AutoSize = true };
        readonly FlowLayoutPanel pairing, linked; readonly System.Windows.Forms.Timer quiet = new System.Windows.Forms.Timer { Interval = 6000 };
        readonly bool startHidden; bool exiting; string step;

        public Main(string[] args)
        {
            pc = new Pc(settings); link = new Link(settings, pc);
            Text = "Instinct Desktop"; RightToLeft = RightToLeft.Yes; RightToLeftLayout = true; Font = new Font("Segoe UI", 10F); FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false;
            AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink; StartPosition = FormStartPosition.CenterScreen; Icon = Draw(Color.FromArgb(15, 92, 77)); BackColor = Color.White;
            Label L(string s) => new Label { Text = s, AutoSize = true, MaximumSize = new Size(340, 0), Margin = new Padding(3, 10, 3, 2) };
            FlowLayoutPanel Col(params Control[] c) { var p = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false }; p.Controls.AddRange(c); return p; }
            pairing = Col(L("افتح صفحة «الكمبيوتر» في الموقع، وهات الكود."), L("عنوان الموقع"), server, L("الكود"), code, error, connect);
            linked = Col(L("الوكيل بيشوف البرامج اللي سمحت بيها بس."), L("إيقاف سريع من أي مكان: Ctrl + Alt + Q"), pause, priority, auto, commands, unlink);
            var all = Col(status, pairing, linked); all.Padding = new Padding(22); Controls.Add(all);
            server.Text = settings.Server; auto.Checked = settings.AutoStart; commands.Checked = settings.Commands; priority.Checked = settings.Priority;

            var menu = new ContextMenuStrip { RightToLeft = RightToLeft.Yes };
            menu.Items.Add("افتح", null, (_, _) => Reveal()); menu.Items.Add("وقّف / شغّل الوكيل", null, (_, _) => SetPaused(!pc.Paused)); menu.Items.Add("اقفل البرنامج", null, (_, _) => { exiting = true; Close(); });
            tray = new NotifyIcon { Icon = Icon, Visible = true, Text = "Instinct Desktop", ContextMenuStrip = menu }; tray.DoubleClick += (_, _) => Reveal();

            connect.Click += async (_, _) => await Pair();
            code.KeyDown += async (_, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; await Pair(); } };
            pause.Click += (_, _) => SetPaused(!pc.Paused); banner.Stop.Click += (_, _) => SetPaused(true);
            banner.Done.Click += (_, _) => link.Tell("release");
            auto.CheckedChanged += (_, _) => settings.AutoStart = auto.Checked;
            priority.CheckedChanged += (_, _) => { settings.Priority = priority.Checked; settings.Save(); };
            Native.StopPressed += () => On(() => SetPaused(true));
            commands.CheckedChanged += (_, _) => { settings.Commands = commands.Checked; settings.Save(); };
            unlink.Click += (_, _) => { if (MessageBox.Show(this, "تفصل الجهاز عن الموقع؟", Text, MessageBoxButtons.YesNo) == DialogResult.Yes) { settings.SetToken(null); link.Restart(); } };
            link.State += s => On(() => Show(s)); link.Takeover += r => On(() => { step = string.IsNullOrEmpty(r) ? null : r; if (step != null) banner.Tell("محتاجك: " + step, true); else banner.Hide(); });
            link.Working += () => On(() => { if (step == null) banner.Tell(settings.Priority ? "الوكيل شغال على الجهاز. للإيقاف: Ctrl + Alt + Q" : "الوكيل شغال على الجهاز. حرّك الماوس عشان تمسكه.", false); quiet.Stop(); quiet.Start(); });
            quiet.Tick += (_, _) => { quiet.Stop(); if (step == null) banner.Hide(); };
            SystemEvents.SessionSwitch += (_, e) => { if (e.Reason == SessionSwitchReason.SessionLock) pc.SessionLocked = true; if (e.Reason == SessionSwitchReason.SessionUnlock) pc.SessionLocked = false; };

            // Used by the automatic test, and by a setup script if the owner ever wants one.
            string Arg(string n) { var i = Array.IndexOf(args, n); return i >= 0 && i + 1 < args.Length ? args[i + 1] : null; }
            if (Arg("--server") != null) server.Text = Arg("--server");
            if (Arg("--code") != null) code.Text = Arg("--code");
            startHidden = args.Contains("--tray") && settings.Token != null;
            SetPaused(false); Show(settings.Token == null ? "unpaired" : "offline");
            Load += async (_, _) =>
            {
                Native.WatchOwner(); Native.RegisterHotKey(Handle, 1, 0x3, (uint)Keys.Q);
                if (Arg("--code") != null) await Pair(); else if (settings.Token != null) link.Restart();
                if (startHidden) BeginInvoke(new Action(Hide));
            };
        }
        protected override void WndProc(ref Message m) { if (m.Msg == 0x312) SetPaused(!pc.Paused); base.WndProc(ref m); }
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!exiting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); if (settings.Token != null) tray.ShowBalloonTip(3000, "Instinct", "لسه شغال جنب الساعة.", ToolTipIcon.None); return; }
            tray.Visible = false; base.OnFormClosing(e);
        }
        void On(Action a) { try { if (IsHandleCreated) BeginInvoke(a); } catch (InvalidOperationException) { } }
        void Reveal() { Show(); WindowState = FormWindowState.Normal; Activate(); }
        async System.Threading.Tasks.Task Pair()
        {
            connect.Enabled = false; error.Text = "";
            try { await link.Pair(server.Text, code.Text); code.Text = ""; }
            catch (PcError e) { error.Text = e.Message; }
            catch (Exception) { error.Text = "ماعرفش يوصل للموقع. اتأكد من العنوان والنت."; }
            connect.Enabled = true;
        }
        void SetPaused(bool p)
        {
            pc.Paused = p; pause.Text = p ? "شغّل الوكيل تاني" : "وقّف الوكيل"; tray.Icon = Draw(p ? Color.Gray : Color.FromArgb(15, 92, 77));
            if (p) banner.Hide(); link.Tell(p ? "paused" : "resumed");
        }
        void Show(string s)
        {
            var unpaired = s == "unpaired"; pairing.Visible = unpaired; linked.Visible = !unpaired;
            status.Text = s == "online" ? "متوصل وجاهز" : unpaired ? "وصّل جهازك" : "بيحاول يتصل…";
        }
        static Icon Draw(Color c)
        {
            using var b = new Bitmap(32, 32); using (var g = Graphics.FromImage(b)) { g.Clear(c); using var p = new Pen(Color.White, 4); g.DrawLine(p, 9, 21, 9, 12); g.DrawLine(p, 16, 25, 16, 7); g.DrawLine(p, 23, 21, 23, 12); }
            return Icon.FromHandle(b.GetHicon());
        }
    }
}
