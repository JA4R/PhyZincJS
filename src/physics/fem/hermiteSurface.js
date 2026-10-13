// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
import { Deformable } from '../deformable.js';
import { BICUBIC_PARAMETER_COUNT, bicubicWeights } from './hermite.js';
import { divergingColor } from './colorMaps.js';
import { createElementEdges, createPatchMask, offsetBehindLines } from './elementEdges.js';
import { createRibbonMesh, writeRibbon } from './fibreRibbons.js';
const THREE = Zinc.THREE;
const {
  Fn,
  attributeArray,
  instanceIndex,
  uniform,
  vec3,
  float,
  int,
  select,
  If,
  transformNormalToView,
  faceDirection,
} = THREE.TSL;

// Level 1 of the FEM path: a bicubic Hermite surface mesh whose nodal
// parameters are known at keyframes over a periodic cycle (e.g. one
// heartbeat, from an offline FE solution or prescribed kinematics), evaluated
// on the GPU every frame. Nothing is solved here; this is the "replay a
// precomputed FE solution" baseline, with the basis evaluation done in a
// compute kernel so the surface can be finely tessellated and coloured by
// strain at no CPU cost.
//
// Parameters are interpolated in time with a periodic Catmull-Rom spline (a
// cubic Hermite in time) and in space with the bicubic Hermite basis, which
// is tabulated once at the tessellation's sample points, as FE codes do at
// Gauss points. Colour shows the Green strain along ξ1 or ξ2 relative to
// keyframe 0, which is taken as the reference state.
//
// options:
//   elementCount: number of bicubic elements.
//   keyframes: Float32Array[] of elementCount · 16 · 3 parameters each,
//     element-major in hermite.js order (see fitBicubicSurface).
//   period: seconds per cycle (default 1).
//   samples: tessellation intervals per element edge (default 12).
//   strainRange: |E| shown at full colour (default 0.25).
//   colours: optional [r, g, b] (0..1) per element, used when colourMode is
//     'none'; defaults to a flat tissue colour.
//   fibreSamples: optional result of bicubicFibreSamples (fibreSamples.js);
//     enables fibre ribbons (setFibreRibbons).
const HermiteSurfaceOptions = function (
  elementCount,
  keyframes,
  period,
  samples,
  strainRange,
  colours,
  fibreSamples,
) {
  return {
    elementCount,
    keyframes,
    period: period ?? 1,
    samples: samples ?? 12,
    strainRange: strainRange ?? 0.25,
    colours: colours ?? null,
    fibreSamples: fibreSamples ?? null,
  };
};

// Colour modes accepted by setColourMode().
const COLOUR_MODES = { none: 0, xi1: 1, xi2: 2 };

// vec4s per sample point in the weight table: 16 value weights, then 16
// ∂/∂ξ1 weights, then 16 ∂/∂ξ2 weights, packed four to a vec4.
const WEIGHT_VEC4S = (3 * BICUBIC_PARAMETER_COUNT) / 4;

