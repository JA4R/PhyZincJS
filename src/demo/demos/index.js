import { startRagdollScene } from './ragdoll.js';
import { startWindClothScene, setWindEnabled } from './windCloth.js';
import { startClothCollisionScene } from './clothCollision.js';
import { startClothTrampolineScene } from './clothTrampoline.js';
import { startHermiteHeartScene, setStrainColours, setCutaway } from './hermiteHeart.js';
import { startTLEDHeartScene } from './tledHeart.js';
import { startElectromechanicalHeartScene, setTensionColours } from './electromechanicalHeart.js';

// Every demo's start(mount, gravity, events) builds its scene paused and
// resolves to its PhyZinc instance; events.dismissHint() fades out its `hint`. Adding a demo is one module plus one entry here.
// Optional `toggles` add demo-specific switches to the control panel; each
// one's apply(phyZinc, checked) runs once the scene starts and on every change.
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
    ],
  },
  {
    key: 'fem-tled-heart',
    label: 'FEM 2: Explicit FE heart',
    start: startTLEDHeartScene,
    hint: 'GPU explicit hyperelastic FE: prescribed fibre tension, colour = displacement',
  },
  {
    key: 'fem-electromechanics',
    label: 'FEM 3: Electromechanics',
    start: startElectromechanicalHeartScene,
    hint: 'GPU electrophysiology drives contraction against valves and a windkessel aorta',
    toggles: [
      { key: 'tension', label: 'Show tension', defaultChecked: false, apply: setTensionColours },
    ],
  },
];
