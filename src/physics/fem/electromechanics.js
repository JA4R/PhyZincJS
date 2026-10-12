// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { TLEDSolid, TLEDOptions } from './tledSolid.js';
import { diffusionOperator } from './tetMesh.js';
import { cavityVolume } from './leftVentricle.js';
import { sequentialColor } from './colorMaps.js';
const THREE = Zinc.THREE;
const { Fn, attributeArray, instanceIndex, uniform, vec4, float, int, select, If, Loop, mod } =
  THREE.TSL;

// Aliev-Panfilov is dimensionless; one model time unit is 12.9 ms.
const AP_TIME_SCALE = 12.9;

// Level 3 of the FEM path: an electromechanical LV, all on the GPU.
//   - Electrophysiology: monodomain Aliev-Panfilov on the same tet mesh
//     (linear FE diffusion with lumped mass, faster along fibres), paced from
//     the apical endocardium every cycle.
//   - Active tension: Nash-Panfilov, dTa/dt = ε(u)(kTa·u - Ta), driven by
//     the local potential, so contraction follows the activation wave.
//   - Mechanics: the level 2 TLED solver with Ta per node.
//   - Circulation: the cavity is filled with slightly compressible blood
//     (p = κ(V_blood - V_cavity)) behind a mitral and an aortic valve, with a
//     two-element windkessel aorta, so isovolumic contraction, ejection,
//     relaxation and filling come out of the model rather than being
//     prescribed.
// Everything runs per substep on the GPU; the CPU only reads the circulation
// state back for display.
const ElectromechanicsOptions = function (options = {}) {
  return {
    // Electrophysiology: conductivity along/across fibres (mm²/ms) and
    // Aliev-Panfilov parameters.
    conductivityFibre: options.conductivityFibre ?? 4,
    conductivityTransverse: options.conductivityTransverse ?? 2,
    apK: options.apK ?? 8,
    apA: options.apA ?? 0.15,
    apEpsilon: options.apEpsilon ?? 0.002,
    apMu1: options.apMu1 ?? 0.2,
    apMu2: options.apMu2 ?? 0.3,
    // Nash-Panfilov active tension: rate and gain (kPa per unit potential).
    tensionRate: options.tensionRate ?? 0.1,
    tensionGain: options.tensionGain ?? 100,
    // Pacing: cycle length, stimulus duration and start (ms), and the
    // endocardial nodes stimulated (s ≤ stimulusExtent, apex = 0).
    cycleLength: options.cycleLength ?? 800,
    stimulusDuration: options.stimulusDuration ?? 2,
    firstBeat: options.firstBeat ?? 300,
    stimulusExtent: options.stimulusExtent ?? 0.4,
    // Circulation: atrial pressure (kPa), valve and peripheral resistances
    // (kPa·ms/mm³), aortic compliance (mm³/kPa), initial aortic pressure
    // and blood bulk stiffness κ (kPa/mm³).
    atrialPressure: options.atrialPressure ?? 1.0,
    mitralResistance: options.mitralResistance ?? 0.002,
    aorticResistance: options.aorticResistance ?? 0.002,
    peripheralResistance: options.peripheralResistance ?? 0.15,
    aorticCompliance: options.aorticCompliance ?? 6000,
    aorticPressure: options.aorticPressure ?? 10,
    bloodStiffness: options.bloodStiffness ?? 0.01,
    // Mechanics (see TLEDOptions); the base nodes are always fixed.
    mechanics: options.mechanics ?? {},
  };
};

// Colour fields accepted by setColourField().
const COLOUR_FIELDS = { potential: 0, tension: 1 };

