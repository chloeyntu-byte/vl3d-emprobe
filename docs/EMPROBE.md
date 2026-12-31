# EMprobe: model, controls, limits

- [Panel](#panel)
- [Which devices](#which-devices)
- [Drive](#drive)
- [Field model](#field-model)
- [Point cloud](#point-cloud)
- [Skin depth](#skin-depth)
- [Keep-out check](#keep-out-check)
- [Layer data](#layer-data)
- [Validation](#validation)
- [Limits](#limits)
- [Viewer API used](#viewer-api-used)

## Panel

Top: the frequency and the windings (tick the ones that carry current; open one to change ports, current and
phase). Middle: the view and its sliders.

| View | Shows | Controls |
|---|---|---|
| **Points** (default) | \|B\| at sampled points; colour and size follow the strength | *Linear / Log*, *Show above* (weaker points are not drawn), *Full scale* (field at the top of the colour scale), *Opacity* |
| **Shells** | three surfaces of equal \|B\| | *Range* below the peak, *Opacity* |
| **Slice** | one plane with 10 dB contour lines | plane, *Position*, *Range*, *Opacity* |
| **Skin** | thick-metal lines with their non-conducting core, and the table | labels on or off |

Sliders show the field value they stand for. Hovering over a point, the slice or a conductor reads |B| there;
a click pins the value as a label. In the *Skin* view hovering over a line reads its numbers. Two figures are
always shown: the peak, and the field in the middle of each winding.

Folded below: *Keep-out check* and *Display and model* (number and size of points, region size, colours, units,
resolution of shells and slice).

The mode starts from the *Analysis* menu or the address: `?mode=emprobe`, optionally with
`&emprobe.view=skin&emprobe.frequencyHz=28e9`. Until then nothing of the plugin is loaded, and switching it off
removes everything it drew.

**Zoom to coil** (at each winding and in the *Skin* view) frames the coil without its leads. Clicking a row of the skin
table goes to one of its lines, close enough to see the core.

When the layout file changes and the viewer reloads it, view, frequency, threshold and the choice of windings stay.
Only windings whose shapes changed are solved again. An open keep-out list is marked *outdated* and waits for *Update*.
While the mode is off a reload costs the plugin nothing.

## Which devices

The list is the viewer's own (`api.passives`): modules recognised by name or marked by you, with their windings,
ports and shields. Names and marks are edited under *Inspector → Passives* and in the right-click menus; *Add
selection* and *Remove* in this panel change the same list. Each winding is listed separately; the eight largest
ones are on at first. Shields are not driven.

Size and middle of a winding are taken from the metal around its opening, so long leads and supply taps do not
shift them.

## Drive

Default: 1 A in at one port and out at the other. The ports are the ones the viewer found for the winding (change them
in the panel if you want another path). The shared excitation document of the viewer can set the current:

* **A simulation** (source `simulation`, for example from Iprobe) sets the amplitude only: `currentPeakA`, else
  `currentRmsA` × √2 (the amplitude of a sine with that rms value). The winding is always driven from port to port,
  so L and Rdc are the same for every drive. The current is taken from the two ends of the device it flows through
  (`role: "through"`), else from terminals at a port; other devices on the same net say nothing about the coil. When
  the two ends lie inside the winding (a coil model without its legs), the panel says how far from the ports.
  The panel reads *Driven by simulated current: … rms, … peak*.
* **A drive somebody wrote** (source `user` or `file`) sets current, phase and ports: `currentA` with `phaseDeg`; the
  terminal with positive current is the input.

Ports are those of the layout. Only when a winding has none, the two strongest simulated ends of that very device are used
instead of a guess; they are found by the device, whatever the simulation calls the layers.

Currents, phases and ports changed in the panel go to the document as source `user`. A simulated document is never
overwritten: then the change stays in this panel until the next document.

The frequency follows the fundamental of the document that drives a winding (*Using f0 … from simulation*) until you
choose one. Yours is never overwritten; *Use f0 …* goes back to the fundamental. Rac/Rdc is shown with its frequency.

## Field model

Magnetostatic. Each winding is rasterised into thin conductive sheets (one 2-D grid per metal layer, vias join
the layers); the DC current distribution between its ports is solved with conjugate gradients and a multigrid
preconditioner; |B| is the Biot–Savart sum over the cell currents, softened by half a cell. Windings are
solved at 1 A and combined as phasors, |B| = |Σ I·e^{jφ}·B|, so a new current or phase needs no new solution.
L is the Neumann sum over the same currents, Rdc the resistance of the solution. It includes the vias: each cut has
the resistance the technology table gives one cut. The panel shows their part, its tooltip which values are assumed.

The field is computed and shown only around the windings: each winding's box grown by k times its size
(*Region*, 0.5–2). Boxes that overlap share one region; distant ones are independent, and nothing is shown
between them. *Peak* is the 99th percentile over the first points of the cloud, i.e. a value close to the
conductor, or the middle of a winding when that is stronger. It is the reference for all dB figures and percentages.

Heights: inside the metal stack the field follows the viewer's vertical exaggeration; above and below it one
unit is one micrometre, so the field keeps its true proportions outside the chip.

## Point cloud

Points follow a fixed low-discrepancy sequence pushed through a density that is highest at the conductor and
falls to one half at 12 % of the winding size (as seen on screen). The first points of the sequence are a
coarser version of the same cloud, so raising the number only adds points. |B| is evaluated
at the points themselves, not interpolated from a grid.

All points are one draw call and are hidden by metal in front of them. Strong points are painted over weak
ones. Threshold, scale, colours and opacity change shader values only. On the logarithmic scale the colours
span *Show above* to *Full scale*; on the linear one they start at zero.

## Skin depth

δ = √(2 / (ω μ₀ σ)). Current is assumed to flow in a shell of depth δ under all four faces of a line of width
w and thickness t; the rest is the core:

| Quantity | Formula |
|---|---|
| 2δ/w | share of the width that carries current (at most 100 %) |
| 2δ/t | the same for the thickness |
| conducting share | 1 − (w − 2δ)(t − 2δ) / (w·t), 100 % when w ≤ 2δ or t ≤ 2δ |
| Rac/Rdc | 1 / conducting share |

2δ/w looks at the width alone. In a wide line thinner than 2δ the skins of the top and bottom face meet, so all of the
section conducts although 2δ/w is small; read the two together.

Lines are the straight runs of the windings: pairs of facing outline edges, joined along the mitre line at a
bend. Pieces that continue each other count as one run. The colour of a line is its 2δ/w, the dark body inside
is the core. The Rac/Rdc of a winding weights its runs by their DC resistance (thick metal only).

**Thick metal only.** Thin layers are neither drawn nor listed. Which metal is thick is set in the *Technology*
window (**Edit technology…**), as is the conductivity; changes show at once. When a layout comes without real
layer heights the viewer uses placeholders: then usually no metal counts as thick, and the panel says so. Load the
layout with its layer profile, or mark the thick metals; with a placeholder thickness only 2δ/w means something.

## Keep-out check

What sits inside the field: every shape in the field region whose |B| reaches a threshold (dB below the peak, µT or
A/m), summed up by module, device or net.

The module list starts with the neighbours of the coil and their parts; ▸ opens a row into its own parts, *Fold* goes
back. A row marked *(itself)* stands for what is drawn in that module directly. Via cells count for the module around
them. Each row has the strongest |B| and the distance to the coil; its tooltip the full path, layers and nets.
Clicking a row flies to it and colours it by |B|, in front of the metal that covers it unless *See through other metal*
is off. The point cloud is away while a row shows through and comes back with *Clear*. CSV and JSON (`vl3d.em-keepout.v2`) export the rows as shown. The
threshold is drawn as a red boundary.

The check runs in its own worker while its section is open, with progress and *Cancel* (see [Waits](#waits)); no list is shown before it is
done. It samples |B| on a grid as fine as the field volume, so a hit within about a tenth of the threshold can go
either way.

## Finding the way

*Fit field* shows all of the points or shells that are drawn, *Fit coil* the coil of the selected module (else the
largest one). *Points* 8 k thins the cloud out where it hides the coil; the white outline of the windings stays on top
(*Display and model* switches it off). When the outer shell reaches the edge of the computed region a note says that it is cut
there.

When a device has shapes on layers without a role, the panel names them: its windings may then be only pieces of the coil,
and a simulated current finds no winding to go through. *Set layer roles…* leads to the place to change that.

## Waits

Whatever takes longer has a row in the viewer's task area, lower right, and the same bar in the panel: *Magnetic field*
(finding the devices, solving the windings, computing the field, drawing, shells), *Keep-out check* (reading the layout,
checking shapes) and *Field surfaces* when only a range moved. The share is counted from work that is done: solver
residual, point-source pairs, shapes. The time left comes from the measured speed and from what each stage cost before
on this computer; it is left out until every stage ahead has been timed once, and while the devices are looked for: how much of
that can be reused is not known beforehand.

*Cancel* keeps the last complete picture and offers *Compute again*. A failure stays in the task area until it is
dismissed. After a reload only a winding that changed is measured and solved again.

## Layer data

Layers are used by role (metal, via), never by name. Thickness, height, conductivity and the thick/thin class are
those of the viewer's technology table (`api.tech`), so an edit in the *Technology* window changes the skin table, Rdc,
L and the field at once. The viewer draws the new heights as well (with measured heights in the file, after *Draw at these
heights*); the pictures always sit on what is drawn. Textbook values are
named under the skin table.

## Validation

`tests/core.test.mjs`, `tests/skin-cloud.test.mjs` and `tests/keepout.test.mjs`:

| Check | Deviation |
|---|---|
| Skin depth of copper at 1 GHz against 2.0897 µm | 0.01 % |
| Straight strip: Rdc; \|B\| at 10 / 20 / 50 µm against μ₀I/2πr | 0.02 %; 1.3 / 0.5 / 0.03 % |
| Ring: field at the centre against μ₀I/2R | −1.4 % |
| Ring: L against the closed formula (thin / thick strip) | −2.9 % / +7.8 % |
| Octagon example: L against an independent filament model | +2.1 % |
| Point cloud: \|B\| 8–20 µm from a straight wire | below 4 % |
| Octagon example: metal area covered by the straight runs | within 3 % |

## Limits

* No eddy currents in the substrate, in shields or in neighbouring metal: over a lossy substrate or a shield
  the real field is weaker.
* The field uses the DC current distribution. *Crowd the current towards trace edges* adds a first-order hint.
* The skin picture is a shell approximation without proximity effect between turns: a tightly wound coil has a
  higher Rac than the table says.
* The width of a run is the width of the drawn shape. A wide line cut into parallel strips is read as several
  narrow ones.
* Leads outside the ports are not part of the model.

## Viewer API used

`api.modes` (with `capture()`), `api.passives`, `api.tech`, `api.excitation`, `api.ui.kit`, `api.ui.tasks`, `api.layout`, `api.stack`,
`api.selection`, `api.camera`, `api.storage`, `api.overlay.points / shapeOpacity / focus / group / label / legend /
shapeScalars / clearShapes`.

Moving a slider changes overlay objects only, so the viewer keeps the layout as a finished picture.

For scripts, `VL3D.extensions.get('emprobe')` returns `{ state(), idle(), setSetting(name, value), setKeepOut(patch),
keepOut(), keepOutRows(), exportKeepOut('csv' | 'json') }`.
