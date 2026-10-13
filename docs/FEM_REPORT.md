# GPU Finite Element Soft-Tissue Mechanics in PhyZincJS

A technical report on the five FEM demos added to PhyZincJS: a beating left ventricle (LV) simulated and rendered live in the browser with WebGPU.

---

## 1. Summary

The work answers one question: can the finite element method, including the cubic Hermite basis functions, simulate a beating heart live in a browser with WebGPU? It was built as five demos of increasing difficulty:

| Demo                             | What is solved                                       | Elements                                 | Time integration           | GPU dispatches/frame                          |
| -------------------------------- | ---------------------------------------------------- | ---------------------------------------- | -------------------------- | --------------------------------------------- |
| **FEM 1** Hermite heart          | Nothing (prescribed motion)                          | 2 × 32 bicubic Hermite surfaces          | Interpolated keyframes     | 1                                             |
| **FEM 2** Explicit FE heart      | Compressible hyperelasticity                         | 4,104 linear tets                        | Explicit (TLED)            | ~122                                          |
| **FEM 3** Electromechanics       | FEM 2 + monodomain EP + active tension + circulation | 4,104 linear tets                        | Explicit                   | ~282                                          |
| **FEM 4** Explicit Hermite heart | Compressible hyperelasticity                         | 32 tricubic Hermite (8 × 4 × 1)          | Explicit                   | ~202                                          |
| **FEM 5** Implicit Hermite heart | Incompressible hyperelasticity, mixed u–p            | 32 tricubic Hermite + trilinear pressure | Quasi-static Newton–MINRES | ~530 to ~4,500 (adjustable; 1,060 by default) |

Main results:

- **Everything runs on the GPU.** Mechanics, electrophysiology, circulation, the linear solver and its preconditioner application, and the evaluation of the basis functions for rendering all run in WebGPU compute shaders written in three.js TSL. Only display values are read back to the CPU.
- **Every solver was checked against a CPU reference in double precision (f64).** The GPU solvers use single precision (f32). In every case they matched the CPU reference within plotting accuracy, for example FEM 5 cavity volumes to 0.1 mL through systole.
- **FEM 5 runs in real time.** It is the fully incompressible, implicit, tricubic Hermite solve, and it was measured at about 85 fps on the user's GPU. At 8 ms of physiological time per frame that is about 0.7× real time.
- **FEM 3 produces a physiological cardiac cycle.** Its pressure–volume loop comes out of the model: EDV about 110 mL, peak LV pressure about 129 mmHg (first beat), aortic pressure between about 50 and 127 mmHg.

---

## 2. Software architecture

PhyZincJS is an extension to ZincJS (which uses three.js and its WebGPU renderer). The FEM work follows the existing structure: reusable code in `src/physics/`, demos in `src/demo/demos/`, and a registry that drives the React control panel.

### 2.1 Library modules (`src/physics/fem/`)

CPU modules (plain JavaScript, no three.js dependency, unit-testable in Node):