// Circulation state, two vec4s: [V_blood, p_LV, p_Ao, time],
// [V_cavity, Q_mitral, Q_aortic, -]. Returns the buffer and the TLED
// cavityPressure hook that advances it (and the clock) by one substep.
const createCirculation = (o, initialVolume, dt) => {
  const state = attributeArray(2, 'vec4');
  state.value.array.set([
    initialVolume + o.atrialPressure / o.bloodStiffness,
    o.atrialPressure,
    o.aorticPressure,
    0,
  ]);
  const u = {
    atrialPressure: uniform(o.atrialPressure, 'float'),
    mitralResistance: uniform(o.mitralResistance, 'float'),
    aorticResistance: uniform(o.aorticResistance, 'float'),
    peripheralResistance: uniform(o.peripheralResistance, 'float'),
    aorticCompliance: uniform(o.aorticCompliance, 'float'),
    bloodStiffness: uniform(o.bloodStiffness, 'float'),
  };
  // Valves are ideal diodes with a resistance; flows use the previous
  // pressures, then the LV pressure follows from the new blood volume and the
  // current cavity volume (computing it before the wall forces keeps the
  // stiff blood-wall coupling stable).
  const cavityPressure = (volume) => {
    const s = state.element(0).toVar();
    const mitral = u.atrialPressure.sub(s.y).max(0).div(u.mitralResistance).toVar();
    const aortic = s.y.sub(s.z).max(0).div(u.aorticResistance).toVar();
    const blood = s.x.add(mitral.sub(aortic).mul(dt)).toVar();
    const aorta = s.z
      .add(aortic.sub(s.z.div(u.peripheralResistance)).mul(dt).div(u.aorticCompliance))
      .toVar();
    const pressure = u.bloodStiffness.mul(blood.sub(volume)).toVar();
    state.element(0).assign(vec4(blood, pressure, aorta, s.w.add(dt)));
    state.element(1).assign(vec4(volume, mitral, aortic, 0));
    return pressure;
  };
  return { state, uniforms: u, cavityPressure, time: () => state.element(0).w };
};

// Monodomain EP and active tension on the mesh nodes. State per node:
// [u (potential), v (recovery), Ta (kPa), -].
const createMonodomain = (mesh, o, dt, time) => {
  const nodeCount = mesh.positions.length / 3;
  const operator = diffusionOperator(
    mesh.positions,
    mesh.tets,
    mesh.volumes,
    mesh.gradients,
    mesh.fibres,
    o.conductivityFibre,
    o.conductivityTransverse,
  );
  if (dt > 0.9 * operator.stableTimeStep) {
    console.warn(
      `Monodomain: time step ${dt} ms exceeds the diffusion limit ` +
        `${operator.stableTimeStep.toFixed(3)} ms; refine dt or coarsen the mesh.`,
    );
  }
  const state = attributeArray(nodeCount, 'vec4');
  const laplacian = attributeArray(nodeCount, 'float');
  const offsets = attributeArray(nodeCount + 1, 'int');
  offsets.value.array.set(operator.offsets);
  const neighbours = attributeArray(Math.max(operator.neighbours.length, 1), 'int');
  neighbours.value.array.set(operator.neighbours);
  const weights = attributeArray(Math.max(operator.weights.length, 1), 'float');
  weights.value.array.set(operator.weights);
  // Per node: [K_aa, 1 / M_a, stimulated (0/1), -].
  const nodeData = attributeArray(nodeCount, 'vec4');
  for (let n = 0; n < nodeCount; n++) {
    const transmural = mesh.nodeParameters[3 * n];
    const s = mesh.nodeParameters[3 * n + 1];
    const stimulated = transmural === 0 && s <= o.stimulusExtent ? 1 : 0;
    nodeData.value.array.set([operator.diagonal[n], 1 / operator.mass[n], stimulated, 0], 4 * n);
  }

  const u = {
    tensionGain: uniform(o.tensionGain, 'float'),
    tensionRate: uniform(o.tensionRate, 'float'),
    cycleLength: uniform(o.cycleLength, 'float'),
    colourField: uniform(COLOUR_FIELDS.potential, 'int'),
    colourTension: uniform(o.tensionGain * 0.8, 'float'),
  };

  // -M⁻¹K u, the diffusion term, from the current potentials.
  const diffusionKernel = Fn(() => {
    const i = instanceIndex.toInt();
    const data = nodeData.element(i);
    const sum = data.x.mul(state.element(i).x).toVar();
    Loop(
      {
        start: offsets.element(i),
        end: offsets.element(i.add(int(1))),
        type: 'int',
        condition: '<',
        name: 'entry',
      },
      ({ entry }) => {
        sum.addAssign(weights.element(entry).mul(state.element(neighbours.element(entry)).x));
      },
    );
    laplacian.element(i).assign(sum.mul(data.y).negate());
  })().compute(nodeCount);

  // Forward Euler for the Aliev-Panfilov reaction and Nash-Panfilov tension.
  const reactionKernel = Fn(() => {
    const i = instanceIndex.toInt();
    const s = state.element(i).toVar();
    const pot = s.x;
    const rec = s.y;
    const epsilon = float(o.apEpsilon).add(float(o.apMu1).mul(rec).div(pot.add(o.apMu2).max(0.01)));
    const current = float(o.apK)
      .mul(pot)
      .mul(float(1).sub(pot))
      .mul(pot.sub(o.apA))
      .sub(pot.mul(rec));
    const nextPot = pot.add(current.div(AP_TIME_SCALE).add(laplacian.element(i)).mul(dt)).toVar();
    const nextRec = rec.add(
      epsilon
        .mul(
          rec.negate().sub(
            float(o.apK)
              .mul(pot)
              .mul(pot.sub(o.apA + 1)),
          ),
        )
        .mul(dt / AP_TIME_SCALE),
    );
    // Pacing: hold stimulated nodes depolarised at the start of each cycle.
    const sinceFirst = time().sub(o.firstBeat);
    If(
      nodeData
        .element(i)
        .z.greaterThan(0.5)
        .and(sinceFirst.greaterThanEqual(0))
        .and(mod(sinceFirst, u.cycleLength).lessThan(o.stimulusDuration)),
      () => {
        nextPot.assign(1);
      },
    );
    // Tension builds while depolarised and relaxes 10× faster at rest.
    const rate = select(pot.lessThan(0.05), u.tensionRate.mul(10), u.tensionRate);
    const tension = s.z.add(rate.mul(u.tensionGain.mul(pot).sub(s.z)).mul(dt / AP_TIME_SCALE));
    state.element(i).assign(vec4(nextPot, nextRec, tension, 0));
  })().compute(nodeCount);

  const activeTension = (nodes) =>
    nodes
      .map((n) => state.element(n).z)
      .reduce((sum, t) => sum.add(t))
      .mul(0.25);

  const nodeColour = (n) =>
    sequentialColor(
      select(
        u.colourField.equal(COLOUR_FIELDS.tension),
        state.element(n).z.div(u.colourTension),
        state.element(n).x,
      ),
    );

  return {
    state,
    uniforms: u,
    kernels: [diffusionKernel, reactionKernel],
    activeTension,
    nodeColour,
    stableTimeStep: operator.stableTimeStep,
  };
};

