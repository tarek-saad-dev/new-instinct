import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StateDir } from "@open-instinct/core";
import { Brain, firstJson, toPlan, type Thought } from "../src/web/brain.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const PLAN = { goal: "ملف على درايف", steps: [{ do: "curl the official file", otherwise: "another reciter's site" }, "upload"], done: ["file in Drive"], assumptions: ["صوت العفاسي"] };
function make(answers: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "brain-")); dirs.push(dir);
  const asked: Array<Thought & { system: string }> = [];
  const brain = new Brain({ state: new StateDir(dir), means: () => "MEANS", log: () => {}, think: () => async (system, input) => { asked.push({ system, ...input }); const a = answers.shift(); if (a instanceof Error) throw a; return typeof a === "string" ? a : `Sure:\n${JSON.stringify(a)}`; } });
  return { brain, asked };
}
const text = (t: string) => [{ type: "text", text: t }];

describe("the thinking layer", () => {
  it("plans on the first piece of work, with what was learned", async () => {
    const { brain, asked } = make([PLAN]);
    brain.begin("k", "حمل سورة البقرة", "Owner: قبلها");
    expect(await brain.after("k", "task_list", {}, false, text("x"))).toBeUndefined();
    const said = await brain.after("k", "browser_open", { url: "x" }, false, text("ok"));
    expect(said).toContain("if that fails: another reciter's site");
    expect(asked[0]!.text).toContain("MEANS");
    expect(asked[0]!.text).toContain("Owner: قبلها");
    expect(brain.section("k")).toContain("ملف على درايف");
    expect(toPlan(firstJson("no plan {bad"))).toBeUndefined();
  });

  it("steps in when steps fail or repeat, with the last screen, and stays quiet otherwise", async () => {
    const { brain, asked } = make([PLAN, { on_track: false, problem: "الموقع طالب حساب", next: "use another source" }, { on_track: true }]);
    brain.begin("k", "x");
    await brain.plan("k");
    expect(await brain.after("k", "computer", { action: "left_click", coordinate: [1, 1] }, false, [...text("ok"), { type: "image", mimeType: "image/jpeg", data: "AAA" }])).toBeUndefined();
    expect(await brain.after("k", "bash", { command: "a" }, false, text('{"exit_code":1}'))).toBeUndefined();
    expect(await brain.after("k", "bash", { command: "b" }, true, text("no"))).toContain("use another source");
    expect(asked[1]!.image).toBe("data:image/jpeg;base64,AAA");
    for (let i = 0; i < 2; i++) expect(await brain.after("k", "computer", { action: "left_click", coordinate: [5, 5] }, false, text("ok"))).toBeUndefined();
    expect(asked).toHaveLength(2);
    await brain.after("k", "computer", { action: "left_click", coordinate: [5, 5] }, false, text("ok"));
    expect(asked).toHaveLength(3);
  });

  it("settles a needless question itself, lets a needed one through, and learns", async () => {
    const { brain, asked } = make([{ verdict: "continue", why: "مش محتاج حساب", next: "close the sign-up box" }, { verdict: "owner" }, { verdict: "done", lesson: "Official recitation sites offer direct files." }]);
    brain.begin("k", "حمل السورة");
    const v = await brain.review("k", "عايز تعمل حساب جديد ولا حساب Google؟");
    expect(v).toMatchObject({ kind: "go" });
    expect((v as { text: string }).text).toContain("close the sign-up box");
    expect(await brain.review("k", "محتاج كود التحقق؟")).toEqual({ kind: "ask" });
    expect(await brain.review("k", "خلصت؟")).toEqual({ kind: "accept" });
    expect(brain.lessons().map((l) => l.text)).toEqual(["Official recitation sites offer direct files."]);
    expect(asked[1]!.text).toContain("مش محتاج حساب");
  });

  it("never holds the work up: talk is not judged, and a thinker that fails is ignored", async () => {
    const { brain, asked } = make([new Error("no balance"), "nonsense", "nonsense", "nonsense"]);
    brain.begin("k", "صباح الخير");
    expect(await brain.review("k", "صباح النور")).toEqual({ kind: "accept" });
    expect(asked).toHaveLength(0);
    expect(await brain.after("k", "bash", {}, false, text("ok"))).toBeUndefined();
    expect(await brain.review("k", "تم")).toEqual({ kind: "accept" });
    for (let i = 0; i < 9; i++) await brain.review("k", "؟");
    expect(asked.length).toBeLessThanOrEqual(5);
  });
});
