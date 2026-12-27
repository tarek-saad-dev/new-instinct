import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { resolveAnyModel } from "../src/web/models.js";
import type { HubModel } from "../src/web/provider-hub.js";
import { TEXT_API } from "../src/web/text-agent.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Boot-time ProviderHub hydration (no TEXT_API regression across restarts)", () => {
  it("resolves ai/role:agent-act directly to openai-completions with vision from persisted ai-providers.json across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "boot-hub-"));
    dirs.push(dir);
    const state = new StateDir(dir);
    state.ensure();

    const persistedHub: HubModel[] = [
      { name: "role:agent-act", fast: true, available: true, vision: true, tools: true, title: "Agent Act" },
      { name: "gemini", fast: true, available: true, vision: true, tools: true, title: "Gemini" },
    ];
    state.writeJson("ai-providers.json", persistedHub);

    // Simulate 3 consecutive restarts reading cached ai-providers.json before model resolution (exact boot.ts flow)
    const env = { INSTINCT_CHATGPT_URL: "https://ai-providers.drvotech.com/api/v1/chatgpt/chat" };
    for (let restart = 1; restart <= 3; restart++) {
      const freshState = new StateDir(dir);
      const cachedHub = freshState.readJson<HubModel[]>("ai-providers.json", []);
      const model = resolveAnyModel("ai/role:agent-act", [], env, cachedHub);

      expect(model.api).toBe("openai-completions");
      expect(model.api).not.toBe(TEXT_API);
      expect(model.baseUrl).toBe("https://ai-providers.drvotech.com/api/v1");
      expect(model.id).toBe("role:agent-act");
      expect(model.input).toContain("image");
    }
  });
});
