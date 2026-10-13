// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Tricubic Hermite finite elements for the LV wall (CPU, no three.js
// dependency): basis tabulation, Gauss quadrature, the mesh with shared
// nodal derivatives and a collapsed apex, and f64 reference implementations
// of the element residuals that the GPU solvers (hermiteExplicitSolid.js,
// hermiteImplicitSolid.js) mirror. Units: mm, ms, mg, kPa.
//
// Local numbering: element node n = n1 + 2·n2 + 4·n3 (n_k ∈ {0, 1} the end
// of ξ_k), derivative d = d1 + 2·d2 + 4·d3 (d_k = 1 if differentiated along
// ξ_k), i.e. [x, x1, x2, x12, x3, x13, x23, x123], local DOF a = 8n + d. Each
// DOF is a 3-vector. Derivatives are with respect to ξ; the mesh is uniform in
// each direction, so neighbouring elements can share them without scale
// factors.

import { hermiteBasis, hermiteBasisDerivative } from './hermite.js';
import { LV_GEOMETRY, baseZ, fibreDirection, lvPoint } from './leftVentricle.js';

const LOCAL_DOFS = 64;

// ξ1 → θ (around), ξ2 → s (apex to base), ξ3 → transmural (endo to epi).
const DIRECTIONS = 3;

// 1D factor of local DOF (node end `end`, derivative flag `slope`) at ξ:
// H0/H1 at ξ = 0, H2/H3 at ξ = 1; `derivative` differentiates it.
const basis1D = (xi, end, slope, derivative) =>
  (derivative ? hermiteBasisDerivative(xi) : hermiteBasis(xi))[2 * end + slope];

// Weights of the 64 local DOFs at ξ, differentiated once along each
// direction k with diff[k] = 1.
const tricubicWeights = (xi, diff = [0, 0, 0]) => {
  const w = new Float64Array(LOCAL_DOFS);
  for (let a = 0; a < LOCAL_DOFS; a++) {
    const n = a >> 3;
    const d = a & 7;
    let value = 1;
    for (let k = 0; k < DIRECTIONS; k++) {
      value *= basis1D(xi[k], (n >> k) & 1, (d >> k) & 1, diff[k]);
    }
    w[a] = value;
  }
  return w;
};

// Trilinear weights of the 8 element nodes (pressure interpolation).
const trilinearWeights = (xi) =>
  Array.from({ length: 8 }, (_, n) =>
    [0, 1, 2].reduce((v, k) => v * ((n >> k) & 1 ? xi[k] : 1 - xi[k]), 1),
  );

// Gauss-Legendre points and weights on [0, 1].
const GAUSS = {
  3: [
    [0.5 - Math.sqrt(0.15), 0.5, 0.5 + Math.sqrt(0.15)],
    [5 / 18, 8 / 18, 5 / 18],
  ],
  4: [
    [0.0694318442029737, 0.3300094782075719, 0.6699905217924281, 0.9305681557970263],
    [0.1739274225687269, 0.3260725774312731, 0.3260725774312731, 0.1739274225687269],
  ],
};

const gaussPoints = (order, dimensions) => {
  const [p, w] = GAUSS[order];
  const points = [];
  const weights = [];
  const recurse = (prefix, weight) => {
    if (prefix.length === dimensions) {
      points.push(prefix);
      weights.push(weight);
      return;
    }
    p.forEach((x, i) => recurse([...prefix, x], weight * w[i]));
  };
  recurse([], 1);
  return { points, weights };
};

const det3 = (c0, c1, c2) =>
  c0[0] * (c1[1] * c2[2] - c1[2] * c2[1]) -
  c1[0] * (c0[1] * c2[2] - c0[2] * c2[1]) +
  c2[0] * (c0[1] * c1[2] - c0[2] * c1[1]);

// Inverse of the matrix with columns c0, c1, c2; returns its rows.
const inverseRows = (c0, c1, c2) => {
  const det = det3(c0, c1, c2);
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  return [cross(c1, c2), cross(c2, c0), cross(c0, c1)].map((r) => r.map((v) => v / det));
};

