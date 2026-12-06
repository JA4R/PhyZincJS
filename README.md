# PhyZincJS

PhyZincJS is a physics extension to [ZincJS](https://github.com/alan-wu/ZincJS), the three.js-based WebGPU viewer for models from the Auckland Bioengineering Institute (ABI) toolchain. It adds rigid-body dynamics, GPU cloth and GPU finite element soft-tissue mechanics to Zinc scenes, all running in the browser.

**Live demo:** <https://ja4r.github.io/PhyZincJS/> (deployed from `main`; it needs a browser with WebGPU, such as a recent Chrome or Edge).

## Mechanics

### Rigid bodies (Rapier)

`PhyZinc` (`src/phyZinc.js`) wraps the [Rapier](https://rapier.rs/) physics engine (WASM) and keeps Zinc objects in sync with their rigid bodies every frame.

- **Primitives:** spheres and boxes with density, friction and restitution (`addSphere`, `addBox`). There are also static floors and walls (`addFloor`, `addWalls`), drawn as planes, with trimesh colliders plus thin box proxies that the deformables can collide with.
- **Physics on Zinc models:** `addPhysicsToObject` gives any Zinc geometry a collider: a convex hull for dynamic bodies (falling back to a trimesh), or a trimesh for static ones. Models can be loaded from glTF (`loadGLTF`) or Zinc metadata (`importZincMetadata`).
- **Joints:** revolute (with angle limits) and spherical joints between bodies (`addJoint`). The anchor is placed automatically where the two bodies' bounding boxes overlap.
- **Interaction:** mouse dragging of dynamic bodies (they keep their release velocity, so they can be thrown), shooting spheres from the camera toward the pointer (`shootSphere`), and keyboard callbacks.
- **Scene helpers:** shadow-casting spot lights (`addSpotLight`), a frame-rate counter, pause, and dispose callbacks.

### GPU deformables

Deformables extend the `Deformable` base class (`src/physics/deformable.js`) and are registered with `phyZinc.addDeformable()`. PhyZinc then steps them after each Rapier step, passes them the current rigid colliders, and routes mouse dragging to them. Their state stays on the GPU, and the meshes read it directly in their shaders, so no positions are copied back to the CPU each frame.

**XPBD cloth** (`src/physics/pbdCloth.js`, `ClothPatch`): extended position-based dynamics on a particle grid, in WebGPU compute shaders.

- **Constraints:** stretch and bending distance constraints with compliance (inverse stiffness). Stiffness is therefore a material property rather than an artefact of the iteration count.
- **Pinning and wind:** corners, top corners, edges, or none; wind with gusts acting along the cloth normal.
- **Collisions:** with Rapier spheres, boxes, capsules and convex hulls, plus the floor proxies. Edge and face midpoints are tested as well as particles, so sharp corners can't poke through. Friction is included.
- **Two-way coupling:** impulses from the cloth on each body are summed on the GPU with fixed-point integer atomics and applied back to the Rapier bodies.
- **Dragging:** particles can be picked and dragged; textures are supported.

**Finite element soft tissue** (`src/physics/fem/`): five levels of a beating left ventricle, from GPU-evaluated cubic Hermite surfaces to an implicit, fully incompressible tricubic Hermite solver.

| Level                     | Method                                                                                 | Elements                                 |
| ------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1. Hermite heart          | Prescribed motion, Hermite basis evaluated on the GPU, coloured by strain              | 2 × 32 bicubic Hermite                   |
| 2. Explicit FE heart      | Total Lagrangian Explicit Dynamics (TLED), hyperelastic                                | 4,104 linear tets                        |
| 3. Electromechanics       | Level 2 plus monodomain electrophysiology, active tension and a windkessel circulation | 4,104 linear tets                        |
| 4. Explicit Hermite heart | Explicit dynamics, HRZ-lumped mass                                                     | 32 tricubic Hermite                      |
| 5. Implicit Hermite heart | Incompressible mixed displacement–pressure, Newton–MINRES, matrix-free                 | 32 tricubic Hermite + trilinear pressure |

See [docs/FEM_REPORT.md](docs/FEM_REPORT.md) for the methods, verification, results and related work.

## Demos

The demo app (`src/demo/`) is a React UI around a Zinc scene. Choose a demo from the control panel; every demo starts paused, so press **Resume**. **Restart** rebuilds the scene (and applies a changed gravity value). Demo-specific switches and dropdowns appear in the panel.

| Demo                                         | What it shows                                                                                                                                                       | Controls                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Ragdoll                                      | A glTF body turned into a jointed ragdoll (convex-hull parts, revolute knees and elbows, spherical joints elsewhere) falling into a walled box of spheres and boxes | Drag bodies                                                                                                 |
| Wind cloth                                   | A curtain pinned at its top corners in gusty wind                                                                                                                   | Space shoots a ball at the pointer; Wind toggle                                                             |
| Cloth collision                              | A free cloth draped over rigid bodies, with two-way coupling                                                                                                        | Drag bodies or cloth                                                                                        |
| Cloth trampoline                             | A cloth pinned at its corners that catches falling bodies                                                                                                           | Drag bodies or cloth                                                                                        |
| FEM 1: Hermite heart                         | Prescribed beat on Hermite surfaces, coloured by circumferential strain                                                                                             | Strain colours, cut-away, wireframe, element edges, fibre ribbons                                           |
| FEM 2: Explicit FE heart                     | GPU explicit hyperelastic FE, coloured by displacement                                                                                                              | Wireframe, fibre ribbons                                                                                    |
| FEM 3: Electromechanics                      | Activation wave, active tension and a live pressure–volume loop                                                                                                     | Show tension, wireframe, fibre ribbons                                                                      |
| FEM 4: Explicit Hermite heart                | FEM 2's problem on tricubic Hermite elements                                                                                                                        | Cut-away, wireframe, element edges, fibre ribbons                                                           |
| FEM 5: Implicit incompressible Hermite heart | Newton–MINRES on the GPU, with live solver residuals                                                                                                                | Solver effort (including _Real time (auto)_), heart rate, cut-away, wireframe, element edges, fibre ribbons |

**Units.** The rigid-body and cloth scenes use SI units (metres, seconds, kg). The FEM demos use mm, ms and mg, so stresses and pressures come out in kPa.

## Using PhyZinc

PhyZinc is currently used from source (there is no npm package yet). ZincJS is a peer dependency.

```js
import Zinc from 'zincjs';
import { PhyZinc } from './src/phyZinc.js';

const phyZinc = new PhyZinc();
await phyZinc.initialise(); // loads Rapier (WASM)
const renderer = new Zinc.Renderer(container, window);
await phyZinc.attach(renderer);
phyZinc.startNewScene('example');
phyZinc.setGravity(-9.81); // along z

phyZinc.addFloor([0, 0, -1], [3, 3]);
phyZinc.addSphere([0, 0, 1], 0.2, 32, 32, /* density */ 50);
phyZinc.startSimulation(); // render loop, physics stepping, mouse dragging
```

Scenes loaded with `loadGLTF` or `importZincMetadata` start the simulation automatically once the download completes. For deformables, see the demo modules in `src/demo/demos/`, for example `windCloth.js` (cloth) and `hermiteImplicitHeart.js` (FEM).

## Getting started

Requires Node 24 (Vite 8 does not run on older Node) and a WebGPU-capable browser.

```sh
npm install
npm run serve                 # dev server on http://localhost:7000
npx vite build                # production build into dist/
npm test                      # unit tests in test/ (FEM CPU modules)
npm run format                # Prettier
```

Pushes to `main` build and deploy the demo to GitHub Pages (`.github/workflows/deploy.yml`).

## Project layout

```
src/
  phyZinc.js          PhyZinc: Rapier integration, scene helpers, interaction
  physics/
    rapier.js         Rapier loader
    deformable.js     Deformable base class (the interface PhyZinc steps)
    pbdCloth.js       GPU XPBD cloth (ClothPatch)
    fem/              GPU finite element solvers and meshes
  demo/
    main.tsx          React app: demo selection, controls, overlays
    Scene.tsx         Hosts one demo's PhyZinc instance
    ControlPanel.tsx  Config-driven control panel
    demos/            One module per demo, plus the registry (index.js)
test/                 Vitest unit tests for the CPU modules
docs/FEM_REPORT.md    Technical report on the FEM work
public/               Models used by the demos (glTF body, Zinc metadata)
```

## License

Copyright (C) 2024-2026 Alan Wu

PhyZincJS is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for details.

Source files carry an `SPDX-License-Identifier: GPL-3.0-or-later` header.

## AI-assisted development

The physics modules, their demos and tests, and [docs/FEM_REPORT.md](docs/FEM_REPORT.md) were developed with the help of an AI coding assistant (Anthropic's Claude, through Claude Code), working under the author's direction. The GPU solvers were checked against double-precision CPU reference implementations, and the CPU modules have unit tests (`npm test`).
