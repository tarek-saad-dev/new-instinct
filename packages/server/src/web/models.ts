/** The models the owner can pick in the dashboard, with what they cost, and a trial before switching. */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { resolveModel } from "@open-instinct/core";
import { Type } from "typebox";
import { ChatGpt, DEFAULT_URL } from "./chatgpt.js";
import { HUB_PREFIX, hubBase, hubTitle, type HubModel } from "./provider-hub.js";
import { TEXT_API, withTextModels } from "./text-agent.js";

/** Providers offered, the variable their key is saved under, and where the owner gets one. */
export const PROVIDERS = [
  { id: "deepseek", name: "DeepSeek", key: "DEEPSEEK_API_KEY", site: "platform.deepseek.com", top: ["deepseek-flash", "deepseek-v4-pro"] },
  { id: "openai", name: "OpenAI (GPT)", key: "OPENAI_API_KEY", site: "platform.openai.com", top: ["gpt-6-luna", "gpt-6.1-sol", "gpt-5.4-mini"] },
  { id: "google", name: "Google (Gemini)", key: "GEMINI_API_KEY", site: "aistudio.google.com", top: ["gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-3.1-pro-preview"] },
  { id: "anthropic", name: "Anthropic (Claude)", key: "ANTHROPIC_API_KEY", site: "platform.claude.com", top: ["claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5"] },
  { id: "xai", name: "xAI (Grok)", key: "XAI_API_KEY", site: "console.x.ai", top: ["grok-4.7"] },
  { id: "moonshotai", name: "Moonshot (Kimi)", key: "MOONSHOT_API_KEY", site: "platform.moonshot.ai", top: ["kimi-k2.6", "kimi-k3"] },
  { id: "zai", name: "Z.ai (GLM)", key: "ZAI_API_KEY", site: "z.ai", top: ["glm-5.3-flash", "glm-5.3"] },
  { id: "minimax", name: "MiniMax", key: "MINIMAX_API_KEY", site: "platform.minimax.io", top: ["MiniMax-M3"] },
  { id: "openrouter", name: "OpenRouter (مفتاح واحد لكل الشركات)", key: "OPENROUTER_API_KEY", site: "openrouter.ai", top: ["deepseek/deepseek-v4.1-flash", "google/gemini-3.8-flash", "moonshotai/kimi-k2.6", "google/gemma-4-31b-it:free"] },
] as const;
export const MODEL_KEYS: readonly string[] = PROVIDERS.map((p) => p.key);

/** Made for something other than running an agent turn by turn. */
const OTHER_USE = /realtime|-live|image|audio|tts|embed|deep-research|:batch$|computer-use|guard|moderation/i;

export interface ModelChoice {
  spec: string;
  name: string;
  /** Dollars per million tokens. */
  in: number;
  out: number;
  vision: boolean;
  top: boolean;
}

export function modelChoices(provider: (typeof PROVIDERS)[number]): ModelChoice[] {
  const top = provider.top as readonly string[];
  const rank = (id: string): number => (top.includes(id) ? top.indexOf(id) : top.length);
  return (getBuiltinModels as (p: string) => Model<any>[])(provider.id)
    .filter((m) => !OTHER_USE.test(m.id) && !m.id.startsWith("~") && m.contextWindow >= 100_000)
    .sort((a, b) => rank(a.id) - rank(b.id) || a.cost.output - b.cost.output || a.id.localeCompare(b.id))
    .map((m) => ({ spec: `${m.provider}/${m.id}`, name: m.name, in: m.cost.input, out: m.cost.output, vision: m.input.includes("image"), top: top.includes(m.id) }));
}

/** A model at an address of the owner's choice. text: a service like their ChatGPT one, a message in and a reply out. */
export interface CustomModel {
  id: string;
  name: string;
  kind: "openai" | "text";
  url: string;
  modelId: string;
  key?: string;
  in: number;
  out: number;
  vision: boolean;
}
export const CHATGPT_SPEC = "chatgpt/web";
const customProvider = (id: string): string => `custom-${id}`;
export const specOf = (c: CustomModel): string => `${customProvider(c.id)}/${c.modelId}`;