// The LV wall as nCirc × nLong × nWall tricubic Hermite elements over the
// same prolate spheroidal geometry as the tet mesh (leftVentricle.js).
// Global DOFs: a non-apex node has 8 (x and its 7 derivatives). An apex node
// (one per wall layer) collapses a ring of nodes, so ∂/∂ξ1 and ∂²/∂ξ1∂ξ3 are
// zero there, x and ∂/∂ξ3 are shared, and the derivatives along the
// meridian (x2, x12, x23, x123) have one version per meridian i, shared by
// the two elements that meet along it.
//
// The base ring is held: x, x1, x3 and x13 of every base node are fixed, so
// the base stays in its plane while the wall slope there is free.
//
// Returns {
//   elementCount, dofCount (3-vector DOFs), pressureCount,
//   elementDofs: Int32Array(64E), global DOF per local DOF, -1 = zero,
//   elementPressure: Int32Array(8E), pressure node per element node,
//   reference: Float64Array(3·dofCount) reference DOF values,
//   fixed: Uint8Array(dofCount),
//   gauss: { points, weights } (volume), faceGauss (ξ3 = 0 faces),
//   volumeTable: Float64Array(G·64·4) [N, ∂N/∂ξ1, ∂N/∂ξ2, ∂N/∂ξ3],
//   pressureTable: Float64Array(G·8) trilinear weights,
//   faceTable: Float64Array(FG·64·4) [N, ∂N/∂ξ1, ∂N/∂ξ2, 0] on ξ3 = 0,
//   gpData: Float64Array(E·G·16): per Gauss point the rows of ∂ξ/∂X (xyz)
//     with w·det(∂X/∂ξ) in the first row's 4th slot, then the fibre f0,
//   endoElements: elements whose ξ3 = 0 face is the endocardium,
//   cavityOrigin, nCirc, nLong, nWall,
// }
const buildLVTricubicMesh = ({
  nCirc = 8,
  nLong = 4,
  nWall = 1,
  gaussOrder = 4,
  geometry = LV_GEOMETRY,
} = {}) => {
  // Node (k, j, i): layer k, ring j (0 = apex), around i.
  const layerNodes = 1 + nLong * nCirc;
  const nodeIndex = (k, j, i) =>
    k * layerNodes + (j === 0 ? 0 : 1 + (j - 1) * nCirc + (((i % nCirc) + nCirc) % nCirc));
  const nodeCount = (nWall + 1) * layerNodes;
  const apexDofCount = 2 + 4 * nCirc;
  const nodeDofBase = new Int32Array(nodeCount);
  let dofCount = 0;
  for (let n = 0; n < nodeCount; n++) {
    nodeDofBase[n] = dofCount;
    dofCount += n % layerNodes === 0 ? apexDofCount : 8;
  }
  // Global DOF of derivative d at node (k, j, i); for an apex node i picks
  // the meridian version. -1 for derivatives that vanish at the apex.
  const APEX_VERSIONED = { 2: 0, 3: 1, 6: 2, 7: 3 };
  const dofOf = (k, j, i, d) => {
    const base = nodeDofBase[nodeIndex(k, j, i)];
    if (j !== 0) return base + d;
    if (d === 0) return base;
    if (d === 4) return base + 1;
    if (d === 1 || d === 5) return -1;
    const version = ((i % nCirc) + nCirc) % nCirc;
    return base + 2 + 4 * version + APEX_VERSIONED[d];
  };

  const elementCount = nCirc * nLong * nWall;
  const elementDofs = new Int32Array(elementCount * LOCAL_DOFS);
  const elementPressure = new Int32Array(elementCount * 8);
  const endoElements = [];
  const elementIndex = (k, j, i) => (k * nLong + j) * nCirc + i;
  for (let k = 0; k < nWall; k++) {
    for (let j = 0; j < nLong; j++) {
      for (let i = 0; i < nCirc; i++) {
        const e = elementIndex(k, j, i);
        if (k === 0) endoElements.push(e);
        for (let n = 0; n < 8; n++) {
          const [ni, nj, nk] = [n & 1, (n >> 1) & 1, (n >> 2) & 1];
          elementPressure[8 * e + n] = nodeIndex(k + nk, j + nj, i + ni);
          for (let d = 0; d < 8; d++) {
            elementDofs[LOCAL_DOFS * e + 8 * n + d] = dofOf(k + nk, j + nj, i + ni, d);
          }
        }
      }
    }
  }

  // Reference DOF values: derivatives of the geometric map by central
  // differences in (u1, u2, u3) = (θ / 2π, s, transmural), scaled by the
  // element size so they are derivatives with respect to ξ.
  const map = (u) => lvPoint(u[2], u[1], 2 * Math.PI * u[0], geometry);
  const size = [1 / nCirc, 1 / nLong, 1 / nWall];
  const h = 1e-3;
  const derivative = (u, d) => {
    const dirs = [0, 1, 2].filter((k) => (d >> k) & 1);
    const out = [0, 0, 0];
    for (let combo = 0; combo < 1 << dirs.length; combo++) {
      const v = [...u];
      let sign = 1;
      dirs.forEach((k, bit) => {
        const plus = (combo >> bit) & 1;
        v[k] += plus ? h : -h;
        if (!plus) sign = -sign;
      });
      const p = map(v);
      for (let c = 0; c < 3; c++) out[c] += sign * p[c];
    }
    const scale = dirs.reduce((s, k) => (s * size[k]) / (2 * h), 1);
    return out.map((v) => v * scale);
  };
  const reference = new Float64Array(3 * dofCount);
  const fixed = new Uint8Array(dofCount);
  for (let k = 0; k <= nWall; k++) {
    for (let j = 0; j <= nLong; j++) {
      // Apex: evaluate every version along its own meridian.
      for (let i = 0; i < nCirc; i++) {
        const u = [i / nCirc, j / nLong, k / nWall];
        for (let d = 0; d < 8; d++) {
          const g = dofOf(k, j, i, d);
          if (g < 0) continue;
          reference.set(d === 0 ? map(u) : derivative(u, d), 3 * g);
          if (j === nLong && (d === 0 || d === 1 || d === 4 || d === 5)) fixed[g] = 1;
        }
      }
    }
  }

  // Basis tables at the Gauss points (shared by every element: all elements
  // are the unit cube in ξ).
  const gauss = gaussPoints(gaussOrder, 3);
  const G = gauss.points.length;
  const volumeTable = new Float64Array(G * LOCAL_DOFS * 4);
  const pressureTable = new Float64Array(G * 8);
  gauss.points.forEach((xi, g) => {
    const tables = [
      tricubicWeights(xi),
      tricubicWeights(xi, [1, 0, 0]),
      tricubicWeights(xi, [0, 1, 0]),
      tricubicWeights(xi, [0, 0, 1]),
    ];
    for (let a = 0; a < LOCAL_DOFS; a++) {
      for (let t = 0; t < 4; t++) volumeTable[(g * LOCAL_DOFS + a) * 4 + t] = tables[t][a];
    }
    pressureTable.set(trilinearWeights(xi), g * 8);
  });
  const faceGauss = gaussPoints(gaussOrder, 2);
  const FG = faceGauss.points.length;
  const faceTable = new Float64Array(FG * LOCAL_DOFS * 4);
  faceGauss.points.forEach(([x1, x2], g) => {
    const xi = [x1, x2, 0];
    const tables = [
      tricubicWeights(xi),
      tricubicWeights(xi, [1, 0, 0]),
      tricubicWeights(xi, [0, 1, 0]),
    ];
    for (let a = 0; a < LOCAL_DOFS; a++) {
      for (let t = 0; t < 3; t++) faceTable[(g * LOCAL_DOFS + a) * 4 + t] = tables[t][a];
    }
  });

  const mesh = {
    nCirc,
    nLong,
    nWall,
    elementCount,
    dofCount,
    pressureCount: nodeCount,
    elementDofs,
    elementPressure,
    reference,
    fixed,
    gauss,
    faceGauss,
    volumeTable,
    pressureTable,
    faceTable,
    endoElements,
    cavityOrigin: [0, 0, baseZ(geometry)],
  };

  // Reference geometry at the Gauss points: ∂ξ/∂X, w·det(∂X/∂ξ), fibres.
  const gpData = new Float64Array(elementCount * G * 16);
  for (let e = 0; e < elementCount; e++) {
    for (let g = 0; g < G; g++) {
      const { x, dxi } = interpolate(mesh, reference, e, g);
      const rows = inverseRows(...dxi);
      const base = (e * G + g) * 16;
      rows.forEach((r, j) => gpData.set(r, base + 4 * j));
      gpData[base + 3] = gauss.weights[g] * det3(...dxi);
      gpData.set(fibreDirection(x, geometry), base + 12);
    }
  }
  mesh.gpData = gpData;
  return mesh;
};

