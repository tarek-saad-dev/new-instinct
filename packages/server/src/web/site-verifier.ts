/**
 * Programmatic Deployment Outcome Verification (Phase 2B.5).
 *
 * Verifies any published website URL beyond System Prompt instructions:
 * - HTTP status (200-299)
 * - Content-Type header (must be text/html; rejects text/plain)
 * - Rejects paste-only hosts (envs.sh, pastebin, dpaste, etc.) and raw HTML source dumps
 * - Checks rendered HTML structure, title, visible text, and expected content
 * - Verifies linked assets (stylesheets, scripts, images) return HTTP < 400
 * - Checks for critical JavaScript / build crash error pages
 */
import { defineTool, textResult, type RegisteredTool } from "@open-instinct/core";
import { Type } from "typebox";

export interface AssetCheckResult {
  url: string;
  kind: "stylesheet" | "script" | "image";
  status: number;
  ok: boolean;
  error?: string;
}

export interface SiteVerificationReport {
  ok: boolean;
  url: string;
  finalUrl: string;
  httpStatus: number;
  contentType: string;
  isHtmlContentType: boolean;
  isPasteOnlyHost: boolean;
  showsRawHtmlSource: boolean;
  renderedCheck: {
    hasHtmlStructure: boolean;
    title: string | null;
    visibleTextChars: number;
    expectedMatched: boolean;
    missingExpected: string[];
  };
  assets: {
    checked: number;
    ok: number;
    failed: AssetCheckResult[];
  };
  criticalJsErrors: string[];
  failureReasons: string[];
}

const PASTE_ONLY_HOST_RE =
  /(^|\.)(envs\.sh|pastebin\.com|dpaste\.org|dpaste\.com|ix\.io|sprunge\.us|hastebin\.com|0x0\.st|paste\.rs|ghostbin\.com|rentry\.co|termbin\.com)$/i;

const CRITICAL_ERROR_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "nextjs_application_error", re: /Application error:\s*a client-side exception has occurred/i },
  { label: "vite_error_overlay", re: /vite-error-overlay|\[plugin:vite:/i },
  { label: "server_gateway_error", re: /<title>\s*(502 Bad Gateway|503 Service Unavailable|504 Gateway Time-out|500 Internal Server Error)/i },
  { label: "uncaught_js_syntax_error", re: /Uncaught\s+(SyntaxError|ReferenceError|TypeError):/i },
  { label: "cloudflare_error_page", re: /cf-error-details|Error\s+52\d\b/i },
];

