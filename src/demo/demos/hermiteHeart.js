// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { PhyZinc } from '../../phyZinc.js';
import { HermiteSurface, HermiteSurfaceOptions } from '../../physics/fem/hermiteSurface.js';
import { buildLVHermiteKeyframes } from '../../physics/fem/leftVentricle.js';
import { bicubicFibreSamples } from '../../physics/fem/fibreSamples.js';
import { setLVCamera } from './femHelpers.js';

const N_CIRC = 8;
const N_LONG = 4;

// FEM level 1: a left ventricle as 2 × 8 × 4 bicubic Hermite elements (endo-
// and epicardium) with prescribed beating motion, evaluated on the GPU every
// frame and coloured by circumferential Green strain. Nothing is solved; it
// shows the GPU basis-function evaluation that the solved levels build on.
export async function startHermiteHeartScene(mount) {
  const phyZinc = new PhyZinc();
  phyZinc.pause(true);
  const renderer = new Zinc.Renderer(mount, window);
  await phyZinc.attach(renderer);
  const scene = phyZinc.startNewScene('hermite-heart');

  const model = buildLVHermiteKeyframes({ nCirc: N_CIRC, nLong: N_LONG, keyframes: 32 });
  const [endo] = model.surfaces;
  const colours = Array.from({ length: model.elementCount }, (_, e) =>
    e < endo.firstElement + endo.elementCount ? [0.85, 0.55, 0.5] : [0.75, 0.25, 0.3],
  );
  const fibres = bicubicFibreSamples(model.elementCount, model.keyframes[0]);
  const surface = new HermiteSurface(
    renderer,
    HermiteSurfaceOptions(model.elementCount, model.keyframes, 1.0, 16, 0.3, colours, fibres),
  );
  await surface.initialise();
  phyZinc.addDeformable(surface, 'lv-hermite');
  phyZinc.startSimulation();
  setLVCamera(scene);
  return phyZinc;
}

const surfaceOf = (phyZinc) => phyZinc.getDeformables()[0];

export function setStrainColours(phyZinc, enabled) {
  surfaceOf(phyZinc)?.setColourMode(enabled ? 'xi1' : 'none');
}

// Hides a window of epicardial elements facing the camera, so the
// endocardium is visible through it.
export function setCutaway(phyZinc, enabled) {
  const perSurface = N_CIRC * N_LONG;
  surfaceOf(phyZinc)?.setElementVisibility((e) => {
    if (!enabled || e < perSurface) return true;
    const i = (e - perSurface) % N_CIRC;
    const j = Math.floor((e - perSurface) / N_CIRC);
    // θ = 3π/2 (i = 6 of 8) faces the camera on -y.
    return !(i >= 5 && i <= 6 && j >= 1);
  });
}