// Position and ∂x/∂ξ_k (k = 0..2) of element e at volume Gauss point g, for
// global DOF values x (Float64Array(3·dofCount)).
const interpolate = (mesh, x, e, g) => {
  const pos = [0, 0, 0];
  const dxi = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let a = 0; a < LOCAL_DOFS; a++) {
    const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
    if (dof < 0) continue;
    const t = (g * LOCAL_DOFS + a) * 4;
    for (let c = 0; c < 3; c++) {
      const v = x[3 * dof + c];
      pos[c] += mesh.volumeTable[t] * v;
      for (let k = 0; k < 3; k++) dxi[k][c] += mesh.volumeTable[t + 1 + k] * v;
    }
  }
  return { x: pos, dxi };
};

// Material parameters (kPa), shared with TLEDOptions' meanings.
const HERMITE_MATERIAL = {
  shearModulus: 3,
  bulkModulus: 50,
  fibreStiffness: 10,
  fibreExponent: 10,
};

// 2nd Piola-Kirchhoff stress S (rows) for deformation gradient columns F,
// fibre f0, active tension Ta and, for 'incompressible', hydrostatic
// pressure p. Returns { S, J }.
//   compressible:   μ J^(-2/3) (I - I1/3 C⁻¹) + K J (J - 1) C⁻¹ + γ f0⊗f0
//   incompressible: μ (I - C⁻¹) - p J C⁻¹ + γ f0⊗f0
// with γ = 2 a_f (I4 - 1) exp(b_f (I4 - 1)²) [I4 > 1] + Ta.
const secondPiolaKirchhoff = (F, f0, Ta, material, mode, p = 0) => {
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const C = [0, 1, 2].map((i) => [0, 1, 2].map((j) => dot(F[i], F[j])));
  const J = det3(F[0], F[1], F[2]);
  const Cinv = inverseRows(C[0], C[1], C[2]);
  const I1 = C[0][0] + C[1][1] + C[2][2];
  const Ff = [0, 1, 2].map((c) => F[0][c] * f0[0] + F[1][c] * f0[1] + F[2][c] * f0[2]);
  const stretch = dot(Ff, Ff) - 1;
  const gamma =
    (stretch > 0
      ? 2 *
        material.fibreStiffness *
        stretch *
        Math.exp(Math.min(material.fibreExponent * stretch * stretch, 20))
      : 0) + Ta;
  const { shearModulus: mu, bulkModulus: K } = material;
  const S = [0, 1, 2].map((i) =>
    [0, 1, 2].map((j) => {
      const delta = i === j ? 1 : 0;
      const fibre = gamma * f0[i] * f0[j];
      if (mode === 'incompressible') {
        return mu * (delta - Cinv[i][j]) - p * J * Cinv[i][j] + fibre;
      }
      const Jc = Math.max(J, 0.05);
      const iso = mu * Math.pow(Jc, -2 / 3);
      return iso * (delta - (I1 / 3) * Cinv[i][j]) + K * Jc * (Jc - 1) * Cinv[i][j] + fibre;
    }),
  );
  return { S, J };
};

