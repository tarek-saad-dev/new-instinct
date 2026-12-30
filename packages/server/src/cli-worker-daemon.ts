/**
 * W15.1B — Isolated CLI Worker Sidecar Daemon (`worker-cli` container).
 *
 * Runs as non-root UID 10001 inside `deploy/Dockerfile.worker-cli` on the internal Docker network.
 * Exposes ONLY:
 * - GET  /health
 * - GET  /workers/audit   (8-state official CLI audit)
 * - POST /workers/run     (bounded isolated per-task CLI execution with API-key stripping)
 *
 * Authenticated via `CLI_WORKER_TOKEN` (`x-worker-token` header). NEVER exposes unrestricted shell.
 */
import http from "node:http";
import path from "node:path";
import { StateDir } from "@open-instinct/core";
import { DurableStore } from "./web/durable-store.js";
import { NativeCliWorkerRuntime, type NativeCliWorkerId } from "./web/native-cli-runtime.js";
import { buildPolicyForMode, type WorkforceExecutionMode } from "./web/workforce-policy.js";

const PORT = Number(process.env.CLI_WORKER_PORT || 5931);
const TOKEN = (process.env.CLI_WORKER_TOKEN || "").trim();
const DATA_DIR = process.env.CLI_WORKER_DATA_DIR || "/data/workspace/cli-worker-state";
const JOBS_ROOT = process.env.CLI_WORKER_JOBS_DIR || "/data/workspace/cli-jobs";

const state = new StateDir(DATA_DIR);
const store = new DurableStore(state);
const runtime = new NativeCliWorkerRuntime({
  store,
  jobsRoot: JOBS_ROOT,
  env: process.env,
});

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 2 * 1024 * 1024) throw new Error("body_too_large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, service: "instinct-worker-cli", admission: runtime.admission.snapshot() });
    }
    if (TOKEN && req.headers["x-worker-token"] !== TOKEN) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    if (req.method === "GET" && url.pathname === "/workers/audit") {
      const workers = await runtime.auditWorkers();
      return sendJson(res, 200, { ok: true, workers, admission: runtime.admission.snapshot() });
    }
    if (req.method === "POST" && url.pathname === "/workers/run") {
      const body = await readBody(req);
      const workerId = String(body.workerId || "").trim() as NativeCliWorkerId;
      const prompt = String(body.prompt || "");
      if (!workerId || !prompt) return sendJson(res, 400, { error: "workerId and prompt are required" });
      const mode = (String(body.policyMode || "subscription_only") as WorkforceExecutionMode);
      const job = await runtime.runJob({
        workerId,
        prompt,
        policy: buildPolicyForMode(mode),
        model: typeof body.model === "string" ? body.model : undefined,
        outputSchema: body.outputSchema && typeof body.outputSchema === "object" ? (body.outputSchema as Record<string, unknown>) : undefined,
        timeoutMs: Number.isFinite(Number(body.timeoutMs)) ? Number(body.timeoutMs) : 180_000,
        cleanupWorkDir: true,
      });
      return sendJson(res, job.status === "completed" ? 200 : 500, job);
    }
    return sendJson(res, 404, { error: "not_found" });
  } catch (err) {
    return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[worker-cli] listening on 0.0.0.0:${PORT} (jobs=${path.resolve(JOBS_ROOT)})`);
});
