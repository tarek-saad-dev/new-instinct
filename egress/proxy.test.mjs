import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePublic } from "./proxy.mjs";
const to = (address) => async () => ({ address });
test("refuses private addresses and odd ports", async () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.18.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1"]) await assert.rejects(resolvePublic("x", 443, to(a)), a);
  await assert.rejects(resolvePublic("x", 1433, to("93.184.216.34")));
  assert.equal(await resolvePublic("x", 443, to("93.184.216.34")), "93.184.216.34");
});
