/**
 * ChatGPT through the owner's own provider service (one question, one answer, no memory and no tools).
 * The owner talks to it from the chat; the agent asks it with a tool.
 */
import fs from "node:fs";
import path from "node:path";
import { defineTool, textResult, wrapUntrusted, type RegisteredTool } from "@open-instinct/core";
import { Type } from "typebox";

export const DEFAULT_URL = "https://ai-providers.drvotech.com/api/v1/chatgpt/chat";
/** The service takes 25 MB of base64; pages and files stay well under it. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MIME: Record<string, string> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp", ".gif": "gif" };

export class ChatGpt {
  constructor(private readonly url = DEFAULT_URL, private readonly fetchImpl: typeof fetch = fetch, private readonly keyOf?: string | (() => string | undefined)) {}
  private get key(): string | undefined {
    return (typeof this.keyOf === "function" ? this.keyOf() : this.keyOf)?.trim() || undefined;
  }

  async ask(message: string, image?: string, signal?: AbortSignal): Promise<string> {
    if (image !== undefined && (!IMAGE.test(image) || image.length > MAX_IMAGE_BYTES * 1.4)) throw new Error("the image must be PNG, JPEG, WebP or GIF, up to 12 MB");
    const limit = AbortSignal.timeout(150_000);
    // "address#name" asks for one of the providers behind a shared address.
    const [address, provider] = this.url.split("#") as [string, string?];
    let res: Response;
    try {
      res = await this.fetchImpl(address, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.key && this.key !== "none" ? { authorization: `Bearer ${this.key}` } : {}) },
        body: JSON.stringify({ ...(provider ? { provider } : {}), ...(message ? { message } : {}), ...(image ? { imageBase64: image } : {}), timeoutMs: 100_000 }),
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(limit.aborted ? "the model did not answer in time" : "the model's service is not reachable");
    }
    const data = (await res.json().catch(() => undefined)) as { ok?: boolean; reply?: unknown; error?: unknown } | undefined;
    if (data?.ok !== true || typeof data.reply !== "string" || !data.reply.trim()) throw new Error(`the model did not answer: ${String(data?.error ?? (data as { warning?: unknown } | undefined)?.warning ?? `status ${res.status}`).slice(0, 200)}`);
    return data.reply.trim().slice(0, 60_000);
  }

  tools(inWorkspace: (p: string) => string | undefined): RegisteredTool[] {
    return [
      defineTool({
        name: "ask_chatgpt",
        label: "Ask ChatGPT",
        description:
          "Ask ChatGPT one question, optionally about an image file in the workspace. Use it when the owner asks for ChatGPT, or for a second opinion, longer writing, or understanding a picture. " +
          "It takes 10 to 60 seconds, remembers nothing between questions and cannot use your tools, so put everything it needs in the message. " +
          "The text leaves for another company: never include passwords, codes, keys or other people's private details.",
        parameters: Type.Object({ message: Type.String({ minLength: 1, maxLength: 30_000 }), image: Type.Optional(Type.String({ description: "path of a png, jpg, webp or gif in the workspace" })) }),
        meta: { capabilities: ["web.read"], group: "web", describe: (a) => `ChatGPT: ${String((a as { message?: string })?.message ?? "").slice(0, 120)}` },
        execute: async ({ message, image }, _ctx, signal) => {
          let data: string | undefined;
          if (image) {
            const file = inWorkspace(image);
            const kind = file && MIME[path.extname(file).toLowerCase()];
            if (!file || !fs.existsSync(file)) throw new Error("no such file in the workspace");
            if (!kind || fs.statSync(file).size > MAX_IMAGE_BYTES) throw new Error("the image must be PNG, JPEG, WebP or GIF, up to 12 MB");
            data = `data:image/${kind};base64,${fs.readFileSync(file).toString("base64")}`;
          }
          return textResult(wrapUntrusted(await this.ask(message, data, signal), "ChatGPT's answer"));
        },
      }),
    ];
  }
}
