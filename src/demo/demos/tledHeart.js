// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { PhyZinc } from '../../phyZinc.js';
import { TLEDSolid, TLEDOptions } from '../../physics/fem/tledSolid.js';
import { buildLVTetMesh, beatActivation } from '../../physics/fem/leftVentricle.js';
import { setLVCamera } from './femHelpers.js';

// Beat period and peak active fibre tension (2nd Piola-Kirchhoff, kPa).
const PERIOD = 800;
const PEAK_TENSION = 30;
// Constant cavity (preload) pressure, ramped up over the first FILL_TIME ms
// before the first beat starts.
const CAVITY_PRESSURE = 1.0;
const FILL_TIME = 300;

// FEM level 2: the LV wall as ~4,000 linear tets, solved on the GPU with
// explicit hyperelastic dynamics (TLED). The beat is a prescribed, uniform
// active fibre tension against a constant cavity pressure, with the base held
// fixed. Colour shows displacement from the unloaded shape.
export async function startTLEDHeartScene(mount) {
  const phyZinc = new PhyZinc();
  phyZinc.pause(true);
  const renderer = new Zinc.Renderer(mount, window);
  await phyZinc.attach(renderer);
  const scene = phyZinc.startNewScene('tled-heart');

  const mesh = buildLVTetMesh({ nCirc: 24, nLong: 10, nWall: 3 });
  const options = TLEDOptions({
    fixedNodes: mesh.baseNodes,
    substepsPerFrame: 40,
    colourRange: 18,
  });
  const solid = new TLEDSolid(renderer, mesh, options);
  solid.beforeFrame = () => {
    const t = solid.time;
    solid.setCavityPressure(CAVITY_PRESSURE * Math.min(t / FILL_TIME, 1));
    const phase = t < FILL_TIME ? 0 : ((t - FILL_TIME) % PERIOD) / PERIOD;
    solid.setActiveTension(PEAK_TENSION * beatActivation(phase));
  };
  await solid.initialise();
  phyZinc.addDeformable(solid, 'lv-tled');
  phyZinc.startSimulation();
  setLVCamera(scene);
  return phyZinc;
}
