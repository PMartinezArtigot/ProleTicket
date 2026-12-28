import { setTimeout as sleep } from "node:timers/promises";

// Preserve local polling. On public RPCs spread successful cycles out, and
// back off even on errors that an RPC provider does not classify as HTTP 429.
// Jitter prevents separately launched workers repeatedly waking in lockstep.
export class WorkerPacing {
  private failures = 0;
  constructor(
    private readonly testnet: boolean,
    private readonly localMs: number,
    private readonly testnetMs: number,
    private readonly random: () => number = Math.random,
  ) {}
  nextDelay(failed: boolean): number {
    if (!this.testnet) return this.localMs;
    this.failures = failed ? Math.min(this.failures + 1, 5) : 0;
    const base = failed
      ? Math.min(300_000, 30_000 * 2 ** (this.failures - 1))
      : this.testnetMs;
    return Math.min(300_000, base + Math.floor(base * 0.1 * this.random()));
  }
}

export async function pauseWorker(ms: number, signal: AbortSignal) {
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
