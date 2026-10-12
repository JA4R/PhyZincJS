// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { PhyZinc } from '../../phyZinc.js';
import {
  HermiteExplicitSolid,
  HermiteExplicitOptions,
} from '../../physics/fem/hermiteExplicitSolid.js';
import { buildLVTricubicMesh } from '../../physics/fem/tricubicHermite.js';
import { beatActivation } from '../../physics/fem/leftVentricle.js';
import { setLVCamera } from './femHelpers.js';

// Same prescribed loads as FEM level 2 (tledHeart.js), for comparison.
const PERIOD = 800;
const PEAK_TENSION = 30;
const CAVITY_PRESSURE = 1.0;
const FILL_TIME = 300;

// FEM level 4: the level 2 problem on 8 × 4 × 1 tricubic Hermite elements,
// solved on the GPU with explicit dynamics, and drawn as the smooth Hermite
// surfaces themselves. Colour shows displacement from the unloaded shape.
export async function startHermiteExplicitHeartScene(mount) {
  const phyZinc = new PhyZinc();
  phyZinc.pause(true);
  const renderer = new Zinc.Renderer(mount, window);
  await phyZinc.attach(renderer);
  const scene = phyZinc.startNewScene('hermite-explicit-heart');

  const mesh = buildLVTricubicMesh({ nCirc: 8, nLong: 4, nWall: 1 });
  const solid = new HermiteExplicitSolid(renderer, mesh, HermiteExplicitOptions());
  solid.beforeFrame = () => {
    const t = solid.time;
    solid.setCavityPressure(CAVITY_PRESSURE * Math.min(t / FILL_TIME, 1));
    const phase = t < FILL_TIME ? 0 : ((t - FILL_TIME) % PERIOD) / PERIOD;
    solid.setActiveTension(PEAK_TENSION * beatActivation(phase));
  };
  await solid.initialise();
  phyZinc.addDeformable(solid, 'lv-hermite-explicit');
  phyZinc.startSimulation();
  setLVCamera(scene);
  return phyZinc;
}

// Hides the epicardial and base patches facing the camera (-y), so the
// endocardium shows through.
export const hermiteCutaway = (nCirc) => (phyZinc, enabled) => {
  phyZinc
    .getDeformables()[0]
    ?.setPatchVisibility(
      ({ type, i }) => !enabled || type === 0 || !(i >= (5 * nCirc) / 8 && i <= (6 * nCirc) / 8),
    );
};
