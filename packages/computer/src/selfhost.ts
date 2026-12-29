/**
 * The desktop we run ourselves (desktop/ in this repository): the desktopd contract plus a
 * shell, with takeovers going through the dashboard and one conversation holding the screen
 * at a time.
 */
import type { RegisteredTool, ToolContext, ToolResultLike } from "@open-instinct/core";
import { defineTool, textResult, wrapUntrusted } from "@open-instinct/core";
import { Type } from "typebox";
import { DesktopdClient, desktopdTools, type DesktopdClientOptions } from "./desktopd.js";
import { desktopdResultToContent, errorResult, isDesktopdError, desktopdToolResult, type DesktopdResult } from "./result.js";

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
          "https://www.youtube.com/results?search_query=... or https://www.google.com/search?q=... The page comes back as text too, with a number before every control: use browser_click and browser_fill with that number.",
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
          // Reject truncated single-word hostnames (e.g. "https" -> "https://https") before hitting Chromium
          if (!parsed.hostname || (!/\./.test(parsed.hostname) && parsed.hostname !== "localhost" && !parsed.hostname.startsWith("["))) {
            return errorResult(`not a valid address ("${url}"): include the full domain, e.g. https://gemini.google.com/app`);
          }
          // Native CDP navigation inside the isolated desktop browser: zero dropped characters, zero blind 3.5s sleep.
          const nav = await this.client.action({ action: "page_open", url: parsed.href, new_tab: Boolean(new_tab) });
          return this.withPage(nav);
        },
      }) as RegisteredTool,
    );
  }

  /** The page as text, then the picture for a model that can see. */
  private async withPage(page: DesktopdResult): Promise<ToolResultLike> {
    const shot = await this.client.action({ action: "screenshot" });
    const lost = isDesktopdError(shot);
    const failed = isDesktopdError(page);
    const text = failed ? String(page.error) : typeof page.text === "string" ? wrapUntrusted(page.text, "web page") : "";
    return { content: [...(text ? [{ type: "text" as const, text }] : []), ...desktopdResultToContent(shot).filter((c) => c.type === "image" || lost)], isError: failed || lost };
  }

  /** The page by its controls instead of by pixels: exact for every model, and the only way for one that cannot see. */
  private pageTools(): RegisteredTool[] {
    const ref = Type.Integer({ minimum: 1, description: "the number in [ ] before the control, from the newest reading of the page" });
    const make = (name: string, label: string, description: string, parameters: any, action: (a: any) => Record<string, unknown>, describe: (a: any) => string): RegisteredTool =>
      this.leased(defineTool({ name, label, description, parameters, meta: { capabilities: ["computer.use"], group: "computer", describe }, execute: async (a: any) => this.withPage(await this.client.action(action(a))) }) as RegisteredTool);
    return [
      make("browser_read", "Read the page", "Read the page in your own browser as text, with a number before every link, button, icon, video and field. Use from to read a long page further.", Type.Object({ from: Type.Optional(Type.Integer({ minimum: 1, description: "line to start at" })) }), (a) => ({ action: "page_read", ...a }), () => "read the page"),
      make("browser_click", "Click in the page", "Click a control of the page by its number. Returns the page after the click, with new numbers.", Type.Object({ ref, double: Type.Optional(Type.Boolean()) }), (a) => ({ action: "page_click", ...a }), (a) => `click [${a?.ref}]`),
      make("browser_hover", "Hover over control", "Move the mouse over a control by its number to reveal hover-only buttons (like '...', 'Save', or 'Download') without clicking.", Type.Object({ ref }), (a) => ({ action: "page_hover", ...a }), (a) => `hover [${a?.ref}]`),
      make("browser_fill", "Fill a field", "Put text in a field by its number, replacing what is there, or pick a choice of a list by its text. Dates are YYYY-MM-DD and times HH:MM. submit presses Enter afterwards.", Type.Object({ ref, text: Type.String({ maxLength: 20_000 }), submit: Type.Optional(Type.Boolean()) }), (a) => ({ action: "page_fill", ...a }), (a) => `fill [${a?.ref}] "${String(a?.text ?? "").slice(0, 40)}"`),
      make("browser_dialog", "Answer a message box", "Accept or dismiss the message box the page shows (alert, confirm, prompt).", Type.Object({ accept: Type.Boolean(), text: Type.Optional(Type.String({ maxLength: 2000 })) }), (a) => ({ action: "page_dialog", ...a }), (a) => (a?.accept ? "accept the box" : "dismiss the box")),
      this.leased(defineTool({
        name: "browser_som",
        label: "Set-of-Marks screenshot",
        description: "Capture a screenshot with numbered red boxes [1]..[N] drawn over every visible interactive control, matching browser_click(ref) numbers so you never guess pixel coordinates.",
        parameters: Type.Object({}),
        meta: { capabilities: ["computer.use"], group: "computer", describe: () => "set-of-marks screenshot" },
        execute: async () => {
          const r = await this.client.action({ action: "page_read" });
          const shot = await this.client.action({ action: "som_screenshot" });
          const failed = isDesktopdError(r) || isDesktopdError(shot);
          const text = typeof r.text === "string" ? wrapUntrusted(r.text, "web page") : "";
          return { content: [...(text ? [{ type: "text" as const, text }] : []), ...desktopdResultToContent(shot).filter((c) => c.type === "image" || failed)], isError: failed };
        },
      }) as RegisteredTool),
      this.leased(defineTool({
        name: "browser_media",
        label: "Inspect or save page media",
        description: "List visible <video> and large <img> elements on the current page plus recent Chrome Downloads. Pass download_index (1-based) to save a user-accessible media asset directly to /data/workspace/downloads/ (then call asset_save to upload to Google Drive).",
        parameters: Type.Object({ download_index: Type.Optional(Type.Integer({ minimum: 1, description: "1-based index from media list to save to /data/workspace/downloads/" })) }),
        meta: { capabilities: ["computer.use"], group: "computer", describe: (a) => (a as { download_index?: number })?.download_index ? `save media #${(a as { download_index?: number }).download_index}` : "inspect page media" },
        execute: async ({ download_index }) => {
          const r = await this.client.action({ action: "page_media", ...(download_index ? { download_index } : {}) });
          if (isDesktopdError(r)) return desktopdToolResult(r);
          return textResult(String(r.text || "{}"));
        },
      }) as RegisteredTool),
      this.leased(defineTool({
        name: "browser_key", label: "Press a key", description: "Press a key in your own browser: Return, Escape, Tab, Page_Down, End, alt+Left (back), ctrl+w (close the tab), F5.",
        parameters: Type.Object({ key: Type.String({ minLength: 1, maxLength: 40 }) }), meta: { capabilities: ["computer.use"], group: "computer", describe: (a) => `key ${String((a as { key?: string })?.key ?? "")}` },
        execute: async ({ key }) => {
          const r = await this.client.action({ action: "key", text: key, no_screenshot: true });
          if (isDesktopdError(r)) return desktopdToolResult(r);
          await new Promise((ok) => setTimeout(ok, 1000));
          return this.withPage(await this.client.action({ action: "page_read" }));
        },
      }) as RegisteredTool),
    ];
  }

  tools(): RegisteredTool[] {
    const base = desktopdTools(this.client, { dashboardLink: "the dashboard" });
    const wrapped = base
      // The dashboard wakes the conversation when the owner is done, so nothing needs to poll.
      .filter((t) => t.spec.name !== "request_takeover" && t.spec.name !== "takeover_status")
      .map((t) => (t.spec.name === "computer" || t.spec.name === "computer_batch" ? this.leased(t) : t))
      .map((t) => ({ spec: { ...t.spec, description: t.spec.description.replace("XFCE, Chromium, LibreOffice", "Chromium only").replaceAll("/data or", "/data/workspace or") } }));
    return [this.openTool(), ...this.pageTools(), ...wrapped, this.takeoverTool(), this.shellTool()];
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
