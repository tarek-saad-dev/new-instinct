/**
 * The desktop container's only way to the internet. Allows ports 80 and 443 on public
 * addresses and refuses everything private, so a page or a command running there cannot
 * reach the host, other containers or cloud metadata. The checked address is the one dialled.
 */
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";

const blocked = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked.addSubnet(a, p, "ipv4");

export async function resolvePublic(host, port, lookup = dns.lookup) {
  if (![80, 443].includes(port)) throw new Error("port not allowed");
  const name = host.replace(/^\[|\]$/g, "");
  // IPv4 only: the deployment has no IPv6 route and it keeps the deny list complete.
  const { address } = await lookup(name, { family: 4 });
  if (!net.isIPv4(address) || blocked.check(address, "ipv4")) throw new Error("address not allowed");
  return address;
}

export function createProxy(opts = {}) {
  const resolve = opts.resolve ?? resolvePublic;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      if (url.protocol !== "http:") throw new Error("only http");
      const port = Number(url.port || 80);
      const address = await resolve(url.hostname, port);
      const headers = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const up = http.request({ host: address, port, method: req.method, path: url.pathname + url.search, headers, setHost: false }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end("upstream error")));
      req.pipe(up);
    } catch {
      res.writeHead(403).end("blocked by egress policy");
    }
  });
  server.on("connect", async (req, client, head) => {
    client.on("error", () => client.destroy());
    try {
      const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url ?? "");
      if (!m) throw new Error("bad target");
      const address = await resolve(m[1], Number(m[2]));
      const up = net.connect(Number(m[2]), address, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.on("error", () => client.destroy());
      client.on("close", () => up.destroy());
      up.on("close", () => client.destroy());
    } catch {
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    }
  });
  return server;
}

if (import.meta.filename === process.argv[1]) {
  createProxy().listen(3128, "0.0.0.0", () => console.log("[egress] listening on 3128"));
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
}
