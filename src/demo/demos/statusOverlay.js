// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Small text box (bottom right of the scene) for live solver read-outs.
export const createStatusOverlay = (mount) => {
  const box = document.createElement('div');
  Object.assign(box.style, {
    position: 'absolute',
    right: '16px',
    bottom: '16px',
    padding: '8px 12px',
    borderRadius: '8px',
    background: 'rgba(255, 255, 255, 0.92)',
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.25)',
    font: '12px/1.5 monospace',
    whiteSpace: 'pre',
    pointerEvents: 'none',
    zIndex: 5,
  });
  mount.appendChild(box);
  return {
    // lines: [label, value] pairs.
    set: (lines) => {
      const width = Math.max(...lines.map(([label]) => label.length));
      box.textContent = lines
        .map(([label, value]) => `${label.padEnd(width)}  ${value}`)
        .join('\n');
    },
    dispose: () => box.remove(),
  };
};
