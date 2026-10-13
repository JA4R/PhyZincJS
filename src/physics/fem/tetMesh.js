// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Linear tetrahedral mesh utilities (CPU, no three.js dependency): shape
// function gradients, boundary extraction, lumped masses, explicit time step
// limits and the FE diffusion operator used by the monodomain model.
//
// Meshes are plain objects:
//   positions: Float64Array(3 · nodeCount), reference coordinates
//   tets: Int32Array(4 · tetCount), positively oriented node indices

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (a) => Math.sqrt(dot(a, a));
const point = (positions, i) => [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]];

const signedTetVolume = (positions, a, b, c, d) => {
  const x0 = point(positions, a);
  return (
    dot(
      sub(point(positions, b), x0),
      cross(sub(point(positions, c), x0), sub(point(positions, d), x0)),
    ) / 6
  );
};

// Reference volume and shape function gradients ∂N_a/∂X of each tet. Returns
// { volumes: Float64Array(tetCount), gradients: Float64Array(12 · tetCount) }
// with gradient of local node a at [12e + 3a, 12e + 3a + 3).
const tetGradients = (positions, tets) => {
  const tetCount = tets.length / 4;
  const volumes = new Float64Array(tetCount);
  const gradients = new Float64Array(tetCount * 12);
  for (let e = 0; e < tetCount; e++) {
    const x = [0, 1, 2, 3].map((a) => point(positions, tets[4 * e + a]));
    const e1 = sub(x[1], x[0]);
    const e2 = sub(x[2], x[0]);
    const e3 = sub(x[3], x[0]);
    const det = dot(e1, cross(e2, e3));
    volumes[e] = det / 6;
    // Rows of the inverse of [e1 e2 e3] are the gradients of N1, N2, N3.
    const g1 = cross(e2, e3).map((v) => v / det);
    const g2 = cross(e3, e1).map((v) => v / det);
    const g3 = cross(e1, e2).map((v) => v / det);
    const g0 = [0, 1, 2].map((c) => -(g1[c] + g2[c] + g3[c]));
    [g0, g1, g2, g3].forEach((g, a) => gradients.set(g, 12 * e + 3 * a));
  }
  return { volumes, gradients };
};

const TET_FACES = [
  [1, 2, 3, 0],
  [0, 3, 2, 1],
  [0, 1, 3, 2],
  [0, 2, 1, 3],
];

// Faces used by exactly one tet, oriented so their normal (b - a) × (c - a)
// points out of the mesh. Returns an array of { face: [a, b, c], tet }.
const boundaryFacesWithTets = (positions, tets) => {
  const faces = new Map();
  for (let e = 0; e < tets.length / 4; e++) {
    for (const [i, j, k, opposite] of TET_FACES) {
      const face = [tets[4 * e + i], tets[4 * e + j], tets[4 * e + k]];
      const key = [...face].sort((p, q) => p - q).join(',');
      if (faces.has(key)) {
        faces.delete(key);
      } else {
        faces.set(key, { face, opposite: tets[4 * e + opposite], tet: e });
      }
    }
  }
  return [...faces.values()].map(({ face, opposite, tet }) => {
    const [a, b, c] = face;
    const outward = signedTetVolume(positions, a, b, c, opposite) < 0;
    return { face: outward ? face : [a, c, b], tet };
  });
};

// As boundaryFacesWithTets, returning just the faces [a, b, c].
const boundaryFaces = (positions, tets) =>
  boundaryFacesWithTets(positions, tets).map(({ face }) => face);

// Pairs boundary triangles ({ face, tet }) that share their longest edge,
// which on a structured mesh is the diagonal of a quad, so each quad can be
// drawn once. Returns [{ nodes: [a, b, c, d], tet }]: the first triangle's
// nodes, then the paired triangle's opposite node (d = c when a triangle has
// no partner, e.g. in the collapsed apex fan), and the first triangle's tet.
const pairBoundaryTriangles = (positions, triangles) => {
  const edgeKey = (p, q) => (p < q ? `${p},${q}` : `${q},${p}`);
  const longest = triangles.map(({ face }) => {
    let best = null;
    for (let k = 0; k < 3; k++) {
      const p = face[k];
      const q = face[(k + 1) % 3];
      const d = sub(point(positions, p), point(positions, q));
      const lengthSq = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      if (!best || lengthSq > best.lengthSq) {
        best = { key: edgeKey(p, q), lengthSq, opposite: face[(k + 2) % 3] };
      }
    }
    return best;
  });
  const byEdge = new Map();
  longest.forEach(({ key }, t) => byEdge.set(key, [...(byEdge.get(key) ?? []), t]));
  const used = new Uint8Array(triangles.length);
  const quads = [];
  triangles.forEach(({ face, tet }, t) => {
    if (used[t]) return;
    used[t] = 1;
    const partner = byEdge.get(longest[t].key).find((u) => u !== t && !used[u]);
    if (partner === undefined) {
      quads.push({ nodes: [...face, face[2]], tet });
      return;
    }
    used[partner] = 1;
    quads.push({ nodes: [...face, longest[partner].opposite], tet });
  });
  return quads;
};

// Smallest altitude of a tet: the length that limits its explicit time step.
const minAltitude = (positions, tets, e, volume) => {
  let maxArea = 0;
  for (const [i, j, k] of TET_FACES) {
    const a = point(positions, tets[4 * e + i]);
    const n = cross(
      sub(point(positions, tets[4 * e + j]), a),
      sub(point(positions, tets[4 * e + k]), a),
    );
    maxArea = Math.max(maxArea, length(n) / 2);
  }
  return (3 * volume) / maxArea;
};

