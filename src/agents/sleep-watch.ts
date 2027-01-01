import { setTimeout as delay } from 'node:timers/promises';

const TICK_MS = 5_000;
/** A tick this much later than planned means that the machine slept; a busy process is never this late. */
const MIN_GAP_MS = 30_000;
/** A sleeping Mac wakes by itself for under a minute now and then, so it counts as awake only after this long. */
const QUIET_MS = 120_000;
const MAX_GAPS = 200;

/** Notices when the machine slept: a timer doesn't run during sleep, so the next tick comes late. */
export class SleepWatch {
  readonly #now: () => number;
  readonly #wait: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  #gaps: { from: number; to: number }[] = [];
  #last: number;

  constructor(o: { now?: () => number; wait?: (ms: number, signal?: AbortSignal) => Promise<unknown> } = {}) {
    this.#now = o.now ?? Date.now;
    this.#wait = o.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
    this.#last = this.#now();
  }

  start(): this {
    setInterval(() => this.tick(), TICK_MS).unref();
    return this;
  }

  tick(): void {
    const now = this.#now();
    if (now - this.#last - TICK_MS >= MIN_GAP_MS) this.#gaps = [...this.#gaps, { from: this.#last, to: now }].slice(-MAX_GAPS);
    this.#last = now;
  }

  /** How long the machine slept since `time`, in milliseconds. */
  sleptSince(time: number): number {
    this.tick();
    return this.#gaps.reduce((sum, g) => sum + Math.max(0, g.to - Math.max(g.from, time)), 0);
  }

  /** Resolves once the machine has stayed awake for two minutes; rejects when `signal` aborts. */
  async settled(signal?: AbortSignal): Promise<void> {
    const from = this.#now();
    for (;;) {
      this.tick();
      if (this.#now() - Math.max(from, this.#gaps.at(-1)?.to ?? 0) >= QUIET_MS) return;
      await this.#wait(TICK_MS, signal);
    }
  }
}