| File                 | Contents                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hermite.js`         | 1D cubic Hermite basis, bicubic weights, fitting of bicubic surfaces to analytic maps                                                                                       |
| `leftVentricle.js`   | Prolate spheroidal LV geometry, fibre field, prescribed beat, linear-tet LV mesher, cavity volume                                                                           |
| `tetMesh.js`         | Tet shape-function gradients, boundary extraction, lumped masses with element mass scaling, force-gather maps (CSR), FE diffusion operator                                  |
| `tricubicHermite.js` | Tricubic basis, Gauss quadrature, tricubic LV mesh with a collapsed apex, f64 reference residuals, finite-difference stiffness, HRZ masses, additive Schwarz preconditioner |

GPU modules (three.js TSL compute kernels):

| File                      | Contents                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `hermiteSurface.js`       | FEM 1: keyframed bicubic Hermite surface, evaluated and coloured by strain each frame                        |
| `tledSolid.js`            | FEM 2: TLED solver for linear tets, with optional cavity and coupling hooks                                  |
| `electromechanics.js`     | FEM 3: monodomain EP + Nash–Panfilov tension + windkessel, layered on `TLEDSolid`                            |
| `materialTSL.js`          | The compressible stress law shared by FEM 2 and FEM 4                                                        |
| `hermiteGPU.js`           | Shared Hermite GPU pieces: table buffers, element interpolation helper, gather maps, smooth surface renderer |
| `hermiteExplicitSolid.js` | FEM 4: explicit tricubic Hermite solver                                                                      |
| `hermiteImplicitSolid.js` | FEM 5: implicit incompressible tricubic Hermite solver (Newton–MINRES)                                       |
| `elementEdges.js`         | Element boundary lines (ξ = 0/1 curves) drawn over GPU-tessellated surfaces                                  |
| `colorMaps.js`            | Diverging and sequential colour maps in TSL                                                                  |

All GPU deformables extend the existing `Deformable` base class (`src/physics/deformable.js`), so `PhyZinc.addDeformable()` steps and renders them like the cloth.

One small API was added to `phyZinc.js`: `addDisposeCallback()`, used by the demo overlays.

### 2.2 Demos and UI (`src/demo/demos/`)

Each level is one module (`hermiteHeart.js`, `tledHeart.js`, `electromechanicalHeart.js`, `hermiteExplicitHeart.js`, `hermiteImplicitHeart.js`) plus one entry in `index.js`. Shared helpers are in `femHelpers.js` (camera, wireframe and element-edge toggles). Overlays are in `pvLoopOverlay.js` and `statusOverlay.js`.

Five new entries have been added to the dropdown menu. They are plumbed through `main.tsx` (React state) and `Scene.tsx` (applied to the running instance from a `useEffect`). FEM 5 uses one to change its solver effort live.

### 2.3 Units

All mechanics uses **mm, ms, mg**. With these units:

- force is in mN,
- stress and pressure are in kPa (1 kPa ≈ 7.5 mmHg),
- tissue density is 1 mg/mm³,
- volumes are in mm³ (1 mL = 1000 mm³).

So material constants and pressures can be entered in their usual physiological units without conversion factors.

---

## 3. Geometry: the idealised left ventricle

All levels share one analytic geometry: the classic truncated prolate spheroid.

$$
x = d\sinh\lambda\sin\mu\cos\theta,\qquad
y = d\sinh\lambda\sin\mu\sin\theta,\qquad
z = -d\cosh\lambda\cos\mu
$$

| Parameter                                   | Value                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------- |
| Focal length $d$                            | 50 mm                                                                 |
| $\lambda_\text{endo}$, $\lambda_\text{epi}$ | 0.45, 0.62 (equatorial radii 23.3 / 33.3 mm, wall ≈ 10 mm)            |
| Base                                        | flat plane at $z_b = 18.86$ mm (endocardial $\mu_\text{base} = 110°$) |

The apex points down (−z). $\mu_\text{base}(\lambda)$ is chosen separately for each $\lambda$ so that the base is exactly planar. That matters for the cavity volume (Section 4.6).

Points are addressed by (transmural $t \in [0,1]$, apex-to-base $s \in [0,1]$, $\theta$), with $\lambda = \lambda_\text{endo} + t(\lambda_\text{epi} - \lambda_\text{endo})$ and $\mu = s\,\mu_\text{base}(\lambda)$.

**Fibres.** The fibre direction is rotated from the circumferential direction toward the apex-to-base direction by a helix angle. The helix angle varies linearly from +60° at the endocardium to −60° at the epicardium:

$$
\mathbf f_0 = \cos\alpha(t)\,\mathbf e_\theta + \sin\alpha(t)\,\frac{\partial\mathbf x/\partial\mu}{\lvert\partial\mathbf x/\partial\mu\rvert}
$$

It is evaluated per tet centroid (FEM 2 and 3) or per Gauss point (FEM 4 and 5), using an inverse prolate transform.

---

## 4. Finite element methodology

### 4.1 Cubic Hermite basis functions

The 1D cubic Hermite basis on $\xi \in [0,1]$ interpolates a value and a slope at each end:

$$
\psi_1^0 = 1 - 3\xi^2 + 2\xi^3,\quad
\psi_1^1 = \xi(\xi-1)^2,\quad
\psi_2^0 = \xi^2(3-2\xi),\quad
\psi_2^1 = \xi^2(\xi-1).
$$

**Bicubic** (FEM 1) and **tricubic** (FEM 4 and 5) elements are tensor products. In 3D each of the 8 element nodes carries 8 parameters per coordinate:

$$
\Big[\,x,\ \tfrac{\partial x}{\partial\xi_1},\ \tfrac{\partial x}{\partial\xi_2},\ \tfrac{\partial^2 x}{\partial\xi_1\partial\xi_2},\ \tfrac{\partial x}{\partial\xi_3},\ \tfrac{\partial^2 x}{\partial\xi_1\partial\xi_3},\ \tfrac{\partial^2 x}{\partial\xi_2\partial\xi_3},\ \tfrac{\partial^3 x}{\partial\xi_1\partial\xi_2\partial\xi_3}\,\Big]
$$

That gives 64 vector DOFs per element. The local DOF index is $a = 8n + d$, with node $n = n_1 + 2n_2 + 4n_3$ and derivative flags $d = d_1 + 2d_2 + 4d_3$. The weight of DOF $a$ at $\boldsymbol\xi$ is

$$
N_a(\boldsymbol\xi) = \prod_{k=1}^{3}\psi^{\,d_k}_{n_k}(\xi_k).
$$

**Tabulation.** Every element is the unit cube in ξ, so the basis values and their ξ-derivatives are tabulated once:

- at the Gauss points, as a $G \times 64$ table of $[N, \partial N/\partial\xi_1, \partial N/\partial\xi_2, \partial N/\partial\xi_3]$,
- at the face Gauss points,
- at the rendering sample points.

The GPU kernels then only do dot products against these tables, the way FE codes tabulate at Gauss points.

**Nodal values from the geometry.** Nodal values and derivatives are computed from the analytic map by central differences ($h = 10^{-3}$) in the parameters $(u_1, u_2, u_3) = (\theta/2\pi, s, t)$, scaled by element size: $\partial x/\partial\xi_k = \partial x/\partial u_k \cdot \Delta u_k$. The mixed derivatives use tensor-product stencils. With 8 × 4 bicubic elements the fit is within **0.013 mm** of the exact surface.

### 4.2 The tricubic Hermite LV mesh (FEM 4 and 5)

The mesh is 8 (circumferential) × 4 (apex to base) × 1 (transmural) elements, with ξ1 = θ, ξ2 = s and ξ3 = t.

**Shared derivatives without scale factors.** Neighbouring elements share ξ-derivatives directly. This is valid only because the mesh is uniform in each parameter direction. CMISS stores arc-length derivatives and per-element scale factors, which a non-uniform or fitted mesh would need.

**Collapsed apex (derivative "versions").** At the apex a whole ring of nodes collapses to one point in each wall layer. In each apex node:

- $x$ and $\partial x/\partial\xi_3$ are shared by all elements;
- $\partial x/\partial\xi_1$ and $\partial^2x/\partial\xi_1\partial\xi_3$ are **zero** (the local DOF maps to −1);
- the derivatives along the meridian, $\partial x/\partial\xi_2$, $\partial^2x/\partial\xi_1\partial\xi_2$, $\partial^2x/\partial\xi_2\partial\xi_3$ and $\partial^3x/\partial\xi_1\partial\xi_2\partial\xi_3$, have **one version per meridian**, shared by the two elements that meet along it.

The map from element DOFs to global DOFs (`elementDofs`, with −1 for zero DOFs) handles all of this generally.

| Quantity                                       | Value                                               |
| ---------------------------------------------- | --------------------------------------------------- |
| Elements / global vector DOFs / pressure nodes | 32 / 580 / 66                                       |
| Fixed DOFs (base: $x$, $x_1$, $x_3$, $x_{13}$) | 64                                                  |
| Quadrature                                     | 4 × 4 × 4 Gauss (volume), 4 × 4 (endocardial faces) |
| Wall volume / cavity volume                    | 105.9 mL / 93.2 mL                                  |
| Smallest reference Jacobian determinant        | 29.3                                                |
| Residual at the reference state                | ~10⁻¹² (stress-free, both formulations)             |

**Boundary conditions.** At the base, $x$, $\partial x/\partial\xi_1$, $\partial x/\partial\xi_3$ and $\partial^2x/\partial\xi_1\partial\xi_3$ are fixed. This holds the base ring in its plane while leaving the slope of the wall ($\partial/\partial\xi_2$) free.

### 4.3 The linear tetrahedral LV mesh (FEM 2 and 3)

- **Structured hex grid.** The tet mesh starts from a structured $(\theta, s, t)$ hex grid of 24 × 10 × 3 hexes. The apex ring collapses to one node per layer.
- **Freudenthal split.** Each hex is split into six tets, one per ordering of the three grid axes. This split conforms across the whole grid, including the periodic seam in θ.
- **Apex tets.** Tets made degenerate by the apex collapse are dropped.
- **First-ring placement.** The first ring is placed at $s = 0.2$ rather than $s = 0.1$, so that the apex tets are not slivers. Slivers would limit the explicit time step.
- **Result:** 964 nodes and 4,104 tets, with a smallest tet altitude of 1.28 mm. The wall is 104.0 mL and the cavity 91.6 mL.

**Surfaces.** The boundary is extracted as faces that belong to only one tet, oriented outwards, and tagged endo, epi or base. Endocardial faces are reversed so that they point out of the cavity. They carry the pressure load and define the volume.

### 4.4 Constitutive models

**Compressible (FEM 2, 3 and 4):** decoupled neo-Hookean, plus an exponential fibre term (tension only), plus a volumetric penalty, plus active stress:

$$
\mathbf S = \mu J^{-2/3}\Big(\mathbf I - \tfrac{I_1}{3}\mathbf C^{-1}\Big) + K J(J-1)\,\mathbf C^{-1} + \gamma\,\mathbf f_0\otimes\mathbf f_0,
\qquad
\gamma = 2a_f(I_4-1)\,e^{\,b_f(I_4-1)^2}\,[I_4>1] + T_a
$$

**Incompressible (FEM 5):** mixed formulation, with the hydrostatic pressure $p$ as an independent field:

$$
\mathbf S = \mu(\mathbf I - \mathbf C^{-1}) - pJ\,\mathbf C^{-1} + \gamma\,\mathbf f_0\otimes\mathbf f_0
$$

Here $\mathbf C = \mathbf F^T\mathbf F$, $I_1 = \operatorname{tr}\mathbf C$, $I_4 = \mathbf f_0\cdot\mathbf C\mathbf f_0$ and $J = \det\mathbf F$.

- **Parameters:** $\mu = 3$ kPa, $K = 50$ kPa (ν ≈ 0.47), $a_f = 10$ kPa, $b_f = 10$.
- **Active stress:** $T_a$ is a 2nd Piola–Kirchhoff stress along the fibre, either prescribed (FEM 2, 4 and 5) or computed by the Nash–Panfilov model (FEM 3).
- **Safeguards in the GPU code:** $J$ is clamped at 0.05 in the compressible law, and the exponent at 20, so that one distorted element cannot produce NaNs.

**C⁻¹ on the GPU.** The inverse of $\mathbf C$ is computed from cofactors (cross products of its columns). That avoids matrix inverse intrinsics and fits the column-vector style of TSL.

### 4.5 FEM 2: Total Lagrangian Explicit Dynamics (TLED)

This follows Miller et al. (2007). All quantities refer to the reference configuration, so the shape-function gradients $\nabla_0 N_a$ and volumes $V_0$ are precomputed once.

**Forces.** For each tet:

$$
\mathbf F = \sum_{a=1}^{4}\mathbf x_a\otimes\nabla_0N_a,\qquad
\mathbf P = \mathbf F\mathbf S,\qquad
\mathbf f^\text{int}_a = V_0\,\mathbf P\,\nabla_0N_a
$$

**Integration.** Damped central differences with a lumped mass matrix and mass-proportional damping $c$:

$$
\mathbf v^{n+1} = \big(\mathbf v^n + \Delta t\, M^{-1}(\mathbf f^\text{ext} - \mathbf f^\text{int})\big)(1 - c\,\Delta t),\qquad
\mathbf x^{n+1} = \mathbf x^n + \Delta t\,\mathbf v^{n+1}
$$

Settings: $\Delta t = 0.1$ ms, $c = 0.05$ ms⁻¹, and 40 substeps per rendered frame.

**Element mass scaling.** The stable step of a tet is about $h/c_p$, where $h$ is its smallest altitude and $c_p = \sqrt{(K + \tfrac43\mu)/\rho}$ is the wave speed. A margin of 3× on the modulus allows for fibre stiffening, and a safety factor of 0.7 is applied. Tets that are too small for $\Delta t$ get just enough extra density to reach it, which is standard practice in explicit FE. 480 of the 4,104 tets are scaled, all near the apex.

**Assembling forces without atomics.** WGSL has no floating-point atomics, so element forces are written to per-element "slots". A node kernel then sums its slots through a CSR list (node → slots). That gives one thread per node, no race conditions, and deterministic sums.

**Follower pressure.** Each endocardial triangle applies $p\,\tfrac16(\mathbf x_1 - \mathbf x_0)\times(\mathbf x_2 - \mathbf x_0)$ to each of its corners, using the current geometry.

### 4.6 Cavity volume

The cavity is closed by the fixed, flat base plane. With the origin $\mathbf o$ placed in that plane, the base cap contributes nothing to the divergence-theorem integral, so

$$
V = \frac13\oint (\mathbf x - \mathbf o)\cdot\mathbf n\,dA = \frac13\int_{\text{endo}} (\mathbf x - \mathbf o)\cdot\mathbf n\,dA .
$$

- **Tets:** $V = \sum \tfrac16(\mathbf x_0 - \mathbf o)\cdot\big((\mathbf x_1 - \mathbf x_0)\times(\mathbf x_2 - \mathbf x_0)\big)$, summed with fixed-point **integer atomics** (1000 units per mm³), since WGSL has no float atomics.
- **Hermite:** $V = \tfrac13\sum_g w_g(\mathbf x - \mathbf o)\cdot(\mathbf x_{,1}\times\mathbf x_{,2})$ over the face Gauss points, then reduced.

### 4.7 FEM 3: electromechanics

**Electrophysiology: monodomain Aliev–Panfilov** on the same tet mesh. Model time is converted to milliseconds with a factor of 12.9:

$$
\frac{\partial u}{\partial t} = \nabla\cdot(\mathbf D\nabla u) + \frac{k\,u(1-u)(u-a) - uv}{12.9},\qquad
\frac{\partial v}{\partial t} = \frac{\varepsilon(u,v)\,\big(-v - k\,u(u-a-1)\big)}{12.9},
\qquad \varepsilon = \varepsilon_0 + \frac{\mu_1 v}{u + \mu_2}
$$

- **Parameters:** $k = 8$, $a = 0.15$, $\varepsilon_0 = 0.002$, $\mu_1 = 0.2$, $\mu_2 = 0.3$.
- **Anisotropic diffusion:** $\mathbf D = D_t\mathbf I + (D_f - D_t)\,\mathbf f_0\otimes\mathbf f_0$, with $D_f = 4$ and $D_t = 2$ mm²/ms.
- **Discretisation:** linear FE with a lumped mass, $\dot u_a = -M_a^{-1}\sum_b K_{ab}u_b$, where $K_{ab} = \sum_e V_e\,\nabla N_a\cdot\mathbf D_e\nabla N_b$ is assembled on the CPU into CSR form.
- **Stability:** the explicit diffusion step limit, from a Gershgorin bound, is $2/\lambda_\text{max} = 0.366$ ms, comfortably above $\Delta t = 0.1$ ms.
- **Pacing:** endocardial nodes with $s \le 0.4$ are held at $u = 1$ for 2 ms every 800 ms, starting at 300 ms.

**Active tension: Nash–Panfilov**, per node, then averaged over each tet:

$$
\frac{dT_a}{dt} = \frac{\varepsilon_T(u)\,(k_T u - T_a)}{12.9},\qquad
\varepsilon_T = \begin{cases} 10\,r & u < 0.05\\ r & \text{otherwise}\end{cases},\quad r = 0.1,\ k_T = 100\ \text{kPa}
$$

**Circulation: valves plus a two-element windkessel.** The cavity holds slightly compressible blood, so LV pressure follows from the difference between blood volume and cavity volume. That makes the isovolumic phases come out of the model without any special phase logic:

$$
Q_\text{mv} = \frac{[p_\text{at} - p_\text{LV}]_+}{R_\text{mv}},\quad
Q_\text{av} = \frac{[p_\text{LV} - p_\text{ao}]_+}{R_\text{av}},\quad
\dot V_\text{blood} = Q_\text{mv} - Q_\text{av},\quad
C\,\dot p_\text{ao} = Q_\text{av} - \frac{p_\text{ao}}{R_p},\quad
p_\text{LV} = \kappa\,(V_\text{blood} - V_\text{cav})
$$

Values: $p_\text{at} = 1$ kPa, $R_\text{mv} = R_\text{av} = 0.002$, $R_p = 0.15$ kPa·ms/mm³, $C = 6000$ mm³/kPa and $\kappa = 0.01$ kPa/mm³. The update runs in a single GPU thread each substep. The same thread also advances the GPU clock used for pacing.

**Stability lesson.** The first implementation computed the pressure from the previous substep's volume. It diverged within 8 ms. The cause is that the stiff coupling between blood and wall, with a one-step lag, acts as negative damping. Computing the cavity volume, and then the pressure from it, **before** the wall forces in every substep made the coupled system stable, even with 4× stiffer blood.

**Per-substep pipeline (7 dispatches):** volume (atomic sum) → circulation and clock → element stress → pressure load → node update → EP diffusion → EP reaction.

### 4.8 FEM 4: explicit tricubic Hermite

This is the FEM 2 algorithm applied to Hermite elements.

**Stress kernel**, one thread per (element, Gauss point). The thread interpolates the ξ-derivatives of its element's 64 DOFs, maps them to $\mathbf F$ with the precomputed $\partial\boldsymbol\xi/\partial\mathbf X$, and stores

$$
\mathbf G_j = w\det\mathbf J_0\sum_m\frac{\partial\xi_j}{\partial X_m}\,\mathbf P_{:,m},
\qquad\text{so that}\qquad
\mathbf f^\text{int}_a = \sum_g\sum_j\frac{\partial N_a}{\partial\xi_j}(\boldsymbol\xi_g)\,\mathbf G_j .
$$

**Force kernel**, one thread per (element, local DOF): sums the 64 Gauss-point contributions. Face pressure loads are handled the same way, in two kernels.

**Mass lumping (HRZ).** Row-sum lumping, the usual choice for linear elements, gives **negative masses** for Hermite derivative DOFs: for example $\int\psi_2^1 = -1/12$. So the Hinton–Rock–Zienkiewicz scheme is used instead. Each element keeps the diagonal of its consistent mass matrix, scaled so that the value DOFs carry the element's whole mass:

$$
m_a = M_{aa}\,\frac{m_e}{\sum_{b\in\text{values}} M_{bb}} .
$$

**Selective mass scaling.** Hermite derivative DOFs combine little mass with high stiffness, which would force a tiny step. A Gershgorin bound gives $\lambda_\text{max}(M^{-1}K) \le \max_i \sum_j|K_{ij}|/m_i$. Each DOF's mass is therefore raised to at least

$$
m_i \ge 3\Big(\frac{\Delta t}{2\cdot 0.9}\Big)^2\sum_j|K_{ij}|,
$$

using the reference stiffness (which takes about 1 s on the CPU) and an allowance of 3× for fibre stiffening. With $\Delta t = 0.1$ ms, 314 of 580 DOFs are scaled, but **only 0.16% mass is added**.

**Results.** With the same loads as FEM 2, the CPU and GPU agree: EDV 115 mL and ESV 20 mL, against about 30 mL for the tets. The Hermite elements contract more because, unlike linear tets, they do not lock under near-incompressibility.

### 4.9 FEM 5: implicit, incompressible tricubic Hermite (mixed u–p)

**Unknowns.** The 580 Hermite vector DOFs $\mathbf x$, plus a trilinear pressure field $p$ on the 66 element nodes. This is the classic CMISS pairing of tricubic displacement with trilinear pressure.

**Residuals:**

$$
\mathbf R_a = \int_{\Omega_0}\mathbf F\mathbf S\,\nabla_0N_a\,dV - \int_\text{endo} p_\text{cav}\,N_a\,(\mathbf x_{,1}\times\mathbf x_{,2})\,d\xi_1d\xi_2,
\qquad
R_k = -\int_{\Omega_0}\psi_k\,(J-1)\,dV .
$$

The sign of $R_k$ makes the Jacobian symmetric:

$$
\mathbf J = \begin{bmatrix}\mathbf K & -\mathbf B^T\\ -\mathbf B & \mathbf 0\end{bmatrix}.
$$

The follower-load stiffness is also symmetric, because the boundary curve of the endocardial surface (the base ring) is fixed. The system is therefore **symmetric indefinite**, so it is solved with **MINRES**.

**Solution procedure, each frame (8 ms of physiological time):**

1. Update the prescribed loads ($p_\text{cav}$, $T_a$).
2. Take $N$ Newton steps (default 2). Each solves $\mathbf J\Delta = -\mathbf R$ with $m$ iterations of preconditioned MINRES (default 40), following Elman, Silvester & Wathen.
3. After each solve, run a **line search** over step lengths $\alpha \in \{1, \tfrac12, \tfrac14\}$, plus 0. It keeps the step with the smallest residual in the preconditioner's norm, $\lVert\mathbf R\rVert_{M^{-1}}$.

#### Exact Jacobian–vector products without forming the matrix

The Jacobian is never assembled. The stress kernel carries a direction $(\delta\mathbf x, \delta p)$ alongside the state and evaluates the hand-derived directional derivatives exactly:

$$
\begin{aligned}
\delta\mathbf C &= \delta\mathbf F^T\mathbf F + \mathbf F^T\delta\mathbf F, &
\delta J &= \delta\mathbf F_0\cdot(\mathbf F_1\times\mathbf F_2) + \mathbf F_0\cdot(\delta\mathbf F_1\times\mathbf F_2) + \mathbf F_0\cdot(\mathbf F_1\times\delta\mathbf F_2),\\
\delta\mathbf C^{-1} &= -\mathbf C^{-1}\,\delta\mathbf C\,\mathbf C^{-1}, &
\delta I_4 &= 2(\mathbf F\mathbf f_0)\cdot(\delta\mathbf F\mathbf f_0),\\
\delta\gamma &= 2a_f\,e^{b_f(I_4-1)^2}\big(1 + 2b_f(I_4-1)^2\big)\,\delta I_4\,[I_4>1], &
\delta\mathbf S &= -\mu\,\delta\mathbf C^{-1} - (\delta p\,J + p\,\delta J)\mathbf C^{-1} - pJ\,\delta\mathbf C^{-1} + \delta\gamma\,\mathbf f_0\otimes\mathbf f_0,\\
\delta\mathbf P &= \delta\mathbf F\,\mathbf S + \mathbf F\,\delta\mathbf S .
\end{aligned}
$$

The pressure residual's directional derivative is $-\int\psi_k\,\delta J$, and the face load's is $\delta\mathbf n = (\delta\mathbf x_{,1}\times\mathbf x_{,2} + \mathbf x_{,1}\times\delta\mathbf x_{,2})$. One pass of the pipeline therefore returns both $\mathbf R$ and $\mathbf J\mathbf v$ (6 dispatches).

**Check:** at a perturbed state with nonzero pressure, the GPU $\mathbf R$ matches the f64 CPU residual to about 10⁻⁶ relative, and the GPU $\mathbf J\mathbf v$ matches central finite differences to about 2 × 10⁻⁷ relative.

#### Preconditioning: what failed and what worked

| Preconditioner                                             | Result                                                                                                                                          |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Jacobi (diagonal of $K$) + Schur diagonal                  | MINRES relative residual stalls near 0.8 after 60 iterations                                                                                    |
| Nodal block-Jacobi (24 × 24 blocks; 102 × 102 at the apex) | The apex block is indefinite (a near-singular mode); MINRES breaks down. Clamping eigenvalues fixes the breakdown but convergence is still poor |
| **Additive Schwarz over element blocks** + Schur diagonal  | **Relative residual 2 × 10⁻⁴ after 60 iterations.** Newton converges as with a direct solve                                                     |

The additive Schwarz preconditioner, built once on the CPU at the reference state:

$$
M_\text{AS}^{-1} = \sum_e R_e^T\,(R_e\,\mathbf K\,R_e^T)^{-1}R_e,
\qquad
S_{kk} \approx \mathbf b_k^T M_\text{AS}^{-1}\mathbf b_k,
\qquad
\mathcal P^{-1} = \operatorname{diag}\big(M_\text{AS}^{-1},\ S^{-1}\big).
$$

Here $R_e$ restricts to element $e$'s free unknowns. The blocks are the **assembled global** stiffness restricted to each element's DOFs, so they include contributions from neighbouring elements. Each block has up to 192 unknowns and is inverted by Cholesky, with a diagonal shift if needed. Both parts of $\mathcal P$ are symmetric positive definite, as MINRES requires.

On the GPU, applying the preconditioner takes two kernels:

- one thread per block row computes a dense block-row dot product;
- one thread per unknown sums its rows' contributions through a CSR list.

**Finding the stiffness bugs.** The stiffness used for setup comes from **central** finite differences at the Gauss points. Forward differences produced a badly asymmetric stiffness. Two causes were found during debugging:

- The fibre law has a kink at $I_4 = 1$, and the reference state sits exactly on it. Central differences average the two sides.
- An experiment script counted a DOF twice when two local nodes of a collapsed apex element map to the same global DOF.

With both fixed, the reference $K$ is symmetric to 10⁻⁶ relative and positive definite.

**Direct-solve check.** Newton with a dense LU solve, at a single 0.5 kPa load step, converges quadratically: $\lVert\mathbf R\rVert$ goes 800 → 433 → 27 → 0.15 → 9 × 10⁻⁶. The pivots range from 10⁻³ to 3.6 × 10², a spread of about 10⁵, which is why simple preconditioners fail.

#### MINRES entirely on the GPU

- **No readbacks.** The MINRES scalars ($\gamma$, $\delta$, the Givens rotation coefficients $c$ and $s$, $\eta$) live in a small GPU buffer, so there are no CPU readbacks between iterations.
- **Vector storage.** The Krylov vectors are interleaved per unknown ($v_{j-1}, v_j, v_{j+1}, w_{j-1}, w_j, z_{j+1}, x$). All updates and shifts are elementwise, in place, and free of race conditions.
- **Dot products** run as a single 256-thread workgroup: a strided per-thread partial sum, then a tree reduction in workgroup memory.
- **Cost:** one MINRES iteration is 12 dispatches (J·v ×6, δ, Lanczos, preconditioner ×2, rotation, update). The default frame (2 Newton steps × 40 iterations, plus line searches) is **1,060 dispatches**.
- **Adjustable effort.** The solver effort can be changed live from 1 × 40 to 3 × 120 Newton steps × MINRES iterations. The kernels are reused, so only the dispatch list is rebuilt.
- **Real-time mode.** "Real time (auto)" advances physiological time by the measured wall-clock interval between frames (capped at 25 ms). A controller (`realTimeEffort.js`) picks the effort: it starts at 1 × 20, measures the display's refresh interval, steps up while frames keep pace, and backs off one level when they slow by more than 15%, with a cooldown before it tries higher again.
- **Heart rate.** FEM 5's heart rate can be set from 50 to 150 bpm (default 75). Systole scales with √(cycle length), like the Bazett QT correction: 360 ms at 75 bpm, 285 ms at 120 bpm. A `HeartbeatClock` tracks progress through systole and diastole, so changing the rate mid-beat never makes the active tension jump.

#### Convergence behaviour

| Phase                  | Newton residual ($M^{-1}$ norm) | MINRES relative residual | Notes                                          |
| ---------------------- | ------------------------------- | ------------------------ | ---------------------------------------------- |
| Filling (0–300 ms)     | ~10⁻²                           | 0.1–0.4                  | Well converged; about 100× reduction per frame |
| Early contraction      | 1–3                             | 0.02–0.2                 |                                                |
| Peak tension (~450 ms) | ~10                             | 0.7–0.9                  | Not fully converged                            |
| Relaxation and rest    | down to 10⁻¹²                   | —                        |                                                |

**Late systole.** Rebuilding the preconditioner at the contracted state did **not** improve the late-systolic convergence. So the difficulty is in the high-tension system itself, not a stale preconditioner. Volumes still agree with FEM 4 within about 1 mL.

**Line search.** Without it, a single Newton step blew up during rapid relaxation (residual 5 × 10⁸). It recovered in f64 on the CPU, but would be risky in f32. With 2 Newton steps per frame plus the line search, no blow-up occurred over a full beat.

---

## 5. Rendering

### 5.1 Hermite surfaces evaluated on the GPU (FEM 1, 4 and 5)

- **Tessellation.** Each surface patch is tessellated into a $(s+1)^2$ grid: $s = 16$ samples per edge in FEM 1, $s = 10$ in FEM 4 and 5.
- **Patches.** For FEM 4 and 5 the patches are the endocardial (ξ3 = 0), epicardial (ξ3 = 1) and base (ξ2 = 1) faces of the volume elements. FEM 1 uses its two bicubic surfaces directly.
- **Per-frame kernel.** A compute kernel evaluates position, $\mathbf x_{,u}$ and $\mathbf x_{,v}$ at every sample from the tabulated weights.
- **Normals and colour.** The normal is $\mathbf x_{,u}\times\mathbf x_{,v}$, with a fallback at the collapsed apex where it vanishes. The colour is computed in the same kernel.
- **Drawing.** The results feed the material through `positionNode`, `normalNode` and `colorNode`, so there is no CPU copy.

**FEM 1 time interpolation.** FEM 1 interpolates its 32 keyframes per beat with a periodic Catmull–Rom spline, which is a cubic Hermite in time. It colours by the circumferential Green strain relative to keyframe 0, the reference state: $E_{11} = \tfrac12\big(\lvert\mathbf x_{,1}\rvert^2/\lvert\mathbf X_{,1}\rvert^2 - 1\big)$.

**Display options:**

- _Cut-away_: hides a window of patches with a per-vertex visibility attribute that collapses a hidden patch's vertices to one point. The surface keeps a single material, because Zinc disposes a mesh's material as one object.
- _Wireframe_: three.js's built-in wireframe mode on the material.
- _Element edges_: the ξ = 0/1 curves, drawn cmgui-style as line segments that index into the **same** GPU vertex buffer. They need no extra computation and follow the surface exactly. The solid surface is given a small depth offset so the lines stay visible on top.
- _Fibre ribbons_: short ribbons along the current fibre direction on the endocardium and epicardium, coloured by fibre stretch $\lvert\mathbf F\mathbf f_0\rvert$ (blue shortening, red lengthening). For Hermite meshes each sample point stores $\mathbf c = (\partial\boldsymbol\xi/\partial\mathbf X)\,\mathbf f_0$, so the GPU gets $\mathbf F\mathbf f_0 = \sum_j c_j\,\partial\mathbf x/\partial\xi_j$ exactly from the current derivatives. FEM 1's surfaces use a tangent-plane fit $\mathbf f_0 \approx a\mathbf X_{,1} + b\mathbf X_{,2}$. For tets, the boundary triangles are paired into quads and each ribbon uses its tet's $\mathbf F\mathbf f_0$. Endocardial ribbons on the Hermite surfaces are lifted into the wall, so they show through the cut-away.

### 5.2 Tet surfaces (FEM 2 and 3)

The boundary triangles are drawn non-indexed, with flat normals per triangle and colours per node. The colour is displacement magnitude (FEM 2), or membrane potential or active tension (FEM 3).

---

## 6. WebGPU and TSL engineering notes

These are the practical issues that shaped the implementation:

1. **No float atomics.** Force assembly uses a CSR gather from per-element slots. The cavity volume in the tet solvers uses fixed-point `atomicAdd` on `i32`.
2. **Storage-buffer limit.** By default WebGPU allows only 8 storage buffers per shader stage. Some kernels hit exactly 8: the FEM 5 stress kernel and the surface renderer. Data was packed accordingly, for example interleaving the Krylov vectors and combining the gather maps for displacement and pressure.
3. **Integer typing in TSL.** A bare JavaScript number becomes a float, so all index arithmetic uses `int()` explicitly.
4. **vec3 vs vec4.** CPU-written data uses `vec4` storage to avoid padding ambiguity. Buffers that feed vertex attributes use `vec3`.
5. **Dispatch ordering.** All of a frame's dispatches go into one compute pass through `renderer.compute(array)`. WebGPU orders storage writes between consecutive dispatches, so no extra synchronisation is needed.
6. **Reduction bug found during testing.** A JavaScript `stride /= 2` loop generated about a thousand extra reduction steps (0.5, 0.25, …), which silently corrupted the dot products. Changing it to `>>= 1` fixed it. Comparing the GPU dot product against a CPU dot of read-back buffers caught it.
7. **Camera clipping.** Zinc's default clip planes suit metre-scale scenes, so the FEM demos set near and far planes for mm units.

---

## 7. Verification approach

The development machine is a VM with no GPU. The process was:

1. **CPU references in f64** for every solver, written first and used to tune parameters: time step, damping, mass scaling, EP and circulation constants, preconditioners and iteration counts.
2. **Headless WebGPU** in Chromium through SwiftShader, a software Vulkan driver. Page screenshots do not capture the WebGPU canvas, so frames were captured by rendering the Zinc scene into a `RenderTarget` and reading the pixels back. The width must be a multiple of 64 because of 256-byte row alignment, and the rows come back top-down.
3. **GPU vs CPU comparisons** of buffers read back from the GPU after manual stepping. During continuous rendering, readbacks starve under SwiftShader.
4. **Unit tests** (Vitest, 16 tests) for the CPU modules: basis properties, mesh validity, positive Jacobians, the stress-free reference, cavity volumes, positive HRZ masses, and symmetry of the reference stiffness.

| Check                                                                    | Result                                                                 |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Bicubic fit to the analytic LV                                           | 0.013 mm max error                                                     |
| FEM 2 GPU vs CPU                                                         | 29.8 mL at 444 ms (same before and after the shared-material refactor) |
| FEM 3 GPU vs CPU (pressure–volume trajectory)                            | Beat-for-beat agreement: EDV 110 mL, peak 129 mmHg vs 129 mmHg         |
| FEM 4 GPU vs CPU                                                         | 22.0 vs 22.0 mL at 452 ms                                              |
| FEM 5 GPU residual / J·v                                                 | 10⁻⁶ / 2 × 10⁻⁷ relative                                               |
| FEM 5 GPU vs CPU through systole (296–456 ms, from the same start state) | Volumes within 0.1 mL; residuals matching                              |

**Performance.** The only measurement on real hardware is the user's: **FEM 5 runs at about 85 fps**. SwiftShader timings (seconds per frame) say nothing about real GPUs.

---

## 8. Physiological results (FEM 3)

| Quantity              | First beat   | Second beat |
| --------------------- | ------------ | ----------- |
| End-diastolic volume  | 110 mL       | 110 mL      |
| End-systolic volume   | ~26 mL       | ~68 mL      |
| Ejection fraction     | ~76%         | ~39%        |
| Peak LV pressure      | ~129 mmHg    | ~110 mmHg   |
| Aortic pressure range | ~50–127 mmHg |             |

**Why the second beat is weaker.** The cycle length is 800 ms, and the long first action potential leaves the tissue only partly recovered (restitution). Lengthening the cycle or shortening the action potential (larger $\varepsilon_0$) would equalise the beats.

---

## 9. Related work

A literature and code search in October 2026 found no public project that combines in-browser GPU finite elements with nonlinear hyperelasticity, Hermite elements or cardiac electromechanics. The existing work falls into four groups. A search cannot prove that something doesn't exist, and unpublished or non-English work may have been missed.

| Project                                                                                                         | What it does                                                                         | Technology                                                        | True FE mechanics?                                     | Compared with PhyZincJS                                                            |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [Abubu.js](https://github.com/kaboudian/abubujs) (Kaboudian, Cherry & Fenton, 2019)                             | Real-time cardiac electrophysiology in 2D/3D on laptops and phones                   | WebGL2                                                            | No: finite-difference reaction–diffusion, no mechanics | Electrophysiology only; FEM 3 adds FE electrophysiology, mechanics and circulation |
| [TheVirtualHeart.org](https://cinc.org/2026/Program/accepted/586.html) (CinC 2026)                              | Web cardiac electrophysiology, more than 20 cell models, moving to WebGPU            | WebGL → WebGPU                                                    | No                                                     | Electrophysiology only                                                             |
| [Cocoro](https://github.com/lino202/cocoro) (Rosales et al., CinC 2025)                                         | Monodomain electrophysiology on a pig biventricular mesh, validated against openCARP | WebGPU                                                            | No: finite-difference monodomain                       | Closest WebGPU cardiac work; electrophysiology only, much slower than real time    |
| [Tetrament](https://github.com/zalo/Tetrament), [holtsetio/softbodies](https://github.com/holtsetio/softbodies) | Interactive tet soft bodies                                                          | WebGPU, three.js TSL (same stack)                                 | No: per-tet shape matching, no constitutive law        | Same rendering stack, but not FE                                                   |
| Ten Minute Physics soft bodies; WebGPU material point method demos                                              | Teaching and visual demos                                                            | CPU JS / WebGPU                                                   | No: XPBD constraints or particle methods               | Not FE                                                                             |
| [FEAScript](https://github.com/FEAScript/FEAScript-core)                                                        | Heat, Stokes and beam FE in 1D/2D                                                    | JS, WebGPU Jacobi solver                                          | Yes, linear only                                       | No hyperelasticity                                                                 |
| [fea_app](https://github.com/RomanShushakov/fea_app)                                                            | Preconditioned conjugate gradient solver demo                                        | Rust/WASM + WebGPU                                                | Linear algebra only                                    | No mechanics model                                                                 |
| [Huang et al., 2024](https://www.jcad.cn/en/article/doi/10.3724/SP.J.1089.2024-00596)                           | Online linear static FE (heat, structures)                                           | WASM + WebGPU (conjugate gradient, about 100× faster than serial) | Yes, linear                                            | Main academic WebGPU FE paper found; no nonlinear or implicit hyperelasticity      |
| NiftySim; [DJTLED](https://github.com/jinaojakezhang/DJTLED) (Zhang, 2021)                                      | GPU TLED with hyperelastic and viscoelastic models                                   | CUDA, desktop                                                     | Yes, explicit, tets/hexes                              | Same method as FEM 2, but desktop only                                             |
| Talbot et al., 2013                                                                                             | Interactive GPU cardiac electromechanics for training                                | Desktop GPU                                                       | Yes                                                    | Closest conceptual precedent for FEM 3; not in a browser                           |
| Vigueras et al., 2014 (CHeart)                                                                                  | GPU offload of parts of a cardiac electrophysiology and mechanics solve              | CUDA, desktop                                                     | Yes, implicit                                          | Not real time; partial GPU offload                                                 |
| ZincJS, scaffoldvuer, scaffoldmaker (ABI)                                                                       | Display and fit cubic Hermite meshes in the browser                                  | WebGL/WebGPU                                                      | No solver                                              | PhyZincJS adds the solve on the same Hermite representation                        |

In summary:

- **Browser cardiac simulation** is mature, but covers electrophysiology only.
- **Browser GPU FE** that exists is linear, or the soft bodies aren't FE at all.
- **Nonlinear GPU soft-tissue FE and interactive cardiac electromechanics** exist only on the desktop, in CUDA or SOFA.
- **No GPU solver of any kind** turned up for tricubic Hermite mechanics, or for implicit incompressible u–p in the browser.

On this evidence, PhyZincJS appears to be the first public browser GPU solver to combine:

- TLED with electrophysiology, active tension and a windkessel (FEM 3);
- tricubic Hermite elements (FEM 4);
- implicit incompressible Hermite u–p with matrix-free Newton–Krylov (FEM 5).

## 10. Limitations

- **Idealised geometry.** The model is a truncated prolate spheroid, not fitted to imaging. There is no right ventricle, and no scale factors, which only works because the Hermite mesh is uniform.
- **Simplified material.** Neo-Hookean plus an exponential fibre term, not Guccione or Holzapfel–Ogden. Active stress acts along the fibre only. The fibre field is evaluated analytically, not interpolated from nodal values.
- **Tets lock.** The linear tets in FEM 2 and 3 lock under near-incompressibility, which is why ν ≈ 0.47 was used. F-bar or averaged-nodal-pressure tets would fix it.
- **Mass scaling.** The explicit solvers depend on it, which is acceptable for this nearly quasi-static problem but changes high-frequency dynamics.
- **FEM 5 convergence.** At peak tension FEM 5 is only partly converged with the default effort. It also uses prescribed loads; it is not coupled to the circulation model.
- **Electrophysiology simplifications.** EP is solved on the reference configuration (no mechano-electric feedback) on a coarse mesh (~3 mm). The wavefront is therefore resolved only roughly.
- **One element through the wall** in the Hermite meshes.

---

## 11. Possible next steps

1. **Closer to CMISS:**
   - scale factors, so non-uniform or fitted meshes can share derivatives;
   - more elements through the wall;
   - the Guccione material law;
   - a nodal fibre field.
2. **Couple FEM 5 to the circulation model**, giving an incompressible Hermite pressure–volume loop. The cavity volume constraint could also be added as a Lagrange multiplier, which is exact for the isovolumic phases.
3. **Better late-systole convergence for FEM 5:** a coarse-space (two-level) Schwarz correction, or flexible GMRES with a preconditioner refreshed occasionally.
4. **Mechanics in FEM 3:** F-bar or averaged-nodal-pressure tets, so physiological bulk moduli can be used.
5. **Data from the ABI toolchain:** load real geometry and fibre data through Zinc, which PhyZincJS already reads, instead of the analytic LV.

---

## Licence and AI assistance

Copyright (C) 2026 Alan Wu. The code is licensed under GPL-3.0-or-later (see the repository's `LICENSE`).

The FEM code, its tests and this report were developed with the help of an AI coding assistant (Anthropic's Claude, through Claude Code), working under the author's direction. The results reported here come from the verification in Section 7: double-precision CPU reference implementations, GPU-versus-CPU comparisons and unit tests.

## Appendix A: key parameters

| Group                  | Parameter                               | Value                                                                |
| ---------------------- | --------------------------------------- | -------------------------------------------------------------------- |
| Material               | μ, K, a_f, b_f                          | 3 kPa, 50 kPa, 10 kPa, 10                                            |
| Loads (FEM 2, 4, 5)    | cavity pressure; peak T_a; beat         | 1 kPa (ramped over 300 ms); 30 kPa; sin² over 45% of an 800 ms cycle |
| Explicit (FEM 2, 3, 4) | Δt; damping; substeps/frame             | 0.1 ms; 0.05 ms⁻¹; 40                                                |
| FEM 5                  | frame time; Newton; MINRES; line search | 8 ms; 2; 40 (adjustable); α ∈ {1, ½, ¼, 0}                           |
| EP (FEM 3)             | D_f, D_t; k, a, ε₀, μ₁, μ₂              | 4, 2 mm²/ms; 8, 0.15, 0.002, 0.2, 0.3                                |
| Tension (FEM 3)        | k_T; rate                               | 100 kPa; 0.1 (×10 at rest)                                           |
| Circulation (FEM 3)    | p_at; R_mv, R_av; R_p; C; κ             | 1 kPa; 0.002; 0.15 kPa·ms/mm³; 6000 mm³/kPa; 0.01 kPa/mm³            |

## Appendix B: references

- Miller K, Joldes G, Lance D, Wittek A. _Total Lagrangian explicit dynamics finite element algorithm for computing soft tissue deformation._ Commun Numer Methods Eng, 2007.
- Aliev RR, Panfilov AV. _A simple two-variable model of cardiac excitation._ Chaos Solitons Fractals, 1996.
- Nash MP, Panfilov AV. _Electromechanical model of excitable tissue to study reentrant cardiac arrhythmias._ Prog Biophys Mol Biol, 2004.
- Hinton E, Rock T, Zienkiewicz OC. _A note on mass lumping and related processes in the finite element method._ Earthquake Eng Struct Dyn, 1976.
- Elman HC, Silvester DJ, Wathen AJ. _Finite Elements and Fast Iterative Solvers_, Oxford University Press (preconditioned MINRES; block preconditioners for saddle-point systems).
- Nielsen PMF, Le Grice IJ, Smaill BH, Hunter PJ. _Mathematical model of geometry and fibrous structure of the heart._ Am J Physiol, 1991 (cubic Hermite LV meshes).
- Kaboudian A, Cherry EM, Fenton FH. _Real-time interactive simulations of large-scale systems on personal computers and cell phones: toward patient-specific heart modeling and other applications._ Sci Adv, 2019.
- Johnsen SF, Taylor ZA, Clarkson MJ, et al. _NiftySim: a GPU-based nonlinear finite element package for simulation of soft tissue biomechanics._ Int J Comput Assist Radiol Surg, 2015.
- Zhang J. _Direct-Jacobian TLED (DJTLED)._ Int J Numer Methods Eng, 2021 (arXiv 2106.14189).
- Talbot H, Marchesseau S, Duriez C, et al. _Towards an interactive electromechanical model of the heart._ Interface Focus, 2013.
- Vigueras G, Roy I, Cookson A, et al. _Toward GPGPU accelerated human electromechanical cardiac simulations._ Int J Numer Methods Biomed Eng, 2014.
- Huang et al. _Online finite element computation with WebAssembly and WebGPU._ J Comput-Aided Des Comput Graph, 2024 (doi 10.3724/SP.J.1089.2024-00596).
- Rosales et al. _Cocoro: WebGPU cardiac electrophysiology._ Computing in Cardiology, 2025.
