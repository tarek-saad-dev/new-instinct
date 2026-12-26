/**
 * The desktop we run ourselves (desktop/ in this repository): the desktopd contract plus a
 * shell, with takeovers going through the dashboard and one conversation holding the screen
 * at a time.
 */
import type { RegisteredTool, ToolContext, ToolResultLike } from "@open-instinct/core";
import { defineTool, textResult } from "@open-instinct/core";
import { Type } from "typebox";
import { DesktopdClient, desktopdTools, type DesktopdClientOptions } from "./desktopd.js";
import { errorResult, isDesktopdError, desktopdToolResult } from "./result.js";

/** An idle conversation gives the screen up after this long. */
export const LEASE_MS = 90_000;

export type Handoff = (reason: string, ctx: ToolContext, signal?: AbortSignal) => Promise<ToolResultLike>;
/** How a tool tells the model that the call itself waits. */
export const HANDOFF_NOTE =
  "This call waits for them and returns the screen as they left it; then continue from THAT screen, never from the beginning. " +
  "The dashboard shows them your reason, so do not announce it first. Ask for everything they must do in one go, so they are called once.";

export class DesktopLease {
  private holder: { key: string; until: number } | undefined;
  constructor(private readonly now: () => number = Date.now) {}

  acquire(key: string): boolean {
    const t = this.now();
    if (this.holder && this.holder.key !== key && this.holder.until > t) return false;
    this.holder = { key, until: t + LEASE_MS };
    return true;
  }
  release(key: string): void {
    if (this.holder?.key === key) this.holder = undefined;
  }
  current(): string | undefined {
    return this.holder && this.holder.until > this.now() ? this.holder.key : undefined;
  }
}

export interface SelfHostedDesktopOptions extends DesktopdClientOptions {
  onTakeover?: (reason: string, conversationKey: string) => void;
}

export class SelfHostedDesktop {
  readonly client: DesktopdClient;
  readonly lease = new DesktopLease();
  /** Called before a conversation uses the browser, so a newer order from the owner can take it back. */
  beforeUse?: (key: string) => Promise<void>;
  /** Waits for the owner's step and answers with the screen after it. Unset: the turn ends instead. */
  handoff?: Handoff;
  constructor(private readonly opts: SelfHostedDesktopOptions) {
    this.client = new DesktopdClient(opts);
  }

  /** One step instead of three: most work begins at an address. */
  private openTool(): RegisteredTool {
    return this.leased(
      defineTool({
        name: "browser_open",
        label: "Open in the browser",
        description:
          "Open an address in your own browser and get the screenshot of the page. The quickest way to start: use the site's address, or a results address such as " +
          "https://www.youtube.com/results?search_query=... or https://www.google.com/search?q=... Then click and type with computer.",
        parameters: Type.Object({ url: Type.String({ minLength: 4, maxLength: 2000 }), new_tab: Type.Optional(Type.Boolean()) }),
        meta: { capabilities: ["computer.use"], group: "computer", describe: (a) => `open ${String((a as { url?: string })?.url ?? "").slice(0, 120)}` },
        execute: async ({ url, new_tab }) => {
          const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
          let parsed: URL;
          try {
            parsed = new URL(target);
          } catch {
            return errorResult("not a valid address");
          }
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return errorResult("only http and https addresses can be opened");
          for (const step of [...(new_tab ? [{ action: "key", text: "ctrl+t" }] : []), { action: "key", text: "Escape" }, { action: "key", text: "ctrl+l" }, { action: "type", text: parsed.href }, { action: "key", text: "Return" }]) {
            const r = await this.client.action({ ...step, no_screenshot: true } as Parameters<DesktopdClient["action"]>[0]);
            if (r.is_error) return desktopdToolResult(r);
          }
          await new Promise((r) => setTimeout(r, 3500));
          return desktopdToolResult(await this.client.action({ action: "screenshot" }));
        },
      }) as RegisteredTool,
    );
  }

  tools(): RegisteredTool[] {
    const base = desktopdTools(this.client, { dashboardLink: "the dashboard" });
    const wrapped = base
      // The dashboard wakes the conversation when the owner is done, so nothing needs to poll.
      .filter((t) => t.spec.name !== "request_takeover" && t.spec.name !== "takeover_status")
      .map((t) => (t.spec.name === "computer" || t.spec.name === "computer_batch" ? this.leased(t) : t))
      .map((t) => ({ spec: { ...t.spec, description: t.spec.description.replace("XFCE, Chromium, LibreOffice", "Chromium only").replaceAll("/data or", "/data/workspace or") } }));
    return [this.openTool(), ...wrapped, this.takeoverTool(), this.shellTool()];
  }

  private leased(tool: RegisteredTool): RegisteredTool {
    const execute = tool.spec.execute;
    return {
      spec: {
        ...tool.spec,
        execute: async (args: any, ctx: ToolContext, signal?: AbortSignal): Promise<ToolResultLike> => {
          await this.beforeUse?.(ctx.conversationKey);
          if (!this.lease.acquire(ctx.conversationKey)) {
            return errorResult("The browser is in use by another task right now. Do not retry in a loop: use task_create to queue this work, or tell the owner it is waiting.");
          }
          return execute(args, ctx, signal);
        },
      },
    };
  }

  private takeoverTool(): RegisteredTool {
    return defineTool({
      name: "request_takeover",
      label: "Request takeover",
      description:
        "Hand the browser to the owner for a password, a verification code, a CAPTCHA, a card or anything you must not do yourself. " +
        HANDOFF_NOTE,
      parameters: Type.Object({ reason: Type.String({ description: "What the owner must do, one short sentence in the owner's language." }) }),
      meta: { capabilities: ["computer.use"], group: "computer", describe: (a) => `takeover: ${(a as { reason?: string })?.reason ?? ""}` },
      execute: async ({ reason }, ctx, signal) => {
        await this.beforeUse?.(ctx.conversationKey);
        if (!this.lease.acquire(ctx.conversationKey)) return errorResult("Another task is using the browser. Queue this work with task_create.");
        const r = await this.client.takeover(reason);
        if (isDesktopdError(r)) return errorResult(String(r.error));
        this.opts.onTakeover?.(reason, ctx.conversationKey);
        if (this.handoff) return this.handoff(reason, ctx, signal);
        return textResult("The owner has the browser now. Tell them what to do in one sentence and end your turn.");
      },
    });
  }

  private shellTool(): RegisteredTool {
    return defineTool({
      name: "bash",
      label: "Shell",
      description:
        "Run a bash command on your own computer (Debian, not root). The working directory is the shared workspace that read, write and ls also use. " +
        "It has python3, node, git, curl, jq and ffmpeg. Internet access is limited to web ports. Returns the exit code and combined output.",
      parameters: Type.Object({
        command: Type.String(),
        timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 600, description: "seconds, default 120" })),
      }),
      meta: { capabilities: ["files.read", "files.write"], group: "files", describe: (a) => `bash ${String((a as { command?: string })?.command ?? "").slice(0, 120)}` },
      execute: async ({ command, timeout }) => {
        const r = await this.client.exec(command, timeout ?? 120);
        if (isDesktopdError(r)) return errorResult(String(r.error));
        const text = `exit code ${String(r.exit_code)}${r.timed_out ? " (timed out)" : ""}\n${String(r.output ?? "")}`;
        return r.exit_code === 0 ? textResult(text) : errorResult(text);
      },
    });
  }
}