// Stress at volume Gauss point g of element e, from the current ∂x/∂ξ
// (dxi[k] = ∂x/∂ξ_k) and pressure pg, as G_j = w det Σ_m ∂ξ_j/∂X_m P_col_m
// (so the internal force on local DOF a is Σ_j ∂N_a/∂ξ_j G_j) and J.
const gaussPointStress = (mesh, e, g, dxi, pg, Ta, material, mode) => {
  const base = (e * mesh.gauss.points.length + g) * 16;
  const gp = mesh.gpData;
  const inv = [0, 1, 2].map((j) => [gp[base + 4 * j], gp[base + 4 * j + 1], gp[base + 4 * j + 2]]);
  const wdet = gp[base + 3];
  const f0 = [gp[base + 12], gp[base + 13], gp[base + 14]];
  // F columns: ∂x/∂X_m = Σ_j ∂x/∂ξ_j ∂ξ_j/∂X_m.
  const F = [0, 1, 2].map((m) =>
    [0, 1, 2].map((c) => dxi[0][c] * inv[0][m] + dxi[1][c] * inv[1][m] + dxi[2][c] * inv[2][m]),
  );
  const { S, J } = secondPiolaKirchhoff(F, f0, Ta, material, mode, pg);
  const P = [0, 1, 2].map((m) =>
    [0, 1, 2].map((c) => F[0][c] * S[0][m] + F[1][c] * S[1][m] + F[2][c] * S[2][m]),
  );
  const Gj = [0, 1, 2].map((j) =>
    [0, 1, 2].map((c) => wdet * (inv[j][0] * P[0][c] + inv[j][1] * P[1][c] + inv[j][2] * P[2][c])),
  );
  return { Gj, J, wdet };
};

