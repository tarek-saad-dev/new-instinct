import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StateDir } from "@open-instinct/core";
import {
  createEmptyEvidence,
  extractExplicitBrowserSearch,
  extractGoalContract,
  recordToolEvidence,
  renderGoalContractPrompt,
  verifyGoalCompletion,
} from "../src/web/goal-contract.js";
import { HotPathEngine } from "../src/web/hot-path.js";
import { selectScopedTools } from "../src/web/tool-scoping.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("GoalContract Engine (Phase B) & Result Integrity (Phase H)", () => {
  it("extracts explicit Arabic & English Google/YouTube search intents cleanly", () => {
    const ar = extractExplicitBrowserSearch("اكتب على جوجل تحميل ومشاهده الحلقه الاولى من مسلسل harry potter");
    expect(ar).toEqual({
      engine: "google",
      query: "تحميل ومشاهده الحلقه الاولى من مسلسل harry potter",
    });

    const en = extractExplicitBrowserSearch("search google for best free ai video generators");
    expect(en).toEqual({
      engine: "google",
      query: "best free ai video generators",
    });

    const yt = extractExplicitBrowserSearch("ابحث في يوتيوب عن شرح docker");
    expect(yt).toEqual({
      engine: "youtube",
      query: "شرح docker",
    });

    // Informational question is NOT an explicit browser search command
    expect(extractExplicitBrowserSearch("فين أقدر أشاهد مسلسل harry potter؟")).toBeNull();
  });

  it("executes explicit Google search deterministically on System 0 Hot Path (0 LLM calls)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-search-"));
    dirs.push(dir);
    const state = new StateDir(dir);
    state.ensure();

    const openBrowserUrl = vi.fn(async (url: string) => ({
      ok: true,
      final_url: url,
      text: `Page: Google Search\nAddress: ${url}\n[1] link "Result 1"`,
    }));

    const hp = new HotPathEngine(state, undefined, fetch, process.env, {
      openBrowserUrl,
      canUseBrowser: () => true,
    });

    const res = await hp.tryExecute("اكتب على جوجل تحميل ومشاهده الحلقه الاولى من مسلسل harry potter");
    expect(res.matched).toBe(true);
    expect(res.kind).toBe("browser_search");
    expect(openBrowserUrl).toHaveBeenCalledTimes(1);
    expect(openBrowserUrl.mock.calls[0]![0]).toContain("https://www.google.com/search?q=");
    expect(res.reply).toContain("تم تنفيذ البحث وفتح صفحة النتائج في المتصفح");
  });

  it("rejects text-only answers on browser_search and accepts once Google was actually opened", () => {
    const contract = extractGoalContract("اكتب على جوجل أسعار الدولار اليوم");
    expect(contract.intent).toBe("browser_search");
    expect(contract.allowShell).toBe(false);
    expect(contract.leaveBrowserOpen).toBe(true);

    const ev = createEmptyEvidence();
    const fail = verifyGoalCompletion(contract, ev, "سعر الدولار اليوم حوالي 50 جنيه.");
    expect(fail.ok).toBe(false);
    expect(fail.missing).toContain("browser_search_not_executed");
    expect(fail.correctivePrompt).toContain("browser_open");

    recordToolEvidence(
      ev,
      "browser_open",
      { url: "https://www.google.com/search?q=test" },
      "Page: Google\nAddress: https://www.google.com/search?q=test",
      false,
    );
    const pass = verifyGoalCompletion(contract, ev, "تم فتح نتائج البحث في جوجل.");
    expect(pass.ok).toBe(true);
  });

  it("locks platform media generation (Muse AI), strips bash/write/edit from tools, and catches local PIL fabrication", () => {
    const order = "اعمل فيديو ب muse 2 عن شاب على كورنيش اسكندريه وارفعه على درايف";
    const contract = extractGoalContract(order);
    expect(contract.intent).toBe("media_generation");
    expect(contract.requiredPlatform).toBe("muse.ai");
    expect(contract.allowPlatformChange).toBe(false);
    expect(contract.allowPlaceholder).toBe(false);
    expect(contract.allowShell).toBe(false);
    expect(contract.deliverables).toContain("google_drive_link");
    expect(renderGoalContractPrompt(contract)).toContain("Anti-Fabrication Rule");

    // Verify tool-scoping blocks bash/write/edit even if prompt mentions files/video
    const fakeTools = [
      { name: "browser_open" },
      { name: "browser_read" },
      { name: "browser_click" },
      { name: "computer" },
      { name: "bash" },
      { name: "write" },
      { name: "edit" },
      { name: "ask_owner" },
    ];
    const scoped = selectScopedTools(fakeTools, [{ role: "user", content: order }]);
    expect(scoped.decision.keptNames).toContain("browser_open");
    expect(scoped.decision.keptNames).not.toContain("bash");
    expect(scoped.decision.keptNames).not.toContain("write");
    expect(scoped.decision.keptNames).not.toContain("edit");

    // Independent verifier catches local PIL/ffmpeg fabrication
    const ev = createEmptyEvidence();
    recordToolEvidence(ev, "bash", { command: "python3 -c 'from PIL import Image, ImageDraw; ...'" }, "saved walk.mp4", false);
    const verify = verifyGoalCompletion(contract, ev, "تم إنشاء الفيديو!");
    expect(verify.ok).toBe(false);
    expect(verify.missing).toContain("fabricated_local_placeholder_media");
  });
});