function stripTagsToVisibleText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractAssets(html: string, baseUrl: string): Array<{ url: string; kind: AssetCheckResult["kind"] }> {
  const found: Array<{ url: string; kind: AssetCheckResult["kind"] }> = [];
  const seen = new Set<string>();

  const push = (raw: string, kind: AssetCheckResult["kind"]) => {
    const trimmed = raw.trim();
    if (!trimmed || /^(data:|javascript:|mailto:|tel:|#)/i.test(trimmed)) return;
    try {
      const resolved = new URL(trimmed, baseUrl).href;
      if (!/^https?:/i.test(resolved) || seen.has(resolved)) return;
      seen.add(resolved);
      found.push({ url: resolved, kind });
    } catch {
      /* ignore malformed asset URL */
    }
  };

  for (const m of html.matchAll(/<link\b[^>]*rel=["'][^"']*stylesheet[^"']*["'][^>]*href=["']([^"']+)["']/gi)) {
    if (m[1]) push(m[1], "stylesheet");
  }
  for (const m of html.matchAll(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["'][^"']*stylesheet[^"']*["']/gi)) {
    if (m[1]) push(m[1], "stylesheet");
  }
  for (const m of html.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)) {
    if (m[1]) push(m[1], "script");
  }
  for (const m of html.matchAll(/<img\b[^>]*src=["']([^"']+)["']/gi)) {
    if (m[1]) push(m[1], "image");
  }

  return found.slice(0, 8);
}

/**
 * Programmatically verifies a deployed website URL for HTTP status, Content-Type,
 * non-raw HTML rendering, expected content, linked assets, and critical JS errors.
 */
export async function verifyDeployedSite(input: {
  url: string;
  expectedContent?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  checkAssets?: boolean;
}): Promise<SiteVerificationReport> {
  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = Math.max(2000, Math.min(30_000, input.timeoutMs ?? 12_000));
  const failureReasons: string[] = [];
  const expected = (input.expectedContent ?? []).map((s) => s.trim()).filter(Boolean);

  let parsed: URL;
  try {
    parsed = new URL(input.url.trim());
  } catch {
    return {
      ok: false,
      url: input.url,
      finalUrl: input.url,
      httpStatus: 0,
      contentType: "",
      isHtmlContentType: false,
      isPasteOnlyHost: false,
      showsRawHtmlSource: false,
      renderedCheck: { hasHtmlStructure: false, title: null, visibleTextChars: 0, expectedMatched: false, missingExpected: expected },
      assets: { checked: 0, ok: 0, failed: [] },
      criticalJsErrors: [],
      failureReasons: ["invalid_url"],
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      url: input.url,
      finalUrl: parsed.href,
      httpStatus: 0,
      contentType: "",
      isHtmlContentType: false,
      isPasteOnlyHost: false,
      showsRawHtmlSource: false,
      renderedCheck: { hasHtmlStructure: false, title: null, visibleTextChars: 0, expectedMatched: false, missingExpected: expected },
      assets: { checked: 0, ok: 0, failed: [] },
      criticalJsErrors: [],
      failureReasons: ["unsupported_protocol"],
    };
  }

  let res: Response;
  let body = "";
  try {
    res = await fetchFn(parsed.href, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    });
    body = await res.text();
  } catch (err) {
    return {
      ok: false,
      url: input.url,
      finalUrl: parsed.href,
      httpStatus: 0,
      contentType: "",
      isHtmlContentType: false,
      isPasteOnlyHost: PASTE_ONLY_HOST_RE.test(parsed.hostname),
      showsRawHtmlSource: false,
      renderedCheck: { hasHtmlStructure: false, title: null, visibleTextChars: 0, expectedMatched: false, missingExpected: expected },
      assets: { checked: 0, ok: 0, failed: [] },
      criticalJsErrors: [],
      failureReasons: [`fetch_failed:${(err as Error).message.slice(0, 120)}`],
    };
  }

  const finalUrl = res.url || parsed.href;
  let finalHost = parsed.hostname;
  try {
    finalHost = new URL(finalUrl).hostname;
  } catch {
    /* keep parsed.hostname */
  }

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const isHtmlContentType = /text\/html|application\/xhtml\+xml/i.test(contentType);
  const isPasteOnlyHost = PASTE_ONLY_HOST_RE.test(finalHost) || /\.txt(\?|#|$)/i.test(finalUrl);

  if (res.status < 200 || res.status >= 300) {
    failureReasons.push(`http_status_${res.status}`);
  }
  if (!isHtmlContentType) {
    failureReasons.push(`invalid_content_type:${contentType || "missing"}`);
  }
  if (isPasteOnlyHost) {
    failureReasons.push(`paste_or_text_host:${finalHost}`);
  }

  const hasHtmlStructure = /<!doctype\s+html|<html\b|<body\b|<head\b/i.test(body);
  const escapedSourceInPre = /<pre\b[^>]*>[\s\S]*?&lt;(!doctype\s+html|html\b)/i.test(body);
  const showsRawHtmlSource = (!isHtmlContentType && hasHtmlStructure) || escapedSourceInPre;
  if (showsRawHtmlSource) {
    failureReasons.push("raw_html_source_displayed_as_text");
  }
  if (!hasHtmlStructure) {
    failureReasons.push("missing_html_structure");
  }

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body);
  const title = titleMatch?.[1] ? titleMatch[1].replace(/\s+/g, " ").trim().slice(0, 160) : null;
  const visibleText = stripTagsToVisibleText(body);
  if (visibleText.length < 15) {
    failureReasons.push("empty_rendered_content");
  }

  const missingExpected = expected.filter(
    (needle) => !visibleText.toLowerCase().includes(needle.toLowerCase()) && !body.toLowerCase().includes(needle.toLowerCase()),
  );
  if (missingExpected.length > 0) {
    failureReasons.push(`missing_expected_content:${missingExpected.join(",")}`);
  }

  const criticalJsErrors: string[] = [];
  for (const pat of CRITICAL_ERROR_PATTERNS) {
    if (pat.re.test(body)) {
      criticalJsErrors.push(pat.label);
      failureReasons.push(`critical_js_error:${pat.label}`);
    }
  }

  // Verify linked assets (CSS / JS / images)
  const assetList = input.checkAssets === false || !isHtmlContentType ? [] : extractAssets(body, finalUrl);
  const failedAssets: AssetCheckResult[] = [];
  let okAssets = 0;
  for (const asset of assetList) {
    try {
      let aRes = await fetchFn(asset.url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(5000) });
      if (aRes.status === 405 || aRes.status === 501) {
        aRes = await fetchFn(asset.url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(5000) });
      }
      if (aRes.status >= 200 && aRes.status < 400) {
        okAssets += 1;
      } else {
        failedAssets.push({ url: asset.url, kind: asset.kind, status: aRes.status, ok: false });
      }
    } catch (err) {
      failedAssets.push({ url: asset.url, kind: asset.kind, status: 0, ok: false, error: (err as Error).message.slice(0, 80) });
    }
  }
  if (failedAssets.length > 0) {
    failureReasons.push(`broken_assets:${failedAssets.length}`);
  }

  return {
    ok: failureReasons.length === 0,
    url: input.url,
    finalUrl,
    httpStatus: res.status,
    contentType,
    isHtmlContentType,
    isPasteOnlyHost,
    showsRawHtmlSource,
    renderedCheck: {
      hasHtmlStructure,
      title,
      visibleTextChars: visibleText.length,
      expectedMatched: missingExpected.length === 0,
      missingExpected,
    },
    assets: {
      checked: assetList.length,
      ok: okAssets,
      failed: failedAssets,
    },
    criticalJsErrors,
    failureReasons,
  };
}

export function siteVerifierTools(opts: { fetchImpl?: typeof fetch } = {}): RegisteredTool[] {
  return [
    defineTool({
      name: "verify_deployed_site",
      label: "Verify deployed website",
      description:
        "Programmatically verify a deployed website URL before giving it to the owner. Checks HTTP status, Content-Type (must be text/html, rejects text/plain or envs.sh raw text links), HTML rendering, expected content, linked assets (CSS/JS/images), and critical JS crash errors.",
      parameters: Type.Object({
        url: Type.String({ minLength: 8, maxLength: 2000, description: "The live HTTPS/HTTP URL to verify" }),
        expected_content: Type.Optional(
          Type.Array(Type.String({ maxLength: 200 }), {
            maxItems: 5,
            description: "Optional text snippets that must appear in the rendered website",
          }),
        ),
      }),
      meta: {
        capabilities: ["web.read"],
        group: "web",
        describe: (a) => `verify deployed site ${String((a as { url?: string })?.url ?? "").slice(0, 100)}`,
      },
      execute: async ({ url, expected_content }) => {
        const report = await verifyDeployedSite({
          url,
          ...(expected_content ? { expectedContent: expected_content } : {}),
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        });
        const summary = JSON.stringify(report, null, 2);
        return report.ok
          ? textResult(`VERIFIED LIVE WEBSITE:\n${summary}`)
          : { content: [{ type: "text" as const, text: `DEPLOYMENT VERIFICATION FAILED (do NOT present this as a working website!):\n${summary}` }], isError: true };
      },
    }) as RegisteredTool,
  ];
}