class HermiteSurface extends Deformable {
  constructor(renderer, options) {
    super();
    const opts = HermiteSurfaceOptions(
      options?.elementCount,
      options?.keyframes,
      options?.period,
      options?.samples,
      options?.strainRange,
      options?.colours,
      options?.fibreSamples,
    );
    const { elementCount, keyframes, samples } = opts;
    const keyframeCount = keyframes.length;
    const perEdge = samples + 1;
    const samplesPerElement = perEdge * perEdge;
    const vertexCount = elementCount * samplesPerElement;
    const parametersPerFrame = elementCount * BICUBIC_PARAMETER_COUNT;

    // Every keyframe's parameters in one buffer: keyframe k, element e,
    // parameter p at k · parametersPerFrame + e · 16 + p (xyz used).
    const parameters = attributeArray(keyframeCount * parametersPerFrame, 'vec4');
    const parameterArray = parameters.value.array;
    keyframes.forEach((frame, k) => {
      for (let i = 0; i < parametersPerFrame; i++) {
        parameterArray.set(frame.subarray(3 * i, 3 * i + 3), 4 * (k * parametersPerFrame + i));
      }
    });

    const weights = attributeArray(samplesPerElement * WEIGHT_VEC4S, 'vec4');
    for (let local = 0; local < samplesPerElement; local++) {
      const xi1 = (local % perEdge) / samples;
      const xi2 = Math.floor(local / perEdge) / samples;
      const table = [
        ...bicubicWeights(xi1, xi2),
        ...bicubicWeights(xi1, xi2, 1, 0),
        ...bicubicWeights(xi1, xi2, 0, 1),
      ];
      weights.value.array.set(table, local * WEIGHT_VEC4S * 4);
    }

    const elementColour = attributeArray(elementCount, 'vec4');
    for (let e = 0; e < elementCount; e++) {
      elementColour.value.array.set([...(opts.colours?.[e] ?? [0.8, 0.35, 0.35]), 1], 4 * e);
    }

    // vec3, not vec4: these feed the material as vertex attributes.
    const renderPosition = attributeArray(vertexCount, 'vec3');
    const renderNormal = attributeArray(vertexCount, 'vec3');
    const renderColour = attributeArray(vertexCount, 'vec3');

    // The four keyframes the current time falls between (periodic) and their
    // Catmull-Rom weights, set from the CPU each step.
    const keyIndexU = [0, 1, 2, 3].map(() => uniform(0, 'int'));
    const keyWeightU = [0, 1, 2, 3].map(() => uniform(0, 'float'));
    const colourModeU = uniform(COLOUR_MODES.xi1, 'int');
    const strainRangeU = uniform(opts.strainRange, 'float');

    // Parameter p of the element starting at elementBase, interpolated in
    // time between the four current keyframes.
    const timeInterpolated = (elementBase, p) => {
      const value = vec3(0, 0, 0).toVar();
      for (let q = 0; q < 4; q++) {
        const index = keyIndexU[q].mul(int(parametersPerFrame)).add(elementBase).add(int(p));
        value.addAssign(parameters.element(index).xyz.mul(keyWeightU[q]));
      }
      return value;
    };

    const evaluateKernel = Fn(() => {
      const v = instanceIndex.toInt();
      // int() explicitly: a bare JS number is typed float in TSL, and float
      // operands in integer index arithmetic fail WGSL validation.
      const e = v.div(int(samplesPerElement));
      const local = v.mod(int(samplesPerElement));
      const weightBase = local.mul(int(WEIGHT_VEC4S));
      const weight = (set, p) =>
        weights.element(weightBase.add(int((set * BICUBIC_PARAMETER_COUNT + p) >> 2)))[
          'xyzw'[p & 3]
        ];

      const x = vec3(0, 0, 0).toVar();
      const d1 = vec3(0, 0, 0).toVar();
      const d2 = vec3(0, 0, 0).toVar();
      const ref1 = vec3(0, 0, 0).toVar();
      const ref2 = vec3(0, 0, 0).toVar();
      const elementBase = e.mul(int(BICUBIC_PARAMETER_COUNT));
      for (let p = 0; p < BICUBIC_PARAMETER_COUNT; p++) {
        const value = timeInterpolated(elementBase, p);
        x.addAssign(value.mul(weight(0, p)));
        d1.addAssign(value.mul(weight(1, p)));
        d2.addAssign(value.mul(weight(2, p)));
        // Keyframe 0 is the reference configuration for strain.
        const reference = parameters.element(elementBase.add(int(p))).xyz;
        ref1.addAssign(reference.mul(weight(1, p)));
        ref2.addAssign(reference.mul(weight(2, p)));
      }

      // ∂x/∂ξ1 × ∂x/∂ξ2 is outward for a surface parameterised with ξ1
      // around and ξ2 up the long axis. It vanishes at a collapsed apex,
      // where the outward normal is down the axis (-z).
      const n = d1.cross(d2).toVar();
      const nLength = n.length();
      const normal = select(
        nLength.greaterThan(d2.dot(d2).mul(1e-4)),
        n.div(nLength.max(1e-12)),
        vec3(0, 0, -1),
      );

      // Green strain along ξ1 or ξ2: E = (|∂x/∂ξ|² / |∂X/∂ξ|² - 1) / 2.
      const greenStrain = (current, reference) => {
        const refSq = reference.dot(reference);
        return select(
          refSq.greaterThan(1e-8),
          current.dot(current).div(refSq.max(1e-8)).sub(1).mul(0.5),
          float(0),
        );
      };
      const strain = select(
        colourModeU.equal(COLOUR_MODES.xi1),
        greenStrain(d1, ref1),
        greenStrain(d2, ref2),
      );
      const colour = elementColour.element(e).xyz.toVar();
      If(colourModeU.greaterThan(COLOUR_MODES.none), () => {
        colour.assign(divergingColor(strain.div(strainRangeU)));
      });

      renderPosition.element(v).assign(x);
      renderNormal.element(v).assign(normal);
      renderColour.element(v).assign(colour);
    })().compute(vertexCount);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3),
    );
    const indices = [];
    for (let e = 0; e < elementCount; e++) {
      const base = e * samplesPerElement;
      for (let j = 0; j < samples; j++) {
        for (let i = 0; i < samples; i++) {
          const a = base + j * perEdge + i;
          const b = a + 1;
          const c = a + perEdge;
          const d = c + 1;
          // Counter-clockwise seen from the ∂x/∂ξ1 × ∂x/∂ξ2 side.
          indices.push(a, b, c, b, d, c);
        }
      }
    }
    geometry.setIndex(indices);
    this.elementCount = elementCount;

    const material = new THREE.MeshPhongNodeMaterial({ side: THREE.DoubleSide, shininess: 40 });
    material.positionNode = renderPosition.toAttribute();
    material.normalNode = transformNormalToView(renderNormal.toAttribute()).mul(faceDirection);
    material.colorNode = renderColour.toAttribute();
    offsetBehindLines(material);
    this.maskElements = createPatchMask(geometry, material, elementCount, samplesPerElement);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    this.edges = createElementEdges(renderPosition, elementCount, samples);
    mesh.add(this.edges.lines);

    // Fibre ribbons: d = a x,1 + b x,2 is the deformed fibre (see
    // fibreSamples.js), with the parameters interpolated in time as above.
    const fibre = opts.fibreSamples;
    if (fibre) {
      const ribbons = createRibbonMesh(
        fibre.count,
        fibre.data.filter((_, i) => i % 2 === 0),
      );
      mesh.add(ribbons.mesh);
      const ribbonData = attributeArray(2 * fibre.count, 'int');
      ribbonData.value.array.set(fibre.data);
      const ribbonTable = attributeArray(fibre.table.length / 4, 'vec4');
      ribbonTable.value.array.set(fibre.table);
      const ribbonCoefficients = attributeArray(fibre.count, 'vec4');
      ribbonCoefficients.value.array.set(fibre.coefficients);
      this.ribbons = ribbons;
      this.ribbonKernel = Fn(() => {
        const r = instanceIndex.toInt();
        const e = ribbonData.element(r.mul(int(2)));
        const point = ribbonData.element(r.mul(int(2)).add(int(1)));
        const weightBase = point.mul(int(WEIGHT_VEC4S)).toVar();
        const weight = (set, p) =>
          ribbonTable.element(weightBase.add(int((set * BICUBIC_PARAMETER_COUNT + p) >> 2)))[
            'xyzw'[p & 3]
          ];
        const x = vec3(0, 0, 0).toVar();
        const d1 = vec3(0, 0, 0).toVar();
        const d2 = vec3(0, 0, 0).toVar();
        const elementBase = e.mul(int(BICUBIC_PARAMETER_COUNT)).toVar();
        for (let p = 0; p < BICUBIC_PARAMETER_COUNT; p++) {
          const value = timeInterpolated(elementBase, p);
          x.addAssign(value.mul(weight(0, p)));
          d1.addAssign(value.mul(weight(1, p)));
          d2.addAssign(value.mul(weight(2, p)));
        }
        const c = ribbonCoefficients.element(r).toVar();
        const fibreNow = d1.mul(c.x).add(d2.mul(c.y)).toVar();
        writeRibbon(ribbons, r, x, fibreNow, fibreNow.length(), d1.cross(d2), c.z);
      })().compute(fibre.count);
    }

    this.mesh = mesh;
    this.geometry = geometry;
    this.material = material;
    this.renderer = renderer;
    this.options = opts;
    this.keyframeCount = keyframeCount;
    this.time = 0;
    this.dt = 1 / 60;
    this.evaluateKernel = evaluateKernel;
    this.buffers = { parameters, weights, renderPosition, renderNormal, renderColour };
    this.uniforms = { keyIndex: keyIndexU, keyWeight: keyWeightU, colourMode: colourModeU };
    this.setElementVisibility(() => true);
    this.updateTimeUniforms();
    // Nothing to pick: the surface follows prescribed motion.
    this.pickingEnabled = false;
  }

  async initialise() {
    await this.renderer.getThreeJSRenderer().computeAsync(this.evaluateKernel);
  }

  setPickingEnabled() {}

  // Catmull-Rom (cubic Hermite with central-difference tangents) weights for
  // keyframes k-1, k, k+1, k+2 at fraction f of the way from k to k+1.
  updateTimeUniforms() {
    const n = this.keyframeCount;
    const position = (this.time / this.options.period) * n;
    const k = Math.floor(position);
    const f = position - k;
    const f2 = f * f;
    const f3 = f2 * f;
    const weights = [
      (-f3 + 2 * f2 - f) / 2,
      (3 * f3 - 5 * f2 + 2) / 2,
      (-3 * f3 + 4 * f2 + f) / 2,
      (f3 - f2) / 2,
    ];
    for (let q = 0; q < 4; q++) {
      this.uniforms.keyIndex[q].value = (((k - 1 + q) % n) + n) % n;
      this.uniforms.keyWeight[q].value = weights[q];
    }
  }

  step() {
    this.time = (this.time + this.dt) % this.options.period;
    this.updateTimeUniforms();
    this.renderer.getThreeJSRenderer().compute(this.evaluateKernel);
    if (this.ribbons?.isVisible()) this.renderer.getThreeJSRenderer().compute(this.ribbonKernel);
  }

  // Current phase of the cycle, 0..1.
  getPhase() {
    return this.time / this.options.period;
  }

  // mode: 'none' (element colours), 'xi1' or 'xi2' (Green strain along ξ1/ξ2).
  setColourMode(mode) {
    this.uniforms.colourMode.value = COLOUR_MODES[mode] ?? COLOUR_MODES.none;
  }

  // Draws the surface as triangle edges instead of filled triangles.
  setWireframe(enabled) {
    this.material.wireframe = enabled;
    this.material.needsUpdate = true;
  }

  // Draws the element boundaries (ξ = 0 / 1 curves) over the surface.
  setElementEdges(enabled) {
    this.edges.setVisible(enabled);
  }

  // Shows short ribbons along the current fibre direction, coloured by fibre
  // stretch (needs the fibreSamples option). Updated each step while shown.
  setFibreRibbons(enabled) {
    if (!this.ribbons) return;
    this.ribbons.setVisible(enabled);
    if (enabled) this.renderer.getThreeJSRenderer().compute(this.ribbonKernel);
  }

  // Shows only the elements for which visible(elementIndex) is true.
  setElementVisibility(visible) {
    this.maskElements(visible);
    this.edges.setPatchVisibility(visible);
    this.ribbons?.setPatchVisibility(visible);
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.edges.dispose();
    this.ribbons?.dispose();
  }
}

export { HermiteSurface, HermiteSurfaceOptions };
