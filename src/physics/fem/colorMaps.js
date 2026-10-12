// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import Zinc from 'zincjs';
const THREE = Zinc.THREE;
const { vec3, mix, smoothstep } = THREE.TSL;

// TSL colour maps for scalar fields on FE meshes.

// t ∈ [-1, 1] (clamped): blue (negative) → white (0) → red (positive), e.g.
// shortening vs lengthening strain.
const divergingColor = (t) => {
  const c = t.clamp(-1, 1);
  const blue = vec3(0.23, 0.3, 0.75);
  const white = vec3(0.92, 0.92, 0.92);
  const red = vec3(0.71, 0.02, 0.15);
  return mix(mix(white, blue, c.negate().max(0)), red, c.max(0));
};

// t ∈ [0, 1] (clamped): dark blue → teal → yellow → red, e.g. membrane
// potential or active tension.
const sequentialColor = (t) => {
  const c = t.clamp(0, 1);
  const stops = [
    vec3(0.12, 0.15, 0.45),
    vec3(0.1, 0.55, 0.6),
    vec3(0.95, 0.85, 0.2),
    vec3(0.85, 0.15, 0.1),
  ];
  const a = mix(stops[0], stops[1], smoothstep(0, 0.33, c));
  const b = mix(a, stops[2], smoothstep(0.33, 0.66, c));
  return mix(b, stops[3], smoothstep(0.66, 1, c));
};

export { divergingColor, sequentialColor };
