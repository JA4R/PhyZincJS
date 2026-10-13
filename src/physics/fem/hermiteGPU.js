// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { LOCAL_DOFS, tricubicWeights } from './tricubicHermite.js';
import { sequentialColor } from './colorMaps.js';
import { createElementEdges, createPatchMask, offsetBehindLines } from './elementEdges.js';
import { createRibbonMesh, writeRibbon } from './fibreRibbons.js';
import { hermiteVolumeFibreSamples } from './fibreSamples.js';
const THREE = Zinc.THREE;
const {
  Fn,
  attributeArray,
  instanceIndex,
  uniform,
  vec3,
  int,
  select,
  If,
  Loop,
  transformNormalToView,
  faceDirection,
} = THREE.TSL;

// GPU pieces shared by the tricubic Hermite solvers (hermiteExplicitSolid.js,
// hermiteImplicitSolid.js): mesh tables as storage buffers, a helper that
// interpolates an element's DOFs at tabulated points, the force-slot gather
// map, and smooth surface rendering of the solution.

// Copies a Float64Array of 3-vectors (or 4-vectors with stride 4) into a
// vec4 storage buffer.
const vec4Buffer = (count, source, stride = 3) => {
  const buffer = attributeArray(Math.max(count, 1), 'vec4');
  if (source) {
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < stride; c++) buffer.value.array[4 * i + c] = source[stride * i + c];
    }
  }
  return buffer;
};

const intBuffer = (values) => {
  const buffer = attributeArray(Math.max(values.length, 1), 'int');
  buffer.value.array.set(values);
  return buffer;
};

// Mesh data every Hermite kernel reads, uploaded once.
const createMeshBuffers = (mesh) => ({
  elementDofs: intBuffer(mesh.elementDofs),
  // Per volume Gauss point g and local DOF a: [N, ∂N/∂ξ1, ∂N/∂ξ2, ∂N/∂ξ3].
  volumeTable: vec4Buffer(mesh.volumeTable.length / 4, mesh.volumeTable, 4),
  // Per element and Gauss point: rows of ∂ξ/∂X (w·det in row 0's w), f0.
  gpData: vec4Buffer(mesh.gpData.length / 4, mesh.gpData, 4),
  // Per face Gauss point and local DOF: [N, ∂N/∂ξ1, ∂N/∂ξ2, w].
  faceTable: (() => {
    const table = Float64Array.from(mesh.faceTable);
    mesh.faceGauss.weights.forEach((w, g) => {
      for (let a = 0; a < LOCAL_DOFS; a++) table[(g * LOCAL_DOFS + a) * 4 + 3] = w;
    });
    return vec4Buffer(table.length / 4, table, 4);
  })(),
  endoElements: intBuffer(mesh.endoElements),
});

// TSL: Σ_a w_a(table) x_a over the 64 local DOFs of element e, for each of
// the requested table components (e.g. ['x'] for values, ['y', 'z', 'w'] for
// ξ derivatives), from DOF buffer `dofs` (vec4, xyz). tableBase = first
// entry of this point's 64 in `table`. Returns vec3 nodes in that order.
const interpolateElement = (elementDofs, dofs, table, e, tableBase, components) => {
  const sums = components.map(() => vec3(0, 0, 0).toVar());
  const dofBase = e.mul(int(LOCAL_DOFS));
  Loop({ start: int(0), end: int(LOCAL_DOFS), type: 'int', condition: '<', name: 'a' }, ({ a }) => {
    const dof = elementDofs.element(dofBase.add(a)).toVar();
    If(dof.greaterThanEqual(0), () => {
      const x = dofs.element(dof).xyz.toVar();
      const weights = table.element(tableBase.add(a)).toVar();
      components.forEach((component, i) => sums[i].addAssign(x.mul(weights[component])));
    });
  });
  return sums;
};

// Gather map from global DOFs to force slots: element e's local DOF a writes
// slot 64e + a; endocardial face f's local DOF a writes slot 64(E + f) + a.
const createGatherBuffers = (mesh) => {
  const lists = Array.from({ length: mesh.dofCount }, () => []);
  for (let e = 0; e < mesh.elementCount; e++) {
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
      if (dof >= 0) lists[dof].push(LOCAL_DOFS * e + a);
    }
  }
  mesh.endoElements.forEach((e, f) => {
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
      if (dof >= 0) lists[dof].push(LOCAL_DOFS * (mesh.elementCount + f) + a);
    }
  });
  const offsets = new Int32Array(mesh.dofCount + 1);
  lists.forEach((list, i) => (offsets[i + 1] = offsets[i] + list.length));
  return {
    offsets: intBuffer(offsets),
    slots: intBuffer(lists.flat()),
    slotCount: LOCAL_DOFS * (mesh.elementCount + mesh.endoElements.length),
  };
};

