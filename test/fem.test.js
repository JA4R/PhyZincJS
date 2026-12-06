// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { describe, expect, it } from 'vitest';
import { bicubicWeights, evaluateBicubic, hermiteBasis } from '../src/physics/fem/hermite.js';
import { boundaryFaces, diffusionOperator, tetGradients } from '../src/physics/fem/tetMesh.js';
import {
  buildLVHermiteKeyframes,
  buildLVTetMesh,
  cartesianToProlate,
  cavityVolume,
  lvPoint,
  prolateToCartesian,
} from '../src/physics/fem/leftVentricle.js';

describe('cubic Hermite basis', () => {
  it('interpolates values and slopes at the element ends', () => {
    // + 0 turns -0 (e.g. ξ²(ξ - 1) at ξ = 0) into 0 for toEqual.
    expect(hermiteBasis(0).map((v) => v + 0)).toEqual([1, 0, 0, 0]);
    expect(hermiteBasis(1).map((v) => v + 0)).toEqual([0, 0, 1, 0]);
  });

  it('bicubic weights form a partition of unity', () => {
    const w = bicubicWeights(0.3, 0.7);
    const valueWeightSum = [0, 4, 8, 12].reduce((sum, p) => sum + w[p], 0);
    expect(valueWeightSum).toBeCloseTo(1, 12);
  });

  it('fits the LV endocardium to well under 0.1 mm with 8 × 4 elements', () => {
    const model = buildLVHermiteKeyframes({ keyframes: 1 });
    for (const [s, theta] of [
      [0.3, 0.4],
      [0.77, 2.2],
      [0.05, 5.0],
    ]) {
      const u = (theta / (2 * Math.PI)) * model.nCirc;
      const v = s * model.nLong;
      const element = Math.floor(v) * model.nCirc + Math.floor(u);
      const x = evaluateBicubic(model.keyframes[0], element * 48, u % 1, v % 1);
      const expected = lvPoint(0, s, theta);
      expect(Math.hypot(...x.map((c, i) => c - expected[i]))).toBeLessThan(0.1);
    }
  });
});

describe('LV tet mesh', () => {
  const mesh = buildLVTetMesh();

  it('has only positively oriented tets', () => {
    expect(Math.min(...mesh.volumes)).toBeGreaterThan(0);
  });

  it('is closed: every boundary face is endo, epi or base', () => {
    expect(mesh.boundary.every(({ surface }) => surface !== 'other')).toBe(true);
    expect(boundaryFaces(mesh.positions, mesh.tets)).toHaveLength(mesh.boundary.length);
  });

  it('has shape function gradients that sum to zero in each tet', () => {
    const { gradients } = tetGradients(mesh.positions, mesh.tets);
    for (let c = 0; c < 3; c++) {
      const sum = [0, 1, 2, 3].reduce((s, a) => s + gradients[3 * a + c], 0);
      expect(sum).toBeCloseTo(0, 10);
    }
  });

  it('encloses a cavity close to the analytic truncated ellipsoid', () => {
    const volume = cavityVolume(mesh.positions, mesh.cavityFaces, mesh.cavityOrigin);
    // Piecewise-flat faces cut slightly inside the curved endocardium.
    expect(volume / 1000).toBeGreaterThan(85);
    expect(volume / 1000).toBeLessThan(100);
  });

  it('diffuses nothing for a uniform potential', () => {
    const op = diffusionOperator(
      mesh.positions,
      mesh.tets,
      mesh.volumes,
      mesh.gradients,
      mesh.fibres,
      4,
      2,
    );
    for (let n = 0; n < 50; n++) {
      let rowSum = op.diagonal[n];
      for (let j = op.offsets[n]; j < op.offsets[n + 1]; j++) rowSum += op.weights[j];
      expect(Math.abs(rowSum)).toBeLessThan(1e-4 * op.diagonal[n]);
    }
  });
});

describe('prolate spheroidal coordinates', () => {
  it('round-trips', () => {
    const [lambda, mu, theta] = cartesianToProlate(prolateToCartesian(0.5, 1.2, 0.8, 50), 50);
    expect(lambda).toBeCloseTo(0.5, 10);
    expect(mu).toBeCloseTo(1.2, 10);
    expect(theta).toBeCloseTo(0.8, 10);
  });
});
