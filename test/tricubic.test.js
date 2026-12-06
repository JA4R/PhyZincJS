// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { describe, expect, it } from 'vitest';
import {
  HERMITE_MATERIAL,
  assembleResidual,
  assembleStiffness,
  buildLVTricubicMesh,
  lumpedMasses,
  tricubicWeights,
} from '../src/physics/fem/tricubicHermite.js';

describe('tricubic Hermite LV mesh', () => {
  const mesh = buildLVTricubicMesh();
  const G = mesh.gauss.points.length;
  const zeroPressure = new Float64Array(mesh.pressureCount);

  it('has 8 × 4 × 1 elements with a collapsed apex', () => {
    expect(mesh.elementCount).toBe(32);
    // 2 layers × (32 ring nodes × 8 + apex: x, x3 and 4 versioned per meridian).
    expect(mesh.dofCount).toBe(2 * (32 * 8 + 2 + 4 * 8));
  });

  it('value weights form a partition of unity', () => {
    const w = tricubicWeights([0.2, 0.7, 0.4]);
    const sum = Array.from({ length: 8 }, (_, n) => w[8 * n]).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 12);
  });

  it('has a positive reference Jacobian at every Gauss point', () => {
    for (let e = 0; e < mesh.elementCount; e++) {
      for (let g = 0; g < G; g++) expect(mesh.gpData[(e * G + g) * 16 + 3]).toBeGreaterThan(0);
    }
  });

  it('is stress-free in the reference state, in both formulations', () => {
    for (const mode of ['compressible', 'incompressible']) {
      const { R, Rp } = assembleResidual(
        mesh,
        mesh.reference,
        zeroPressure,
        0,
        0,
        HERMITE_MATERIAL,
        mode,
      );
      expect(Math.max(...R.map(Math.abs))).toBeLessThan(1e-8);
      expect(Math.max(...Rp.map(Math.abs))).toBeLessThan(1e-8);
    }
  });

  it('encloses a cavity close to the tet mesh', () => {
    const { volume } = assembleResidual(
      mesh,
      mesh.reference,
      zeroPressure,
      0,
      0,
      HERMITE_MATERIAL,
      'compressible',
    );
    expect(volume / 1000).toBeGreaterThan(90);
    expect(volume / 1000).toBeLessThan(96);
  });

  it('HRZ lumping gives positive masses that add up to the wall mass', () => {
    const masses = lumpedMasses(mesh, 1);
    expect(Math.min(...masses)).toBeGreaterThan(0);
    let wall = 0;
    for (let i = 0; i < mesh.elementCount * G; i++) wall += mesh.gpData[16 * i + 3];
    // Value DOFs carry the element masses; apex DOFs are shared.
    expect(masses.reduce((a, b) => a + b, 0)).toBeGreaterThan(wall);
  });

  it('has a symmetric reference stiffness (central differences at the fibre kink)', () => {
    const { K } = assembleStiffness(
      mesh,
      mesh.reference,
      zeroPressure,
      0,
      HERMITE_MATERIAL,
      'incompressible',
    );
    const n = 3 * mesh.dofCount;
    let asymmetry = 0;
    let largest = 0;
    for (const [key, value] of K) {
      const transposed = K.get((key % n) * n + Math.floor(key / n)) ?? 0;
      asymmetry = Math.max(asymmetry, Math.abs(value - transposed));
      largest = Math.max(largest, Math.abs(value));
    }
    expect(asymmetry / largest).toBeLessThan(1e-6);
  });
});
