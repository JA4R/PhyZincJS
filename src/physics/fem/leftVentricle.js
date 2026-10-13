// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Idealised left ventricle (LV) in prolate spheroidal coordinates, the
// classic truncated-ellipsoid benchmark geometry (CPU, no three.js
// dependency). Units: mm. The long axis is the z axis with the apex pointing
// down (-z) and the flat base at z = baseZ.
//
//   x = d sinh λ sin μ cos θ,  y = d sinh λ sin μ sin θ,  z = -d cosh λ cos μ
//
// λ is constant on the endocardium (λEndo) and epicardium (λEpi); μ runs from
// 0 at the apex to μBase(λ) at the base, chosen per λ so that the base is a
// plane. Points are addressed by (transmural, s, θ) with transmural ∈ [0, 1]
// (endo → epi) and s ∈ [0, 1] (apex → base).

import { fitBicubicSurface } from './hermite.js';
import { tetGradients, boundaryFacesWithTets, signedTetVolume } from './tetMesh.js';

const LV_GEOMETRY = {
  focalLength: 50,
  lambdaEndo: 0.45,
  lambdaEpi: 0.62,
  // Endocardial μ at the base; the base plane is the z this gives.
  muBaseEndo: (110 * Math.PI) / 180,
  // Fibre helix angle at the endo- and epicardium (linear in between).
  helixEndo: (60 * Math.PI) / 180,
  helixEpi: (-60 * Math.PI) / 180,
};

const baseZ = (geometry = LV_GEOMETRY) =>
  -geometry.focalLength * Math.cosh(geometry.lambdaEndo) * Math.cos(geometry.muBaseEndo);

const prolateToCartesian = (lambda, mu, theta, d) => [
  d * Math.sinh(lambda) * Math.sin(mu) * Math.cos(theta),
  d * Math.sinh(lambda) * Math.sin(mu) * Math.sin(theta),
  -d * Math.cosh(lambda) * Math.cos(mu),
];

// Inverse of prolateToCartesian; returns [λ, μ, θ].
const cartesianToProlate = (x, d) => {
  const r = Math.hypot(x[0], x[1]);
  const z = -x[2];
  const a = Math.hypot(z + d, r);
  const b = Math.hypot(z - d, r);
  const coshLambda = Math.max((a + b) / (2 * d), 1);
  const cosMu = Math.min(Math.max((a - b) / (2 * d), -1), 1);
  return [Math.acosh(coshLambda), Math.acos(cosMu), Math.atan2(x[1], x[0])];
};

const lambdaAt = (transmural, g) => g.lambdaEndo + (g.lambdaEpi - g.lambdaEndo) * transmural;

// μ of the base plane on the surface λ.
const muBase = (lambda, g) => Math.acos(-baseZ(g) / (g.focalLength * Math.cosh(lambda)));

const lvPoint = (transmural, s, theta, g = LV_GEOMETRY) => {
  const lambda = lambdaAt(transmural, g);
  return prolateToCartesian(lambda, s * muBase(lambda, g), theta, g.focalLength);
};

// Unit fibre direction at x: rotated from the circumferential direction
// towards the apex-to-base direction by the helix angle, which varies
// linearly through the wall.
const fibreDirection = (x, g = LV_GEOMETRY) => {
  const [lambda, mu, theta] = cartesianToProlate(x, g.focalLength);
  const t = Math.min(Math.max((lambda - g.lambdaEndo) / (g.lambdaEpi - g.lambdaEndo), 0), 1);
  const helix = g.helixEndo + (g.helixEpi - g.helixEndo) * t;
  const circumferential = [-Math.sin(theta), Math.cos(theta), 0];
  // ∂x/∂μ, normalised: points from the apex towards the base.
  const dMu = [
    Math.sinh(lambda) * Math.cos(mu) * Math.cos(theta),
    Math.sinh(lambda) * Math.cos(mu) * Math.sin(theta),
    Math.cosh(lambda) * Math.sin(mu),
  ];
  const n = Math.hypot(...dMu);
  return [0, 1, 2].map(
    (c) => Math.cos(helix) * circumferential[c] + (Math.sin(helix) * dMu[c]) / n,
  );
};

