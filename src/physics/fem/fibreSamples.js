// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Sample points for drawing fibre ribbons, prepared once on the CPU (no
// three.js dependency, so they can be unit tested in Node). Each point stores
// coefficients that turn the *current* geometric derivatives into the
// deformed fibre F·f0 exactly, so the GPU only needs those derivatives.
//
// For a point at ξ with reference derivatives ∂X/∂ξ_j and fibre f0:
//   F·f0 = Σ_j ∂x/∂ξ_j (∂ξ_j/∂X · f0) = Σ_j c_j ∂x/∂ξ_j,  c = (∂ξ/∂X) f0.
// On a surface (FEM 1) f0 lies in the tangent plane, so the same holds with
// the two in-plane derivatives and a least-squares fit f0 ≈ a X,1 + b X,2.

import { BICUBIC_PARAMETER_COUNT, bicubicWeights, evaluateBicubic } from './hermite.js';
import { LOCAL_DOFS, inverseRows, tricubicWeights } from './tricubicHermite.js';
import { fibreDirection } from './leftVentricle.js';

// Points per element edge: grid × grid ribbons per surface patch, at the
// centres of a regular grid in (ξ1, ξ2).
const DEFAULT_GRID = 4;

const gridPoints = (grid) => {
  const points = [];
  for (let j = 0; j < grid; j++) {
    for (let i = 0; i < grid; i++) points.push([(i + 0.5) / grid, (j + 0.5) / grid]);
  }
  return points;
};

// Tricubic Hermite mesh (FEM 4 and 5): ribbons on the endocardial (ξ3 = 0)
// and epicardial (ξ3 = 1) faces of the patches drawn by the surface renderer.
// patches: [{ e, type }] in renderer order (type 0 endo, 1 epi, 2 base;
// base patches get no ribbons). Returns {
//   count,
//   data: Int32Array(2·count): [element, table point] per ribbon,
//   table: Float64Array(2·grid²·64·4): [N, ∂N/∂ξ1, ∂N/∂ξ2, ∂N/∂ξ3] per point
//     (endo points first, then epi),
//   coefficients: Float64Array(4·count): [c1, c2, c3, side]: side +1 lifts
//     the ribbon along x,1 × x,2, i.e. into the wall on the endocardium (so
//     it shows through the cut-away, which views the endocardium from the
//     wall side) and outward on the epicardium,
//   patch: Int32Array(count): index into patches,
//   fibres: Float64Array(3·count): f0 (for tests),
// }
const hermiteVolumeFibreSamples = (mesh, patches, grid = DEFAULT_GRID) => {
  const faces = gridPoints(grid);
  const perFace = faces.length;
  const xis = [...faces.map(([u, v]) => [u, v, 0]), ...faces.map(([u, v]) => [u, v, 1])];
  const table = new Float64Array(xis.length * LOCAL_DOFS * 4);
  const weights = xis.map((xi) => [
    tricubicWeights(xi),
    tricubicWeights(xi, [1, 0, 0]),
    tricubicWeights(xi, [0, 1, 0]),
    tricubicWeights(xi, [0, 0, 1]),
  ]);
  weights.forEach((w, t) => {
    for (let a = 0; a < LOCAL_DOFS; a++) {
      for (let k = 0; k < 4; k++) table[(t * LOCAL_DOFS + a) * 4 + k] = w[k][a];
    }
  });

  const ribbonPatches = patches
    .map((patch, index) => ({ ...patch, index }))
    .filter(({ type }) => type === 0 || type === 1);
  const count = ribbonPatches.length * perFace;
  const data = new Int32Array(2 * count);
  const coefficients = new Float64Array(4 * count);
  const patch = new Int32Array(count);
  const fibres = new Float64Array(3 * count);
  let r = 0;
  for (const { e, type, index } of ribbonPatches) {
    for (let q = 0; q < perFace; q++) {
      const t = type * perFace + q;
      // Reference position and ∂X/∂ξ at this point.
      const X = [0, 0, 0];
      const dX = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      for (let a = 0; a < LOCAL_DOFS; a++) {
        const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
        if (dof < 0) continue;
        for (let c = 0; c < 3; c++) {
          const value = mesh.reference[3 * dof + c];
          X[c] += weights[t][0][a] * value;
          for (let k = 0; k < 3; k++) dX[k][c] += weights[t][k + 1][a] * value;
        }
      }
      const f0 = fibreDirection(X);
      const rows = inverseRows(...dX);
      data.set([e, t], 2 * r);
      coefficients.set(
        [...rows.map((row) => row[0] * f0[0] + row[1] * f0[1] + row[2] * f0[2]), 1],
        4 * r,
      );
      patch[r] = index;
      fibres.set(f0, 3 * r);
      r++;
    }
  }
  return { count, data, table, coefficients, patch, fibres };
};

// Bicubic Hermite surfaces (FEM 1): ribbons on every element of the
// keyframed surfaces, from the reference keyframe. Returns {
//   count,
//   data: Int32Array(2·count): [element, table point],
//   table: Float64Array(grid²·48): value, ∂/∂ξ1, ∂/∂ξ2 weights of the 16
//     parameters per point (the layout hermiteSurface.js uses),
//   coefficients: Float64Array(4·count): [a, b, side, fit residual],
//     (side +1 lifts along x,1 × x,2, as for the tricubic samples),
//   fibres: Float64Array(3·count),
// }
const bicubicFibreSamples = (elementCount, reference, grid = DEFAULT_GRID) => {
  const points = gridPoints(grid);
  const table = new Float64Array(points.length * 3 * BICUBIC_PARAMETER_COUNT);
  points.forEach(([u, v], t) => {
    table.set(
      [...bicubicWeights(u, v), ...bicubicWeights(u, v, 1, 0), ...bicubicWeights(u, v, 0, 1)],
      t * 3 * BICUBIC_PARAMETER_COUNT,
    );
  });
  const count = elementCount * points.length;
  const data = new Int32Array(2 * count);
  const coefficients = new Float64Array(4 * count);
  const fibres = new Float64Array(3 * count);
  const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  let r = 0;
  for (let e = 0; e < elementCount; e++) {
    const offset = e * BICUBIC_PARAMETER_COUNT * 3;
    points.forEach(([u, v], t) => {
      const X = evaluateBicubic(reference, offset, u, v);
      const X1 = evaluateBicubic(reference, offset, u, v, 1, 0);
      const X2 = evaluateBicubic(reference, offset, u, v, 0, 1);
      const f0 = fibreDirection(X);
      // Least squares f0 ≈ a X1 + b X2 (normal equations).
      const g11 = dot(X1, X1);
      const g12 = dot(X1, X2);
      const g22 = dot(X2, X2);
      const r1 = dot(X1, f0);
      const r2 = dot(X2, f0);
      const det = g11 * g22 - g12 * g12;
      const a = (g22 * r1 - g12 * r2) / det;
      const b = (g11 * r2 - g12 * r1) / det;
      const fit = [0, 1, 2].map((c) => a * X1[c] + b * X2[c] - f0[c]);
      data.set([e, t], 2 * r);
      coefficients.set([a, b, 1, Math.hypot(...fit)], 4 * r);
      fibres.set(f0, 3 * r);
      r++;
    });
  }
  return { count, data, table, coefficients, fibres };
};

export { DEFAULT_GRID, hermiteVolumeFibreSamples, bicubicFibreSamples };