const pressureAt = (mesh, p, e, g) => {
  let pg = 0;
  for (let n = 0; n < 8; n++)
    pg += mesh.pressureTable[g * 8 + n] * p[mesh.elementPressure[8 * e + n]];
  return pg;
};

// Adds Gauss point g's contribution to an element force vector (192) and
// pressure residual (8).
const accumulate = (mesh, g, { Gj, J, wdet }, force, pressureResidual, mode) => {
  for (let a = 0; a < LOCAL_DOFS; a++) {
    const t = (g * LOCAL_DOFS + a) * 4;
    const n1 = mesh.volumeTable[t + 1];
    const n2 = mesh.volumeTable[t + 2];
    const n3 = mesh.volumeTable[t + 3];
    for (let c = 0; c < 3; c++) force[3 * a + c] += n1 * Gj[0][c] + n2 * Gj[1][c] + n3 * Gj[2][c];
  }
  if (mode === 'incompressible') {
    for (let n = 0; n < 8; n++)
      pressureResidual[n] -= mesh.pressureTable[g * 8 + n] * (J - 1) * wdet;
  }
};

// Internal force of element e (Float64Array(192), local DOF a, coordinate c
// at 3a + c) and, for 'incompressible', its pressure residual
// r_k = -∫ ψ_k (J - 1) dV (Float64Array(8)). x: global DOF values; p:
// pressure node values (incompressible only).
const elementResidual = (mesh, x, p, e, Ta, material, mode) => {
  const force = new Float64Array(3 * LOCAL_DOFS);
  const pressureResidual = new Float64Array(8);
  for (let g = 0; g < mesh.gauss.points.length; g++) {
    const { dxi } = interpolate(mesh, x, e, g);
    const pg = mode === 'incompressible' ? pressureAt(mesh, p, e, g) : 0;
    const stress = gaussPointStress(mesh, e, g, dxi, pg, Ta, material, mode);
    accumulate(mesh, g, stress, force, pressureResidual, mode);
  }
  return { force, pressureResidual };
};

// Pressure load on the endocardial (ξ3 = 0) face of element e: the
// equivalent nodal forces of cavity pressure pCav (Float64Array(192)) and
// the face's share of the cavity volume (closed by the fixed base plane).
const faceLoad = (mesh, x, e, pCav) => {
  const force = new Float64Array(3 * LOCAL_DOFS);
  let volume = 0;
  const o = mesh.cavityOrigin;
  mesh.faceGauss.points.forEach((_, g) => {
    const pos = [0, 0, 0];
    const d1 = [0, 0, 0];
    const d2 = [0, 0, 0];
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
      if (dof < 0) continue;
      const t = (g * LOCAL_DOFS + a) * 4;
      for (let c = 0; c < 3; c++) {
        const v = x[3 * dof + c];
        pos[c] += mesh.faceTable[t] * v;
        d1[c] += mesh.faceTable[t + 1] * v;
        d2[c] += mesh.faceTable[t + 2] * v;
      }
    }
    // ∂x/∂ξ1 × ∂x/∂ξ2 points out of the cavity (into the wall).
    const w = mesh.faceGauss.weights[g];
    const n = [
      d1[1] * d2[2] - d1[2] * d2[1],
      d1[2] * d2[0] - d1[0] * d2[2],
      d1[0] * d2[1] - d1[1] * d2[0],
    ].map((v) => v * w);
    volume += ((pos[0] - o[0]) * n[0] + (pos[1] - o[1]) * n[1] + (pos[2] - o[2]) * n[2]) / 3;
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const N = mesh.faceTable[(g * LOCAL_DOFS + a) * 4];
      for (let c = 0; c < 3; c++) force[3 * a + c] += pCav * N * n[c];
    }
  });
  return { force, volume };
};

