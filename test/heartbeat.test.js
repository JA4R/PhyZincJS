// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { describe, expect, it } from 'vitest';
import {
  HeartbeatClock,
  beatActivation,
  systoleDuration,
} from '../src/physics/fem/leftVentricle.js';

// Counts systole onsets over `ms`, stepping by dt.
const countBeats = (clock, ms, dt = 8) => {
  let beats = 0;
  let wasResting = clock.activation() === 0;
  for (let t = 0; t < ms; t += dt) {
    clock.advance(dt);
    const inSystole = clock.systoleProgress !== null;
    if (inSystole && wasResting) beats++;
    wasResting = !inSystole;
  }
  return beats;
};

describe('heartbeat clock', () => {
  it('beats at the requested rate', () => {
    for (const bpm of [50, 75, 120, 150]) {
      expect(countBeats(new HeartbeatClock(bpm), 60000)).toBeCloseTo(bpm, -0.5);
    }
  });

  it('matches the fixed 800 ms beat at 75 bpm', () => {
    const clock = new HeartbeatClock(75);
    clock.advance(0.55 * 800); // rest through diastole to the start of systole
    for (let t = 0; t < 360; t += 4) {
      expect(clock.advance(4)).toBeCloseTo(beatActivation((t + 4) / 800, 0.45), 6);
    }
  });

  it('shortens systole less than diastole at faster rates', () => {
    expect(systoleDuration(800)).toBeCloseTo(360, 6);
    expect(systoleDuration(400) / 360).toBeGreaterThan(0.5);
    expect(systoleDuration(400)).toBeCloseTo(360 / Math.SQRT2, 6);
  });

  it('changes rate without a jump in activation', () => {
    const clock = new HeartbeatClock(60);
    clock.advance(1000 - systoleDuration(1000) + 100); // 100 ms into systole
    const before = clock.activation();
    clock.setRate(150);
    expect(clock.advance(0.001)).toBeCloseTo(before, 3);
  });

  it('waits for the initial delay before the first beat', () => {
    const clock = new HeartbeatClock(75, 300);
    expect(clock.advance(300 + 800 - 360 - 1)).toBe(0);
    expect(clock.advance(50)).toBeGreaterThan(0);
  });
});