// Smooth activation of one heartbeat, 0 at rest and 1 at peak contraction.
// phase ∈ [0, 1) is the fraction of the cycle; contraction occupies the first
// `systole` of it.
const beatActivation = (phase, systole = 0.45) => {
  const p = phase - Math.floor(phase);
  return p < systole ? Math.sin((Math.PI * p) / systole) ** 2 : 0;
};

// Systole lasts 360 ms at 75 bpm (45% of the cycle) and, like the QT
// interval (Bazett), scales with √(cycle length), so faster rates shorten
// diastole much more than systole.
const SYSTOLE_AT_75_BPM = 360;
const systoleDuration = (cycleLength) => SYSTOLE_AT_75_BPM * Math.sqrt(cycleLength / 800);

// Prescribed beat timing whose rate can change while running. Instead of a
// phase computed from time modulo the period, it tracks progress through the
// current systole and the time spent in diastole, so a rate change only
// alters how fast they advance: the activation never jumps.
class HeartbeatClock {
  // bpm: beats per minute; delay: ms of rest before the first beat.
  constructor(bpm = 75, delay = 0) {
    this.setRate(bpm);
    this.systoleProgress = null; // 0..1 during systole, null in diastole
    this.diastoleElapsed = -delay; // negative: still in the initial delay
  }

  setRate(bpm) {
    this.bpm = bpm;
    this.cycleLength = 60000 / bpm;
    // Keep some diastole even at very high rates.
    this.systole = Math.min(systoleDuration(this.cycleLength), 0.9 * this.cycleLength);
  }

  // Advances by dt ms; returns the activation, 0 at rest and 1 at peak.
  advance(dt) {
    let remaining = dt;
    while (remaining > 0) {
      if (this.systoleProgress === null) {
        const diastole = this.cycleLength - this.systole;
        const step = Math.min(remaining, Math.max(diastole - this.diastoleElapsed, 0));
        this.diastoleElapsed += step;
        remaining -= step;
        if (this.diastoleElapsed >= diastole) this.systoleProgress = 0;
        else break;
      } else {
        const step = Math.min(remaining, (1 - this.systoleProgress) * this.systole);
        this.systoleProgress += step / this.systole;
        remaining -= step;
        if (this.systoleProgress >= 1) {
          this.systoleProgress = null;
          this.diastoleElapsed = 0;
        }
      }
    }
    return this.activation();
  }

  activation() {
    return this.systoleProgress === null ? 0 : Math.sin(Math.PI * this.systoleProgress) ** 2;
  }
}

// Prescribed (kinematic, not solved) LV wall motion for level 1: at
// activation a the base descends towards the apex (longitudinal shortening),
// the wall moves in radially, more at the endocardium (so the wall
// thickens), and the base twists relative to the apex.
const BEAT_KINEMATICS = {
  longitudinalShortening: 0.12,
  radialEndo: 0.24,
  radialEpi: 0.07,
  twist: (12 * Math.PI) / 180,
};

const beatDeformation = (x, a, transmural, g = LV_GEOMETRY, k = BEAT_KINEMATICS) => {
  const apexZ = -g.focalLength * Math.cosh(g.lambdaEpi);
  const height = (x[2] - apexZ) / (baseZ(g) - apexZ);
  const radial = 1 - a * (k.radialEndo + (k.radialEpi - k.radialEndo) * transmural);
  const angle = k.twist * a * height;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [
    radial * (c * x[0] - s * x[1]),
    radial * (s * x[0] + c * x[1]),
    apexZ + (x[2] - apexZ) * (1 - k.longitudinalShortening * a),
  ];
};