// Global residual R = f_int - f_ext (Float64Array(3·dofCount), zero at fixed
// DOFs), pressure residual (Float64Array(pressureCount)) and cavity volume.
const assembleResidual = (mesh, x, p, Ta, pCav, material, mode) => {
  const R = new Float64Array(3 * mesh.dofCount);
  const Rp = new Float64Array(mesh.pressureCount);
  const scatter = (e, force, sign) => {
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
      if (dof < 0) continue;
      for (let c = 0; c < 3; c++) R[3 * dof + c] += sign * force[3 * a + c];
    }
  };
  for (let e = 0; e < mesh.elementCount; e++) {
    const { force, pressureResidual } = elementResidual(mesh, x, p, e, Ta, material, mode);
    scatter(e, force, 1);
    for (let n = 0; n < 8; n++) Rp[mesh.elementPressure[8 * e + n]] += pressureResidual[n];
  }
  let volume = 0;
  for (const e of mesh.endoElements) {
    const load = faceLoad(mesh, x, e, pCav);
    scatter(e, load.force, -1);
    volume += load.volume;
  }
  for (let i = 0; i < mesh.dofCount; i++) {
    if (mesh.fixed[i]) R.fill(0, 3 * i, 3 * i + 3);
  }
  return { R, Rp, volume };
};

// Allocation-free version of gaussPointStress for the stiffness loops:
// dxi: Float64Array(9) (∂x/∂ξ_k at 3k), out: Float64Array(10) receives G
// (G_j at 3j) and J.
const gaussPointStressFlat = (gp, base, dxi, pg, Ta, material, mode, out) => {
  const F = new Float64Array(9); // column m at 3m
  for (let m = 0; m < 3; m++) {
    for (let c = 0; c < 3; c++) {
      F[3 * m + c] =
        dxi[c] * gp[base + m] + dxi[3 + c] * gp[base + 4 + m] + dxi[6 + c] * gp[base + 8 + m];
    }
  }
  const Fm = [F.subarray(0, 3), F.subarray(3, 6), F.subarray(6, 9)];
  const f0 = [gp[base + 12], gp[base + 13], gp[base + 14]];
  const { S, J } = secondPiolaKirchhoff(Fm, f0, Ta, material, mode, pg);
  const wdet = gp[base + 3];
  for (let j = 0; j < 3; j++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let m = 0; m < 3; m++) {
        const Pmc = F[c] * S[0][m] + F[3 + c] * S[1][m] + F[6 + c] * S[2][m];
        sum += gp[base + 4 * j + m] * Pmc;
      }
      out[3 * j + c] = wdet * sum;
    }
  }
  out[9] = J;
};

// Element stiffness (internal forces only) by central differences at x:
// K (192 × 192, local DOF components 3a + c, row-major) and, for
// 'incompressible', the coupling B = ∂r_p/∂x (8 × 192). A local DOF only
// changes ∂x/∂ξ at each Gauss point by a tabulated amount, so each column
// re-evaluates just the Gauss point stresses. Central differences keep K
// symmetric at the fibre law's kink (I4 = 1), which the reference state sits
// on. Used on the CPU to set up the solvers, not by the solvers themselves.
const elementStiffness = (mesh, x, p, e, Ta, material, mode) => {
  const nu = 3 * LOCAL_DOFS;
  const incompressible = mode === 'incompressible';
  const G = mesh.gauss.points.length;
  const h = 1e-6;
  const dofs = mesh.elementDofs.subarray(LOCAL_DOFS * e, LOCAL_DOFS * (e + 1));
  const baseDxi = [];
  const basePressure = [];
  for (let g = 0; g < G; g++) {
    baseDxi.push(Float64Array.from(interpolate(mesh, x, e, g).dxi.flat()));
    basePressure.push(incompressible ? pressureAt(mesh, p, e, g) : 0);
  }
  const K = new Float64Array(nu * nu);
  const coupling = incompressible ? new Float64Array(8 * nu) : null;
  const dxi = new Float64Array(9);
  const plus = new Float64Array(10);
  const minus = new Float64Array(10);
  for (let col = 0; col < nu; col++) {
    const a = Math.floor(col / 3);
    const c = col % 3;
    if (dofs[a] < 0) continue;
    for (let g = 0; g < G; g++) {
      const t = (g * LOCAL_DOFS + a) * 4;
      const base = (e * G + g) * 16;
      for (const [sign, out] of [
        [1, plus],
        [-1, minus],
      ]) {
        dxi.set(baseDxi[g]);
        for (let k = 0; k < 3; k++) dxi[3 * k + c] += sign * h * mesh.volumeTable[t + 1 + k];
        gaussPointStressFlat(mesh.gpData, base, dxi, basePressure[g], Ta, material, mode, out);
      }
      for (let r = 0; r < LOCAL_DOFS; r++) {
        const tr = (g * LOCAL_DOFS + r) * 4;
        const n1 = mesh.volumeTable[tr + 1];
        const n2 = mesh.volumeTable[tr + 2];
        const n3 = mesh.volumeTable[tr + 3];
        for (let cc = 0; cc < 3; cc++) {
          K[(3 * r + cc) * nu + col] +=
            (n1 * (plus[cc] - minus[cc]) +
              n2 * (plus[3 + cc] - minus[3 + cc]) +
              n3 * (plus[6 + cc] - minus[6 + cc])) /
            (2 * h);
        }
      }
      if (incompressible) {
        const wdet = mesh.gpData[base + 3];
        for (let n = 0; n < 8; n++) {
          coupling[n * nu + col] -=
            (mesh.pressureTable[g * 8 + n] * (plus[9] - minus[9]) * wdet) / (2 * h);
        }
      }
    }
  }
  return { K, coupling };
};

