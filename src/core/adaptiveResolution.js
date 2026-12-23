/**
 * Bounded resolution control that cannot oscillate.
 *
 * It goes down one level after two slow windows. It goes back up only after a
 * long stable spell, and a level that fails twice is closed for the session.
 * Display sync hides small gains, so it tries up to three levels before it
 * judges them. If none helps, pixels are not the limit: it restores quality and
 * stops.
 *
 * A locked instance has one level, `max`. It never leaves it.
 */
const WINDOW = 90;
const SETTLE = 24;
const SLOW_MS = 1000 / 50;
const GOOD_MS = 1000 / 56;
const STABLE_WINDOWS = 10;
const TRIAL_LEVELS = 3;

export class AdaptiveResolution {
  constructor({ max, min = max, locked = false }) {
    if (locked) min = max;
    const levels = [];
    for (let dpr = max; dpr > min * 1.04; dpr *= 0.86) levels.push(dpr);
    levels.push(Math.min(min, max));
    this.levels = [...new Set(levels)];
    this.index = 0;
    this.locked = locked;
    this.changes = 0;
    this._ceiling = 0; // Lowest index that is still allowed.
    this._failures = new Map();
    this._trial = null; // { from, median }: a descent that has not helped yet.
    this.reset();
  }

  get dpr() {
    return this.levels[this.index];
  }

  /** Forget the current samples, for example after a pause or a resize. */
  reset() {
    this._samples = [];
    this._skip = SETTLE;
    this._slow = 0;
    this._stable = 0;
  }

  /** Feed one frame interval in ms. Returns true when `dpr` changed. */
  sample(ms) {
    if (this.locked) return false;
    if (this._skip > 0) {
      this._skip -= 1;
      return false;
    }
    this._samples.push(ms);
    if (this._samples.length < WINDOW) return false;
    const median = this._samples.sort((a, b) => a - b)[WINDOW >> 1];
    this._samples = [];

    if (this._trial) {
      const helped = median <= SLOW_MS || median < this._trial.median * 0.9;
      const spent = this.index - this._trial.from >= TRIAL_LEVELS || this.index === this.levels.length - 1;
      if (helped) this._trial = null;
      else if (spent) {
        this.locked = true;
        return this._go(this._trial.from);
      }
    }
    if (median > SLOW_MS) {
      this._stable = 0;
      this._slow += 1;
      if (this._slow < 2 || this.index === this.levels.length - 1) return false;
      const fails = (this._failures.get(this.index) ?? 0) + 1;
      this._failures.set(this.index, fails);
      if (fails >= 2) this._ceiling = this.index + 1;
      this._trial ??= { from: this.index, median };
      return this._go(this.index + 1);
    }
    this._slow = 0;
    this._stable = median < GOOD_MS ? this._stable + 1 : 0;
    if (this._stable >= STABLE_WINDOWS && this.index > this._ceiling) return this._go(this.index - 1);
    return false;
  }

  _go(index) {
    this.index = index;
    this.changes += 1;
    this.reset();
    return true;
  }
}
