import { describe, expect, it } from "vitest";
import { selectScopedTools, withToolScoping } from "../src/web/tool-scoping.js";

const MOCK_35_TOOLS = [
  // Browser / Desktop (8)
  "browser_open", "browser_read", "browser_click", "browser_fill", "browser_dialog", "browser_key", "computer", "computer_batch",
  // Core (4)
  "ask_owner", "task_create", "task_list", "request_takeover",
  // Files / Shell (8)
  "read", "write", "edit", "bash", "find", "grep", "ls", "send_file",
  // Schedule / Memory (5)
  "schedule_create", "schedule_list", "schedule_delete", "memory_read", "memory_write",
  // Phone / PC (4)
  "phone_open", "phone_click", "pc_screenshot", "pc_click",
  // Apps / Network (6)
  "apps_connect", "atomicmail_send", "whatsapp_send", "contacts_list", "trust_grant", "ask_instinct",
].map((name) => ({ name, description: `Tool ${name}`, parameters: { type: "object", properties: {} } }));

describe("Dynamic Tool Scoping (withToolScoping)", () => {
  it("scopes a 35-tool registry down to <=10 browser/core tools for a Google Gemini browser task and <=4 for no-browser text tasks", () => {
    const { tools, decision } = selectScopedTools(MOCK_35_TOOLS, [
      { role: "user", content: "اعمل صورة تعبر عن الطموح في google gemini" },
    ]);

    expect(decision.originalCount).toBe(35);
    expect(decision.scopedCount).toBeLessThanOrEqual(10);
    expect(decision.domains).toContain("browser");

    const names = tools.map((t) => t.name);
    expect(names).toContain("browser_open");
    expect(names).toContain("browser_click");
    expect(names).toContain("ask_owner");
    expect(names).not.toContain("phone_open");
    expect(names).not.toContain("pc_click");
    expect(names).not.toContain("atomicmail_send");
    expect(names).not.toContain("contacts_list");

    const textOnly = selectScopedTools(MOCK_35_TOOLS, [
      { role: "user", content: "لخصلي الفرق بين REST و GraphQL بدون فتح المتصفح" },
    ]);
    expect(textOnly.decision.domains).toEqual(["text_only"]);
    expect(textOnly.decision.scopedCount).toBeLessThanOrEqual(4);
  });

  it("preserves tools already used in prior multi-turn history and never widens permissions", () => {
    const restrictedTools = MOCK_35_TOOLS.filter((t) => !t.name.startsWith("phone_"));
    const { tools } = selectScopedTools(restrictedTools, [
      { role: "user", content: "افتح جوجل وشوف الموبايل" },
      { role: "assistant", content: [{ type: "toolCall", name: "memory_read", arguments: {} }] },
    ]);

    const names = tools.map((t) => t.name);
    // Previously used tool stays available for history consistency
    expect(names).toContain("memory_read");
    // Unauthorized phone tools are NEVER introduced even when mentioned by user
    expect(names).not.toContain("phone_open");
    expect(names).not.toContain("phone_click");
  });

  it("wraps StreamFn cleanly without mutating original messages and attaches __toolScope metadata", async () => {
    let seenToolsCount = 0;
    let seenScopeMeta: any;
    const inner = async (_model: any, context: any) => {
      seenToolsCount = context.messages[0].toolsAdded.length;
      seenScopeMeta = context.__toolScope;
      return { result: async () => ({ stopReason: "stop", content: [] }) };
    };

    const originalMessages = [
      { role: "system", content: "Rules", toolsAdded: MOCK_35_TOOLS },
      { role: "user", content: "ذكرني بكره الساعة 9" },
    ];

    const wrapped = withToolScoping(inner as any);
    await wrapped({ id: "role:agent-act" } as any, { messages: originalMessages } as any);

    // Scoped down to schedule + memory + core tools (~9 tools instead of 35)
    expect(seenToolsCount).toBeLessThanOrEqual(11);
    expect(seenScopeMeta?.originalCount).toBe(35);
    expect(seenScopeMeta?.scopedCount).toBe(seenToolsCount);
    // Original messages array untouched
    expect(originalMessages[0]!.toolsAdded).toHaveLength(35);
  });
});
