// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { describe, expect, it } from 'vitest';
import { RealTimeEffort, EFFORT_LEVELS } from '../src/physics/fem/realTimeEffort.js';

// Simulates a vsync-capped display: a frame takes max(refresh, GPU work),
// with GPU work proportional to Newton steps × MINRES iterations.
const simulate = (controller, refreshMs, msPerIteration, frames) => {
  for (let f = 0; f < frames; f++) {
    const [newton, minres] = controller.effort;
    controller.update(Math.max(refreshMs, newton * minres * msPerIteration));
  }
  return controller.effort;
};

describe('real-time solver effort', () => {
  it('starts at the cheapest level', () => {
    expect(new RealTimeEffort().effort).toEqual(EFFORT_LEVELS[0]);
  });

  it('settles on the most work that still fits the refresh interval', () => {
    // 60 Hz; 0.1 ms per Newton × MINRES iteration, so 160 iterations fit
    // in a frame: 2 × 80 does, 2 × 120 does not.
    const controller = new RealTimeEffort();
    expect(simulate(controller, 1000 / 60, 0.1, 3000)).toEqual([2, 80]);
  });

  it('climbs to the top level when everything fits', () => {
    expect(simulate(new RealTimeEffort(), 1000 / 60, 0.01, 2000)).toEqual([3, 120]);
  });

  it('stays at the cheapest level when even that is too slow', () => {
    expect(simulate(new RealTimeEffort(), 1000 / 60, 2, 2000)).toEqual([1, 20]);
  });

  it('ignores pauses', () => {
    const controller = new RealTimeEffort();
    for (let i = 0; i < 100; i++) controller.update(5000);
    expect(controller.samples).toHaveLength(0);
  });
});
