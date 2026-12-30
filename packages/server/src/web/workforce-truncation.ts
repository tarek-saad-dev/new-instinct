/**
 * Mandatory Regression Fixes #2, #3, #4, #5:
 * Deterministic truncation & output completeness detection for AI deliverables.
 *
 * Catches truncated responses via:
 * - Provider finishReason signals ("length", "max_tokens", "interrupted", "aborted")
 * - Unclosed fenced code blocks (odd number of ``` fences)
 * - Unclosed SVG / HTML root tags
 * - Invalid / cut-off JSON payloads
 * - Abrupt mid-sentence endings (dangling colon, comma, open bracket/paren/quote, incomplete heading)
 * - Suspiciously tiny placeholder stubs (< 60 chars for substantive markdown reports)
 */

export interface CompletenessCheckResult {
  complete: boolean;
  truncated: boolean;
  reasons: string[];
  tailSnippet: string;
}

export function detectDeliverableIncompleteness(
  content: string,
  opts: {
    fileName?: string;
    finishReason?: string;
    minBytes?: number;
  } = {},
): CompletenessCheckResult {
  const raw = String(content ?? "");
  const trimmed = raw.trim();
  const fileName = (opts.fileName || "").toLowerCase();
  const reasons: string[] = [];

  // 1. Explicit finish_reason truncation signal from model/CLI
  const fr = (opts.finishReason || "").toLowerCase();
  if (fr === "length" || fr === "max_tokens" || fr === "interrupted" || fr === "aborted") {
    reasons.push(`Model reported truncated finishReason="${opts.finishReason}".`);
  }

  // 2. Empty or stub output
  const minBytes = opts.minBytes ?? (fileName.endsWith(".md") ? 60 : 20);
  if (Buffer.byteLength(trimmed, "utf8") < minBytes) {
    reasons.push(`Deliverable "${opts.fileName || "output"}" is too short (${Buffer.byteLength(trimmed, "utf8")} bytes < ${minBytes} bytes).`);
  }

  // 3. Format-specific structural integrity
  if (fileName.endsWith(".json")) {
    try {
      JSON.parse(trimmed);
    } catch {
      reasons.push(`JSON deliverable "${opts.fileName}" is malformed or truncated.`);
    }
  }
  if (fileName.endsWith(".svg")) {
    if (!/<svg[\s>]/i.test(trimmed) || !/<\/svg>\s*$/i.test(trimmed)) {
      reasons.push(`SVG deliverable "${opts.fileName}" is missing opening <svg> or closing </svg> tag.`);
    }
  }
  if (fileName.endsWith(".html") || fileName.endsWith(".htm")) {
    if (/<html[\s>]/i.test(trimmed) && !/<\/html>/i.test(trimmed)) {
      reasons.push(`HTML deliverable "${opts.fileName}" is missing closing </html> tag.`);
    }
  }

  // 4. Unclosed markdown code fences
  const fenceMatches = trimmed.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 !== 0) {
    reasons.push("Deliverable contains an unclosed markdown code fence (```).");
  }

  // 5. Abrupt mid-sentence cutoffs on substantial text/markdown deliverables
  if (trimmed.length >= 120 && !fileName.endsWith(".json") && !fileName.endsWith(".svg") && !fileName.endsWith(".html")) {
    const lastLine = trimmed.split(/\r?\n/).pop()?.trim() || "";
    // Ends with an open parenthesis/bracket or dangling Arabic/English connector or colon/comma
    if (/[(\[{«"“،,:;-]\s*$/.test(lastLine) && !/```$/.test(lastLine) && !/^---+$/.test(lastLine)) {
      reasons.push(`Deliverable ends abruptly with dangling punctuation/delimiter: "${lastLine.slice(-60)}".`);
    }
    // Ends with an empty/orphan markdown heading right at EOF
    if (/^#{1,6}\s+\S/.test(lastLine) && trimmed.split(/\r?\n/).length > 4) {
      reasons.push(`Deliverable ends on a bare heading without body content: "${lastLine.slice(-60)}".`);
    }
    // Unbalanced parentheses on the final line (classic mid-parenthetical cut, e.g. "(نص الفكرة 1")
    const openParens = (lastLine.match(/\(/g) || []).length;
    const closeParens = (lastLine.match(/\)/g) || []).length;
    if (openParens > closeParens) {
      reasons.push(`Deliverable ends with an unclosed parenthesis on final line: "${lastLine.slice(-60)}".`);
    }
  }

  const truncated = reasons.length > 0;
  return {
    complete: !truncated,
    truncated,
    reasons,
    tailSnippet: trimmed.slice(-160),
  };
}

/** Ensures text-based asset downloads always include charset=utf-8 (Mandatory Regression Fix #1). */
export function formatAssetContentType(mimeType: string): string {
  const mt = (mimeType || "application/octet-stream").trim();
  if (/charset=/i.test(mt)) return mt;
  if (/^(text\/|application\/(json|javascript|xml|x-sh|yaml)|image\/svg\+xml)/i.test(mt)) {
    return `${mt}; charset=utf-8`;
  }
  return mt;
}