// Lumped nodal masses for density ρ, with selective (element) mass scaling:
// any tet whose own stable step (minAltitude / wave speed) is below
// targetTimeStep gets its density raised just enough to reach it. This is
// standard in explicit FE; it only adds mass to the few small tets near a
// collapsed apex. stiffness = K + 4μ/3 (P-wave modulus). Returns
// { masses, scaledTetCount }.
const lumpedMasses = (positions, tets, volumes, density, stiffness, targetTimeStep) => {
  const nodeCount = positions.length / 3;
  const masses = new Float64Array(nodeCount);
  let scaledTetCount = 0;
  for (let e = 0; e < volumes.length; e++) {
    const h = minAltitude(positions, tets, e, volumes[e]);
    // Stable step of a linear tet ≈ h / c with c = sqrt(stiffness / ρ).
    const requiredDensity = stiffness * (targetTimeStep / h) ** 2;
    const rho = Math.max(density, requiredDensity);
    if (rho > density) scaledTetCount++;
    for (let a = 0; a < 4; a++) masses[tets[4 * e + a]] += (rho * volumes[e]) / 4;
  }
  return { masses, scaledTetCount };
};

// For a gather (force summation without atomics): each node's list of
// "contribution slots", in CSR form. Tet e writes local node a's force to slot
// 4e + a; extra triangles (e.g. pressure faces) write corner k of triangle t
// to slot 4 · tetCount + 3t + k. Returns { offsets: Int32Array(nodeCount + 1),
// slots: Int32Array, slotCount }.
const contributionCSR = (nodeCount, tets, triangles = []) => {
  const counts = new Int32Array(nodeCount + 1);
  tets.forEach((n) => counts[n + 1]++);
  triangles.forEach((tri) => tri.forEach((n) => counts[n + 1]++));
  for (let i = 0; i < nodeCount; i++) counts[i + 1] += counts[i];
  const offsets = Int32Array.from(counts);
  const fill = Int32Array.from(counts);
  const slots = new Int32Array(offsets[nodeCount]);
  tets.forEach((n, slot) => {
    slots[fill[n]++] = slot;
  });
  const tetSlots = tets.length;
  triangles.forEach((tri, t) =>
    tri.forEach((n, k) => {
      slots[fill[n]++] = tetSlots + 3 * t + k;
    }),
  );
  return { offsets, slots, slotCount: tetSlots + 3 * triangles.length };
};

// Linear FE discretisation of ∇·(D∇u) with lumped mass: du_a/dt =
// -(1/M_a) Σ_b K_ab u_b, K_ab = Σ_e V_e ∇N_a·D_e ∇N_b. D_e is transversely
// isotropic: D = dTransverse·I + (dFibre - dTransverse)·f⊗f with f the tet's
// unit fibre direction (fibres: Float64Array(3 · tetCount)). Returns CSR
// off-diagonal entries { offsets, neighbours, weights } plus per-node diagonal
// and lumped mass, and the largest stable explicit Euler step.
const diffusionOperator = (positions, tets, volumes, gradients, fibres, dFibre, dTransverse) => {
  const nodeCount = positions.length / 3;
  const rows = Array.from({ length: nodeCount }, () => new Map());
  const diagonal = new Float64Array(nodeCount);
  const mass = new Float64Array(nodeCount);
  for (let e = 0; e < volumes.length; e++) {
    const f = [fibres[3 * e], fibres[3 * e + 1], fibres[3 * e + 2]];
    const g = [0, 1, 2, 3].map((a) => [...gradients.subarray(12 * e + 3 * a, 12 * e + 3 * a + 3)]);
    const D = (v) => {
      const along = (dFibre - dTransverse) * dot(f, v);
      return v.map((vc, c) => dTransverse * vc + along * f[c]);
    };
    for (let a = 0; a < 4; a++) {
      const na = tets[4 * e + a];
      mass[na] += volumes[e] / 4;
      const Dga = D(g[a]);
      for (let b = 0; b < 4; b++) {
        const nb = tets[4 * e + b];
        const k = volumes[e] * dot(Dga, g[b]);
        if (na === nb) {
          diagonal[na] += k;
        } else {
          rows[na].set(nb, (rows[na].get(nb) ?? 0) + k);
        }
      }
    }
  }
  const offsets = new Int32Array(nodeCount + 1);
  rows.forEach((row, i) => (offsets[i + 1] = offsets[i] + row.size));
  const neighbours = new Int32Array(offsets[nodeCount]);
  const weights = new Float32Array(offsets[nodeCount]);
  let maxRate = 0;
  rows.forEach((row, i) => {
    let j = offsets[i];
    let gershgorin = Math.abs(diagonal[i]);
    for (const [nb, k] of row) {
      neighbours[j] = nb;
      weights[j++] = k;
      gershgorin += Math.abs(k);
    }
    maxRate = Math.max(maxRate, gershgorin / mass[i]);
  });
  // Forward Euler on du/dt = -M⁻¹K u is stable for dt < 2 / λmax.
  return { offsets, neighbours, weights, diagonal, mass, stableTimeStep: 2 / maxRate };
};

export {
  signedTetVolume,
  tetGradients,
  boundaryFaces,
  boundaryFacesWithTets,
  pairBoundaryTriangles,
  minAltitude,
  lumpedMasses,
  contributionCSR,
  diffusionOperator,
};