// Level 1 model: endo- and epicardial bicubic Hermite surfaces (nCirc × nLong
// elements each, θ along ξ1 and apex → base along ξ2) fitted at `keyframes`
// evenly spaced phases of one beat. Returns { elementCount, keyframes:
// Float32Array[], surfaces: [{ name, firstElement, elementCount }], nCirc,
// nLong }; element parameters are laid out as in hermite.js.
const buildLVHermiteKeyframes = ({
  nCirc = 8,
  nLong = 4,
  keyframes = 32,
  geometry = LV_GEOMETRY,
  kinematics = BEAT_KINEMATICS,
} = {}) => {
  const surfaces = [
    { name: 'endocardium', transmural: 0 },
    { name: 'epicardium', transmural: 1 },
  ];
  const perSurface = nCirc * nLong;
  const frames = [];
  for (let k = 0; k < keyframes; k++) {
    const a = beatActivation(k / keyframes);
    const frame = new Float32Array(2 * perSurface * 16 * 3);
    surfaces.forEach(({ transmural }, index) => {
      const map = (u, v) =>
        beatDeformation(
          lvPoint(transmural, v, 2 * Math.PI * u, geometry),
          a,
          transmural,
          geometry,
          kinematics,
        );
      frame.set(fitBicubicSurface(map, nCirc, nLong), index * perSurface * 16 * 3);
    });
    frames.push(frame);
  }
  return {
    elementCount: 2 * perSurface,
    keyframes: frames,
    surfaces: surfaces.map(({ name }, index) => ({
      name,
      firstElement: index * perSurface,
      elementCount: perSurface,
    })),
    nCirc,
    nLong,
  };
};