class ElectromechanicalLV extends TLEDSolid {
  // mesh: from buildLVTetMesh. options: see ElectromechanicsOptions.
  constructor(renderer, mesh, options) {
    const o = ElectromechanicsOptions(options);
    const mechanics = TLEDOptions({ ...o.mechanics, fixedNodes: mesh.baseNodes });
    const dt = mechanics.timeStep;
    const initialVolume = cavityVolume(mesh.positions, mesh.cavityFaces, mesh.cavityOrigin);
    const circulation = createCirculation(o, initialVolume, dt);
    const ep = createMonodomain(mesh, o, dt, circulation.time);
    super(renderer, mesh, {
      ...mechanics,
      activeTension: ep.activeTension,
      cavityPressure: circulation.cavityPressure,
      substepKernels: ep.kernels,
      nodeColour: ep.nodeColour,
    });
    this.ep = ep;
    this.circulation = circulation;
    this.circulationReadPending = false;
  }

  // 'potential' (membrane potential u, 0..1) or 'tension' (active tension).
  setColourField(field) {
    this.ep.uniforms.colourField.value = COLOUR_FIELDS[field] ?? COLOUR_FIELDS.potential;
  }

  // Resolves to the circulation state read back from the GPU: { time (ms),
  // volume (mm³), bloodVolume, lvPressure, aorticPressure (kPa), mitralFlow,
  // aorticFlow (mm³/ms) }, or null before the first step (the buffer isn't on the GPU
  // yet) or while a readback is in flight.
  async readCirculation() {
    if (this.circulationReadPending || this.time === 0) return null;
    this.circulationReadPending = true;
    try {
      const d = new Float32Array(
        await this.renderer.getThreeJSRenderer().getArrayBufferAsync(this.circulation.state.value),
      );
      return {
        bloodVolume: d[0],
        lvPressure: d[1],
        aorticPressure: d[2],
        time: d[3],
        volume: d[4],
        mitralFlow: d[5],
        aorticFlow: d[6],
      };
    } finally {
      this.circulationReadPending = false;
    }
  }
}

export { ElectromechanicalLV, ElectromechanicsOptions };
