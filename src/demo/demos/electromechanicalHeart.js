// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { PhyZinc } from '../../phyZinc.js';
import {
  ElectromechanicalLV,
  ElectromechanicsOptions,
} from '../../physics/fem/electromechanics.js';
import { buildLVTetMesh } from '../../physics/fem/leftVentricle.js';
import { setLVCamera } from './femHelpers.js';
import { createPVLoopOverlay } from './pvLoopOverlay.js';

const KPA_TO_MMHG = 7.50062;

// FEM level 3: the level 2 solver driven by GPU electrophysiology. An
// activation wave spreads from the apical endocardium, the local potential
// drives active tension, and the cavity is coupled to valves and a
// windkessel aorta, so the pressure-volume loop (bottom right) is an output.
// Colour shows membrane potential, or active tension with the toggle.
export async function startElectromechanicalHeartScene(mount) {
  const phyZinc = new PhyZinc();
  phyZinc.pause(true);
  const renderer = new Zinc.Renderer(mount, window);
  await phyZinc.attach(renderer);
  const scene = phyZinc.startNewScene('electromechanical-heart');

  const mesh = buildLVTetMesh({ nCirc: 24, nLong: 10, nWall: 3 });
  const options = ElectromechanicsOptions({ mechanics: { substepsPerFrame: 40 } });
  const heart = new ElectromechanicalLV(renderer, mesh, options);
  await heart.initialise();
  phyZinc.addDeformable(heart, 'lv-electromechanics');

  // Plots the GPU circulation state; one readback in flight at a time.
  const overlay = createPVLoopOverlay(mount, options.cycleLength * 2);
  phyZinc.addDisposeCallback(overlay.dispose);
  renderer.addPreRenderCallbackFunction(() => {
    if (phyZinc.isPaused()) return;
    heart.readCirculation().then((c) => {
      if (!c) return;
      overlay.add({
        time: c.time,
        volume: c.volume / 1000,
        pressure: c.lvPressure * KPA_TO_MMHG,
        aorticPressure: c.aorticPressure * KPA_TO_MMHG,
      });
    });
  });

  phyZinc.startSimulation();
  setLVCamera(scene);
  return phyZinc;
}

export function setTensionColours(phyZinc, enabled) {
  phyZinc.getDeformables()[0]?.setColourField(enabled ? 'tension' : 'potential');
}
