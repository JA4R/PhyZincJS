// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
const THREE = Zinc.THREE;
const { vec3, float, select, exp } = THREE.TSL;

// Elements are not allowed to report J below this, so a badly distorted
// element pushes back hard instead of producing NaNs.
const MIN_JACOBIAN = 0.05;

// TSL: 1st Piola-Kirchhoff stress P = F S, column by column, for the
// decoupled transversely isotropic material used by the explicit solvers:
//   S = μ J^(-2/3) (I - I1/3 C⁻¹) + K J (J - 1) C⁻¹ + γ f0⊗f0,
//   γ = 2 a_f (I4 - 1) exp(b_f (I4 - 1)²) [I4 > 1] + Ta.
// F: [F0, F1, F2] columns of the deformation gradient (vec3 nodes), f0:
// reference fibre (vec3), activeTension: float node, m: { mu, kappa,
// fibreStiffness, fibreExponent } float nodes. Returns [P0, P1, P2].
const compressibleFirstPiola = ([F0, F1, F2], f0, activeTension, m) => {
  const J = F0.dot(F1.cross(F2)).max(MIN_JACOBIAN).toVar();

  // C = FᵀF (symmetric) and its inverse from cofactors.
  const C00 = F0.dot(F0);
  const C11 = F1.dot(F1);
  const C22 = F2.dot(F2);
  const C01 = F0.dot(F1);
  const C02 = F0.dot(F2);
  const C12 = F1.dot(F2);
  const c0 = vec3(C00, C01, C02).toVar();
  const c1 = vec3(C01, C11, C12).toVar();
  const c2 = vec3(C02, C12, C22).toVar();
  const adj0 = c1.cross(c2).toVar();
  const adj1 = c2.cross(c0);
  const adj2 = c0.cross(c1);
  const detC = c0.dot(adj0).max(1e-12);
  const Cinv = [adj0.div(detC).toVar(), adj1.div(detC).toVar(), adj2.div(detC).toVar()];
  const I1 = C00.add(C11).add(C22);

  const fiberCurrent = F0.mul(f0.x).add(F1.mul(f0.y)).add(F2.mul(f0.z));
  const stretch = fiberCurrent.dot(fiberCurrent).sub(1).toVar(); // I4 - 1
  const passiveFibre = select(
    stretch.greaterThan(0),
    m.fibreStiffness
      .mul(2)
      .mul(stretch)
      .mul(exp(m.fibreExponent.mul(stretch).mul(stretch).min(20))),
    float(0),
  );
  const fibreStress = passiveFibre.add(activeTension).toVar();

  const isochoric = m.mu.mul(J.pow(-2 / 3)).toVar();
  const cinvScale = m.kappa.mul(J).mul(J.sub(1)).sub(isochoric.mul(I1).div(3)).toVar();
  const identity = [vec3(1, 0, 0), vec3(0, 1, 0), vec3(0, 0, 1)];
  return ['x', 'y', 'z'].map((axis, j) => {
    const s = identity[j]
      .mul(isochoric)
      .add(Cinv[j].mul(cinvScale))
      .add(f0.mul(fibreStress.mul(f0[axis])))
      .toVar();
    return F0.mul(s.x).add(F1.mul(s.y)).add(F2.mul(s.z)).toVar();
  });
};

export { compressibleFirstPiola, MIN_JACOBIAN };
