using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace InstinctDesktop
{
    static class Native
    {
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; public Rectangle Box => Rectangle.FromLTRB(L, T, R, B); }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
        [StructLayout(LayoutKind.Sequential)] struct HOOKDATA { public int a, b; public uint c, d, e; public IntPtr extra; }

        delegate bool EnumProc(IntPtr h, IntPtr p);
        delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);

        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
        [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
        [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] i, int size);
        [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr mod, uint thread);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string n);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int n);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int n);
        [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);

        [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);

        public static uint Pid(IntPtr h) { GetWindowThreadProcessId(h, out var p); return p; }
        public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }

        /// <summary>The program behind a window, as its exe name in lower case. Store apps live inside a host window.</summary>
        public static string Program(IntPtr h)
        {
            var name = NameOf(Pid(h));
            if (name != "applicationframehost") return name;
            var host = Pid(h); uint inner = 0;
            EnumChildWindows(h, (c, _) => { var p = Pid(c); if (p == host) return true; inner = p; return false; }, IntPtr.Zero);
            return inner == 0 ? name : NameOf(inner);
        }
        static string NameOf(uint pid) { try { using var p = Process.GetProcessById((int)pid); return p.ProcessName.ToLowerInvariant(); } catch { return ""; } }

        public static Rectangle Bounds(IntPtr h)
        {
            if (DwmGetWindowAttribute(h, 9, out RECT r, Marshal.SizeOf<RECT>()) == 0 && r.R > r.L) return r.Box;
            GetWindowRect(h, out r); return r.Box;
        }
        static bool Shown(IntPtr h) => IsWindowVisible(h) && !IsIconic(h) && !(DwmGetWindowAttribute(h, 14, out int cloaked, 4) == 0 && cloaked != 0);

        /// <summary>Visible windows from the top one down.</summary>
        public static List<IntPtr> Windows() { var l = new List<IntPtr>(); EnumWindows((h, _) => { if (Shown(h)) l.Add(h); return true; }, IntPtr.Zero); return l; }
        /// <summary>Overlays that let clicks through (recording frames, drawing tools) do not hide anything.</summary>
        public static bool ClickThrough(IntPtr h) => (GetWindowLong(h, -20) & 0x20) != 0;
        public static IntPtr RootAt(Point p) => GetAncestor(WindowFromPoint(new POINT { X = p.X, Y = p.Y }), 2);

        public static void Focus(IntPtr h)
        {
            if (IsIconic(h)) ShowWindow(h, 9);
            // Windows lets a program change the front window right after it produced input.
            Send(Key(0x12, false), Key(0x12, true));
            SetForegroundWindow(h);
        }
        /// <summary>Bring a window to the front even if another program keeps the front for itself.</summary>
        public static bool TakeFront(IntPtr h)
        {
            for (var i = 0; i < 6; i++)
            {
                if (GetForegroundWindow() == h) return true;
                if (i == 3) { ShowWindow(h, 6); System.Threading.Thread.Sleep(150); }
                Focus(h); System.Threading.Thread.Sleep(120);
            }
            return GetForegroundWindow() == h;
        }
        public static bool Exists(IntPtr h) => IsWindow(h) && IsWindowVisible(h);

        static INPUT Mouse(uint flags, int data = 0) => new INPUT { type = 0, u = new UNION { mi = new MOUSEINPUT { flags = flags, data = unchecked((uint)data) } } };
        static INPUT Key(ushort vk, bool up) => new INPUT { type = 1, u = new UNION { ki = new KEYBDINPUT { vk = vk, flags = (up ? 2u : 0) | (Extended(vk) ? 1u : 0) } } };
        static bool Extended(ushort vk) => vk is >= 0x21 and <= 0x28 or 0x2D or 0x2E;
        static INPUT Char(char c, bool up) => new INPUT { type = 1, u = new UNION { ki = new KEYBDINPUT { scan = c, flags = 4u | (up ? 2u : 0) } } };
        static void Send(params INPUT[] i)
        {
            if (SendInput((uint)i.Length, i, Marshal.SizeOf<INPUT>()) != i.Length)
                throw new PcError("input_blocked: Windows refused the input. The window probably belongs to a program running as administrator; ask the owner with pc_takeover.");
        }
        public static void Move(Point p) => SetCursorPos(p.X, p.Y);
        public static void Click(bool right, int times)
        {
            for (var i = 0; i < times; i++) { Send(Mouse(right ? 0x8u : 0x2u), Mouse(right ? 0x10u : 0x4u)); System.Threading.Thread.Sleep(50); }
        }
        public static void Drag(Point a, Point b)
        {
            Move(a); Send(Mouse(2));
            for (var i = 1; i <= 12; i++) { Move(new Point(a.X + (b.X - a.X) * i / 12, a.Y + (b.Y - a.Y) * i / 12)); System.Threading.Thread.Sleep(15); }
            Send(Mouse(4));
        }
        public static void Wheel(int notches) { for (var i = 0; i < Math.Abs(notches); i++) { Send(Mouse(0x800, Math.Sign(notches) * 120)); System.Threading.Thread.Sleep(20); } }
        public static void Text(string s, Func<bool> goOn)
        {
            for (var i = 0; i < s.Length; i++)
            {
                if (i % 20 == 0 && !goOn()) throw new PcError("the window changed while typing, so typing stopped; look again");
                var c = s[i];
                if (c == '\r') continue;
                if (c == '\n') Send(Key(0x0D, false), Key(0x0D, true));
                else if (c == '\t') Send(Key(9, false), Key(9, true));
                else Send(Char(c, false), Char(c, true));
                System.Threading.Thread.Sleep(4);
            }
        }
        public static void Chord(ushort[] keys)
        {
            foreach (var k in keys) Send(Key(k, false));
            for (var i = keys.Length - 1; i >= 0; i--) Send(Key(keys[i], true));
        }

        // The owner's own hand on the mouse or keyboard, told apart from input this program sends.
        static int lastOwner = Environment.TickCount - 60_000;
        // While the agent is in the middle of a step the owner's mouse and keyboard are held back, so the
        // two do not mix. A step lasts a moment; the limit frees them even if one hangs.
        static int exclusiveUntil; static volatile bool exclusive;
        public static event Action StopPressed;
        static bool ctrl, alt;
        public static IDisposable Exclusive() { exclusiveUntil = Environment.TickCount + 12_000; exclusive = true; return new Free(); }
        class Free : IDisposable { public void Dispose() => exclusive = false; }
        static bool HoldBack => exclusive && unchecked(exclusiveUntil - Environment.TickCount) > 0;
        static HookProc mouse, keyboard;
        public static int OwnerIdleMs => unchecked(Environment.TickCount - lastOwner);
        public static void WatchOwner()
        {
            // Both structures keep their flags at a fixed place; bit 0 (mouse) and bit 4 (keyboard) mean "sent by a program".
            mouse = (c, w, l) =>
            {
                if (c >= 0 && (Marshal.ReadInt32(l, 12) & 1) == 0) { lastOwner = Environment.TickCount; if (HoldBack) return (IntPtr)1; }
                return CallNextHookEx(IntPtr.Zero, c, w, l);
            };
            keyboard = (c, w, l) =>
            {
                if (c >= 0 && (Marshal.ReadInt32(l, 8) & 0x10) == 0)
                {
                    lastOwner = Environment.TickCount;
                    int vk = Marshal.ReadInt32(l, 0), msg = (int)w; var down = msg == 0x100 || msg == 0x104;
                    if (vk is 0x11 or 0xA2 or 0xA3) ctrl = down; if (vk is 0x12 or 0xA4 or 0xA5) alt = down;
                    if (HoldBack)
                    {
                        // Stopping always works, also in the middle of a step.
                        if (vk == 'Q' && down && ctrl && alt) { exclusive = false; StopPressed?.Invoke(); return (IntPtr)1; }
                        // A key that was already down must be allowed up, or it would stay pressed.
                        if (down) return (IntPtr)1;
                    }
                }
                return CallNextHookEx(IntPtr.Zero, c, w, l);
            };
            var m = GetModuleHandle(null);
            SetWindowsHookEx(14, mouse, m, 0); SetWindowsHookEx(13, keyboard, m, 0);
        }

        [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")] class ActivationManager { }
        [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IActivationManager { [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string id, [MarshalAs(UnmanagedType.LPWStr)] string args, int options, out uint pid); }
        /// <summary>Start a Store app and return its program name.</summary>
        public static string Activate(string id)
        {
            var hr = ((IActivationManager)new ActivationManager()).ActivateApplication(id, null, 0, out var pid);
            if (hr != 0) throw new PcError($"the app did not start (0x{hr:x8})");
            return NameOf(pid);
        }
    }

    class PcError : Exception { public PcError(string m) : base(m) { } }
}
