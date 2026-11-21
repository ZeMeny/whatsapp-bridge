/** Time source for debounce, retries, Shabbat, and the outbox. Tests use {@link ManualClock}. */
export interface Clock {
  now(): number;
  /** Run `fn` once after `delayMs`. The returned function cancels it. */
  setTimer(fn: () => void, delayMs: number): () => void;
}

export function systemClock(): Clock {
  return {
    now: () => Date.now(),
    setTimer(fn, delayMs) {
      const timer = setTimeout(fn, delayMs);
      return () => clearTimeout(timer);
    },
  };
}

interface Scheduled {
  at: number;
  fn: () => void;
}

/** Clock that only moves when a test calls {@link ManualClock.advance}. */
export class ManualClock implements Clock {
  private timers: Scheduled[] = [];

  constructor(private current: number) {}

  now(): number {
    return this.current;
  }

  setTimer(fn: () => void, delayMs: number): () => void {
    const item: Scheduled = { at: this.current + Math.max(0, delayMs), fn };
    this.timers.push(item);
    return () => {
      this.timers = this.timers.filter((timer) => timer !== item);
    };
  }

  /**
   * Move forward by `ms` and run every timer that comes due, in order.
   * A timer may schedule another timer; that one runs too if it is inside the window.
   */
  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      let nextIndex = -1;
      for (let index = 0; index < this.timers.length; index += 1) {
        const timer = this.timers[index];
        if (!timer || timer.at > target) continue;
        if (nextIndex === -1 || timer.at < (this.timers[nextIndex]?.at ?? Infinity))
          nextIndex = index;
      }
      if (nextIndex === -1) break;
      const [next] = this.timers.splice(nextIndex, 1);
      if (!next) break;
      this.current = next.at;
      next.fn();
    }
    this.current = target;
  }
}
