// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Alan Wu

export type DemoToggle = {
  key: string;
  label: string;
  defaultChecked: boolean;
  apply: (phyZinc: any, checked: boolean) => void;
};

// A demo-specific dropdown; apply(phyZinc, value) runs once the scene starts
// and on every change.
export type DemoSelect = {
  key: string;
  label: string;
  options: { value: string; label: string }[];
  defaultValue: string;
  apply: (phyZinc: any, value: string) => void;
};

// Lets a running demo notify the UI.
export type DemoEvents = {
  // Fades out the demo's hint, e.g. once the user has done what it says.
  dismissHint: () => void;
};

export type Demo = {
  key: string;
  label: string;
  start: (mount: HTMLElement, gravity: number, events: DemoEvents) => Promise<any>;
  toggles?: DemoToggle[];
  selects?: DemoSelect[];
  // Message shown at the bottom of the scene until the demo dismisses it.
  hint?: string;
};

export const DEMOS: Demo[];
