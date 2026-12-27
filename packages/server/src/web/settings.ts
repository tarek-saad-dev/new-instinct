/** Settings the owner edits in the dashboard. Keys live in secrets/ (0600) and are never sent back to the browser. */
import fs from "node:fs";
import type { StateDir } from "@open-instinct/core";
import { HUB_KEY, MODEL_KEYS, type CustomModel } from "./models.js";

const FILE = "secrets/settings.json";

export interface McpServerConfig {
  id: string;
  name: string;
  url: string;
  /** Sent as the Authorization header. */
  authorization?: string;
  /** ask: every call asks. smart: tools the server marks read-only run freely. auto: nothing asks. */
  mode: "ask" | "smart" | "auto";
  enabled: boolean;
}

export interface WebSettings {
  model?: string;
  /** Environment variables for providers, by name (DEEPSEEK_API_KEY, COMPOSIO_API_KEY). */
  keys: Record<string, string>;
  dailyBudgetUsd: number;
  mcp: McpServerConfig[];
  /** Models the owner added by address. */
  custom: CustomModel[];
  /** The model that plans and checks. "off": none. Unset: DeepSeek when there is a key, else the one in use. */
  thinker?: string;
  /** Do everything the owner asks without approval cards. Unset: INSTINCT_AUTO_APPROVE decides. */
  autoApprove?: boolean;
}

export const EDITABLE_KEYS: readonly string[] = ["COMPOSIO_API_KEY", HUB_KEY, ...MODEL_KEYS];

export function writeSecretJson(state: StateDir, name: string, value: unknown): void {
  fs.mkdirSync(state.path("secrets"), { recursive: true, mode: 0o700 });
  const file = state.path(name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class SettingsStore {
  private value: WebSettings;
  constructor(private readonly state: StateDir, defaultBudget = 2) {
    const raw = state.readJson<Partial<WebSettings>>(FILE, {});
    this.value = { keys: raw.keys ?? {}, dailyBudgetUsd: raw.dailyBudgetUsd ?? defaultBudget, mcp: raw.mcp ?? [], custom: raw.custom ?? [], ...(raw.thinker ? { thinker: raw.thinker } : {}), ...(raw.autoApprove !== undefined ? { autoApprove: raw.autoApprove } : {}), ...(raw.model ? { model: raw.model } : {}) };
  }
  get(): WebSettings {
    return this.value;
  }
  update(patch: Partial<WebSettings>): void {
    this.value = { ...this.value, ...patch };
    writeSecretJson(this.state, FILE, this.value);
  }
  setKey(name: string, key: string): void {
    const keys = { ...this.value.keys };
    if (key) keys[name] = key;
    else delete keys[name];
    this.update({ keys });
  }
  /** The process environment with the owner's saved values on top. */
  overlay(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, ...this.value.keys, ...(this.value.model ? { INSTINCT_MODEL: this.value.model } : {}) };
  }
}
