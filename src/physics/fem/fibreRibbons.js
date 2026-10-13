// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { divergingColor } from './colorMaps.js';
const THREE = Zinc.THREE;
const { attributeArray, attribute, int, float } = THREE.TSL;

// Fibre ribbons: one short flat quad per sample point, along the current
// fibre direction F·f0, lying on (and lifted slightly off) the surface,
// coloured by fibre stretch |F·f0| (blue shortening, red lengthening). The
// solvers compute each ribbon's centre, fibre and surface normal in a small
// compute kernel (see fibreSamples.js for the sample points) and call
// writeRibbon; this module owns the mesh and the quad construction.

// Ribbon size (mm), lift off the surface (mm) and the stretch shown at full
// colour (|F·f0| - 1).
const RIBBON = { length: 4.5, width: 0.9, lift: 0.35, stretchRange: 0.15 };

// Mesh of `count` quads whose corners and colours are written on the GPU
// (4 vertices per ribbon). patchOfRibbon (optional Int32Array) maps ribbons
// to surface patches for setPatchVisibility; hidden ribbons collapse to a
// point, as in createPatchMask. Returns { mesh, positions, colours,
// setVisible, isVisible, setPatchVisibility, dispose }; hidden by default.
const createRibbonMesh = (count, patchOfRibbon = null) => {
  const positions = attributeArray(4 * count, 'vec3');
  const colours = attributeArray(4 * count, 'vec3');
  const geometry = new THREE.BufferGeometry();
  // Placeholder positions: the material reads the GPU buffer instead.
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12 * count), 3));
  const indices = new Uint32Array(6 * count);
  for (let r = 0; r < count; r++)
    indices.set(
      [0, 1, 2, 0, 2, 3].map((k) => 4 * r + k),
      6 * r,
    );
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  const mask = new THREE.BufferAttribute(new Float32Array(4 * count).fill(1), 1);
  geometry.setAttribute('ribbonVisible', mask);

  const material = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  material.positionNode = positions.toAttribute().mul(attribute('ribbonVisible', 'float'));
  material.colorNode = colours.toAttribute();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.visible = false;

  return {
    mesh,
    positions,
    colours,
    setVisible: (visible) => {
      mesh.visible = visible;
    },
    isVisible: () => mesh.visible,
    setPatchVisibility: (visible) => {
      if (!patchOfRibbon) return;
      for (let r = 0; r < count; r++) {
        mask.array.fill(visible(patchOfRibbon[r]) ? 1 : 0, 4 * r, 4 * r + 4);
      }
      mask.needsUpdate = true;
    },
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
};

// normalize() that returns zero, not NaN, for a (near-)zero vector.
const safeNormalize = (v) => v.div(v.length().max(1e-12));

// TSL: writes ribbon r's four corners and colours. p: centre on the surface,
// fibre: the current fibre direction (any length), stretch: |F·f0|, normal:
// surface normal (any length), side: +1/-1, which way to lift off the surface.
const writeRibbon = (ribbons, r, p, fibre, stretch, normal, side) => {
  const n = safeNormalize(normal).toVar();
  const along = safeNormalize(fibre)
    .mul(RIBBON.length / 2)
    .toVar();
  const across = safeNormalize(n.cross(along))
    .mul(RIBBON.width / 2)
    .toVar();
  const centre = p.add(n.mul(float(side).mul(RIBBON.lift))).toVar();
  const corners = [
    centre.sub(along).sub(across),
    centre.add(along).sub(across),
    centre.add(along).add(across),
    centre.sub(along).add(across),
  ];
  const colour = divergingColor(stretch.sub(1).div(RIBBON.stretchRange)).toVar();
  const base = r.mul(int(4));
  corners.forEach((corner, k) => {
    ribbons.positions.element(base.add(int(k))).assign(corner);
    ribbons.colours.element(base.add(int(k))).assign(colour);
  });
};

export { RIBBON, createRibbonMesh, writeRibbon };
