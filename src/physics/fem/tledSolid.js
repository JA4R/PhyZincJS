// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { Deformable } from '../deformable.js';
import { lumpedMasses, contributionCSR, pairBoundaryTriangles } from './tetMesh.js';
import { sequentialColor } from './colorMaps.js';
import { compressibleFirstPiola } from './materialTSL.js';
import { createRibbonMesh, writeRibbon } from './fibreRibbons.js';
const THREE = Zinc.THREE;
const {
  Fn,
  attributeArray,
  instanceIndex,
  uniform,
  vec3,
  vec4,
  float,
  int,
  If,
  Loop,
  select,
  atomicAdd,
  atomicLoad,
  atomicStore,
  transformNormalToView,
} = THREE.TSL;

// Cavity volume is summed with integer atomics (WGSL has no float atomics)
// as fixed point: 1000 units per mm³ keeps a ~100 mL cavity (1e8 units) well
// inside i32 range, at 0.001 mm³ per face resolution.
const VOLUME_SCALE = 1000;
// Explicit time step as a fraction of the smallest element's stable step.
const TIME_STEP_SAFETY = 0.7;
// Fibre stiffening raises the wave speed above the small-strain value;
// element mass scaling (see lumpedMasses) assumes this much stiffer tissue.
const STIFFENING_ALLOWANCE = 3;

// Level 2 of the FEM path: Total Lagrangian Explicit Dynamics (TLED; Miller
// et al. 2007) for a hyperelastic linear-tet mesh, solved on the GPU with
// zero CPU readback per step. Units: mm, ms, mg, so stresses and pressures
// are in kPa and density in mg/mm³ (1 for tissue).
//
// Each substep is a chain of compute kernels:
//   [volume → cavity]   cavity volume from the endocardial faces, then the
//                       cavity pressure (only when a cavity model is given)
//   element             F, 2nd Piola-Kirchhoff stress S and the four nodal
//                       internal forces of each tet, written to per-tet slots
//   pressure            follower pressure load on each cavity face
//   node                gathers its force slots (no atomics: see
//                       contributionCSR), then a damped central-difference
//                       update of velocity and position
//   ...substepKernels   optional extra per-substep work (e.g. EP)
//
// Material (decoupled, transversely isotropic):
//   W = μ/2 (Ī1 - 3) + a_f/(2 b_f) (exp(b_f (I4 - 1)²) - 1) [I4 > 1]
//       + K/2 (J - 1)²
// plus an active stress Ta·f0⊗f0 along the reference fibre direction f0.
//
// mesh: as returned by buildLVTetMesh (positions, tets, volumes, gradients,
//   fibres, boundary, cavityFaces, cavityOrigin).
// options:
//   shearModulus μ, bulkModulus K, fibreStiffness a_f, fibreExponent b_f (kPa),
//   density, timeStep (ms; reduced if above the stable limit after mass
//   scaling), damping (1/ms, mass proportional), substepsPerFrame,
//   fixedNodes: node indices held in place,
//   activeTension: (tetNodes: int nodes[4], tet: int node) => float node; by
//     default a uniform set with setActiveTension(),
//   cavityPressure: (volume: float node) => float node, run in a single
//     thread each substep after the cavity volume is summed; by default the
//     pressure is a uniform set with setCavityPressure() and the volume is
//     only measured once per frame,
//   substepKernels: compute nodes appended to every substep,
//   nodeColour: (node: int node) => vec3 node; defaults to displacement
//     magnitude (colourRange mm at full scale).
const TLEDOptions = function (options = {}) {
  return {
    shearModulus: options.shearModulus ?? 3,
    bulkModulus: options.bulkModulus ?? 50,
    fibreStiffness: options.fibreStiffness ?? 10,
    fibreExponent: options.fibreExponent ?? 10,
    density: options.density ?? 1,
    timeStep: options.timeStep ?? 0.1,
    damping: options.damping ?? 0.05,
    substepsPerFrame: options.substepsPerFrame ?? 40,
    fixedNodes: options.fixedNodes ?? [],
    activeTension: options.activeTension ?? null,
    cavityPressure: options.cavityPressure ?? null,
    substepKernels: options.substepKernels ?? [],
    nodeColour: options.nodeColour ?? null,
    colourRange: options.colourRange ?? 10,
  };
};

