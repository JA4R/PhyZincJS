// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { Deformable } from '../deformable.js';
import {
  LOCAL_DOFS,
  assembleStiffness,
  lumpedMasses,
  stiffnessRowBounds,
} from './tricubicHermite.js';
import { compressibleFirstPiola } from './materialTSL.js';
import {
  createGatherBuffers,
  createMeshBuffers,
  createSurfaceRenderer,
  interpolateElement,
  vec4Buffer,
} from './hermiteGPU.js';
const THREE = Zinc.THREE;
const { Fn, attributeArray, instanceIndex, uniform, vec3, vec4, float, int, If, Loop } = THREE.TSL;

// Explicit time step as a fraction of the Gershgorin stability limit.
const TIME_STEP_SAFETY = 0.9;
// Fibre stiffening raises the stiffness above its reference value; mass
// scaling assumes this much stiffer tissue.
const STIFFENING_ALLOWANCE = 3;

// FEM level 4: explicit hyperelastic dynamics on tricubic Hermite elements
// (buildLVTricubicMesh), on the GPU. Same material, loads and units as
// TLEDSolid (level 2), but each of the 32 elements carries 64 vector DOFs
// (nodal values and derivatives) and is integrated at 4 × 4 × 4 Gauss
// points, so the wall is C1-smooth and does not lock like linear tets.
//
// Each substep:
//   stress        per (element, Gauss point): F from the ξ-derivatives of
//                 the 64 local DOFs, P, and G_j = w det Σ_m ∂ξ_j/∂X_m P_m
//   element force per (element, local DOF): f_a = -Σ_g Σ_j ∂N_a/∂ξ_j G_j
//   face pressure per (endocardial face, Gauss point): p (x,1 × x,2) w
//   face force    per (face, local DOF): Σ_g N_a (face pressure)
//   DOF update    per global DOF: gathers its slots, damped central
//                 difference with HRZ-lumped (and, where needed, scaled) mass
//
// Hermite derivative DOFs have little mass and high stiffness, which would
// force a tiny step; their masses are raised only as far as the
// Gershgorin bound needs for `timeStep` (selective mass scaling), which
// adds well under 1% to the total mass.
const HermiteExplicitOptions = function (options = {}) {
  return {
    shearModulus: options.shearModulus ?? 3,
    bulkModulus: options.bulkModulus ?? 50,
    fibreStiffness: options.fibreStiffness ?? 10,
    fibreExponent: options.fibreExponent ?? 10,
    density: options.density ?? 1,
    timeStep: options.timeStep ?? 0.1,
    damping: options.damping ?? 0.05,
    substepsPerFrame: options.substepsPerFrame ?? 40,
    samples: options.samples ?? 10,
    colourRange: options.colourRange ?? 18,
  };
};

