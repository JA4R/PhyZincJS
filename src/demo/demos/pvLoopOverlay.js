// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

// Small canvas overlay (bottom right of the scene) plotting a pressure-volume
// loop from samples { time (ms), volume (mL), pressure (mmHg) } and the
// latest values as text. Keeps the samples of the last `historyMs`.
const WIDTH = 280;
const HEIGHT = 220;
const MARGIN = { left: 42, right: 12, top: 26, bottom: 32 };

export const createPVLoopOverlay = (mount, historyMs = 1600) => {
  const canvas = document.createElement('canvas');
  const ratio = window.devicePixelRatio || 1;
  canvas.width = WIDTH * ratio;
  canvas.height = HEIGHT * ratio;
  Object.assign(canvas.style, {
    position: 'absolute',
    right: '16px',
    bottom: '16px',
    width: `${WIDTH}px`,
    height: `${HEIGHT}px`,
    borderRadius: '8px',
    background: 'rgba(255, 255, 255, 0.92)',
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.25)',
    pointerEvents: 'none',
    zIndex: 5,
  });
  mount.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);

  const samples = [];
  // Axis ranges grow (never shrink) to fit the data.
  const range = { volume: 160, pressure: 140 };

  const draw = () => {
    const plotW = WIDTH - MARGIN.left - MARGIN.right;
    const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
    const x = (v) => MARGIN.left + (v / range.volume) * plotW;
    const y = (p) => MARGIN.top + plotH - (p / range.pressure) * plotH;
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.font = '11px sans-serif';
    ctx.fillStyle = '#444';
    ctx.strokeStyle = '#ccc';
    ctx.lineWidth = 1;
    ctx.textAlign = 'center';
    for (let v = 0; v <= range.volume; v += 40) {
      ctx.beginPath();
      ctx.moveTo(x(v), MARGIN.top);
      ctx.lineTo(x(v), MARGIN.top + plotH);
      ctx.stroke();
      ctx.fillText(String(v), x(v), HEIGHT - MARGIN.bottom + 13);
    }
    ctx.textAlign = 'right';
    for (let p = 0; p <= range.pressure; p += 40) {
      ctx.beginPath();
      ctx.moveTo(MARGIN.left, y(p));
      ctx.lineTo(MARGIN.left + plotW, y(p));
      ctx.stroke();
      ctx.fillText(String(p), MARGIN.left - 4, y(p) + 4);
    }
    ctx.textAlign = 'center';
    ctx.fillText('LV volume (mL)', MARGIN.left + plotW / 2, HEIGHT - 4);
    ctx.save();
    ctx.translate(11, MARGIN.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('LV pressure (mmHg)', 0, 0);
    ctx.restore();

    if (samples.length > 1) {
      ctx.strokeStyle = '#c0392b';
      ctx.lineWidth = 2;
      ctx.beginPath();
      samples.forEach((s, i) =>
        i === 0 ? ctx.moveTo(x(s.volume), y(s.pressure)) : ctx.lineTo(x(s.volume), y(s.pressure)),
      );
      ctx.stroke();
    }
    const last = samples[samples.length - 1];
    if (last) {
      ctx.fillStyle = '#c0392b';
      ctx.beginPath();
      ctx.arc(x(last.volume), y(last.pressure), 3.5, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = '#222';
      ctx.textAlign = 'left';
      ctx.fillText(
        `t ${(last.time / 1000).toFixed(2)} s   LV ${last.pressure.toFixed(0)}   ` +
          `Ao ${last.aorticPressure.toFixed(0)} mmHg   ${last.volume.toFixed(0)} mL`,
        8,
        16,
      );
    }
  };

  draw();
  return {
    add: (sample) => {
      samples.push(sample);
      while (samples.length > 0 && sample.time - samples[0].time > historyMs) samples.shift();
      range.volume = Math.max(range.volume, Math.ceil(sample.volume / 40) * 40);
      range.pressure = Math.max(range.pressure, Math.ceil(sample.pressure / 40) * 40);
      draw();
    },
    dispose: () => canvas.remove(),
  };
};
