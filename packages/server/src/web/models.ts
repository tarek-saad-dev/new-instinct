/** The models the owner can pick in the dashboard, with what they cost, and a trial before switching. */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { Type } from "typebox";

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

/** One tiny request with a tool, as the agent makes them. Returns what is wrong, or undefined when it works. */
export async function tryModel(streamFn: StreamFn, model: Model<any>, apiKey: string | undefined): Promise<string | undefined> {
  const signal = AbortSignal.timeout(45_000);
  const hide = (t: string): string => (apiKey ? t.split(apiKey).join("…") : t).replace(/\b(sk|key|AIza|xai|gsk)[-_A-Za-z0-9*]{8,}/g, "…").slice(0, 240);
  try {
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
    if (signal.aborted) return "no answer in 45 seconds";
    return m.stopReason === "error" || m.stopReason === "aborted" ? hide(m.errorMessage || "the provider refused") : undefined;
  } catch (err) {
    return signal.aborted ? "no answer in 45 seconds" : hide((err as Error).message);
  }
}
