// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

import { baseZ, LV_GEOMETRY } from '../../physics/fem/leftVentricle.js';

// Shared setup for the FEM heart demos. Model units are mm, with the LV long
// axis along z, apex down.

// Toggle apply function: wireframe instead of solid surfaces.
export const setWireframe = (phyZinc, enabled) => {
  phyZinc.getDeformables().forEach((deformable) => deformable.setWireframe?.(enabled));
};

// Toggle apply function: element boundary lines over the Hermite surfaces.
export const setElementEdges = (phyZinc, enabled) => {
  phyZinc.getDeformables().forEach((deformable) => deformable.setElementEdges?.(enabled));
};

// Toggle apply function: ribbons along the fibre direction.
export const setFibreRibbons = (phyZinc, enabled) => {
  phyZinc.getDeformables().forEach((deformable) => deformable.setFibreRibbons?.(enabled));
};

// Looks at the LV from the side (-y), slightly above the base. The clip
// planes are set explicitly: Zinc's defaults suit metre-scale scenes.
export const setLVCamera = (scene) => {
  const apexZ = -LV_GEOMETRY.focalLength * Math.cosh(LV_GEOMETRY.lambdaEpi);
  const centreZ = (apexZ + baseZ()) / 2;
  scene.getZincCameraControls().setCurrentCameraSettings({
    nearPlane: 10,
    farPlane: 2000,
    eyePosition: [0, -190, centreZ + 50],
    targetPosition: [0, 0, centreZ],
    upVector: [0, 0, 1],
  });
};
