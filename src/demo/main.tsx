// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2024-2026 Alan Wu

import * as React from 'react';
import * as ReactDOM from 'react-dom/client';
import { ThemeProvider } from '@emotion/react';
import CssBaseline from '@mui/material/CssBaseline';
import theme from './theme.tsx';
import Scene, { SceneHandle } from './Scene.tsx';
import ControlPanel from './ControlPanel.tsx';
import FrameRateDisplay from './FrameRateDisplay.tsx';
import HintMessage from './HintMessage.tsx';
import { DEMOS, Demo } from './demos/index.js';

const DEFAULT_GRAVITY = 9.81;
const GRAVITY_SCALE = 0.1;

const DEFAULT_DEMO = 'cloth-collision';

const defaultToggleValues = (demo: Demo) =>
  Object.fromEntries((demo.toggles ?? []).map((t) => [t.key, t.defaultChecked]));

const defaultSelectValues = (demo: Demo) =>
  Object.fromEntries((demo.selects ?? []).map((s) => [s.key, s.defaultValue]));

const App = () => {
  const sceneRef = React.useRef<SceneHandle>(null);
  const [demoKey, setDemoKey] = React.useState(DEFAULT_DEMO);
  const demo = DEMOS.find((d) => d.key === demoKey) ?? DEMOS[0];
  const [paused, setPaused] = React.useState(true);
  const gravityRef = React.useRef(DEFAULT_GRAVITY);
  const [showFrameRate, setShowFrameRate] = React.useState(false);
  // null until the counter has measured its first window.
  const [frameRate, setFrameRate] = React.useState<number | null>(null);
  // Current values of the selected demo's own toggles (e.g. wind), by key.
  // Kept across Restart; reset to the defaults when switching demo.
  const [toggleValues, setToggleValues] = React.useState(() => defaultToggleValues(demo));
  // Same for the demo's own dropdowns (e.g. solver effort).
  const [selectValues, setSelectValues] = React.useState(() => defaultSelectValues(demo));
  // Whether the demo's hint has been dismissed. Kept across Restart (the user
  // has already learnt the control); reset when switching demo.
  const [hintDismissed, setHintDismissed] = React.useState(false);

  const handleShowFrameRateChange = (checked: boolean) => {
    setShowFrameRate(checked);
    setFrameRate(null);
  };

  const handleGravityChange = (value: string) => {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) {
      gravityRef.current = parsed;
    }
  };

  const handleRestart = () => {
    sceneRef.current?.restart(-gravityRef.current * GRAVITY_SCALE);
    setPaused(true);
  };

  // Scene is keyed by demoKey, so changing it unmounts (and disposes) the old
  // scene and mounts the new one. Every demo starts paused.
  const handleDemoChange = (value: string) => {
    setDemoKey(value);
    setHintDismissed(false);
    const next = DEMOS.find((d) => d.key === value) ?? DEMOS[0];
    setToggleValues(defaultToggleValues(next));
    setSelectValues(defaultSelectValues(next));
    setPaused(true);
    setFrameRate(null);
  };

  const handlePauseToggle = () => {
    sceneRef.current?.pause();
    setPaused((prev) => !prev);
  };

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <ControlPanel
        title="Simulation"
        selects={[
          {
            key: 'demo',
            label: 'Demo',
            value: demo.key,
            options: DEMOS.map((d) => ({ value: d.key, label: d.label })),
            onChange: handleDemoChange,
          },
          ...(demo.selects ?? []).map((select) => ({
            key: select.key,
            label: select.label,
            value: selectValues[select.key] ?? select.defaultValue,
            options: select.options,
            onChange: (value: string) =>
              setSelectValues((prev) => ({ ...prev, [select.key]: value })),
          })),
        ]}
        fields={[
          {
            key: 'gravity',
            label: 'Gravity',
            defaultValue: String(DEFAULT_GRAVITY),
            helperText: 'Applies on Restart',
            onChange: handleGravityChange,
          },
        ]}
        toggles={[
          ...(demo.toggles ?? []).map((toggle) => ({
            key: toggle.key,
            label: toggle.label,
            checked: toggleValues[toggle.key] ?? toggle.defaultChecked,
            onChange: (checked: boolean) =>
              setToggleValues((prev) => ({ ...prev, [toggle.key]: checked })),
          })),
          {
            key: 'frameRate',
            label: 'Show frame rate',
            checked: showFrameRate,
            onChange: handleShowFrameRateChange,
          },
        ]}
        actions={[
          { key: 'restart', label: 'Restart', onClick: handleRestart },
          {
            key: 'pause',
            label: paused ? 'Resume' : 'Pause',
            onClick: handlePauseToggle,
            variant: 'outlined',
          },
        ]}
      />
      <Scene
        key={demo.key}
        ref={sceneRef}
        start={demo.start}
        gravity={-gravityRef.current * GRAVITY_SCALE}
        showFrameRate={showFrameRate}
        onFrameRate={setFrameRate}
        toggles={demo.toggles}
        toggleValues={toggleValues}
        selects={demo.selects}
        selectValues={selectValues}
        onDismissHint={() => setHintDismissed(true)}
      />
      {showFrameRate && <FrameRateDisplay framesPerSecond={frameRate} />}
      {demo.hint && <HintMessage text={demo.hint} visible={!hintDismissed} />}
    </ThemeProvider>
  );
};

ReactDOM.createRoot(document.getElementById('root')!).render(<App />);