// Surface patches to draw: the endocardium (ξ3 = 0), epicardium (ξ3 = 1) and
// base (ξ2 = 1) faces. Each patch type fixes one ξ and parameterises the face
// by (u, v); u × v points out of the wall material except on the base,
// where it points in, which DoubleSide shading with faceDirection handles.
const PATCH_TYPES = [
  { name: 'endo', point: (u, v) => [u, v, 0], du: [1, 0, 0], dv: [0, 1, 0] },
  { name: 'epi', point: (u, v) => [u, v, 1], du: [1, 0, 0], dv: [0, 1, 0] },
  { name: 'base', point: (u, v) => [u, 1, v], du: [1, 0, 0], dv: [0, 0, 1] },
];

// Smooth rendering of the Hermite solution: every patch tessellated with
// `samples` intervals per edge, evaluated on the GPU from the DOF buffer each
// frame, coloured by displacement magnitude from `reference` (vec4 DOFs).
// Also builds fibre ribbons on the endo- and epicardial patches (hidden until
// setFibreRibbons(true); ribbonKernel updates them and is only worth
// dispatching while they are shown).
// Returns { mesh: THREE.Mesh, kernel, ribbonKernel, patches,
// setPatchVisibility(fn), setWireframe(enabled), setElementEdges(enabled),
// setFibreRibbons(enabled), fibreRibbonsVisible(),
// colourRange uniform, dispose }.
const createSurfaceRenderer = (mesh, buffers, dofs, reference, samples, colourRange) => {
  const patches = [];
  for (let e = 0; e < mesh.elementCount; e++) {
    const k = Math.floor(e / (mesh.nCirc * mesh.nLong));
    const j = Math.floor(e / mesh.nCirc) % mesh.nLong;
    const i = e % mesh.nCirc;
    if (k === 0) patches.push({ e, type: 0, i, j });
    if (k === mesh.nWall - 1) patches.push({ e, type: 1, i, j });
    if (j === mesh.nLong - 1) patches.push({ e, type: 2, i, j });
  }
  const perEdge = samples + 1;
  const samplesPerPatch = perEdge * perEdge;
  const vertexCount = patches.length * samplesPerPatch;

  // Per patch type and sample: 64 × [N, ∂N/∂u, ∂N/∂v, 0].
  const table = new Float64Array(PATCH_TYPES.length * samplesPerPatch * LOCAL_DOFS * 4);
  PATCH_TYPES.forEach((type, t) => {
    for (let s = 0; s < samplesPerPatch; s++) {
      const xi = type.point((s % perEdge) / samples, Math.floor(s / perEdge) / samples);
      const value = tricubicWeights(xi);
      const du = tricubicWeights(xi, type.du);
      const dv = tricubicWeights(xi, type.dv);
      const base = (t * samplesPerPatch + s) * LOCAL_DOFS;
      for (let a = 0; a < LOCAL_DOFS; a++) {
        table.set([value[a], du[a], dv[a], 0], (base + a) * 4);
      }
    }
  });
  const renderTable = vec4Buffer(table.length / 4, table, 4);
  const patchData = intBuffer(patches.flatMap(({ e, type }) => [e, type]));
  const renderPosition = attributeArray(vertexCount, 'vec3');
  const renderNormal = attributeArray(vertexCount, 'vec3');
  const renderColour = attributeArray(vertexCount, 'vec3');
  const colourRangeU = uniform(colourRange, 'float');

  const kernel = Fn(() => {
    const v = instanceIndex.toInt();
    const patch = v.div(int(samplesPerPatch));
    const sample = v.mod(int(samplesPerPatch));
    const e = patchData.element(patch.mul(int(2))).toVar();
    const type = patchData.element(patch.mul(int(2)).add(int(1)));
    const tableBase = type.mul(int(samplesPerPatch)).add(sample).mul(int(LOCAL_DOFS)).toVar();
    const [x, du, dv] = interpolateElement(buffers.elementDofs, dofs, renderTable, e, tableBase, [
      'x',
      'y',
      'z',
    ]);
    const [x0] = interpolateElement(buffers.elementDofs, reference, renderTable, e, tableBase, [
      'x',
    ]);
    // u × v vanishes at the collapsed apex, where the outward normal is -z.
    const n = du.cross(dv).toVar();
    const nLength = n.length();
    renderPosition.element(v).assign(x);
    renderNormal
      .element(v)
      .assign(
        select(
          nLength.greaterThan(dv.dot(dv).mul(1e-4)),
          n.div(nLength.max(1e-12)),
          vec3(0, 0, -1),
        ),
      );
    renderColour.element(v).assign(sequentialColor(x.sub(x0).length().div(colourRangeU)));
  })().compute(vertexCount);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3),
  );
  const indices = [];
  patches.forEach((_, p) => {
    const base = p * samplesPerPatch;
    for (let j = 0; j < samples; j++) {
      for (let i = 0; i < samples; i++) {
        const a = base + j * perEdge + i;
        // Counter-clockwise seen from the ∂x/∂u × ∂x/∂v side.
        indices.push(a, a + 1, a + perEdge, a + 1, a + perEdge + 1, a + perEdge);
      }
    }
  });
  geometry.setIndex(indices);
  const material = new THREE.MeshPhongNodeMaterial({ side: THREE.DoubleSide, shininess: 30 });
  material.positionNode = renderPosition.toAttribute();
  material.normalNode = transformNormalToView(renderNormal.toAttribute()).mul(faceDirection);
  material.colorNode = renderColour.toAttribute();
  offsetBehindLines(material);
  const maskPatches = createPatchMask(geometry, material, patches.length, samplesPerPatch);
  const renderMesh = new THREE.Mesh(geometry, material);
  renderMesh.frustumCulled = false;
  const edges = createElementEdges(renderPosition, patches.length, samples);
  renderMesh.add(edges.lines);

  // Fibre ribbons: d = Σ_j c_j ∂x/∂ξ_j is exactly F·f0 (see fibreSamples.js).
  const fibre = hermiteVolumeFibreSamples(mesh, patches);
  const ribbons = createRibbonMesh(fibre.count, fibre.patch);
  renderMesh.add(ribbons.mesh);
  const ribbonData = intBuffer(fibre.data);
  const ribbonTable = vec4Buffer(fibre.table.length / 4, fibre.table, 4);
  const ribbonCoefficients = vec4Buffer(fibre.count, fibre.coefficients, 4);
  const ribbonKernel = Fn(() => {
    const r = instanceIndex.toInt();
    const e = ribbonData.element(r.mul(int(2))).toVar();
    const point = ribbonData.element(r.mul(int(2)).add(int(1)));
    const [x, d1, d2, d3] = interpolateElement(
      buffers.elementDofs,
      dofs,
      ribbonTable,
      e,
      point.mul(int(LOCAL_DOFS)),
      ['x', 'y', 'z', 'w'],
    );
    const c = ribbonCoefficients.element(r).toVar();
    const fibreNow = d1.mul(c.x).add(d2.mul(c.y)).add(d3.mul(c.z)).toVar();
    writeRibbon(ribbons, r, x, fibreNow, fibreNow.length(), d1.cross(d2), c.w);
  })().compute(fibre.count);

  // Shows only the patches for which visible({ e, type, i, j }) is true
  // (type 0 endo, 1 epi, 2 base; i around, j apex to base).
  const setPatchVisibility = (visible) => {
    maskPatches((p) => visible(patches[p]));
    edges.setPatchVisibility((p) => visible(patches[p]));
    ribbons.setPatchVisibility((p) => visible(patches[p]));
  };
  setPatchVisibility(() => true);

  return {
    mesh: renderMesh,
    kernel,
    ribbonKernel,
    patches,
    setPatchVisibility,
    setWireframe: (enabled) => {
      material.wireframe = enabled;
      material.needsUpdate = true;
    },
    setElementEdges: edges.setVisible,
    setFibreRibbons: ribbons.setVisible,
    fibreRibbonsVisible: ribbons.isVisible,
    colourRange: colourRangeU,
    dispose: () => {
      geometry.dispose();
      material.dispose();
      edges.dispose();
      ribbons.dispose();
    },
  };
};

export {
  vec4Buffer,
  intBuffer,
  createMeshBuffers,
  interpolateElement,
  createGatherBuffers,
  createSurfaceRenderer,
};