class HermiteExplicitSolid extends Deformable {
  // mesh: from buildLVTricubicMesh.
  constructor(renderer, mesh, options) {
    super();
    const opts = HermiteExplicitOptions(options);
    const material = {
      shearModulus: opts.shearModulus,
      bulkModulus: opts.bulkModulus,
      fibreStiffness: opts.fibreStiffness,
      fibreExponent: opts.fibreExponent,
    };
    const E = mesh.elementCount;
    const G = mesh.gauss.points.length;
    const faceCount = mesh.endoElements.length;
    const FG = mesh.faceGauss.points.length;

    // Masses: HRZ lumping, then scaled up where the stiffness row bound
    // needs it for the requested step.
    const masses = lumpedMasses(mesh, opts.density);
    const { K } = assembleStiffness(mesh, mesh.reference, null, 0, material, 'compressible');
    const bounds = stiffnessRowBounds(mesh, K);
    let scaledDofs = 0;
    let addedMass = 0;
    const totalMass = masses.reduce((sum, m) => sum + m, 0);
    const inverseMass = attributeArray(mesh.dofCount, 'float');
    for (let i = 0; i < mesh.dofCount; i++) {
      const bound = Math.max(bounds[3 * i], bounds[3 * i + 1], bounds[3 * i + 2]);
      const needed = STIFFENING_ALLOWANCE * (opts.timeStep / (2 * TIME_STEP_SAFETY)) ** 2 * bound;
      if (needed > masses[i]) {
        scaledDofs++;
        addedMass += needed - masses[i];
        masses[i] = needed;
      }
      inverseMass.value.array[i] = mesh.fixed[i] ? 0 : 1 / masses[i];
    }

    const buffers = createMeshBuffers(mesh);
    const dofs = vec4Buffer(mesh.dofCount, mesh.reference);
    const reference = vec4Buffer(mesh.dofCount, mesh.reference);
    const velocity = attributeArray(mesh.dofCount, 'vec4');
    const gather = createGatherBuffers(mesh);
    const forces = attributeArray(gather.slotCount, 'vec4');
    // Per (element, Gauss point): G_0, G_1, G_2.
    const gpStress = attributeArray(E * G * 3, 'vec4');
    // Per (face, Gauss point): pressure load p (x,1 × x,2) w (xyz) and the
    // cavity volume contribution (w).
    const faceLoad = attributeArray(faceCount * FG, 'vec4');
    // [volume (mm³), pressure (kPa), -, -].
    const cavityState = attributeArray(1, 'vec4');

    const dtU = uniform(opts.timeStep, 'float');
    const dampingU = uniform(opts.damping, 'float');
    const activeTensionU = uniform(0, 'float');
    const pressureU = uniform(0, 'float');
    const materialU = {
      mu: uniform(opts.shearModulus, 'float'),
      kappa: uniform(opts.bulkModulus, 'float'),
      fibreStiffness: uniform(opts.fibreStiffness, 'float'),
      fibreExponent: uniform(opts.fibreExponent, 'float'),
    };
    const origin = vec3(...mesh.cavityOrigin);

    const stressKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const e = index.div(int(G));
      const g = index.mod(int(G));
      const [d1, d2, d3] = interpolateElement(
        buffers.elementDofs,
        dofs,
        buffers.volumeTable,
        e,
        g.mul(int(LOCAL_DOFS)),
        ['y', 'z', 'w'],
      );
      const base = index.mul(int(4));
      const rows = [0, 1, 2].map((j) => buffers.gpData.element(base.add(int(j))).toVar());
      const f0 = buffers.gpData.element(base.add(int(3))).xyz;
      // F column m = Σ_j ∂x/∂ξ_j ∂ξ_j/∂X_m.
      const F = ['x', 'y', 'z'].map((m) =>
        d1.mul(rows[0][m]).add(d2.mul(rows[1][m])).add(d3.mul(rows[2][m])).toVar(),
      );
      const P = compressibleFirstPiola(F, f0, activeTensionU, materialU);
      const wdet = rows[0].w;
      for (let j = 0; j < 3; j++) {
        const Gj = P[0].mul(rows[j].x).add(P[1].mul(rows[j].y)).add(P[2].mul(rows[j].z));
        gpStress.element(index.mul(int(3)).add(int(j))).assign(vec4(Gj.mul(wdet), 0));
      }
    })().compute(E * G);

    const elementForceKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const e = index.div(int(LOCAL_DOFS));
      const a = index.mod(int(LOCAL_DOFS));
      const force = vec3(0, 0, 0).toVar();
      Loop({ start: int(0), end: int(G), type: 'int', condition: '<', name: 'g' }, ({ g }) => {
        const t = buffers.volumeTable.element(g.mul(int(LOCAL_DOFS)).add(a)).toVar();
        const s = e.mul(int(G)).add(g).mul(int(3)).toVar();
        force.addAssign(
          gpStress
            .element(s)
            .xyz.mul(t.y)
            .add(gpStress.element(s.add(int(1))).xyz.mul(t.z))
            .add(gpStress.element(s.add(int(2))).xyz.mul(t.w)),
        );
      });
      forces.element(index).assign(vec4(force.negate(), 0));
    })().compute(E * LOCAL_DOFS);

    const facePressureKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const f = index.div(int(FG));
      const g = index.mod(int(FG));
      const e = buffers.endoElements.element(f);
      const tableBase = g.mul(int(LOCAL_DOFS)).toVar();
      const [x, x1, x2] = interpolateElement(
        buffers.elementDofs,
        dofs,
        buffers.faceTable,
        e,
        tableBase,
        ['x', 'y', 'z'],
      );
      // x,1 × x,2 points out of the cavity, into the wall.
      const n = x1.cross(x2).mul(buffers.faceTable.element(tableBase).w).toVar();
      faceLoad.element(index).assign(vec4(n.mul(pressureU), x.sub(origin).dot(n).div(3)));
    })().compute(faceCount * FG);

    const faceForceKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const f = index.div(int(LOCAL_DOFS));
      const a = index.mod(int(LOCAL_DOFS));
      const force = vec3(0, 0, 0).toVar();
      Loop({ start: int(0), end: int(FG), type: 'int', condition: '<', name: 'g' }, ({ g }) => {
        const N = buffers.faceTable.element(g.mul(int(LOCAL_DOFS)).add(a)).x;
        force.addAssign(faceLoad.element(f.mul(int(FG)).add(g)).xyz.mul(N));
      });
      forces.element(index.add(int(E * LOCAL_DOFS))).assign(vec4(force, 0));
    })().compute(faceCount * LOCAL_DOFS);

    const dofKernel = Fn(() => {
      const i = instanceIndex.toInt();
      const w = inverseMass.element(i);
      If(w.greaterThan(0), () => {
        const force = vec3(0, 0, 0).toVar();
        Loop(
          {
            start: gather.offsets.element(i),
            end: gather.offsets.element(i.add(int(1))),
            type: 'int',
            condition: '<',
            name: 'slot',
          },
          ({ slot }) => {
            force.addAssign(forces.element(gather.slots.element(slot)).xyz);
          },
        );
        const v = velocity
          .element(i)
          .xyz.add(force.mul(w).mul(dtU))
          .mul(float(1).sub(dampingU.mul(dtU)))
          .toVar();
        velocity.element(i).assign(vec4(v, 0));
        dofs.element(i).assign(vec4(dofs.element(i).xyz.add(v.mul(dtU)), 0));
      });
    })().compute(mesh.dofCount);

    // Once per frame: the cavity volume from the last substep's face loads.
    const volumeKernel = Fn(() => {
      const volume = float(0).toVar();
      Loop(
        { start: int(0), end: int(faceCount * FG), type: 'int', condition: '<', name: 'q' },
        ({ q }) => {
          volume.addAssign(faceLoad.element(q).w);
        },
      );
      cavityState.element(0).assign(vec4(volume, pressureU, 0, 0));
    })().compute(1);

    const surface = createSurfaceRenderer(
      mesh,
      buffers,
      dofs,
      reference,
      opts.samples,
      opts.colourRange,
    );

    const substep = [
      stressKernel,
      elementForceKernel,
      facePressureKernel,
      faceForceKernel,
      dofKernel,
    ];
    const frameNodes = [];
    for (let s = 0; s < opts.substepsPerFrame; s++) frameNodes.push(...substep);
    frameNodes.push(volumeKernel, surface.kernel);

    this.mesh = surface.mesh;
    this.surface = surface;
    this.renderer = renderer;
    this.options = opts;
    this.frameNodes = frameNodes;
    this.time = 0;
    this.scaledDofs = scaledDofs;
    this.addedMassFraction = addedMass / totalMass;
    this.buffers = { dofs, reference, velocity, cavityState };
    this.uniforms = { activeTension: activeTensionU, pressure: pressureU };
    this.cavityReadPending = false;
    this.pickingEnabled = false;
  }

  async initialise() {
    await this.renderer.getThreeJSRenderer().computeAsync(this.surface.kernel);
  }

  setPickingEnabled() {}

  // Simulated time advanced per rendered frame, in ms.
  getFrameTime() {
    return this.options.timeStep * this.options.substepsPerFrame;
  }

  // Called before each frame's substeps, e.g. to set prescribed loads.
  beforeFrame() {}

  step() {
    this.beforeFrame();
    this.renderer.getThreeJSRenderer().compute(this.frameNodes);
    if (this.surface.fibreRibbonsVisible()) {
      this.renderer.getThreeJSRenderer().compute(this.surface.ribbonKernel);
    }
    this.time += this.getFrameTime();
  }

  setActiveTension(kPa) {
    this.uniforms.activeTension.value = kPa;
  }

  setCavityPressure(kPa) {
    this.uniforms.pressure.value = kPa;
  }

  // Shows only the surface patches for which visible({ type, i, j }) is
  // true (type 0 endo, 1 epi, 2 base).
  setPatchVisibility(visible) {
    this.surface.setPatchVisibility(visible);
  }

  // Draws the surface as triangle edges instead of filled triangles.
  setWireframe(enabled) {
    this.surface.setWireframe(enabled);
  }

  // Draws the element boundaries (ξ = 0 / 1 curves) over the surface.
  setElementEdges(enabled) {
    this.surface.setElementEdges(enabled);
  }

  // Shows short ribbons along the current fibre direction on the endo- and
  // epicardium, coloured by fibre stretch. Updated each frame while shown.
  setFibreRibbons(enabled) {
    this.surface.setFibreRibbons(enabled);
    if (enabled) this.renderer.getThreeJSRenderer().compute(this.surface.ribbonKernel);
  }

  // Resolves to { volume (mm³), pressure (kPa) } from the GPU, or null
  // before the first step (the buffer isn't on the GPU yet) or while a
  // readback is already in flight.
  async readCavityState() {
    if (this.cavityReadPending || this.time === 0) return null;
    this.cavityReadPending = true;
    try {
      const data = new Float32Array(
        await this.renderer
          .getThreeJSRenderer()
          .getArrayBufferAsync(this.buffers.cavityState.value),
      );
      return { volume: data[0], pressure: data[1] };
    } finally {
      this.cavityReadPending = false;
    }
  }

  dispose() {
    this.surface.dispose();
  }
}

export { HermiteExplicitSolid, HermiteExplicitOptions };
