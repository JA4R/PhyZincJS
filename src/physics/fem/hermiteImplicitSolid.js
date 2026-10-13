// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { Deformable } from '../deformable.js';
import { LOCAL_DOFS, schwarzPreconditioner } from './tricubicHermite.js';
import { RealTimeEffort, GAP_MS } from './realTimeEffort.js';
import {
  createGatherBuffers,
  createMeshBuffers,
  createSurfaceRenderer,
  interpolateElement,
  intBuffer,
  vec4Buffer,
} from './hermiteGPU.js';
const THREE = Zinc.THREE;
const {
  Fn,
  attributeArray,
  instanceIndex,
  uniform,
  vec3,
  vec4,
  float,
  int,
  select,
  exp,
  If,
  Loop,
  workgroupArray,
  workgroupBarrier,
  invocationLocalIndex,
} = THREE.TSL;

// Krylov work vectors, interleaved per unknown entry (see `slot`).
const KRYLOV = { vPrev: 0, v: 1, vNew: 2, wPrev: 3, w: 4, zNew: 5, x: 6 };
const KRYLOV_SLOTS = 7;
// Line-search step lengths tried after each linear solve (plus 0).
const LINE_SEARCH = [1, 0.5, 0.25];
// Longest physiological step (ms) real-time mode takes in one frame; below
// ~40 fps the simulation runs slower than real time instead of taking
// larger, less accurate load steps.
const MAX_REAL_TIME_STEP = 25;
// Smoothing of the reported speed relative to real time.
const SPEED_SMOOTHING = 0.05;
// Threads in the single workgroup that computes each dot product.
const REDUCTION_THREADS = 256;

// FEM level 5: quasi-static, fully incompressible tricubic Hermite LV, solved
// implicitly on the GPU. Unknowns are the Hermite DOFs x (displacement-based)
// and a trilinear hydrostatic pressure field p, the classic CMISS mixed
// formulation:
//   R_u = ∫ F S ∇₀N dV - ∫ p_cav N (x,1 × x,2) dξ = 0
//   R_p = -∫ ψ (J - 1) dV = 0
//   S = μ (I - C⁻¹) - p J C⁻¹ + γ f0⊗f0  (γ as in level 2, plus Ta)
// Each frame advances the prescribed loads and takes Newton steps. Each
// Newton step solves J Δ = -R with MINRES (the system is symmetric
// indefinite), entirely on the GPU:
//   - J·v is exact: the stress kernel propagates a direction alongside the
//     state (hand-derived directional derivatives), so no matrix is formed.
//   - The preconditioner is additive Schwarz over element blocks of the
//     reference stiffness plus a diagonal Schur complement approximation for
//     p (schwarzPreconditioner, built once on the CPU).
//   - Dot products run in single-thread kernels and the MINRES scalars live
//     in a GPU buffer, so no readback is needed between iterations.
//   - A line search over step lengths 1, ½, ¼ (or none) keeps the solve from
//     overshooting when the loads change quickly.
// Units as the other levels: mm, ms, mg, kPa.
const HermiteImplicitOptions = function (options = {}) {
  return {
    shearModulus: options.shearModulus ?? 3,
    fibreStiffness: options.fibreStiffness ?? 10,
    fibreExponent: options.fibreExponent ?? 10,
    // Physiological time per frame (ms), Newton steps per frame and MINRES
    // iterations per Newton step.
    frameTime: options.frameTime ?? 8,
    newtonSteps: options.newtonSteps ?? 2,
    minresIterations: options.minresIterations ?? 40,
    samples: options.samples ?? 10,
    colourRange: options.colourRange ?? 18,
  };
};

