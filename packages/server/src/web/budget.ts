/** Counts what the model costs per day and stops calling it once the owner's limit is reached. */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { localDate, type StateDir } from "@open-instinct/core";

const FILE = "usage.json";
export interface DayUsage {
  usd: number;
  calls: number;
  tokens: number;
}

export class Budget {
  constructor(private readonly state: StateDir, private readonly limit: () => number, private readonly tz: () => string, private readonly now: () => Date = () => new Date()) {}
  today(): DayUsage {
    return this.state.readJson<Record<string, DayUsage>>(FILE, {})[this.day()] ?? { usd: 0, calls: 0, tokens: 0 };
  }
  private day(): string {
    return localDate(this.now(), this.tz());
  }
  record(usd: number, tokens: number): void {
    const all = this.state.readJson<Record<string, DayUsage>>(FILE, {});
    const d = all[this.day()] ?? { usd: 0, calls: 0, tokens: 0 };
    all[this.day()] = { usd: d.usd + usd, calls: d.calls + 1, tokens: d.tokens + tokens };
    this.state.writeJson(FILE, Object.fromEntries(Object.entries(all).sort().slice(-60)));
  }
  wrap(fn: StreamFn): StreamFn {
    return (async (...args: Parameters<StreamFn>) => {
      if (this.today().usd >= this.limit()) throw new Error(`Daily budget of $${this.limit()} reached`);
      const stream = await fn(...args);
      void stream.result().then(
        (m) => this.record(m.usage?.cost?.total ?? 0, m.usage?.totalTokens ?? 0),
        () => undefined,
      );
      return stream;
    }) as StreamFn;
  }
}