/** Every spec the owner can name: the catalog, what they added, and their ChatGPT service. */
export function resolveAnyModel(spec: string, custom: readonly CustomModel[], env: NodeJS.ProcessEnv, hub: readonly HubModel[] = []): Model<any> {
  const made = (c: { name: string; modelId: string; url: string; provider: string; kind: CustomModel["kind"]; in: number; out: number; vision: boolean }): Model<any> => ({
    id: c.modelId, name: c.name, api: c.kind === "text" ? TEXT_API : "openai-completions", provider: c.provider, baseUrl: c.url, reasoning: false,
    input: c.vision ? ["text", "image"] : ["text"], cost: { input: c.in, output: c.out, cacheRead: c.in, cacheWrite: c.in }, contextWindow: 128_000, maxTokens: 8192,
  }) as Model<any>;
  if (spec === CHATGPT_SPEC) return made({ name: "ChatGPT", modelId: "web", url: env.INSTINCT_CHATGPT_URL?.trim() || DEFAULT_URL, provider: "chatgpt", kind: "text", in: 0, out: 0, vision: true });
  if (spec.startsWith(HUB_PREFIX)) {
    const base = hubBase(env, env.INSTINCT_CHATGPT_URL?.trim() || DEFAULT_URL);
    if (!base) throw new Error("the provider service is not set");
    const name = spec.slice(HUB_PREFIX.length);
    // One that left the list still resolves: its calls say what is wrong, and a restart does not fail over it.
    const known = hub.find((m) => m.name === name);
    // One that takes tools itself is called the way every OpenAI-compatible API is.
    return made({ name: known?.title ?? hubTitle(name), modelId: name, url: known?.tools ? base : `${base}/chat#${name}`, provider: "ai", kind: known?.tools ? "openai" : "text", in: 0, out: 0, vision: name === "auto" || known?.vision === true });
  }
  const own = custom.find((c) => specOf(c) === spec);
  if (own) return made({ ...own, provider: customProvider(own.id) });
  if (spec.startsWith("custom-")) throw new Error("this model was removed");
  return resolveModel(spec, env);
}
/** The key of a model the owner added; "none" for one without, since the libraries insist on a value. */
export const HUB_KEY = "AI_PROVIDERS_KEY";
export function customKey(provider: string, custom: readonly CustomModel[], env: NodeJS.ProcessEnv = {}): string | undefined {
  // The owner's provider service: one key for everything behind it, once it asks for one.
  if (provider === "ai" || provider === "chatgpt") return env[HUB_KEY]?.trim() || "none";
  const own = custom.find((c) => customProvider(c.id) === provider);
  return own ? own.key || (own.kind === "openai" ? "none" : undefined) : undefined;
}
export function checkCustom(b: Record<string, unknown>, id: string): CustomModel {
  const str = (v: unknown, n: number): string => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const num = (v: unknown): number => (Number(v) >= 0 && Number(v) < 10_000 ? Number(v) : 0);
  const kind = b.kind === "text" ? "text" : "openai";
  let url: URL;
  try {
    url = new URL(str(b.url, 500));
  } catch {
    throw new Error("the address is not valid");
  }
  if (url.protocol !== "https:" || url.username) throw new Error("the address must start with https://");
  const name = str(b.name, 60);
  const modelId = kind === "text" ? "chat" : str(b.modelId, 120);
  if (!name || !modelId || /\s/.test(modelId)) throw new Error("name and model id are required");
  const key = str(b.key, 500);
  return { id, name, kind, url: url.href.replace(/\/(chat\/completions)?$/, kind === "openai" ? "" : "$&"), modelId, ...(key ? { key } : {}), in: num(b.in), out: num(b.out), vision: b.vision === true };
}