class TLEDSolid extends Deformable {
  constructor(renderer, mesh, options) {
    super();
    const opts = TLEDOptions(options);
    const nodeCount = mesh.positions.length / 3;
    const tetCount = mesh.tets.length / 4;
    const cavityFaces = mesh.cavityFaces;
    const faceCount = cavityFaces.length;
    const surface = mesh.boundary.map(({ face }) => face);
    const surfaceVertexCount = surface.length * 3;

    // Lumped masses, with extra mass only on tets too small for the step.
    const waveModulus = STIFFENING_ALLOWANCE * (opts.bulkModulus + (4 / 3) * opts.shearModulus);
    const { masses, scaledTetCount } = lumpedMasses(
      mesh.positions,
      mesh.tets,
      mesh.volumes,
      opts.density,
      waveModulus,
      opts.timeStep / TIME_STEP_SAFETY,
    );
    const fixed = new Set(opts.fixedNodes);
    const csr = contributionCSR(nodeCount, mesh.tets, cavityFaces);

    // --- GPU buffers (vec3 data is stored as vec4 so CPU uploads and
    // readbacks share one layout) ---
    const position = attributeArray(nodeCount, 'vec4');
    const restPosition = attributeArray(nodeCount, 'vec4');
    const velocity = attributeArray(nodeCount, 'vec4');
    const inverseMass = attributeArray(nodeCount, 'float');
    for (let n = 0; n < nodeCount; n++) {
      const p = [...mesh.positions.subarray(3 * n, 3 * n + 3), 1];
      position.value.array.set(p, 4 * n);
      restPosition.value.array.set(p, 4 * n);
      inverseMass.value.array[n] = fixed.has(n) ? 0 : 1 / masses[n];
    }
    const tetNodes = attributeArray(tetCount * 4, 'int');
    tetNodes.value.array.set(mesh.tets);
    // Per tet: four ∂N_a/∂X (xyz), reference volume in slot 0's w.
    const tetGradients = attributeArray(tetCount * 4, 'vec4');
    // Per tet: reference fibre direction (xyz).
    const tetFibres = attributeArray(tetCount, 'vec4');
    for (let e = 0; e < tetCount; e++) {
      for (let a = 0; a < 4; a++) {
        const g = mesh.gradients.subarray(12 * e + 3 * a, 12 * e + 3 * a + 3);
        tetGradients.value.array.set([...g, a === 0 ? mesh.volumes[e] : 0], 4 * (4 * e + a));
      }
      tetFibres.value.array.set([...mesh.fibres.subarray(3 * e, 3 * e + 3), 0], 4 * e);
    }
    const faceNodes = attributeArray(Math.max(faceCount, 1) * 3, 'int');
    faceNodes.value.array.set(cavityFaces.flat());
    const forceOffsets = attributeArray(nodeCount + 1, 'int');
    forceOffsets.value.array.set(csr.offsets);
    const forceSlots = attributeArray(csr.slots.length, 'int');
    forceSlots.value.array.set(csr.slots);
    // One force per slot: 4 per tet, then 3 per cavity face.
    const forces = attributeArray(csr.slotCount, 'vec4');
    const volumeSum = attributeArray(1, 'int').toAtomic();
    // [volume (mm³), pressure (kPa), -, -], written by the cavity kernel.
    const cavityState = attributeArray(1, 'vec4');

    const dtU = uniform(opts.timeStep, 'float');
    const dampingU = uniform(opts.damping, 'float');
    const muU = uniform(opts.shearModulus, 'float');
    const kappaU = uniform(opts.bulkModulus, 'float');
    const fibreStiffnessU = uniform(opts.fibreStiffness, 'float');
    const fibreExponentU = uniform(opts.fibreExponent, 'float');
    const materialU = {
      mu: muU,
      kappa: kappaU,
      fibreStiffness: fibreStiffnessU,
      fibreExponent: fibreExponentU,
    };
    const activeTensionU = uniform(0, 'float');
    const pressureU = uniform(0, 'float');
    const colourRangeU = uniform(opts.colourRange, 'float');
    const origin = vec3(...mesh.cavityOrigin);

    const nodePosition = (n) => position.element(n).xyz;

    // --- kernels ---
    const volumeKernel = Fn(() => {
      const base = instanceIndex.toInt().mul(int(3));
      const x0 = nodePosition(faceNodes.element(base)).toVar();
      const x1 = nodePosition(faceNodes.element(base.add(int(1))));
      const x2 = nodePosition(faceNodes.element(base.add(int(2))));
      // Signed volume of the tet (origin, x0, x1, x2).
      const volume = x0
        .sub(origin)
        .dot(x1.sub(x0).cross(x2.sub(x0)))
        .div(6);
      atomicAdd(volumeSum.element(0), volume.mul(VOLUME_SCALE).round().toInt());
    })().compute(Math.max(faceCount, 1));

    const cavityKernel = Fn(() => {
      const volume = atomicLoad(volumeSum.element(0)).toFloat().div(VOLUME_SCALE).toVar();
      atomicStore(volumeSum.element(0), int(0));
      const pressure = opts.cavityPressure ? opts.cavityPressure(volume) : pressureU;
      cavityState.element(0).assign(vec4(volume, pressure, 0, 0));
    })().compute(1);

    const elementKernel = Fn(() => {
      const e = instanceIndex.toInt();
      // int() explicitly: a bare JS number is typed float in TSL, and float
      // operands in integer index arithmetic fail WGSL validation.
      const base = e.mul(int(4));
      const nodes = [0, 1, 2, 3].map((a) => tetNodes.element(base.add(int(a))).toVar());
      const x = nodes.map((n) => nodePosition(n).toVar());
      const g = [0, 1, 2, 3].map((a) => tetGradients.element(base.add(int(a))).toVar());
      const volume0 = g[0].w;

      // Columns of F = Σ_a x_a ⊗ ∂N_a/∂X.
      const column = (axis) =>
        x[0]
          .mul(g[0][axis])
          .add(x[1].mul(g[1][axis]))
          .add(x[2].mul(g[2][axis]))
          .add(x[3].mul(g[3][axis]));
      const F0 = column('x').toVar();
      const F1 = column('y').toVar();
      const F2 = column('z').toVar();
      const f0 = tetFibres.element(e).xyz.toVar();
      const activeTension = opts.activeTension ? opts.activeTension(nodes, e) : activeTensionU;
      const P = compressibleFirstPiola([F0, F1, F2], f0, activeTension, materialU);

      // Internal nodal force f_a = V0 P ∇N_a, stored negated (as a load).
      for (let a = 0; a < 4; a++) {
        const internal = P[0].mul(g[a].x).add(P[1].mul(g[a].y)).add(P[2].mul(g[a].z));
        forces.element(base.add(int(a))).assign(vec4(internal.mul(volume0).negate(), 0));
      }
    })().compute(tetCount);

    const pressureKernel = Fn(() => {
      const t = instanceIndex.toInt();
      const base = t.mul(int(3));
      const x0 = nodePosition(faceNodes.element(base)).toVar();
      const x1 = nodePosition(faceNodes.element(base.add(int(1))));
      const x2 = nodePosition(faceNodes.element(base.add(int(2))));
      // Face oriented out of the cavity: p · area · normal, shared equally.
      const load = x1.sub(x0).cross(x2.sub(x0)).mul(cavityState.element(0).y.div(6)).toVar();
      const slot = base.add(int(4 * tetCount));
      for (let k = 0; k < 3; k++) forces.element(slot.add(int(k))).assign(vec4(load, 0));
    })().compute(Math.max(faceCount, 1));

    const nodeKernel = Fn(() => {
      const i = instanceIndex.toInt();
      const w = inverseMass.element(i);
      If(w.greaterThan(0), () => {
        const force = vec3(0, 0, 0).toVar();
        Loop(
          {
            start: forceOffsets.element(i),
            end: forceOffsets.element(i.add(int(1))),
            type: 'int',
            condition: '<',
            name: 'slot',
          },
          ({ slot }) => {
            force.addAssign(forces.element(forceSlots.element(slot)).xyz);
          },
        );
        const v = velocity
          .element(i)
          .xyz.add(force.mul(w).mul(dtU))
          .mul(float(1).sub(dampingU.mul(dtU)))
          .toVar();
        velocity.element(i).assign(vec4(v, 0));
        position.element(i).assign(vec4(position.element(i).xyz.add(v.mul(dtU)), 1));
      });
    })().compute(nodeCount);

    // Per frame: each surface triangle corner gets its node's position, the
    // triangle's flat normal and the node's colour.
    const surfaceNodes = attributeArray(surfaceVertexCount, 'int');
    surfaceNodes.value.array.set(surface.flat());
    const renderPosition = attributeArray(surfaceVertexCount, 'vec3');
    const renderNormal = attributeArray(surfaceVertexCount, 'vec3');
    const renderColour = attributeArray(surfaceVertexCount, 'vec3');
    const defaultColour = (n) =>
      sequentialColor(
        position.element(n).xyz.sub(restPosition.element(n).xyz).length().div(colourRangeU),
      );
    const renderKernel = Fn(() => {
      const v = instanceIndex.toInt();
      const first = v.sub(v.mod(int(3)));
      const n = surfaceNodes.element(v).toVar();
      const x0 = nodePosition(surfaceNodes.element(first)).toVar();
      const x1 = nodePosition(surfaceNodes.element(first.add(int(1))));
      const x2 = nodePosition(surfaceNodes.element(first.add(int(2))));
      const normal = x1.sub(x0).cross(x2.sub(x0));
      renderPosition.element(v).assign(nodePosition(n));
      renderNormal.element(v).assign(normal.div(normal.length().max(1e-12)));
      renderColour.element(v).assign(opts.nodeColour ? opts.nodeColour(n) : defaultColour(n));
    })().compute(surfaceVertexCount);

    const substep = [elementKernel, pressureKernel, nodeKernel, ...opts.substepKernels];
    const frameNodes = [];
    if (opts.cavityPressure) {
      for (let s = 0; s < opts.substepsPerFrame; s++) {
        frameNodes.push(volumeKernel, cavityKernel, ...substep);
      }
    } else {
      // Prescribed pressure: one cavity pass per frame sets it (and reports
      // the volume summed at the end of the previous frame).
      frameNodes.push(cavityKernel);
      for (let s = 0; s < opts.substepsPerFrame; s++) frameNodes.push(...substep);
      frameNodes.push(volumeKernel);
    }
    frameNodes.push(renderKernel);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(surfaceVertexCount * 3), 3),
    );
    const material = new THREE.MeshPhongNodeMaterial({ shininess: 30 });
    material.positionNode = renderPosition.toAttribute();
    material.normalNode = transformNormalToView(renderNormal.toAttribute());
    material.colorNode = renderColour.toAttribute();
    const renderMesh = new THREE.Mesh(geometry, material);
    // The placeholder geometry's bounds don't follow the GPU positions.
    renderMesh.frustumCulled = false;

    // Fibre ribbons on the endo- and epicardium, one per surface quad: the
    // boundary triangles are paired across their shared diagonal, and each
    // ribbon shows the first triangle's tet's F·f0 (constant over a linear
    // tet) at the quad centre, in that triangle's plane, lifted outward (face
    // normals point out of the wall).
    const ribbonQuads = pairBoundaryTriangles(
      mesh.positions,
      mesh.boundary.filter(({ surface }) => surface === 'endo' || surface === 'epi'),
    );
    const ribbons = createRibbonMesh(ribbonQuads.length);
    renderMesh.add(ribbons.mesh);
    const ribbonQuadData = attributeArray(Math.max(ribbonQuads.length, 1) * 5, 'int');
    ribbonQuadData.value.array.set(ribbonQuads.flatMap(({ nodes, tet }) => [...nodes, tet]));
    const ribbonKernel = Fn(() => {
      const r = instanceIndex.toInt();
      const base = r.mul(int(5));
      const nodes = [0, 1, 2, 3].map((k) => ribbonQuadData.element(base.add(int(k))).toVar());
      const [x0, x1, x2, x3] = nodes.map((n) => nodePosition(n).toVar());
      const tet = ribbonQuadData.element(base.add(int(4))).toVar();
      const tetBase = tet.mul(int(4));
      const x = [0, 1, 2, 3].map((a) =>
        nodePosition(tetNodes.element(tetBase.add(int(a)))).toVar(),
      );
      const g = [0, 1, 2, 3].map((a) => tetGradients.element(tetBase.add(int(a))).toVar());
      // F = Σ_a x_a ⊗ ∂N_a/∂X, so F·f0 = Σ_a x_a (∂N_a/∂X · f0).
      const f0 = tetFibres.element(tet).xyz.toVar();
      const fibre = x
        .map((xa, a) => xa.mul(g[a].xyz.dot(f0)))
        .reduce((sum, term) => sum.add(term))
        .toVar();
      const normal = x1.sub(x0).cross(x2.sub(x0)).toVar();
      const unitNormal = normal.div(normal.length().max(1e-12));
      const inPlane = fibre.sub(unitNormal.mul(unitNormal.dot(fibre)));
      // An unpaired triangle repeats its last node; use its own centroid.
      const centroid = select(
        nodes[3].equal(nodes[2]),
        x0.add(x1).add(x2).div(3),
        x0.add(x1).add(x2).add(x3).div(4),
      );
      writeRibbon(ribbons, r, centroid, inPlane, fibre.length(), normal, 1);
    })().compute(Math.max(ribbonQuads.length, 1));

    this.mesh = renderMesh;
    this.geometry = geometry;
    this.material = material;
    this.renderer = renderer;
    this.options = opts;
    this.nodeCount = nodeCount;
    this.tetCount = tetCount;
    this.scaledTetCount = scaledTetCount;
    this.frameNodes = frameNodes;
    this.renderKernel = renderKernel;
    this.ribbons = ribbons;
    this.ribbonKernel = ribbonKernel;
    this.time = 0;
    this.buffers = { position, restPosition, velocity, forces, cavityState };
    this.uniforms = {
      activeTension: activeTensionU,
      pressure: pressureU,
      colourRange: colourRangeU,
    };
    this.cavityReadPending = false;
    this.pickingEnabled = false;
  }

  async initialise() {
    await this.renderer.getThreeJSRenderer().computeAsync(this.renderKernel);
  }

  setPickingEnabled() {}

  // Simulated time advanced per rendered frame, in ms.
  getFrameTime() {
    return this.options.timeStep * this.options.substepsPerFrame;
  }

  // Called before each frame's substeps (e.g. to set prescribed loads for
  // the frame from this.time); override or replace as needed.
  beforeFrame() {}

  step() {
    this.beforeFrame();
    this.renderer.getThreeJSRenderer().compute(this.frameNodes);
    if (this.ribbons.isVisible()) this.renderer.getThreeJSRenderer().compute(this.ribbonKernel);
    this.time += this.getFrameTime();
  }

  // Uniform active fibre tension (kPa) used when no activeTension option
  // was given.
  setActiveTension(kPa) {
    this.uniforms.activeTension.value = kPa;
  }

  // Draws the boundary faces as edges instead of filled triangles.
  setWireframe(enabled) {
    this.material.wireframe = enabled;
    this.material.needsUpdate = true;
  }

  // Shows short ribbons along the current fibre direction on the endo- and
  // epicardium, coloured by fibre stretch. Updated each frame while shown.
  setFibreRibbons(enabled) {
    this.ribbons.setVisible(enabled);
    if (enabled) this.renderer.getThreeJSRenderer().compute(this.ribbonKernel);
  }

  // Cavity pressure (kPa) used when no cavityPressure option was given.
  setCavityPressure(kPa) {
    this.uniforms.pressure.value = kPa;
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
    this.geometry.dispose();
    this.material.dispose();
    this.ribbons.dispose();
  }
}

export { TLEDSolid, TLEDOptions };
