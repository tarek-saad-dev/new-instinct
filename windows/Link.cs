using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace InstinctDesktop
{
    /// <summary>The connection. This program calls the server; nothing can connect in to this computer.</summary>
    class Link
    {
        readonly Settings settings; readonly Pc pc;
        public event Action<string> State;          // online, offline, unpaired
        public event Action<string> Takeover;       // reason, or null when it ends
        public event Action Working;
        ClientWebSocket socket; readonly SemaphoreSlim sending = new SemaphoreSlim(1, 1);
        CancellationTokenSource stop = new CancellationTokenSource();
        static JavaScriptSerializer Json => new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024, RecursionLimit = 40 };

        public Link(Settings s, Pc p) { settings = s; pc = p; }

        public static Uri Check(string server)
        {
            if (!Uri.TryCreate(server.Trim(), UriKind.Absolute, out var u) || !(u.Scheme == "https" || (u.Scheme == "http" && u.IsLoopback))) throw new PcError("عنوان الموقع لازم يبدأ بـ https://");
            return u;
        }
        public async Task Pair(string server, string code)
        {
            var u = Check(server);
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
            var body = Json.Serialize(new Dictionary<string, object> { ["code"] = code.Trim(), ["name"] = Environment.MachineName });
            var req = new HttpRequestMessage(HttpMethod.Post, new Uri(u, "/api/pc/pair")) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
            req.Headers.Add("x-instinct-web", "1");
            var res = await http.SendAsync(req);
            var text = await res.Content.ReadAsStringAsync();
            if ((int)res.StatusCode == 429) throw new PcError("محاولات كتير. جرب بعد 15 دقيقة.");
            if (!res.IsSuccessStatusCode) throw new PcError("الكود غلط أو خلص وقته. هات كود جديد من الموقع.");
            var token = Json.Deserialize<Dictionary<string, object>>(text)["token"] as string;
            settings.Server = u.GetLeftPart(UriPartial.Authority);
            settings.SetToken(token);
            Restart();
        }
        public void Restart() { stop.Cancel(); stop = new CancellationTokenSource(); var t = stop.Token; Task.Run(() => Run(t)); }

        async Task Run(CancellationToken t)
        {
            var delay = 1;
            while (!t.IsCancellationRequested)
            {
                var token = settings.Token;
                if (token == null) { State?.Invoke("unpaired"); return; }
                try
                {
                    using var ws = new ClientWebSocket();
                    ws.Options.SetRequestHeader("Authorization", "Bearer " + token);
                    ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
                    var u = new UriBuilder(new Uri(new Uri(settings.Server), "/pc")); u.Scheme = u.Scheme == "https" ? "wss" : "ws";
                    using (var c = CancellationTokenSource.CreateLinkedTokenSource(t)) { c.CancelAfter(20_000); await ws.ConnectAsync(u.Uri, c.Token); }
                    socket = ws; delay = 1; State?.Invoke("online");
                    await Read(ws, t);
                }
                catch (WebSocketException e) when (e.Message.Contains("401") || (e.InnerException?.Message.Contains("401") ?? false)) { settings.SetToken(null); State?.Invoke("unpaired"); return; }
                catch { }
                socket = null; pc.Held = false; Takeover?.Invoke(null);
                if (t.IsCancellationRequested) return;
                State?.Invoke("offline");
                try { await Task.Delay(delay * 1000, t); } catch { return; }
                delay = Math.Min(30, delay * 2);
            }
        }
        async Task Read(ClientWebSocket ws, CancellationToken t)
        {
            var buf = new byte[32 * 1024]; Task work = Task.CompletedTask;
            while (ws.State == WebSocketState.Open)
            {
                using var ms = new MemoryStream(); WebSocketReceiveResult r;
                do
                {
                    r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), t);
                    if (r.MessageType == WebSocketMessageType.Close) return;
                    ms.Write(buf, 0, r.Count);
                    if (ms.Length > 1024 * 1024) return;
                } while (!r.EndOfMessage);
                var msg = Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(ms.ToArray()));
                // One thing at a time, in order.
                work = work.ContinueWith(_ => Handle(ws, msg), TaskScheduler.Default).Unwrap();
            }
        }
        async Task Handle(ClientWebSocket ws, Dictionary<string, object> msg)
        {
            Dictionary<string, object> result;
            try
            {
                var args = msg.TryGetValue("args", out var a) && a is Dictionary<string, object> d ? d : new Dictionary<string, object>();
                string S(string k) => args.TryGetValue(k, out var v) ? v as string : null;
                switch (msg["op"] as string)
                {
                    case "act": Working?.Invoke(); result = pc.Act(args); break;
                    case "apps": result = pc.ListApps(); break;
                    case "allow": result = pc.Allow(S("app"), args.TryGetValue("allowed", out var on) && on is true); break;
                    case "command": Working?.Invoke(); result = pc.Command(S("command"), args.TryGetValue("timeout", out var s) ? Convert.ToInt32(s) : 60); break;
                    case "status": result = new Dictionary<string, object> { ["paused"] = pc.Paused, ["held"] = pc.Held, ["locked"] = pc.SessionLocked, ["commands"] = settings.Commands }; break;
                    case "takeover": pc.Held = true; Takeover?.Invoke(S("reason") ?? ""); result = new Dictionary<string, object> { ["ok"] = true }; break;
                    case "release": pc.Held = false; Takeover?.Invoke(null); result = new Dictionary<string, object> { ["ok"] = true }; break;
                    default: throw new PcError("unknown request; update Instinct Desktop");
                }
            }
            catch (Exception e) { result = new Dictionary<string, object> { ["error"] = e is PcError ? e.Message : e.GetType().Name + ": " + e.Message, ["is_error"] = true }; }
            try { await Send(ws, new Dictionary<string, object> { ["id"] = msg["id"], ["result"] = result }); } catch { }
        }
        async Task Send(ClientWebSocket ws, object o)
        {
            var raw = Encoding.UTF8.GetBytes(Json.Serialize(o));
            await sending.WaitAsync();
            try { await ws.SendAsync(new ArraySegment<byte>(raw), WebSocketMessageType.Text, true, CancellationToken.None); } finally { sending.Release(); }
        }
        /// <summary>Tell the server something happened here: a step was finished, or the owner paused.</summary>
        public void Tell(string what, bool success = true) { var ws = socket; if (ws != null) Task.Run(async () => { try { await Send(ws, new Dictionary<string, object> { ["event"] = what, ["success"] = success }); } catch { } }); }
    }
}
