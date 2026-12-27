/**
 * Where an order may be carried out. The agent's own browser is always open to it; the owner's phone and
 * computer only when the owner named them.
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

export function placesGuidance(open: readonly Place[]): string {
  const closed = (["phone", "pc"] as const).filter((p) => !open.includes(p));
  const names = { phone: "the owner's phone", pc: "the owner's own computer" };
  return [
    "## Where to work",
    "Your own browser on the server (browser_open, browser_click, browser_fill) is the place for every order: sites, YouTube, searching, forms, downloads. \"Chrome\", \"Google\" or \"open a site\" means this browser. It is ready now and you control it; never say you have no browser.",
    open.length ? `The owner named ${open.map((p) => names[p]).join(" and ")}, so work there for this order. If the newest order names no device and does not continue that work, use your browser.` : "",
    closed.length ? `Not named, so closed: ${closed.map((p) => names[p]).join(" and ")}. Do not ask for them; if the order truly cannot be done in your browser, say that the owner should add "في التليفون" or "في الكمبيوتر".` : "",
    closed.length ? `Closed tools: ${closed.flatMap((p) => PLACE_TOOLS[p]).join(", ")}` : "",
  ].filter(Boolean).join("\n");
}