/** One question to a model, outside any conversation. */
export async function askModel(streamFn: StreamFn, model: Model<any>, apiKey: string | undefined, system: string, input: { text: string; image?: string }, signal?: AbortSignal): Promise<string> {
  const limit = AbortSignal.timeout(180_000);
  const both = signal ? AbortSignal.any([signal, limit]) : limit;
  const image = model.input.includes("image") ? input.image : undefined;
  if (model.api === TEXT_API) return new ChatGpt(model.baseUrl, fetch, apiKey).ask(`${system}\n\n${input.text}`, image, both);
  const picture = image && /^data:([^;]+);base64,(.+)$/s.exec(image);
  const timestamp = Date.now();
  const context = { messages: [{ role: "system", content: system, timestamp }, { role: "user", content: [{ type: "text", text: input.text }, ...(picture ? [{ type: "image", mimeType: picture[1], data: picture[2] }] : [])], timestamp }] } as unknown as Parameters<StreamFn>[1];
  const m = await (await streamFn(model, context, { ...(apiKey ? { apiKey } : {}), ...(model.reasoning ? { reasoning: "medium" as const } : {}), maxTokens: 8000, signal: both })).result();
  if (m.stopReason === "error" || m.stopReason === "aborted") throw new Error(m.errorMessage || "no answer");
  return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

/** One tiny request with a tool, as the agent makes them. Returns what is wrong, or undefined when it works. */
export async function tryModel(streamFn: StreamFn, model: Model<any>, apiKey: string | undefined): Promise<string | undefined> {
  // A text service opens a web page for every step.
  const seconds = model.api === TEXT_API ? 150 : 45;
  const signal = AbortSignal.timeout(seconds * 1000);
  const hide = (t: string): string => (apiKey ? t.split(apiKey).join("…") : t).replace(/\b(sk|key|AIza|xai|gsk)[-_A-Za-z0-9*]{8,}/g, "…").slice(0, 240);
  try {
    if (model.api === TEXT_API) {
      // As long as a real step, and it must come back as one: a service that chats well may still not be able to act.
      const filler = Array.from({ length: 330 }, (_, i) => `- Rule ${i}: note ${i * 7} is kept for later reading, it changes nothing in this step at all.`).join("\n");
      const messages = [
        { role: "system", content: filler, toolsAdded: [{ name: "browser_open", description: "Open an address in the browser.", parameters: Type.Object({ url: Type.String() }) }], timestamp: 1 },
        { role: "user", content: "Open example.com", timestamp: 1 },
      ];
      // The same road as real work, with its second chances.
      const act = withTextModels(streamFn, fetch, [3000]);
      const m = await (await act(model, { messages } as never, { ...(apiKey ? { apiKey } : {}), signal } as never)).result();
      if (m.stopReason === "error" || m.stopReason === "aborted") return hide(m.errorMessage || "no answer");
      return m.content.some((c) => c.type === "toolCall" && c.name === "browser_open") ? undefined : `cannot_act: ${hide(m.content.map((c) => (c.type === "text" ? c.text : "")).join(" "))}`;
    }
    const timestamp = Date.now();
    const context = {
      messages: [
        { role: "system", content: "Answer with one word.", toolsAdded: [{ name: "noop", description: "Does nothing. Do not call it.", parameters: Type.Object({}) }], timestamp },
        { role: "user", content: "Say ok", timestamp },
      ],
    } as unknown as Parameters<StreamFn>[1];
    const stream = await streamFn(
      model,
      context,
      { ...(apiKey ? { apiKey } : {}), maxTokens: 256, signal },
    );
    const m = await stream.result();
    if (signal.aborted) return `no answer in ${seconds} seconds`;
    return m.stopReason === "error" || m.stopReason === "aborted" ? hide(m.errorMessage || "the provider refused") : undefined;
  } catch (err) {
    return signal.aborted ? `no answer in ${seconds} seconds` : hide((err as Error).message);
  }
}
