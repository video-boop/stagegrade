# Benchmarks

Run `stagegrade bench` to reproduce these on your own machine.

Setup for the numbers below: December 8, 2026. Linux cloud virtual machine, one CPU
core in use, Python 3.13, OpenColorIO 2.6.0, NumPy 2.5. Camera space S-Log3 /
S-Gamut3.Cine, built-in ACES SDR Rec.709 output transform, `legal` box range.

## Speed

| Operation | Result |
| --- | --- |
| Knob move to a new 33-point LUT (set trim, bake) | 13.0 ms median, 13.9 ms worst of 100 |
| Build a color chain for a new look | about 5 ms |
| Serialise a 33-point LUT as `.cube` text | 21 ms, 948 KB |
| Same LUT as 16-bit binary | 211 KB |
| Compute a 30-step crossfade between two baked LUTs | 2.3 ms |

A new LUT is ready in less than one frame at 60 frames a second. The limit on how live
the system feels is how quickly a box accepts a LUT, which bench test HB-05 measures.

## Accuracy of a baked LUT

Error between a baked LUT (tetrahedral interpolation, as a LUT box applies it) and the
exact color math, in 10-bit code values out of 1,023. 100,000 random samples per row.

| Picture content | LUT size | Mean | 99% of samples within | Largest |
| --- | --- | --- | --- | --- |
| Neutral greys | 17 | 0.92 | 2.17 | 4.6 |
| Neutral greys | 33 | 0.23 | 0.54 | 0.8 |
| Neutral greys | 65 | 0.06 | 0.14 | 0.3 |
| Skin-level saturation | 17 | 3.54 | 9.23 | 22.5 |
| Skin-level saturation | 33 | 1.10 | 4.41 | 8.7 |
| Skin-level saturation | 65 | 0.37 | 1.99 | 4.1 |
| Moderate saturation | 17 | 4.79 | 19.10 | 202.8 |
| Moderate saturation | 33 | 1.51 | 7.38 | 105.8 |
| Moderate saturation | 65 | 0.44 | 2.63 | 80.1 |
| Vivid stage colors | 17 | 7.23 | 56.75 | 241.1 |
| Vivid stage colors | 33 | 2.46 | 25.03 | 155.6 |
| Vivid stage colors | 65 | 0.82 | 10.27 | 106.8 |

How the sample sets are made: a grey level between 15% and 70% of the log signal, plus
independent noise per channel with a standard deviation of 0.02 (skin), 0.05
(moderate) or 0.10 (vivid) of full scale. The largest errors sit at the edge of the
display gamut, where the output transform clips.

What this means in practice:

- A 33-point LUT is faithful on greys and skin.
- Saturated stage lighting and LED walls can sit a few percent away from the exact math.
- A 17-point LUT has about three times the error of a 33-point LUT. Prefer boxes and
  modes that give 33 points.
- The operator preview must show the baked LUT so that it matches the box.

An earlier run with a full-range LUT axis and 300,000 samples gave somewhat larger
numbers (vivid: mean 3.4, 99% within 37), because the lattice then also has to cover
code values outside the legal range.
