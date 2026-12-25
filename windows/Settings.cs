using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace InstinctDesktop
{
    /// <summary>Kept in the owner's Windows profile. The connection key is encrypted for this Windows user.</summary>
    class Settings
    {
        public string Server { get; set; } = "https://instinct.drvotech.com";
        public string Key { get; set; }
        public List<string> AllowedList { get; set; } = new List<string>();
        public bool Commands { get; set; }
        /// <summary>The agent takes the screen when it acts, instead of waiting for the owner to stop.</summary>
        public bool Priority { get; set; } = true;

        [ScriptIgnore] public HashSet<string> Allowed = new HashSet<string>();
        [ScriptIgnore] public string Host => Uri.TryCreate(Server, UriKind.Absolute, out var u) ? u.Host.ToLowerInvariant() : "";
        static string File => Path.Combine(Environment.GetEnvironmentVariable("INSTINCT_HOME") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Instinct"), "desktop.json");

        public static Settings Load()
        {
            Settings s;
            try { s = new JavaScriptSerializer().Deserialize<Settings>(System.IO.File.ReadAllText(File)) ?? new Settings(); } catch { s = new Settings(); }
            s.Allowed = new HashSet<string>(s.AllowedList ?? new List<string>());
            return s;
        }
        public void Save()
        {
            lock (this)
            {
                AllowedList = new List<string>(Allowed);
                Directory.CreateDirectory(Path.GetDirectoryName(File));
                System.IO.File.WriteAllText(File, new JavaScriptSerializer().Serialize(this));
            }
        }
        public void Allow(string key, bool on)
        {
            var next = new HashSet<string>(Allowed);
            if (on) next.Add(key); else next.Remove(key);
            Allowed = next; Save();
        }
        public string Token
        {
            get { try { return Key == null ? null : Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(Key), null, DataProtectionScope.CurrentUser)); } catch { return null; } }
        }
        public void SetToken(string t) { Key = t == null ? null : Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(t), null, DataProtectionScope.CurrentUser)); Save(); }

        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        [ScriptIgnore] public bool AutoStart
        {
            get { using var k = Registry.CurrentUser.OpenSubKey(RunKey); return k?.GetValue("InstinctDesktop") != null; }
            set { using var k = Registry.CurrentUser.CreateSubKey(RunKey); if (value) k.SetValue("InstinctDesktop", $"\"{System.Windows.Forms.Application.ExecutablePath}\" --tray"); else k.DeleteValue("InstinctDesktop", false); }
        }
    }
}
