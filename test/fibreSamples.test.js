// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { describe, expect, it } from 'vitest';
import { bicubicFibreSamples, hermiteVolumeFibreSamples } from '../src/physics/fem/fibreSamples.js';
import { LOCAL_DOFS, buildLVTricubicMesh } from '../src/physics/fem/tricubicHermite.js';
import { BICUBIC_PARAMETER_COUNT } from '../src/physics/fem/hermite.js';
import { buildLVHermiteKeyframes, buildLVTetMesh } from '../src/physics/fem/leftVentricle.js';
import { pairBoundaryTriangles } from '../src/physics/fem/tetMesh.js';

describe('fibre ribbon samples', () => {
  it('tricubic: Σ c_j ∂X/∂ξ_j reproduces f0 at the reference (stretch 1)', () => {
    const mesh = buildLVTricubicMesh();
    // Endo, epi and base patches, in the surface renderer's order.
    const patches = [];
    for (let e = 0; e < mesh.elementCount; e++) {
      patches.push({ e, type: 0 }, { e, type: 1 });
      if (Math.floor(e / mesh.nCirc) === mesh.nLong - 1) patches.push({ e, type: 2 });
    }
    const s = hermiteVolumeFibreSamples(mesh, patches);
    expect(s.count).toBe(2 * mesh.elementCount * 16);
    for (let r = 0; r < s.count; r++) {
      const [e, t] = [s.data[2 * r], s.data[2 * r + 1]];
      const d = [0, 0, 0];
      for (let a = 0; a < LOCAL_DOFS; a++) {
        const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
        if (dof < 0) continue;
        for (let k = 0; k < 3; k++) {
          const weight = s.table[(t * LOCAL_DOFS + a) * 4 + 1 + k];
          for (let c = 0; c < 3; c++) {
            d[c] += s.coefficients[4 * r + k] * weight * mesh.reference[3 * dof + c];
          }
        }
      }
      for (let c = 0; c < 3; c++) expect(d[c]).toBeCloseTo(s.fibres[3 * r + c], 9);
      expect([0, 1]).toContain(patches[s.patch[r]].type);
    }
  });

  it('bicubic: the fibre lies in the reference tangent plane', () => {
    const model = buildLVHermiteKeyframes({ keyframes: 1 });
    const s = bicubicFibreSamples(model.elementCount, model.keyframes[0]);
    expect(s.count).toBe(model.elementCount * 16);
    // f0 comes from the analytic surface and the tangents from its Hermite
    // fit (≈0.01 mm apart), so the in-plane fit is within ~0.2% (~0.1°).
    for (let r = 0; r < s.count; r++) expect(s.coefficients[4 * r + 3]).toBeLessThan(5e-3);
    // Weights table holds value, ∂/∂ξ1 and ∂/∂ξ2 sets of 16 per point.
    expect(s.table.length).toBe(16 * 3 * BICUBIC_PARAMETER_COUNT);
  });

  it('tets: each boundary face belongs to its recorded tet', () => {
    const mesh = buildLVTetMesh();
    for (const { face, tet } of mesh.boundary) {
      const nodes = new Set(mesh.tets.subarray(4 * tet, 4 * tet + 4));
      for (const n of face) expect(nodes.has(n)).toBe(true);
    }
  });

  it('tets: surface triangles pair up into quads (one ribbon each)', () => {
    const mesh = buildLVTetMesh();
    const triangles = mesh.boundary.filter(
      ({ surface }) => surface === 'endo' || surface === 'epi',
    );
    const quads = pairBoundaryTriangles(mesh.positions, triangles);
    const unpaired = quads.filter(({ nodes }) => nodes[3] === nodes[2]).length;
    // Every quad pairs except the triangles of the collapsed apex fans.
    expect(quads.length - unpaired).toBeGreaterThan(0.8 * quads.length);
    expect(2 * (quads.length - unpaired) + unpaired).toBe(triangles.length);
  });
});