// Global stiffness (internal forces) assembled from elementStiffness, as a
// sparse Map from row · (3·dofCount) + col to value over unknowns 3·dof + c,
// and for 'incompressible' the coupling rows (one Map per pressure node).
const assembleStiffness = (mesh, x, p, Ta, material, mode) => {
  const n = 3 * mesh.dofCount;
  const K = new Map();
  const coupling =
    mode === 'incompressible' ? Array.from({ length: mesh.pressureCount }, () => new Map()) : null;
  const add = (map, key, value) => map.set(key, (map.get(key) ?? 0) + value);
  for (let e = 0; e < mesh.elementCount; e++) {
    const dofs = mesh.elementDofs.subarray(LOCAL_DOFS * e, LOCAL_DOFS * (e + 1));
    const global = (local) => 3 * dofs[Math.floor(local / 3)] + (local % 3);
    const element = elementStiffness(mesh, x, p, e, Ta, material, mode);
    for (let col = 0; col < 3 * LOCAL_DOFS; col++) {
      if (dofs[Math.floor(col / 3)] < 0) continue;
      const gc = global(col);
      for (let row = 0; row < 3 * LOCAL_DOFS; row++) {
        const value = element.K[row * 3 * LOCAL_DOFS + col];
        if (value !== 0 && dofs[Math.floor(row / 3)] >= 0) add(K, global(row) * n + gc, value);
      }
      if (coupling) {
        for (let k = 0; k < 8; k++) {
          add(
            coupling[mesh.elementPressure[8 * e + k]],
            gc,
            element.coupling[k * 3 * LOCAL_DOFS + col],
          );
        }
      }
    }
  }
  return { K, coupling };
};

// Gershgorin row bounds Σ_col |K_row,col| (Float64Array(3·dofCount)), for
// the explicit solver's mass scaling.
const stiffnessRowBounds = (mesh, K) => {
  const n = 3 * mesh.dofCount;
  const bounds = new Float64Array(n);
  for (const [key, value] of K) bounds[Math.floor(key / n)] += Math.abs(value);
  return bounds;
};

// Inverse of a symmetric positive definite n × n row-major matrix by
// Cholesky. If A is not numerically positive definite (e.g. a nearly
// singular mode at the collapsed apex) a growing diagonal shift is added.
const choleskyInverse = (A, n) => {
  let maxDiagonal = 0;
  for (let i = 0; i < n; i++) maxDiagonal = Math.max(maxDiagonal, A[i * n + i]);
  for (let shift = 0; ; shift = shift ? shift * 10 : 1e-10 * maxDiagonal) {
    const L = new Float64Array(n * n);
    let ok = true;
    for (let j = 0; j < n && ok; j++) {
      let d = A[j * n + j] + shift;
      for (let k = 0; k < j; k++) d -= L[j * n + k] ** 2;
      if (!(d > 0)) {
        ok = false;
        break;
      }
      L[j * n + j] = Math.sqrt(d);
      for (let i = j + 1; i < n; i++) {
        let t = A[i * n + j];
        for (let k = 0; k < j; k++) t -= L[i * n + k] * L[j * n + k];
        L[i * n + j] = t / L[j * n + j];
      }
    }
    if (!ok) continue;
    const inv = new Float64Array(n * n);
    const y = new Float64Array(n);
    for (let c = 0; c < n; c++) {
      for (let i = 0; i < n; i++) {
        let sum = i === c ? 1 : 0;
        for (let k = 0; k < i; k++) sum -= L[i * n + k] * y[k];
        y[i] = sum / L[i * n + i];
      }
      for (let i = n - 1; i >= 0; i--) {
        let sum = y[i];
        for (let k = i + 1; k < n; k++) sum -= L[k * n + i] * inv[k * n + c];
        inv[i * n + c] = sum / L[i * n + i];
      }
    }
    return inv;
  }
};

