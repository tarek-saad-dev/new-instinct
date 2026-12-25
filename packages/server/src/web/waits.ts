/**
 * Waiting for the owner in the middle of a turn. The tool call that needs them stays open, so the
 * agent goes on from the same screen with everything it knows, and nothing is sent to the model
 * while it waits. A conversation runs its tools one by one, so each has at most one wait.
 */
export type WaitKind = "takeover" | "phone" | "pc" | "approval";
export type Outcome =
  | { kind: "done" }
  | { kind: "failed" }
  /** The owner wrote something instead of pressing a button. */
  | { kind: "message"; text: string }
  /** A newer order needed the same device. */
  | { kind: "displaced" }
  | { kind: "timeout" }
  | { kind: "aborted" };
interface Wait {
  kind: WaitKind;
  token?: string;
  settle: (o: Outcome) => void;
}

const GO = /^(خلصت|خلاص|كمل|كمّل|تمام|اتفضل|جاهز|ماشي|تم|done|continue|go|go on|ok|okay|ready|finished)(\s+(خلصت|كمل|كمّل|تمام|اتفضل|يا\s*ريس))?[\s.!،]*$/i;
const YES = /^(موافق|اوافق|أوافق|ايوه|أيوه|ايوة|أيوة|اه|آه|نعم|تمام|ماشي|نفذ|اتفضل|yes|ok|okay|approve|approved|go ahead)[\s.!،]*$/i;
const NO = /^(لا|لأ|ارفض|مرفوض|بلاش|ماينفعش|مينفعش|مش هينفع|no|deny|cancel)[\s.!،]*$/i;
export const isGo = (t: string): boolean => GO.test(t.trim());
export const verdict = (t: string): boolean | undefined => (YES.test(t.trim()) ? true : NO.test(t.trim()) ? false : undefined);

export class Waits {
  private readonly open = new Map<string, Wait>();
  get(key: string): Wait | undefined {
    return this.open.get(key);
  }
  /** Conversations waiting for the owner to do something on a device. */
  devices(): string[] {
    return [...this.open].filter(([, w]) => w.kind !== "approval").map(([key]) => key);
  }
  wait(key: string, info: { kind: WaitKind; token?: string }, timeoutMs: number, signal?: AbortSignal): Promise<Outcome> {
    this.settle(key, { kind: "aborted" });
    return new Promise((resolve) => {
      const wait: Wait = {
        ...info,
        settle: (o) => {
          if (this.open.get(key) !== wait) return;
          this.open.delete(key);
          clearTimeout(timer);
          signal?.removeEventListener("abort", stop);
          resolve(o);
        },
      };
      const stop = (): void => wait.settle({ kind: "aborted" });
      const timer = setTimeout(() => wait.settle({ kind: "timeout" }), timeoutMs);
      timer.unref?.();
      this.open.set(key, wait);
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    });
  }
  settle(key: string, outcome: Outcome): boolean {
    const w = this.open.get(key);
    w?.settle(outcome);
    return Boolean(w);
  }
  settleToken(token: string, outcome: Outcome): boolean {
    for (const [key, w] of this.open) if (w.token === token) return this.settle(key, outcome);
    return false;
  }
}
