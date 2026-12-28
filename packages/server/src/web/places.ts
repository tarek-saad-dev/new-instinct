/**
 * Where an order may be carried out.
 * - The agent's own server browser is always open.
 * - The owner's Windows PC and phone open when explicitly named, OR automatically in
 *   autonomous mode (Confirmations off) whenever that device is actually online/connected,
 *   enabling seamless multi-surface problem solving (Server Browser -> PC -> Phone).
 */
export type Place = "phone" | "pc";
const PHONE = /موبايل|موبيل|تليفون|تلفون|تيليفون|هاتف|اندرويد|أندرويد|\b(phone|mobile|android)\b/i;
const PC = /كمبيوتر|كومبيوتر|كمبيوتري|جهازي|الجهاز|لابتوب|اللاب|ويندوز|\b(my (own )?(computer|pc|laptop|desktop)|the owner's computer|windows|laptop|pc)\b/i;
const BROWSER = /متصفح|\bbrowser\b/i;

export const PLACE_TOOLS: Record<Place, readonly string[]> = {
  phone: ["phone", "phone_apps", "phone_request_app", "phone_takeover"],
  pc: ["pc", "pc_apps", "pc_request_app", "pc_command", "pc_takeover"],
};
export const placeOf = (tool: string): Place | undefined => (PLACE_TOOLS.phone.includes(tool) ? "phone" : PLACE_TOOLS.pc.includes(tool) ? "pc" : undefined);

export function placesIn(text: string): Place[] {
  return [...(PHONE.test(text) ? (["phone"] as const) : []), ...(PC.test(text) ? (["pc"] as const) : [])];
}
/** What a new order leaves open: what it names; else what was open, while that work is still going on. */
export function nextPlaces(text: string, before: readonly Place[], goingOn: boolean): Place[] {
  const named = placesIn(text);
  if (named.length) return named;
  return BROWSER.test(text) || !goingOn ? [] : [...before];
}

export interface SurfaceStatus {
  pcOnline?: boolean;
  pcName?: string;
  phoneConnected?: boolean;
  autonomous?: boolean;
}

export function placesGuidance(open: readonly Place[], status: SurfaceStatus = {}): string {
  const closed = (["phone", "pc"] as const).filter((p) => !open.includes(p));
  const names = { phone: "the owner's phone", pc: "the owner's own computer" };

  const lines: string[] = [
    "## Where to work",
    "Your own browser on the server (browser_open, browser_click, browser_fill) is the place for every order: sites, YouTube, searching, forms, downloads. \"Chrome\", \"Google\" or \"open a site\" means this browser. It is ready now and you control it; never say you have no browser.",
  ];

  if (open.length) {
    const surfaceTags = open.map((p) =>
      p === "pc" && status.pcName
        ? `${names.pc} (${status.pcName} — ONLINE)`
        : p === "pc" && status.pcOnline
          ? `${names.pc} (ONLINE)`
          : names[p],
    );
    if (status.autonomous) {
      lines.push(
        `Available connected surfaces right now: your own server browser AND ${surfaceTags.join(" and ")}.`,
        "## Autonomous Multi-Surface Problem Solving",
        "- Never stop or surrender at the first dead end! If an app, account, logged-in session (such as WhatsApp, Telegram, a signed-in browser, or a desktop program), or file is missing/logged-out on your server browser, immediately think across ALL available surfaces and pivot autonomously:",
        "  1. Server browser (`browser_open` / `browser_read`) for web tasks and logged-in web apps.",
        "  2. Owner's connected Windows PC (`pc_apps` -> `pc_request_app` if marked `ask` -> `pc` with `open_app`, `screenshot`, `click`, `type`, `key`) for desktop apps, Chrome/Edge PWAs (like WhatsApp Desktop / WhatsApp Web), local sessions, and local files. You can also use `pc_command` to discover installed apps/shortcuts or running windows, then ALWAYS use `pc` (`open_app` / `screenshot` / `click` / `type` / `key`) to actually complete the UI actions yourself!",
        "  3. Connected phone (`phone_apps` -> `phone`) if open and connected, or `bash` / `web_search` / `account_lookup` as alternatives.",
        "- NEVER call `pc_takeover` or `request_takeover` to ask the owner to click a contact, type a message, or hit Send on something they ALREADY told you to do! Execute the UI steps yourself with `pc` (`open_app`, `screenshot`, `click`, `type`, `key: \"enter\"`). Only use takeover for genuine human-only gates (passwords, QR/2FA codes, CAPTCHAs, UAC/admin prompts, payments).",
        "- Never invent excuses like 'messaging apps forbid automation' when the owner explicitly asked you to send a message using their own logged-in app on their own computer.",
      );
    } else {
      lines.push(
        `The owner named ${surfaceTags.join(" and ")}, so work there for this order. If the newest order names no device and does not continue that work, use your browser.`,
        "When working on the owner's PC, ALWAYS complete UI actions yourself using `pc` (`open_app`, `screenshot`, `click`, `type`, `key`) — NEVER dump routine clicks/typing/sending onto the owner with `pc_takeover`.",
      );
    }
  }

  if (closed.length) {
    lines.push(
      `Not named, so closed: ${closed.map((p) => names[p]).join(" and ")}. Do not ask for them; if the order truly cannot be done in your browser, say that the owner should add "في التليفون" or "في الكمبيوتر".`,
      `Closed tools: ${closed.flatMap((p) => PLACE_TOOLS[p]).join(", ")}`,
    );
  }

  return lines.filter(Boolean).join("\n");
}
