// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { startRagdollScene } from './ragdoll.js';
import { setWireframe, setElementEdges, setFibreRibbons } from './femHelpers.js';
import { startWindClothScene, setWindEnabled } from './windCloth.js';
import { startClothCollisionScene } from './clothCollision.js';
import { startClothTrampolineScene } from './clothTrampoline.js';
import { startHermiteHeartScene, setStrainColours, setCutaway } from './hermiteHeart.js';
import { startTLEDHeartScene } from './tledHeart.js';
import { startElectromechanicalHeartScene, setTensionColours } from './electromechanicalHeart.js';
import { startHermiteExplicitHeartScene, hermiteCutaway } from './hermiteExplicitHeart.js';
import {
  startHermiteImplicitHeartScene,
  setSolverEffort,
  SOLVER_EFFORT_OPTIONS,
  setHeartRate,
  HEART_RATE_OPTIONS,
} from './hermiteImplicitHeart.js';

// Every demo's start(mount, gravity, events) builds its scene paused and
// resolves to its PhyZinc instance; events.dismissHint() fades out its `hint`. Adding a demo is one module plus one entry here.
// Optional `toggles` add demo-specific switches to the control panel; each
// one's apply(phyZinc, checked) runs once the scene starts and on every change.
// Optional `selects` add dropdowns the same way, with apply(phyZinc, value).
export const DEMOS = [
  { key: 'ragdoll', label: 'Ragdoll', start: startRagdollScene },
  {
    key: 'wind-cloth',
    label: 'Wind cloth',
    start: startWindClothScene,
    hint: 'Press Space to shoot a ball at the mouse pointer',
    toggles: [{ key: 'wind', label: 'Wind', defaultChecked: true, apply: setWindEnabled }],
  },
  { key: 'cloth-collision', label: 'Cloth collision', start: startClothCollisionScene },
  { key: 'cloth-trampoline', label: 'Cloth trampoline', start: startClothTrampolineScene },
  {
    key: 'fem-hermite-heart',
    label: 'FEM 1: Hermite heart',
    start: startHermiteHeartScene,
    hint: 'Prescribed motion on 64 cubic Hermite elements, coloured by circumferential strain',
    toggles: [
      { key: 'strain', label: 'Strain colours', defaultChecked: true, apply: setStrainColours },
      { key: 'cutaway', label: 'Cut-away', defaultChecked: true, apply: setCutaway },
      { key: 'wireframe', label: 'Wireframe', defaultChecked: false, apply: setWireframe },
      { key: 'fibres', label: 'Fibre ribbons', defaultChecked: false, apply: setFibreRibbons },
      { key: 'edges', label: 'Element edges', defaultChecked: true, apply: setElementEdges },
    ],
  },
  {
    key: 'fem-tled-heart',
    label: 'FEM 2: Explicit FE heart',
    start: startTLEDHeartScene,
    hint: 'GPU explicit hyperelastic FE: prescribed fibre tension, colour = displacement',
    toggles: [
      { key: 'wireframe', label: 'Wireframe', defaultChecked: false, apply: setWireframe },
      { key: 'fibres', label: 'Fibre ribbons', defaultChecked: false, apply: setFibreRibbons },
    ],
  },
  {
    key: 'fem-electromechanics',
    label: 'FEM 3: Electromechanics',
    start: startElectromechanicalHeartScene,
    hint: 'GPU electrophysiology drives contraction against valves and a windkessel aorta',
    toggles: [
      { key: 'tension', label: 'Show tension', defaultChecked: false, apply: setTensionColours },
      { key: 'wireframe', label: 'Wireframe', defaultChecked: false, apply: setWireframe },
      { key: 'fibres', label: 'Fibre ribbons', defaultChecked: false, apply: setFibreRibbons },
    ],
  },
  {
    key: 'fem-hermite-explicit',
    label: 'FEM 4: Explicit Hermite heart',
    start: startHermiteExplicitHeartScene,
    hint: 'FEM 2 loads on 32 tricubic Hermite elements, solved explicitly on the GPU',
    toggles: [
      { key: 'cutaway', label: 'Cut-away', defaultChecked: true, apply: hermiteCutaway(8) },
      { key: 'wireframe', label: 'Wireframe', defaultChecked: false, apply: setWireframe },
      { key: 'fibres', label: 'Fibre ribbons', defaultChecked: false, apply: setFibreRibbons },
      { key: 'edges', label: 'Element edges', defaultChecked: true, apply: setElementEdges },
    ],
  },
  {
    key: 'fem-hermite-implicit',
    label: 'FEM 5: Implicit incompressible Hermite heart',
    start: startHermiteImplicitHeartScene,
    hint: 'Incompressible, quasi-static: Newton with GPU MINRES each frame',
    toggles: [
      { key: 'cutaway', label: 'Cut-away', defaultChecked: true, apply: hermiteCutaway(8) },
      { key: 'wireframe', label: 'Wireframe', defaultChecked: false, apply: setWireframe },
      { key: 'fibres', label: 'Fibre ribbons', defaultChecked: false, apply: setFibreRibbons },
      { key: 'edges', label: 'Element edges', defaultChecked: true, apply: setElementEdges },
    ],
    selects: [
      {
        key: 'effort',
        label: 'Solver effort per frame',
        options: SOLVER_EFFORT_OPTIONS,
        defaultValue: '2x40',
        apply: setSolverEffort,
      },
      {
        key: 'heartRate',
        label: 'Heart rate',
        options: HEART_RATE_OPTIONS,
        defaultValue: '75',
        apply: setHeartRate,
      },
    ],
  },
];