class HermiteImplicitSolid extends Deformable {
  // mesh: from buildLVTricubicMesh.
  constructor(renderer, mesh, options) {
    super();
    const opts = HermiteImplicitOptions(options);
    const material = {
      shearModulus: opts.shearModulus,
      fibreStiffness: opts.fibreStiffness,
      fibreExponent: opts.fibreExponent,
    };
    const E = mesh.elementCount;
    const G = mesh.gauss.points.length;
    const faceCount = mesh.endoElements.length;
    const FG = mesh.faceGauss.points.length;
    const U = mesh.dofCount;
    const NP = mesh.pressureCount;
    // Unknown entries: U displacement DOFs (xyz) then NP pressures (x).
    const M = U + NP;

    const pre = schwarzPreconditioner(mesh, mesh.reference, new Float64Array(NP), 0, material);

    const buffers = createMeshBuffers(mesh);
    const gather = createGatherBuffers(mesh);
    const elementPressure = intBuffer(mesh.elementPressure);
    const pressureTable = attributeArray(mesh.pressureTable.length, 'float');
    pressureTable.value.array.set(mesh.pressureTable);
    // Unknowns: displacement DOFs (xyz), then pressures (x), starting at 0.
    const state = attributeArray(M, 'vec4');
    for (let i = 0; i < U; i++)
      state.value.array.set(mesh.reference.subarray(3 * i, 3 * i + 3), 4 * i);
    const reference = vec4Buffer(U, mesh.reference);
    const direction = attributeArray(M, 'vec4');
    // 1 for free components, 0 for fixed ones (and unused pressure lanes).
    const freeMask = attributeArray(M, 'vec4');
    for (let i = 0; i < M; i++) {
      const mask = i < U ? (mesh.fixed[i] ? [0, 0, 0, 0] : [1, 1, 1, 0]) : [1, 0, 0, 0];
      freeMask.value.array.set(mask, 4 * i);
    }

    // Slots: per element local DOF (64E), per face local DOF (64F), then per
    // element pressure node (8E); each holds [value, direction derivative].
    const pressureSlotBase = gather.slotCount;
    const slotCount = pressureSlotBase + 8 * E;
    const slots = attributeArray(2 * slotCount, 'vec4');
    // Gather map for all M unknown entries: displacement entries use the
    // element/face slots, pressure entries their element pressure slots.
    const gatherOffsets = (() => {
      const uOffsets = gather.offsets.value.array;
      const lists = Array.from({ length: NP }, () => []);
      for (let e = 0; e < E; e++) {
        for (let n = 0; n < 8; n++)
          lists[mesh.elementPressure[8 * e + n]].push(pressureSlotBase + 8 * e + n);
      }
      const offsets = new Int32Array(M + 1);
      offsets.set(uOffsets.subarray(0, U + 1));
      lists.forEach((list, k) => (offsets[U + k + 1] = offsets[U + k] + list.length));
      const all = new Int32Array(offsets[M]);
      all.set(gather.slots.value.array.subarray(0, uOffsets[U]));
      let at = uOffsets[U];
      lists.forEach((list) => list.forEach((s) => (all[at++] = s)));
      return { offsets: intBuffer(offsets), slots: intBuffer(all) };
    })();

    const gpOut = attributeArray(E * G * 7, 'vec4');
    const faceOut = attributeArray(faceCount * FG * 2, 'vec4');
    // Residual (even entries) and J·direction (odd entries) per unknown.
    const residual = attributeArray(2 * M, 'vec4');
    const krylov = attributeArray(M * KRYLOV_SLOTS, 'vec4');

    // Additive Schwarz blocks, padded to the largest block size.
    const blockSize = Math.max(...pre.blocks.map((b) => b.unknowns.length));
    const blockUnknowns = new Int32Array(E * blockSize).fill(-1);
    const blockInverse = new Float32Array(E * blockSize * blockSize);
    const unknownSlots = Array.from({ length: 3 * U }, () => []);
    pre.blocks.forEach(({ unknowns, inverse }, e) => {
      const m = unknowns.length;
      unknowns.forEach((u, i) => {
        blockUnknowns[e * blockSize + i] = u;
        unknownSlots[u].push(e * blockSize + i);
      });
      for (let i = 0; i < m; i++) {
        for (let j = 0; j < m; j++)
          blockInverse[(e * blockSize + i) * blockSize + j] = inverse[i * m + j];
      }
    });
    const blockUnknownsBuffer = intBuffer(blockUnknowns);
    const blockInverseBuffer = attributeArray(blockInverse.length, 'float');
    blockInverseBuffer.value.array.set(blockInverse);
    const blockPartial = attributeArray(E * blockSize, 'float');
    const unknownOffsets = new Int32Array(3 * U + 1);
    unknownSlots.forEach((list, u) => (unknownOffsets[u + 1] = unknownOffsets[u] + list.length));
    const unknownOffsetsBuffer = intBuffer(unknownOffsets);
    const unknownSlotsBuffer = intBuffer(unknownSlots.flat());
    const pressureInverse = attributeArray(NP, 'float');
    pressureInverse.value.array.set(pre.pressureInverse);

    // MINRES and line-search scalars:
    //  0: [γPrev, γ, δ, γNew]   1: [cPrev, c, sPrev, s]   2: [η, α1, α2, α3]
    //  3: [step, η0, |η|/η0, -] 4: line-search norms for α = 0, 1, ½, ¼
    //  5: [chosen α, -, -, -]   6: [cavity volume, cavity pressure, -, -]
    const scalars = attributeArray(8, 'vec4');

    const taU = uniform(0, 'float');
    const pressureU = uniform(0, 'float');
    const mu = uniform(opts.shearModulus, 'float');
    const fibreStiffness = uniform(opts.fibreStiffness, 'float');
    const fibreExponent = uniform(opts.fibreExponent, 'float');
    const origin = vec3(...mesh.cavityOrigin);

    const slot = (i, s) => krylov.element(i.mul(int(KRYLOV_SLOTS)).add(int(s)));
    const pressureEntry = (buffer, k) => buffer.element(k.add(int(U))).x;

    // Columns helpers: A·v for a matrix given as columns [A0, A1, A2].
    const matVec = (A, v) => A[0].mul(v.x).add(A[1].mul(v.y)).add(A[2].mul(v.z));
    const columns = (f) => ['x', 'y', 'z'].map(f);

    // --- Residual and J·direction pipeline ---
    const stressKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const e = index.div(int(G));
      const g = index.mod(int(G));
      const tableBase = g.mul(int(LOCAL_DOFS));
      const [d1, d2, d3] = interpolateElement(
        buffers.elementDofs,
        state,
        buffers.volumeTable,
        e,
        tableBase,
        ['y', 'z', 'w'],
      );
      const [e1, e2, e3] = interpolateElement(
        buffers.elementDofs,
        direction,
        buffers.volumeTable,
        e,
        tableBase,
        ['y', 'z', 'w'],
      );
      // Pressure and its direction at this Gauss point (trilinear).
      const p = float(0).toVar();
      const dp = float(0).toVar();
      for (let n = 0; n < 8; n++) {
        const node = elementPressure.element(e.mul(int(8)).add(int(n)));
        const psi = pressureTable.element(g.mul(int(8)).add(int(n)));
        p.addAssign(pressureEntry(state, node).mul(psi));
        dp.addAssign(pressureEntry(direction, node).mul(psi));
      }
      const base = index.mul(int(4));
      const rows = [0, 1, 2].map((j) => buffers.gpData.element(base.add(int(j))).toVar());
      const f0 = buffers.gpData.element(base.add(int(3))).xyz.toVar();
      const wdet = rows[0].w;
      // F and its directional derivative dF, as columns.
      const F = columns((m) =>
        d1.mul(rows[0][m]).add(d2.mul(rows[1][m])).add(d3.mul(rows[2][m])).toVar(),
      );
      const dF = columns((m) =>
        e1.mul(rows[0][m]).add(e2.mul(rows[1][m])).add(e3.mul(rows[2][m])).toVar(),
      );
      // C = FᵀF and dC = dFᵀF + FᵀdF, as columns (symmetric).
      const C = [0, 1, 2].map((j) => vec3(F[0].dot(F[j]), F[1].dot(F[j]), F[2].dot(F[j])).toVar());
      const dC = [0, 1, 2].map((j) =>
        vec3(
          dF[0].dot(F[j]).add(F[0].dot(dF[j])),
          dF[1].dot(F[j]).add(F[1].dot(dF[j])),
          dF[2].dot(F[j]).add(F[2].dot(dF[j])),
        ).toVar(),
      );
      const J = F[0].dot(F[1].cross(F[2])).toVar();
      const dJ = dF[0]
        .dot(F[1].cross(F[2]))
        .add(F[0].dot(dF[1].cross(F[2])))
        .add(F[0].dot(F[1].cross(dF[2])))
        .toVar();
      const adj = [C[1].cross(C[2]), C[2].cross(C[0]), C[0].cross(C[1])];
      const detC = C[0].dot(adj[0]).toVar();
      const Cinv = adj.map((a) => a.div(detC).toVar());
      // d(C⁻¹) = -C⁻¹ dC C⁻¹, column j = -C⁻¹ (dC C⁻¹_j).
      const dCinv = Cinv.map((c) => matVec(Cinv, matVec(dC, c)).negate().toVar());
      // Fibre stretch and its derivative.
      const Ff = matVec(F, f0).toVar();
      const dFf = matVec(dF, f0);
      const stretch = Ff.dot(Ff).sub(1).toVar();
      const dStretch = Ff.dot(dFf).mul(2).toVar();
      const expTerm = exp(fibreExponent.mul(stretch).mul(stretch).min(20)).toVar();
      const active = stretch.greaterThan(0);
      const gamma = select(active, fibreStiffness.mul(2).mul(stretch).mul(expTerm), float(0))
        .add(taU)
        .toVar();
      const dGamma = select(
        active,
        fibreStiffness
          .mul(2)
          .mul(expTerm)
          .mul(float(1).add(fibreExponent.mul(2).mul(stretch).mul(stretch)))
          .mul(dStretch),
        float(0),
      ).toVar();
      // S and dS, column by column.
      const pJ = p.mul(J).toVar();
      const dpJ = dp.mul(J).add(p.mul(dJ)).toVar();
      const identity = [vec3(1, 0, 0), vec3(0, 1, 0), vec3(0, 0, 1)];
      const S = [0, 1, 2].map((j) =>
        identity[j]
          .sub(Cinv[j])
          .mul(mu)
          .sub(Cinv[j].mul(pJ))
          .add(f0.mul(gamma.mul(f0['xyz'[j]])))
          .toVar(),
      );
      const dS = [0, 1, 2].map((j) =>
        dCinv[j]
          .mul(mu)
          .negate()
          .sub(Cinv[j].mul(dpJ))
          .sub(dCinv[j].mul(pJ))
          .add(f0.mul(dGamma.mul(f0['xyz'[j]])))
          .toVar(),
      );
      // P = F S and dP = dF S + F dS, columns; G_j = w det Σ_m ∂ξ_j/∂X_m P_m.
      const P = S.map((s) => matVec(F, s).toVar());
      const dP = S.map((s, m) => matVec(dF, s).add(matVec(F, dS[m])).toVar());
      const out = index.mul(int(7));
      for (let j = 0; j < 3; j++) {
        const r = rows[j];
        gpOut.element(out.add(int(j))).assign(vec4(matVec(P, r.xyz).mul(wdet), 0));
        gpOut.element(out.add(int(3 + j))).assign(vec4(matVec(dP, r.xyz).mul(wdet), 0));
      }
      gpOut.element(out.add(int(6))).assign(vec4(J.sub(1).mul(wdet), dJ.mul(wdet), 0, 0));
    })().compute(E * G);

    const elementForceKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const e = index.div(int(LOCAL_DOFS));
      const a = index.mod(int(LOCAL_DOFS));
      const force = vec3(0, 0, 0).toVar();
      const dForce = vec3(0, 0, 0).toVar();
      Loop({ start: int(0), end: int(G), type: 'int', condition: '<', name: 'g' }, ({ g }) => {
        const t = buffers.volumeTable.element(g.mul(int(LOCAL_DOFS)).add(a)).toVar();
        const s = e.mul(int(G)).add(g).mul(int(7)).toVar();
        const weights = [t.y, t.z, t.w];
        for (let j = 0; j < 3; j++) {
          force.addAssign(gpOut.element(s.add(int(j))).xyz.mul(weights[j]));
          dForce.addAssign(gpOut.element(s.add(int(3 + j))).xyz.mul(weights[j]));
        }
      });
      slots.element(index.mul(int(2))).assign(vec4(force, 0));
      slots.element(index.mul(int(2)).add(int(1))).assign(vec4(dForce, 0));
    })().compute(E * LOCAL_DOFS);

    const elementPressureKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const e = index.div(int(8));
      const n = index.mod(int(8));
      const r = float(0).toVar();
      const dr = float(0).toVar();
      Loop({ start: int(0), end: int(G), type: 'int', condition: '<', name: 'g' }, ({ g }) => {
        const psi = pressureTable.element(g.mul(int(8)).add(n));
        const q = gpOut.element(e.mul(int(G)).add(g).mul(int(7)).add(int(6)));
        r.subAssign(q.x.mul(psi));
        dr.subAssign(q.y.mul(psi));
      });
      const at = index.add(int(pressureSlotBase)).mul(int(2));
      slots.element(at).assign(vec4(r, 0, 0, 0));
      slots.element(at.add(int(1))).assign(vec4(dr, 0, 0, 0));
    })().compute(E * 8);

    const faceKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const f = index.div(int(FG));
      const g = index.mod(int(FG));
      const e = buffers.endoElements.element(f);
      const tableBase = g.mul(int(LOCAL_DOFS)).toVar();
      const [x, x1, x2] = interpolateElement(
        buffers.elementDofs,
        state,
        buffers.faceTable,
        e,
        tableBase,
        ['x', 'y', 'z'],
      );
      const [y1, y2] = interpolateElement(
        buffers.elementDofs,
        direction,
        buffers.faceTable,
        e,
        tableBase,
        ['y', 'z'],
      );
      const w = buffers.faceTable.element(tableBase).w;
      // x,1 × x,2 points out of the cavity; the load is external, so it
      // enters R = f_int - f_ext negated.
      const n = x1.cross(x2).mul(w).toVar();
      const dn = y1.cross(x2).add(x1.cross(y2)).mul(w);
      faceOut
        .element(index.mul(int(2)))
        .assign(vec4(n.mul(pressureU).negate(), x.sub(origin).dot(n).div(3)));
      faceOut.element(index.mul(int(2)).add(int(1))).assign(vec4(dn.mul(pressureU).negate(), 0));
    })().compute(faceCount * FG);

    const faceForceKernel = Fn(() => {
      const index = instanceIndex.toInt();
      const f = index.div(int(LOCAL_DOFS));
      const a = index.mod(int(LOCAL_DOFS));
      const force = vec3(0, 0, 0).toVar();
      const dForce = vec3(0, 0, 0).toVar();
      Loop({ start: int(0), end: int(FG), type: 'int', condition: '<', name: 'g' }, ({ g }) => {
        const N = buffers.faceTable.element(g.mul(int(LOCAL_DOFS)).add(a)).x;
        const q = f.mul(int(FG)).add(g).mul(int(2));
        force.addAssign(faceOut.element(q).xyz.mul(N));
        dForce.addAssign(faceOut.element(q.add(int(1))).xyz.mul(N));
      });
      const at = index.add(int(E * LOCAL_DOFS)).mul(int(2));
      slots.element(at).assign(vec4(force, 0));
      slots.element(at.add(int(1))).assign(vec4(dForce, 0));
    })().compute(faceCount * LOCAL_DOFS);

    const gatherKernel = Fn(() => {
      const i = instanceIndex.toInt();
      const value = vec4(0, 0, 0, 0).toVar();
      const derivative = vec4(0, 0, 0, 0).toVar();
      Loop(
        {
          start: gatherOffsets.offsets.element(i),
          end: gatherOffsets.offsets.element(i.add(int(1))),
          type: 'int',
          condition: '<',
          name: 'k',
        },
        ({ k }) => {
          const s = gatherOffsets.slots.element(k).mul(int(2));
          value.addAssign(slots.element(s));
          derivative.addAssign(slots.element(s.add(int(1))));
        },
      );
      const mask = freeMask.element(i);
      residual.element(i.mul(int(2))).assign(value.mul(mask));
      residual.element(i.mul(int(2)).add(int(1))).assign(derivative.mul(mask));
    })().compute(M);

    const residualPipeline = [
      stressKernel,
      elementForceKernel,
      elementPressureKernel,
      faceKernel,
      faceForceKernel,
      gatherKernel,
    ];

    // --- Preconditioner z = M⁻¹ v for the vector in Krylov slot `from` ---
    const blockKernel = (read) =>
      Fn(() => {
        const index = instanceIndex.toInt();
        const e = index.div(int(blockSize));
        const sum = float(0).toVar();
        If(blockUnknownsBuffer.element(index).greaterThanEqual(0), () => {
          Loop(
            { start: int(0), end: int(blockSize), type: 'int', condition: '<', name: 'j' },
            ({ j }) => {
              const u = blockUnknownsBuffer.element(e.mul(int(blockSize)).add(j)).toVar();
              If(u.greaterThanEqual(0), () => {
                const v = read(u.div(int(3))).toVar();
                const c = u.mod(int(3));
                const component = select(c.equal(0), v.x, select(c.equal(1), v.y, v.z));
                sum.addAssign(
                  blockInverseBuffer.element(index.mul(int(blockSize)).add(j)).mul(component),
                );
              });
            },
          );
        });
        blockPartial.element(index).assign(sum);
      })().compute(E * blockSize);

    const combineKernel = (read, write) =>
      Fn(() => {
        const i = instanceIndex.toInt();
        const z = vec4(0, 0, 0, 0).toVar();
        If(i.lessThan(int(U)), () => {
          const parts = [0, 1, 2].map((c) => {
            const u = i.mul(int(3)).add(int(c));
            const sum = float(0).toVar();
            Loop(
              {
                start: unknownOffsetsBuffer.element(u),
                end: unknownOffsetsBuffer.element(u.add(int(1))),
                type: 'int',
                condition: '<',
                name: `k${c}`,
              },
              (loop) => {
                sum.addAssign(blockPartial.element(unknownSlotsBuffer.element(loop[`k${c}`])));
              },
            );
            return sum;
          });
          z.assign(vec4(parts[0], parts[1], parts[2], 0));
        }).Else(() => {
          z.assign(vec4(read(i).x.mul(pressureInverse.element(i.sub(int(U)))), 0, 0, 0));
        });
        write(i, z.mul(freeMask.element(i)));
      })().compute(M);

    const precondition = (fromSlot) => [
      blockKernel((i) => slot(i, fromSlot)),
      combineKernel(
        (i) => slot(i, fromSlot),
        (i, z) => slot(i, KRYLOV.zNew).assign(z),
      ),
    ];

    // Kernels that need a dot product run as one workgroup: each thread sums
    // a strided share of the entries, then a tree reduction in workgroup
    // memory. The returned node (the total) is valid in every thread after
    // the last barrier; `scalarKernel` bodies guard their writes so only
    // thread 0 stores the results.
    const shared = workgroupArray('float', REDUCTION_THREADS);
    const dot = (a, b) => {
      const t = invocationLocalIndex.toInt();
      const sum = float(0).toVar();
      Loop(
        {
          start: t,
          end: int(M),
          type: 'int',
          condition: '<',
          update: `+= ${REDUCTION_THREADS}`,
          name: 'i',
        },
        ({ i }) => {
          sum.addAssign(a(i).dot(b(i)));
        },
      );
      shared.element(t).assign(sum);
      for (let stride = REDUCTION_THREADS >> 1; stride > 0; stride >>= 1) {
        workgroupBarrier();
        If(t.lessThan(int(stride)), () => {
          shared.element(t).addAssign(shared.element(t.add(int(stride))));
        });
      }
      workgroupBarrier();
      return shared.element(int(0));
    };
    const scalarKernel = (body) =>
      Fn(() => {
        const results = body();
        If(invocationLocalIndex.toInt().equal(0), () => results());
      })().compute(REDUCTION_THREADS, [REDUCTION_THREADS]);

    // --- Newton step ---
    const zeroDirection = Fn(() => {
      direction.element(instanceIndex).assign(vec4(0, 0, 0, 0));
    })().compute(M);

    // v = b = -R; w, wPrev, vPrev, x = 0.
    const startKernel = Fn(() => {
      const i = instanceIndex.toInt();
      const zero = vec4(0, 0, 0, 0);
      slot(i, KRYLOV.v).assign(residual.element(i.mul(int(2))).negate());
      for (const s of [KRYLOV.vPrev, KRYLOV.wPrev, KRYLOV.w, KRYLOV.x]) slot(i, s).assign(zero);
    })().compute(M);

    const startScalars = scalarKernel(() => {
      const gamma = dot(
        (i) => slot(i, KRYLOV.zNew),
        (i) => slot(i, KRYLOV.v),
      )
        .max(0)
        .sqrt()
        .toVar();
      return () => {
        scalars.element(0).assign(vec4(1, gamma, 0, 0));
        scalars.element(1).assign(vec4(1, 1, 0, 0));
        scalars.element(2).assign(vec4(gamma, 0, 0, 0));
        scalars.element(3).assign(vec4(0, gamma, 1, 0));
        // Line-search baseline: the M⁻¹-norm of the current residual.
        scalars.element(4).assign(vec4(gamma, 1e30, 1e30, 1e30));
      };
    });

    // direction = z / γ (first iteration).
    const firstDirection = Fn(() => {
      const i = instanceIndex.toInt();
      direction.element(i).assign(slot(i, KRYLOV.zNew).div(scalars.element(0).y.max(1e-30)));
    })().compute(M);

    const deltaKernel = scalarKernel(() => {
      const delta = dot(
        (i) => residual.element(i.mul(int(2)).add(int(1))),
        (i) => direction.element(i),
      ).toVar();
      return () => {
        const s0 = scalars.element(0).toVar();
        scalars.element(0).assign(vec4(s0.x, s0.y, delta, s0.w));
      };
    });

    // vNew = J z - (δ/γ) v - (γ/γPrev) vPrev.
    const lanczosKernel = Fn(() => {
      const i = instanceIndex.toInt();
      const s0 = scalars.element(0);
      const gamma = s0.y.max(1e-30);
      const vNew = residual
        .element(i.mul(int(2)).add(int(1)))
        .sub(slot(i, KRYLOV.v).mul(s0.z.div(gamma)))
        .sub(slot(i, KRYLOV.vPrev).mul(s0.y.div(s0.x.max(1e-30))));
      slot(i, KRYLOV.vNew).assign(vNew.mul(freeMask.element(i)));
    })().compute(M);

    // Givens rotation update (Elman, Silvester & Wathen, preconditioned
    // MINRES), all scalar.
    const rotationKernel = scalarKernel(() => {
      const gammaNew = dot(
        (i) => slot(i, KRYLOV.zNew),
        (i) => slot(i, KRYLOV.vNew),
      )
        .max(0)
        .sqrt()
        .toVar();
      return () => {
        const s0 = scalars.element(0).toVar();
        const s1 = scalars.element(1).toVar();
        const s2 = scalars.element(2).toVar();
        const s3 = scalars.element(3).toVar();
        const gamma = s0.y;
        const delta = s0.z;
        const a0 = s1.y.mul(delta).sub(s1.x.mul(s1.w).mul(gamma)).toVar();
        const a1 = a0.mul(a0).add(gammaNew.mul(gammaNew)).sqrt().max(1e-30).toVar();
        const a2 = s1.w.mul(delta).add(s1.x.mul(s1.y).mul(gamma));
        const a3 = s1.z.mul(gamma);
        const cNew = a0.div(a1).toVar();
        const sNew = gammaNew.div(a1).toVar();
        const eta = s2.x;
        scalars.element(0).assign(vec4(gamma, gammaNew, delta, gammaNew));
        scalars.element(1).assign(vec4(s1.y, cNew, s1.w, sNew));
        scalars.element(2).assign(vec4(sNew.negate().mul(eta), a1, a2, a3));
        scalars
          .element(3)
          .assign(vec4(cNew.mul(eta), s3.y, sNew.mul(eta).abs().div(s3.y.max(1e-30)), 0));
      };
    });

    // w update, solution update, shifts and the next direction.
    const updateKernel = Fn(() => {
      const i = instanceIndex.toInt();
      const s2 = scalars.element(2);
      const step = scalars.element(3).x;
      const gammaNew = scalars.element(0).y.max(1e-30);
      const w = slot(i, KRYLOV.w).toVar();
      const wNew = direction
        .element(i)
        .sub(slot(i, KRYLOV.wPrev).mul(s2.w))
        .sub(w.mul(s2.z))
        .div(s2.y)
        .toVar();
      slot(i, KRYLOV.x).addAssign(wNew.mul(step));
      slot(i, KRYLOV.wPrev).assign(w);
      slot(i, KRYLOV.w).assign(wNew);
      slot(i, KRYLOV.vPrev).assign(slot(i, KRYLOV.v));
      slot(i, KRYLOV.v).assign(slot(i, KRYLOV.vNew));
      direction.element(i).assign(slot(i, KRYLOV.zNew).div(gammaNew));
    })().compute(M);

    // Line search: state += lineAlpha · x (alpha differences are applied in
    // turn), then the trial residual's M⁻¹-norm goes in scalars[4][slot].
    const shiftState = (alphaChange) =>
      Fn(() => {
        const i = instanceIndex.toInt();
        state.element(i).addAssign(slot(i, KRYLOV.x).mul(alphaChange));
      })().compute(M);
    const trialResidualToKrylov = Fn(() => {
      const i = instanceIndex.toInt();
      slot(i, KRYLOV.vNew).assign(residual.element(i.mul(int(2))));
    })().compute(M);
    const recordNorm = (lane) =>
      scalarKernel(() => {
        const norm = dot(
          (i) => slot(i, KRYLOV.zNew),
          (i) => slot(i, KRYLOV.vNew),
        )
          .max(0)
          .sqrt()
          .toVar();
        return () => {
          const s4 = scalars.element(4).toVar();
          const lanes = ['x', 'y', 'z', 'w'].map((c) => (c === lane ? norm : s4[c]));
          scalars.element(4).assign(vec4(...lanes));
        };
      });
    // Picks the step length with the smallest residual and moves the state
    // there from the last trial (¼).
    const chooseStep = Fn(() => {
      const s4 = scalars.element(4).toVar();
      const best = float(0).toVar();
      const bestNorm = s4.x.toVar();
      LINE_SEARCH.forEach((alpha, k) => {
        const norm = s4['yzw'[k]];
        If(norm.lessThan(bestNorm), () => {
          bestNorm.assign(norm);
          best.assign(alpha);
        });
      });
      scalars.element(5).assign(vec4(best, bestNorm, s4.x, 0));
    })().compute(1);
    const applyChosenStep = Fn(() => {
      const i = instanceIndex.toInt();
      const last = LINE_SEARCH[LINE_SEARCH.length - 1];
      state.element(i).addAssign(slot(i, KRYLOV.x).mul(scalars.element(5).x.sub(last)));
    })().compute(M);

    // Once per frame: cavity volume from the last face evaluation.
    const volumeKernel = Fn(() => {
      const volume = float(0).toVar();
      Loop(
        { start: int(0), end: int(faceCount * FG), type: 'int', condition: '<', name: 'q' },
        ({ q }) => {
          volume.addAssign(faceOut.element(q.mul(int(2))).w);
        },
      );
      scalars.element(6).assign(vec4(volume, pressureU, 0, 0));
    })().compute(1);

    // One Newton step with `iterations` MINRES iterations. Kernels are
    // shared, so changing the counts only rebuilds this list of dispatches.
    const buildNewtonStep = (iterations) => {
      const nodes = [
        zeroDirection,
        ...residualPipeline,
        startKernel,
        ...precondition(KRYLOV.v),
        startScalars,
        firstDirection,
      ];
      for (let it = 0; it < iterations; it++) {
        nodes.push(
          ...residualPipeline,
          deltaKernel,
          lanczosKernel,
          ...precondition(KRYLOV.vNew),
          rotationKernel,
          updateKernel,
        );
      }
      nodes.push(zeroDirection);
      let applied = 0;
      LINE_SEARCH.forEach((alpha, k) => {
        nodes.push(
          shiftState(alpha - applied),
          ...residualPipeline,
          trialResidualToKrylov,
          ...precondition(KRYLOV.vNew),
          recordNorm('yzw'[k]),
        );
        applied = alpha;
      });
      nodes.push(chooseStep, applyChosenStep);
      return nodes;
    };

    const surface = createSurfaceRenderer(
      mesh,
      buffers,
      state,
      reference,
      opts.samples,
      opts.colourRange,
    );
    // Refreshes the face data (volume) at the accepted state, then draws.
    this.frameEnd = [zeroDirection, faceKernel, volumeKernel, surface.kernel];
    this.buildNewtonStep = buildNewtonStep;

    this.mesh = surface.mesh;
    this.surface = surface;
    this.renderer = renderer;
    this.options = opts;
    this.rebuildFrame();
    this.time = 0;
    this.buffers = { state, reference, scalars, direction, residual, krylov };
    // Residual and J·direction evaluation on its own, for checking against
    // the CPU reference (tricubicHermite.js).
    this.residualPipeline = residualPipeline;
    this.uniforms = { activeTension: taU, pressure: pressureU };
    this.readPending = false;
    this.pickingEnabled = false;
    this.realTime = null; // RealTimeEffort while real-time mode is on
    this.lastStepWallTime = null;
    this.lastFrameTime = opts.frameTime;
    // Simulated time per wall-clock time, smoothed (1 = real time).
    this.speed = 0;
  }

  async initialise() {
    await this.renderer.getThreeJSRenderer().computeAsync(this.surface.kernel);
  }

  rebuildFrame() {
    const newtonStep = this.buildNewtonStep(this.options.minresIterations);
    this.frameNodes = [];
    for (let n = 0; n < this.options.newtonSteps; n++) this.frameNodes.push(...newtonStep);
    this.frameNodes.push(...this.frameEnd);
    this.dispatchesPerFrame = this.frameNodes.length;
  }

  // Solver effort per frame; takes effect from the next frame. More
  // iterations converge further (mostly matters in late systole) at a
  // proportional GPU cost.
  setMinresIterations(iterations) {
    this.options.minresIterations = iterations;
    this.rebuildFrame();
  }

  setNewtonSteps(steps) {
    this.options.newtonSteps = steps;
    this.rebuildFrame();
  }

  // Real-time mode: each frame advances physiological time by the
  // wall-clock time since the previous frame (capped at
  // MAX_REAL_TIME_STEP), and the solver effort is chosen automatically as
  // the most work that keeps the display's frame rate (see
  // realTimeEffort.js). Turning it off returns to fixed steps of
  // options.frameTime; set the effort again afterwards.
  setRealTime(enabled) {
    this.realTime = enabled ? new RealTimeEffort() : null;
    this.lastStepWallTime = null;
    if (this.realTime) this.applyEffort(this.realTime.effort);
  }

  isRealTime() {
    return this.realTime !== null;
  }

  // [Newton steps, MINRES iterations] currently used per frame.
  getEffort() {
    return [this.options.newtonSteps, this.options.minresIterations];
  }

  applyEffort([newtonSteps, minresIterations]) {
    this.options.newtonSteps = newtonSteps;
    this.options.minresIterations = minresIterations;
    this.rebuildFrame();
  }

  setPickingEnabled() {}

  // Physiological time advanced per frame, in ms.
  getFrameTime() {
    return this.lastFrameTime;
  }

  // Called before each frame's Newton steps, e.g. to set prescribed loads.
  beforeFrame() {}

  step() {
    const now = performance.now();
    const elapsed = this.lastStepWallTime === null ? null : now - this.lastStepWallTime;
    this.lastStepWallTime = now;
    let frameTime = this.options.frameTime;
    if (this.realTime) {
      // A long gap is a pause or hidden tab: take a nominal step instead.
      if (elapsed !== null && elapsed <= GAP_MS) {
        frameTime = Math.min(elapsed, MAX_REAL_TIME_STEP);
        if (this.realTime.update(elapsed)) this.applyEffort(this.realTime.effort);
      }
    }
    if (elapsed !== null && elapsed <= GAP_MS) {
      this.speed += SPEED_SMOOTHING * (frameTime / elapsed - this.speed);
    }
    this.lastFrameTime = frameTime;
    this.time += frameTime;
    this.beforeFrame();
    this.renderer.getThreeJSRenderer().compute(this.frameNodes);
    if (this.surface.fibreRibbonsVisible()) {
      this.renderer.getThreeJSRenderer().compute(this.surface.ribbonKernel);
    }
  }

  setActiveTension(kPa) {
    this.uniforms.activeTension.value = kPa;
  }

  setCavityPressure(kPa) {
    this.uniforms.pressure.value = kPa;
  }

  setPatchVisibility(visible) {
    this.surface.setPatchVisibility(visible);
  }

  // Draws the surface as triangle edges instead of filled triangles.
  setWireframe(enabled) {
    this.surface.setWireframe(enabled);
  }

  // Draws the element boundaries (ξ = 0 / 1 curves) over the surface.
  setElementEdges(enabled) {
    this.surface.setElementEdges(enabled);
  }

  // Shows short ribbons along the current fibre direction on the endo- and
  // epicardium, coloured by fibre stretch. Updated each frame while shown.
  setFibreRibbons(enabled) {
    this.surface.setFibreRibbons(enabled);
    if (enabled) this.renderer.getThreeJSRenderer().compute(this.surface.ribbonKernel);
  }

  // Resolves to the last frame's solver state from the GPU: { volume (mm³),
  // pressure (kPa), residual (M⁻¹-norm after the last Newton step),
  // linearResidual (last MINRES relative residual), stepLength }, or null
  // before the first step or while a readback is in flight.
  async readSolverState() {
    if (this.readPending || this.time === 0) return null;
    this.readPending = true;
    try {
      const s = new Float32Array(
        await this.renderer.getThreeJSRenderer().getArrayBufferAsync(this.buffers.scalars.value),
      );
      return {
        linearResidual: s[14],
        stepLength: s[20],
        residual: s[21],
        volume: s[24],
        pressure: s[25],
      };
    } finally {
      this.readPending = false;
    }
  }

  dispose() {
    this.surface.dispose();
  }
}

export { HermiteImplicitSolid, HermiteImplicitOptions };
