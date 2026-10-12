// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { PhyZinc } from '../../phyZinc.js';
import {
  HermiteImplicitSolid,
  HermiteImplicitOptions,
} from '../../physics/fem/hermiteImplicitSolid.js';
import { buildLVTricubicMesh } from '../../physics/fem/tricubicHermite.js';
import { HeartbeatClock } from '../../physics/fem/leftVentricle.js';
import { setLVCamera } from './femHelpers.js';
import { createStatusOverlay } from './statusOverlay.js';

// Same prescribed loads as FEM levels 2 and 4 (at 75 bpm), for comparison.
const PEAK_TENSION = 30;
const CAVITY_PRESSURE = 1.0;
const FILL_TIME = 300;
const DEFAULT_HEART_RATE = 75;

// Solver effort, as "Newton steps × MINRES iterations" per frame, or
// 'realtime': physiological time follows the clock and the effort adapts to
// the most the GPU can do at the display's frame rate.
export const SOLVER_EFFORT_OPTIONS = [
  { value: 'realtime', label: 'Real time (auto)' },
  ...['1x40', '2x40', '2x80', '2x120', '3x120'].map((value) => {
    const [newton, minres] = value.split('x');
    return { value, label: `${newton} Newton × ${minres} MINRES` };
  }),
];

export function setSolverEffort(phyZinc, value) {
  const solid = phyZinc.getDeformables()[0];
  if (!solid) return;
  if (value === 'realtime') {
    solid.setRealTime(true);
    return;
  }
  solid.setRealTime(false);
  solid.applyEffort(value.split('x').map(Number));
}

export const HEART_RATE_OPTIONS = [50, 60, 75, 90, 120, 150].map((bpm) => ({
  value: String(bpm),
  label: `${bpm} bpm`,
}));

// Takes effect smoothly, mid-beat if need be (see HeartbeatClock).
export function setHeartRate(phyZinc, value) {
  phyZinc.getDeformables()[0]?.heartbeat?.setRate(Number(value));
}

// FEM level 5: the same LV as level 4, but fully incompressible and
// quasi-static, solved implicitly on the GPU (Newton, with MINRES on the
// mixed displacement-pressure system). The overlay shows the solver's
// residuals, read back from the GPU.
export async function startHermiteImplicitHeartScene(mount) {
  const phyZinc = new PhyZinc();
  phyZinc.pause(true);
  const renderer = new Zinc.Renderer(mount, window);
  await phyZinc.attach(renderer);
  const scene = phyZinc.startNewScene('hermite-implicit-heart');

  const mesh = buildLVTricubicMesh({ nCirc: 8, nLong: 4, nWall: 1 });
  const solid = new HermiteImplicitSolid(renderer, mesh, HermiteImplicitOptions());
  // The first beat starts after the cavity has filled.
  solid.heartbeat = new HeartbeatClock(DEFAULT_HEART_RATE, FILL_TIME);
  solid.beforeFrame = () => {
    solid.setCavityPressure(CAVITY_PRESSURE * Math.min(solid.time / FILL_TIME, 1));
    solid.setActiveTension(PEAK_TENSION * solid.heartbeat.advance(solid.getFrameTime()));
  };
  await solid.initialise();
  phyZinc.addDeformable(solid, 'lv-hermite-implicit');

  const overlay = createStatusOverlay(mount);
  phyZinc.addDisposeCallback(overlay.dispose);
  overlay.set([['Press Resume to start', '']]);
  renderer.addPreRenderCallbackFunction(() => {
    if (phyZinc.isPaused()) return;
    solid.readSolverState().then((s) => {
      if (!s) return;
      overlay.set([
        ['t', `${(solid.time / 1000).toFixed(2)} s`],
        [
          'heart rate',
          `${solid.heartbeat.bpm} bpm (systole ${solid.heartbeat.systole.toFixed(0)} ms)`,
        ],
        [
          'solver effort',
          `${solid.getEffort().join(' Newton × ')} MINRES${solid.isRealTime() ? ' (auto)' : ''}`,
        ],
        ['step per frame', `${solid.getFrameTime().toFixed(1)} ms`],
        ['speed vs real time', `${solid.speed.toFixed(2)}×`],
        ['cavity volume', `${(s.volume / 1000).toFixed(1)} mL`],
        ['Newton residual', s.residual.toExponential(1)],
        ['MINRES rel. residual', s.linearResidual.toExponential(1)],
        ['line-search step', String(s.stepLength)],
        ['GPU dispatches/frame', String(solid.dispatchesPerFrame)],
      ]);
    });
  });

  phyZinc.startSimulation();
  setLVCamera(scene);
  return phyZinc;
}
