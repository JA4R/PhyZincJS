# PhyZincJS

Extension to the ZincJS library

## FEM demos

The demo app includes five finite element demos of a beating left ventricle, solved and rendered live on the GPU with WebGPU:

1. **Hermite heart:** cubic Hermite surfaces with prescribed motion.
2. **Explicit FE heart:** hyperelastic linear tetrahedra, solved explicitly (TLED).
3. **Electromechanics:** level 2 plus electrophysiology, active tension and a windkessel circulation.
4. **Explicit Hermite heart:** tricubic Hermite elements, solved explicitly.
5. **Implicit incompressible Hermite heart:** a mixed displacement–pressure formulation, solved with Newton–MINRES.

See [docs/FEM_REPORT.md](docs/FEM_REPORT.md) for the methods, verification and related work. The code is in `src/physics/fem/` and `src/demo/demos/`.

## License

Copyright (C) 2024-2026 Alan Wu

PhyZincJS is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for details.

Source files carry an `SPDX-License-Identifier: GPL-3.0-or-later` header.

## AI-assisted development

The FEM modules, their demos and tests, and [docs/FEM_REPORT.md](docs/FEM_REPORT.md) were developed with the help of an AI coding assistant (Anthropic's Claude, through Claude Code), working under the author's direction. The GPU solvers were checked against double-precision CPU reference implementations, and the CPU modules have unit tests (`npx vitest run src/physics/fem`).
