/** Remote MCP servers the owner adds in the dashboard. Their tools join the registry while the process runs. */
import { randomBytes } from "node:crypto";
import { McpClient, StreamableHttpTransport, type McpTransport, type Tool } from "@earendil-works/pi-mcp";
import { mcpResultToToolResult, mcpSchemaToTypeBox, sanitizeToolName } from "@open-instinct/computer";
import { defineTool, type RegisteredTool, type ToolRegistry } from "@open-instinct/core";
import type { McpServerConfig, SettingsStore } from "./settings.js";

/** OpenAI-style APIs refuse requests with more tools than this. */
export const MAX_TOOLS = 120;
interface Live {
  client?: McpClient;
  tools: string[];
  status: "connecting" | "connected" | "error" | "off";
  error?: string;
}

export class McpHub {
  private readonly live = new Map<string, Live>();
  constructor(
    private readonly deps: {
      settings: SettingsStore;
      registry: ToolRegistry;
      onChange: () => void;
      log: (m: string) => void;
      transport?: (s: McpServerConfig) => McpTransport;
    },
  ) {}

  list() {
    return this.deps.settings.get().mcp.map(({ authorization, ...s }) => {
      const l = this.live.get(s.id);
      return { ...s, hasAuth: Boolean(authorization), status: l?.status ?? "off", error: l?.error, tools: l?.tools ?? [] };
    });
  }
  async startAll(): Promise<void> {
    await Promise.all(this.deps.settings.get().mcp.filter((s) => s.enabled).map((s) => this.connect(s)));
  }
  async add(input: { name: string; url: string; authorization?: string; mode?: McpServerConfig["mode"] }): Promise<McpServerConfig> {
    const url = new URL(input.url);
    if (url.protocol !== "https:") throw new Error("the address must start with https://");
    const name = input.name.trim().slice(0, 40);
    if (!name) throw new Error("a name is required");
    const mode = input.mode && ["ask", "smart", "auto"].includes(input.mode) ? input.mode : "smart";
    const auth = input.authorization?.trim();
    const server: McpServerConfig = {
      id: randomBytes(4).toString("hex"), name, url: url.href, mode, enabled: true,
      ...(auth ? { authorization: /\s/.test(auth) ? auth : `Bearer ${auth}` } : {}),
    };
    this.deps.settings.update({ mcp: [...this.deps.settings.get().mcp, server] });
    await this.connect(server);
    return server;
  }
  async remove(id: string): Promise<boolean> {
    if (!this.deps.settings.get().mcp.some((s) => s.id === id)) return false;
    await this.disconnect(id);
    this.live.delete(id);
    this.deps.settings.update({ mcp: this.deps.settings.get().mcp.filter((s) => s.id !== id) });
    this.deps.onChange();
    return true;
  }
  async setMode(id: string, mode: McpServerConfig["mode"]): Promise<boolean> {
    const server = this.deps.settings.get().mcp.find((s) => s.id === id);
    if (!server || !["ask", "smart", "auto"].includes(mode)) return false;
    server.mode = mode;
    this.deps.settings.update({});
    await this.connect(server);
    return true;
  }
  async reconnect(id: string): Promise<boolean> {
    const server = this.deps.settings.get().mcp.find((s) => s.id === id);
    if (!server) return false;
    await this.connect(server);
    return true;
  }
  private async disconnect(id: string): Promise<void> {
    const l = this.live.get(id);
    for (const t of l?.tools ?? []) this.deps.registry.unregister(t);
    await l?.client?.close().catch(() => undefined);
  }
  private async open(server: McpServerConfig): Promise<McpClient> {
    const client = new McpClient({ name: "instinct", version: "0.1.0", requestTimeoutMs: 60_000 });
    await client.connect(
      this.deps.transport?.(server) ??
        new StreamableHttpTransport({ url: server.url, headers: server.authorization ? { Authorization: server.authorization } : {} }),
    );
    return client;
  }
  private async connect(server: McpServerConfig): Promise<void> {
    await this.disconnect(server.id);
    const live: Live = { tools: [], status: "connecting" };
    this.live.set(server.id, live);
    try {
      live.client = await this.open(server);
      const tools = await live.client.listTools({ timeoutMs: 20_000 });
      const room = Math.max(0, MAX_TOOLS - this.deps.registry.all().length);
      for (const tool of tools.slice(0, room)) {
        const wrapped = this.wrap(server, live, tool);
        if (this.deps.registry.get(wrapped.spec.name)) continue;
        this.deps.registry.register(wrapped);
        live.tools.push(wrapped.spec.name);
      }
      live.status = "connected";
      if (tools.length > room) live.error = `only ${room} of ${tools.length} tools fit under the model's limit`;
    } catch (err) {
      live.status = "error";
      live.error = (err as Error).message.slice(0, 200);
    }
    this.deps.log(`mcp ${server.name}: ${live.status}, ${live.tools.length} tools`);
    this.deps.onChange();
  }
  private wrap(server: McpServerConfig, live: Live, tool: Tool): RegisteredTool {
    const readOnly = (tool as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint === true;
    const free = server.mode === "auto" || (server.mode === "smart" && readOnly);
    return defineTool({
      name: sanitizeToolName(`mcp_${server.name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || server.id}_${tool.name}`),
      label: tool.title ?? tool.name,
      description: `[${server.name}] ${tool.description ?? tool.name}`.slice(0, 1500),
      parameters: mcpSchemaToTypeBox(tool.inputSchema),
      meta: {
        capabilities: [free ? "mcp.read" : "mcp.write"],
        group: "apps",
        describe: (args) => `${server.name}: ${tool.name} ${JSON.stringify(args ?? {}).slice(0, 600)}`,
      },
      execute: async (args, _ctx, signal) => {
        const call = (c: McpClient) => c.callTool(tool.name, (args ?? {}) as Record<string, unknown>, { signal, timeoutMs: 120_000 });
        try {
          live.client ??= await this.open(server);
          return mcpResultToToolResult(await call(live.client));
        } catch (err) {
          // Not retried: the call may have gone through. The next one starts on a fresh connection.
          void live.client?.close().catch(() => undefined);
          live.client = undefined;
          return { content: [{ type: "text", text: `${server.name} failed: ${(err as Error).message}` }], isError: true };
        }
      },
    });
  }
  async close(): Promise<void> {
    await Promise.all([...this.live.values()].map((l) => l.client?.close().catch(() => undefined)));
  }
}
