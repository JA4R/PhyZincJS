// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
const THREE = Zinc.THREE;
const { attribute } = THREE.TSL;

// Per-patch visibility for a GPU-tessellated surface (or its edge lines)
// with a single material: a per-vertex 0/1 attribute scales the position, so
// a hidden patch's vertices all collapse to one point and its triangles (or
// segments) have zero size and draw nothing. Patches don't share vertices,
// so neighbours are unaffected. (Zinc disposes a mesh's material as one
// object, so material arrays with geometry groups can't be used.)
// Call after material.positionNode is set. Patch p owns vertices
// [p·verticesPerPatch, (p + 1)·verticesPerPatch).
// Returns setVisibility(fn(patchIndex) → bool).
const createPatchMask = (geometry, material, patchCount, verticesPerPatch) => {
  const mask = new THREE.BufferAttribute(
    new Float32Array(patchCount * verticesPerPatch).fill(1),
    1,
  );
  geometry.setAttribute('patchVisible', mask);
  material.positionNode = material.positionNode.mul(attribute('patchVisible', 'float'));
  return (visible) => {
    for (let p = 0; p < patchCount; p++) {
      mask.array.fill(visible(p) ? 1 : 0, p * verticesPerPatch, (p + 1) * verticesPerPatch);
    }
    mask.needsUpdate = true;
  };
};

// Element boundary lines (the ξ = 0 / 1 curves, as cmgui draws them) for a
// GPU-tessellated Hermite surface. Each patch is a (samples + 1)² grid of
// vertices in `renderPosition` (patch p's vertices start at p·(samples + 1)²),
// so its four edges are already sampled: the lines only need an index buffer
// over the same storage buffer and follow the surface with no extra compute.
//
// Returns { lines: THREE.LineSegments (add it to the surface mesh), setVisible,
// setPatchVisibility(fn(patchIndex) → bool), dispose }. Hidden by default.
const createElementEdges = (renderPosition, patchCount, samples, colour = 0x1a1a1a) => {
  const perEdge = samples + 1;
  const perPatch = perEdge * perEdge;
  const indices = [];
  for (let p = 0; p < patchCount; p++) {
    const base = p * perPatch;
    for (let k = 0; k < samples; k++) {
      indices.push(base + k, base + k + 1); // ξv = 0
      indices.push(base + samples * perEdge + k, base + samples * perEdge + k + 1); // ξv = 1
      indices.push(base + k * perEdge, base + (k + 1) * perEdge); // ξu = 0
      indices.push(base + k * perEdge + samples, base + (k + 1) * perEdge + samples); // ξu = 1
    }
  }
  const geometry = new THREE.BufferGeometry();
  // Placeholder positions: the material reads the GPU buffer instead.
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array(patchCount * perPatch * 3), 3),
  );
  geometry.setIndex(indices);
  const material = new THREE.LineBasicNodeMaterial({ color: colour });
  material.positionNode = renderPosition.toAttribute();
  const setPatchVisibility = createPatchMask(geometry, material, patchCount, perPatch);
  const lines = new THREE.LineSegments(geometry, material);
  lines.frustumCulled = false;
  lines.visible = false;

  return {
    lines,
    setVisible: (visible) => {
      lines.visible = visible;
    },
    setPatchVisibility,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
};

// Pushes a filled surface slightly back in depth so lines drawn exactly on it
// win the depth test instead of flickering.
const offsetBehindLines = (material) => {
  material.polygonOffset = true;
  material.polygonOffsetFactor = 1;
  material.polygonOffsetUnits = 1;
};

export { createElementEdges, createPatchMask, offsetBehindLines };
