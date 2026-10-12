// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2024-2026 Alan Wu
// Adapted from the MUI example theme (MIT licence).

import { createTheme } from '@mui/material/styles';
import { red } from '@mui/material/colors';

// A custom theme for this app
const theme = createTheme({
  palette: {
    primary: {
      main: '#556cd6',
    },
    secondary: {
      main: '#19857b',
    },
    error: {
      main: red.A400,
    },
  },
});

export default theme;