// Levels 2 and 3 model: a linear tetrahedral LV wall mesh. Built from a
// structured nCirc × nLong × nWall hex grid in (θ, s, transmural), with all
// nodes of the apex ring collapsed to one per layer; every hex is split into
// six tets (Freudenthal split, conforming across the grid) and tets made
// degenerate by the collapse are dropped.
//
// apexRingS sets s of the first ring (the rest are evenly spaced): a larger
// first ring keeps the apex tets from getting very thin, which would
// otherwise limit the explicit time step.
//
// Returns {
//   positions: Float64Array(3n), tets: Int32Array(4m), volumes, gradients
//     (see tetGradients), fibres: Float64Array(3m), per tet,
//   boundary: [{ face: [a, b, c], surface: 'endo' | 'epi' | 'base', tet }],
//     outward oriented, with the tet each face belongs to,
//   cavityFaces: endocardial faces oriented out of the cavity (into the
//     wall), for pressure loading and cavity volume,
//   cavityOrigin: [x, y, z] on the (fixed) base plane,
//   baseNodes: node indices on the base plane,
//   nodeParameters: Float64Array(3n) of (transmural, s, θ) per node,
// }
const buildLVTetMesh = ({
  nCirc = 24,
  nLong = 10,
  nWall = 3,
  apexRingS = 0.2,
  geometry = LV_GEOMETRY,
} = {}) => {
  // Per wall layer k: ring 0 is the apex (one node), rings 1 .. nLong are
  // full rings of nCirc nodes, ring nLong being the base. s of ring j is
  // 0, apexRingS, ..., 1.
  const layerNodes = 1 + nLong * nCirc;
  const nodeIndex = (k, j, i) =>
    k * layerNodes + (j === 0 ? 0 : 1 + (j - 1) * nCirc + (((i % nCirc) + nCirc) % nCirc));
  const ringSOf = (j) => (j === 0 ? 0 : apexRingS + ((1 - apexRingS) * (j - 1)) / (nLong - 1));

  const totalNodes = (nWall + 1) * layerNodes;
  const positions = new Float64Array(totalNodes * 3);
  const nodeParameters = new Float64Array(totalNodes * 3);
  for (let k = 0; k <= nWall; k++) {
    for (let j = 0; j <= nLong; j++) {
      for (let i = 0; i < (j === 0 ? 1 : nCirc); i++) {
        const n = nodeIndex(k, j, i);
        const theta = (2 * Math.PI * i) / nCirc;
        positions.set(lvPoint(k / nWall, ringSOf(j), theta, geometry), 3 * n);
        nodeParameters.set([k / nWall, ringSOf(j), theta], 3 * n);
      }
    }
  }

  // Freudenthal split: one tet per ordering of the three grid axes, each a
  // path from corner (0,0,0) to (1,1,1) stepping one axis at a time.
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const tetList = [];
  for (let k = 0; k < nWall; k++) {
    for (let j = 0; j < nLong; j++) {
      for (let i = 0; i < nCirc; i++) {
        for (const order of orders) {
          const corner = [0, 0, 0];
          const nodes = [nodeIndex(k, j, i)];
          for (const axis of order) {
            corner[axis] = 1;
            nodes.push(nodeIndex(k + corner[2], j + corner[1], i + corner[0]));
          }
          if (new Set(nodes).size < 4) continue; // collapsed at the apex
          const volume = signedTetVolume(positions, ...nodes);
          if (volume < 0) [nodes[2], nodes[3]] = [nodes[3], nodes[2]];
          tetList.push(...nodes);
        }
      }
    }
  }
  const tets = Int32Array.from(tetList);
  const { volumes, gradients } = tetGradients(positions, tets);

  const tetCount = volumes.length;
  const fibres = new Float64Array(tetCount * 3);
  for (let e = 0; e < tetCount; e++) {
    const centroid = [0, 1, 2].map(
      (c) => [0, 1, 2, 3].reduce((sum, a) => sum + positions[3 * tets[4 * e + a] + c], 0) / 4,
    );
    fibres.set(fibreDirection(centroid, geometry), 3 * e);
  }

  const layerOf = (n) => Math.floor(n / layerNodes);
  const ringOf = (n) => {
    const local = n % layerNodes;
    return local === 0 ? 0 : 1 + Math.floor((local - 1) / nCirc);
  };
  const boundary = boundaryFacesWithTets(positions, tets).map(({ face, tet }) => {
    let surface = 'base';
    if (face.every((n) => layerOf(n) === 0)) surface = 'endo';
    else if (face.every((n) => layerOf(n) === nWall)) surface = 'epi';
    else if (!face.every((n) => ringOf(n) === nLong)) surface = 'other';
    return { face, surface, tet };
  });
  const cavityFaces = boundary
    .filter(({ surface }) => surface === 'endo')
    .map(({ face: [a, b, c] }) => [a, c, b]);
  const baseNodes = [];
  for (let n = 0; n < totalNodes; n++) if (ringOf(n) === nLong) baseNodes.push(n);

  return {
    positions,
    tets,
    volumes,
    gradients,
    fibres,
    boundary,
    cavityFaces,
    cavityOrigin: [0, 0, baseZ(geometry)],
    baseNodes,
    nodeParameters,
    nodeCount: totalNodes,
    tetCount,
  };
};

// Volume enclosed by the cavity faces (oriented out of the cavity) and the
// flat base plane through origin; the base cap contributes nothing because
// it lies in a plane through the origin.
const cavityVolume = (positions, cavityFaces, origin) => {
  let volume = 0;
  const p = (n) => [0, 1, 2].map((c) => positions[3 * n + c] - origin[c]);
  for (const [a, b, c] of cavityFaces) {
    const x0 = p(a);
    const x1 = p(b);
    const x2 = p(c);
    volume +=
      (x0[0] * (x1[1] * x2[2] - x1[2] * x2[1]) +
        x0[1] * (x1[2] * x2[0] - x1[0] * x2[2]) +
        x0[2] * (x1[0] * x2[1] - x1[1] * x2[0])) /
      6;
  }
  return volume;
};

export {
  LV_GEOMETRY,
  BEAT_KINEMATICS,
  baseZ,
  prolateToCartesian,
  cartesianToProlate,
  lvPoint,
  fibreDirection,
  beatActivation,
  systoleDuration,
  HeartbeatClock,
  beatDeformation,
  buildLVHermiteKeyframes,
  buildLVTetMesh,
  cavityVolume,
};
