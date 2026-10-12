// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Picks how much solver work to do per frame so that a simulation whose
// physiological time step equals the wall-clock frame interval (i.e. runs in
// real time) does as much work as it can without lowering the frame rate.
// No three.js dependency, so it can be unit tested in Node.
//
// The display caps the frame rate (vsync), so while the GPU keeps up the
// frame interval stays at the refresh interval whatever the load, and only
// rises once the work no longer fits. The controller therefore:
//   1. starts at the cheapest level and measures the best frame interval it
//      sees (≈ the refresh interval),
//   2. steps up one level per measurement window while frames keep that pace,
//   3. steps back down when the average interval rises more than `slowdown`
//      above it, and then waits `cooldownWindows` windows before trying a
//      higher level again, so it settles instead of oscillating.

// Ascending cost: [Newton steps, MINRES iterations] per frame.
const EFFORT_LEVELS = [
  [1, 20],
  [1, 40],
  [2, 40],
  [2, 60],
  [2, 80],
  [2, 120],
  [3, 120],
];

// Frame gaps longer than this (ms) are pauses or hidden tabs, not load.
const GAP_MS = 100;

class RealTimeEffort {
  constructor({
    levels = EFFORT_LEVELS,
    window = 30,
    slowdown = 1.15,
    keepingUp = 1.05,
    cooldownWindows = 10,
  } = {}) {
    this.levels = levels;
    this.window = window;
    this.slowdown = slowdown;
    this.keepingUp = keepingUp;
    this.cooldownWindows = cooldownWindows;
    this.reset();
  }

  reset() {
    this.level = 0;
    this.samples = [];
    this.bestInterval = Infinity;
    this.cooldown = 0;
  }

  // [Newton steps, MINRES iterations] for the current level.
  get effort() {
    return this.levels[this.level];
  }

  // Call once per frame with the wall-clock interval since the previous
  // frame (ms). Returns true when the level changed.
  update(interval) {
    if (!(interval > 0) || interval > GAP_MS) return false;
    this.samples.push(interval);
    if (this.samples.length < this.window) return false;
    const mean = this.samples.reduce((sum, v) => sum + v, 0) / this.samples.length;
    this.samples = [];
    this.bestInterval = Math.min(this.bestInterval, mean);
    if (mean > this.bestInterval * this.slowdown && this.level > 0) {
      this.level--;
      this.cooldown = this.cooldownWindows;
      return true;
    }
    if (mean < this.bestInterval * this.keepingUp) {
      if (this.cooldown > 0) {
        this.cooldown--;
      } else if (this.level < this.levels.length - 1) {
        this.level++;
        return true;
      }
    }
    return false;
  }
}

export { RealTimeEffort, EFFORT_LEVELS, GAP_MS };
