/**
 * The owner's provider service lists what it offers; this keeps Instinct's list the same as that one.
 * Whatever is added, removed or switched off there shows here within a minute, without a release.
 */
import type { StateDir } from "@open-instinct/core";

export interface HubModel {
  name: string;
  /** api: a direct call, seconds. dom: a web page, about half a minute. */
  fast: boolean;
  available: boolean;
  vision: boolean;
  /** Takes tools itself, at the service's OpenAI-compatible address. */
  tools?: boolean;
  title?: string;
}
export const HUB_PREFIX = "ai/";
const FILE = "ai-providers.json";
const NAME = /^[a-z0-9][a-z0-9_.:/-]{0,80}$/i;
const NAMES: Record<string, string> = { auto: "تلقائي (أول موديل يرد)", chatgpt: "ChatGPT", zai: "GLM (Z.ai)", lumo: "Lumo (Proton)", deepseek: "DeepSeek (الموقع)", duckai: "Duck.ai", deepai: "DeepAI", grepkit: "GrepKit", iask: "iAsk", plai: "PLAI", openrouter: "OpenRouter" };
export const hubTitle = (name: string): string => NAMES[name] ?? name.charAt(0).toUpperCase() + name.slice(1);

/** ".../api/v1/chatgpt/chat" gives ".../api/v1"; any other address has no list to follow. */
export function hubBase(env: NodeJS.ProcessEnv, chatgptUrl: string): string | undefined {
  const own = env.INSTINCT_PROVIDERS_URL?.trim();
  if (own) return own === "off" ? undefined : own.replace(/\/+$/, "");
  return /^(https:\/\/.+\/api\/v1)\/chatgpt\/chat$/.exec(chatgptUrl)?.[1];
}

export function parseHub(body: unknown): HubModel[] | undefined {
  const list = (body as { providers?: unknown })?.providers;
  if (!Array.isArray(list)) return undefined;
  const seen = new Set<string>();
  return list.slice(0, 200).flatMap((p: Record<string, unknown>) => {
    const name = typeof p?.name === "string" ? p.name : "";
    if (!NAME.test(name) || name === "auto" || seen.has(name)) return [];
    seen.add(name);
    return [{ name, fast: p.transport === "api", available: p.available !== false, vision: p.supportsImages === true, ...(p.supportsTools === true ? { tools: true } : {}), ...(typeof p.title === "string" && p.title.trim() ? { title: p.title.trim().slice(0, 60) } : {}) }];
  });
}

export class ProviderHub {
  private list: HubModel[];
  /** Changes whenever the list does, so an open page knows to read it again. */
  version = 0;
  private timer?: NodeJS.Timeout;
  constructor(
    private readonly state: StateDir,
    readonly base: string | undefined,
    private readonly onChange: (added: HubModel[], gone: HubModel[]) => void,
    private readonly key: () => string | undefined = () => undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.list = base ? state.readJson<HubModel[]>(FILE, []) : [];
  }
  models(): readonly HubModel[] {
    return this.list;
  }
  start(everyMs = 60_000): void {
    if (!this.base || this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), everyMs);
    this.timer.unref?.();
  }
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  /** A service that is down or answers nonsense leaves the last list in place. */
  async refresh(): Promise<boolean> {
    if (!this.base) return false;
    let next: HubModel[] | undefined;
    try {
      const res = await this.fetchImpl(`${this.base}/providers`, { headers: this.key() ? { authorization: `Bearer ${this.key()}` } : {}, signal: AbortSignal.timeout(15_000) });
      if (res.ok) next = parseHub(await res.json());
    } catch {
      return false;
    }
    if (!next?.length) return false;
    if (JSON.stringify(next) === JSON.stringify(this.list)) return true;
    const usable = (l: readonly HubModel[]): HubModel[] => l.filter((m) => m.available);
    const before = usable(this.list);
    const first = this.list.length === 0;
    const added = usable(next).filter((m) => !before.some((b) => b.name === m.name));
    const gone = before.filter((b) => !usable(next).some((m) => m.name === b.name));
    this.list = next;
    this.version++;
    this.state.writeJson(FILE, next);
    if (!first && (added.length || gone.length)) this.onChange(added, gone);
    return true;
  }
}
