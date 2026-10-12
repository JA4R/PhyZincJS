// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Cubic Hermite basis functions and bicubic Hermite surface helpers (CPU,
// no three.js dependency, so they can be unit tested in Node).
//
// A bicubic Hermite element has 4 nodes at (ξ1, ξ2) = (0,0), (1,0), (0,1),
// (1,1), each carrying 4 parameters per coordinate: x, ∂x/∂ξ1, ∂x/∂ξ2 and
// ∂²x/∂ξ1∂ξ2. Parameters are stored per element node (not shared between
// elements), which also handles collapsed nodes such as an LV apex, where the
// same point carries different derivative "versions" in each element.

// Number of parameters per element per coordinate: 4 nodes × 4 derivatives.
const BICUBIC_PARAMETER_COUNT = 16;

// 1D cubic Hermite basis: ψ0 = value at ξ=0, ψ1 = slope at ξ=0, ψ2 = value at
// ξ=1, ψ3 = slope at ξ=1.
const hermiteBasis = (xi) => [
  1 - 3 * xi * xi + 2 * xi * xi * xi,
  xi * (xi - 1) * (xi - 1),
  xi * xi * (3 - 2 * xi),
  xi * xi * (xi - 1),
];

const hermiteBasisDerivative = (xi) => [
  6 * xi * xi - 6 * xi,
  3 * xi * xi - 4 * xi + 1,
  6 * xi - 6 * xi * xi,
  3 * xi * xi - 2 * xi,
];

// Weight of parameter p (= node * 4 + derivative) of a bicubic element at
// (ξ1, ξ2), with d1/d2 = 0 for the value or 1 for the first derivative along
// that direction. Node n is at (n & 1, n >> 1); derivative order is
// [x, ∂/∂ξ1, ∂/∂ξ2, ∂²/∂ξ1∂ξ2].
const bicubicWeights = (xi1, xi2, d1 = 0, d2 = 0) => {
  const b1 = d1 ? hermiteBasisDerivative(xi1) : hermiteBasis(xi1);
  const b2 = d2 ? hermiteBasisDerivative(xi2) : hermiteBasis(xi2);
  const weights = new Float64Array(BICUBIC_PARAMETER_COUNT);
  for (let node = 0; node < 4; node++) {
    const a = node & 1;
    const b = node >> 1;
    for (let derivative = 0; derivative < 4; derivative++) {
      const du = derivative & 1;
      const dv = derivative >> 1;
      weights[node * 4 + derivative] = b1[a * 2 + du] * b2[b * 2 + dv];
    }
  }
  return weights;
};

// Evaluates one coordinate set of a bicubic element: parameters is a flat
// array of 16 [x, y, z] triples (in parameter order) starting at offset.
const evaluateBicubic = (parameters, offset, xi1, xi2, d1 = 0, d2 = 0) => {
  const weights = bicubicWeights(xi1, xi2, d1, d2);
  const out = [0, 0, 0];
  for (let p = 0; p < BICUBIC_PARAMETER_COUNT; p++) {
    for (let c = 0; c < 3; c++) out[c] += weights[p] * parameters[offset + p * 3 + c];
  }
  return out;
};

// Fits bicubic Hermite parameters to a smooth map(u, v) → [x, y, z] on a
// nU × nV grid of elements over u, v ∈ [0, 1]. Derivatives are taken by
// central differences and scaled by the element size, so ∂x/∂ξ = ∂x/∂u · Δu.
// The map must be defined slightly outside [0, 1] (step h); a map that is
// periodic in u (e.g. u = θ / 2π) gives a C1 seam. Returns a Float32Array of
// nU · nV · 16 · 3 values, element (i, j) at index (j · nU + i).
const fitBicubicSurface = (map, nU, nV, h = 1e-4) => {
  const du = 1 / nU;
  const dv = 1 / nV;
  const nodeParameters = (u, v) => {
    const f = (a, b) => map(u + a * h, v + b * h);
    const x = map(u, v);
    const xu = [];
    const xv = [];
    const xuv = [];
    const pp = f(1, 1);
    const pm = f(1, -1);
    const mp = f(-1, 1);
    const mm = f(-1, -1);
    const up = f(1, 0);
    const um = f(-1, 0);
    const vp = f(0, 1);
    const vm = f(0, -1);
    for (let c = 0; c < 3; c++) {
      xu[c] = ((up[c] - um[c]) / (2 * h)) * du;
      xv[c] = ((vp[c] - vm[c]) / (2 * h)) * dv;
      xuv[c] = ((pp[c] - pm[c] - mp[c] + mm[c]) / (4 * h * h)) * du * dv;
    }
    return [x, xu, xv, xuv];
  };
  const out = new Float32Array(nU * nV * BICUBIC_PARAMETER_COUNT * 3);
  for (let j = 0; j < nV; j++) {
    for (let i = 0; i < nU; i++) {
      const base = (j * nU + i) * BICUBIC_PARAMETER_COUNT * 3;
      for (let node = 0; node < 4; node++) {
        const u = (i + (node & 1)) * du;
        const v = (j + (node >> 1)) * dv;
        const parameters = nodeParameters(u, v);
        for (let derivative = 0; derivative < 4; derivative++) {
          out.set(parameters[derivative], base + (node * 4 + derivative) * 3);
        }
      }
    }
  }
  return out;
};

export {
  BICUBIC_PARAMETER_COUNT,
  hermiteBasis,
  hermiteBasisDerivative,
  bicubicWeights,
  evaluateBicubic,
  fitBicubicSurface,
};