// Preconditioner for the implicit solver's saddle-point system, built once
// at the reference state:
//   blocks: one per element, the free unknowns (3·dof + c) the element
//     touches and the inverse of the global stiffness restricted to them.
//     Summed over elements (additive Schwarz) this captures the coupling
//     between a node's value and its derivatives and between neighbouring
//     nodes; nodal block-Jacobi alone left MINRES stalling.
//   pressureInverse: 1 / S_kk with S = B M_AS Bᵀ, M_AS the additive Schwarz
//     inverse: a diagonal approximation of the pressure Schur complement.
// Both parts are symmetric positive definite, as MINRES requires.
const schwarzPreconditioner = (mesh, x, p, Ta, material) => {
  const n = 3 * mesh.dofCount;
  const { K, coupling } = assembleStiffness(mesh, x, p, Ta, material, 'incompressible');
  const blocks = [];
  for (let e = 0; e < mesh.elementCount; e++) {
    const set = new Set();
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
      if (dof >= 0 && !mesh.fixed[dof]) for (let c = 0; c < 3; c++) set.add(3 * dof + c);
    }
    const unknowns = Int32Array.from([...set].sort((a, b) => a - b));
    const m = unknowns.length;
    const A = new Float64Array(m * m);
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < m; j++) {
        A[i * m + j] =
          ((K.get(unknowns[i] * n + unknowns[j]) ?? 0) +
            (K.get(unknowns[j] * n + unknowns[i]) ?? 0)) /
          2;
      }
    }
    blocks.push({ unknowns, inverse: choleskyInverse(A, m) });
  }
  const applyBlocks = (v) => {
    const z = new Float64Array(n);
    for (const { unknowns, inverse } of blocks) {
      const m = unknowns.length;
      for (let i = 0; i < m; i++) {
        let sum = 0;
        for (let j = 0; j < m; j++) sum += inverse[i * m + j] * v[unknowns[j]];
        z[unknowns[i]] += sum;
      }
    }
    return z;
  };
  const pressureInverse = new Float64Array(mesh.pressureCount);
  coupling.forEach((row, k) => {
    const b = new Float64Array(n);
    for (const [u, value] of row) if (!mesh.fixed[Math.floor(u / 3)]) b[u] = value;
    const z = applyBlocks(b);
    let schur = 0;
    for (let i = 0; i < n; i++) schur += b[i] * z[i];
    pressureInverse[k] = 1 / schur;
  });
  return { blocks, pressureInverse, apply: applyBlocks };
};

// HRZ-lumped nodal masses (one per DOF, shared by its 3 coordinates):
// the diagonal of each element's consistent mass matrix, scaled so the
// value DOFs carry the element's whole mass. Row-sum lumping is not usable
// for Hermite elements: it gives negative masses for some derivatives.
const lumpedMasses = (mesh, density) => {
  const G = mesh.gauss.points.length;
  const masses = new Float64Array(mesh.dofCount);
  for (let e = 0; e < mesh.elementCount; e++) {
    const diag = new Float64Array(LOCAL_DOFS);
    let elementMass = 0;
    for (let g = 0; g < G; g++) {
      const wdet = mesh.gpData[(e * G + g) * 16 + 3];
      elementMass += density * wdet;
      for (let a = 0; a < LOCAL_DOFS; a++) {
        const N = mesh.volumeTable[(g * LOCAL_DOFS + a) * 4];
        diag[a] += density * N * N * wdet;
      }
    }
    let valueDiag = 0;
    for (let n = 0; n < 8; n++) valueDiag += diag[8 * n];
    const scale = elementMass / valueDiag;
    for (let a = 0; a < LOCAL_DOFS; a++) {
      const dof = mesh.elementDofs[LOCAL_DOFS * e + a];
      if (dof >= 0) masses[dof] += diag[a] * scale;
    }
  }
  return masses;
};

export {
  LOCAL_DOFS,
  inverseRows,
  HERMITE_MATERIAL,
  tricubicWeights,
  trilinearWeights,
  gaussPoints,
  buildLVTricubicMesh,
  interpolate,
  secondPiolaKirchhoff,
  elementResidual,
  faceLoad,
  assembleResidual,
  elementStiffness,
  assembleStiffness,
  stiffnessRowBounds,
  schwarzPreconditioner,
  lumpedMasses,
};
