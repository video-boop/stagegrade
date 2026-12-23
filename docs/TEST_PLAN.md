# Test plan

Two kinds of tests keep stagegrade honest:

- **Part A, automated tests.** Run on every push, with no hardware.
- **Part B, hardware bench tests.** Numbered procedures anyone with a LUT box can run
  and report. These answer the open questions in the specification.

## Part A: automated tests

```bash
pip install -e ".[dev]"
pytest
```

247 tests, about 10 seconds. The tests that compare the browser preview with the Python
code need `node` and are skipped without it.

| File | Covers | Examples of what must hold |
| --- | --- | --- |
| `tests/test_cube.py` | LUT arrays and `.cube` files | Red-fastest order, file round trip, tetrahedral lookup is exact for linear grades, unsafe values are clamped |
| `tests/test_color.py` | Color core | Every camera format keeps greys neutral and rising. S-Log3 reference levels land correctly. Legal and full range give the same picture on the wire. Exposure is one stop per unit. Contrast pivots on 18% grey. A baked 33-point LUT tracks the exact math. A knob move bakes in under 0.1 s |
| `tests/test_looks.py` | Show files | Trim clamping, eleven kinds of show file mistake are rejected with a clear message, save and load round trip |
| `tests/test_drivers.py` | Drivers | Simulated two-slot box, folder driver output, Teranex probe against open, silent and closed ports |
| `tests/test_engine.py` | Engine | Idle-slot-then-flip, rate limiting of fast knob moves, standby and go without an upload, fades hit the midpoint and land exactly, failed uploads are retried and do not disturb other cameras, thread safety |
| `tests/test_osc.py` | OSC | Every address, nine kinds of bad message rejected with no side effects, real UDP loopback |
| `tests/test_cli.py` | Command line | bake, check, render, probe, bench |
| `tests/test_pipeline.py` | SDR, HLG, PQ and dual pipelines | A show without a pipeline loads and saves unchanged. PQ and HLG match published values. Reference white and 18% grey land where SDR expects them. The SDR trim never moves the HDR bake. Lift / gamma / gain equals its CDL. A chain built without the new arguments bakes the identical LUT to one given their defaults. The preview derives the same SDR picture |
| `tests/test_companion.py` | Control API and Companion export | Every action and its bad inputs, feedback only on change, HTTP routes and errors over a real socket, OSC routing with the old addresses unchanged, every exported Companion key replayed against the engine, the preview exports the same file |

The browser preview has two checks of its own, run with `node` and no browser:

```bash
node scripts/check_preview_bake.mjs       # preview SDR bake against OpenColorIO reference samples
node scripts/check_preview_pipeline.mjs   # HDR bake against the exact render, scales, false colour, Companion
```

Rules for new code:

1. New behaviour comes with a test that fails without it.
2. Tests never need hardware. Use `SimDevice` or a local fake server.
3. Engine tests use the injected fake clock, not `sleep`.
4. Numbers that matter to color (calibration constants, reference levels) are asserted.

## Part B: hardware bench tests

Report results with the "Hardware report" issue template. Always include the box
model, firmware or utility version, video format, and your computer's OS.

### HB-01 Text control port probe

**Purpose:** find out whether a Blackmagic box answers on TCP port 9800, the text
protocol port documented for the full-size Teranex processors.
**Gear:** the box on your network, a computer.
**Steps:**
1. Give the box an IP address with the vendor utility.
2. Run `stagegrade probe <ip>`.
3. If it reports open, also try `telnet <ip> 9800` and note anything about LUTs.

**Record:** the full output.
**Result:** open with text, open and silent, or closed.

### HB-02 Ethernet protocol capture

**Purpose:** learn how the vendor utility loads a LUT and switches slots.
**Gear:** the box, a computer with the vendor utility and [Wireshark](https://www.wireshark.org).
**Steps:**
1. Connect the computer and the box to the same switch. Close other network software.
2. Start a Wireshark capture with the filter `ip.addr == <box ip>`.
3. Make three separate captures, saving each as its own `.pcapng` file:
   - a. Load a LUT into slot 1. Use `SLog3_base_legal.cube` from a `stagegrade bake` so
     the content is known.
   - b. Switch from LUT 1 to LUT 2 and back.
   - c. Turn the LUT on and off for the SDI loop output.
4. For capture a, note the wall-clock time from clicking load to the picture changing.

**Record:** the three capture files, the LUT file you loaded, and the timing.
**Result:** attach to a hardware report. Check the captures for private data first.

### HB-03 USB protocol capture

**Purpose:** the same as HB-02 for USB-only converters.
**Gear:** the converter, a Windows computer with the vendor utility, Wireshark with USBPcap.
**Steps:** as HB-02, capturing on the USBPcap interface the converter is attached to.
macOS can capture USB but needs extra system configuration, so Windows is simpler.

### HB-04 Legal or full range

**Purpose:** find the `box_range` setting for a box.
**Gear:** the box, a camera in a known log mode, a waveform monitor on the box's SDI
output (a switcher or monitor waveform is fine).
**Steps:**
1. Bake two LUTs for your camera:
   `stagegrade bake --camera "<your camera>" --range legal --out base_legal.cube`
   and the same with `--range full --out base_full.cube`.
2. Cap the lens. Load `base_legal.cube` and read the black level.
3. Load `base_full.cube` and read the black level.
4. Uncap, point at a bright source that clips, and read the peak level for each LUT.

**How to read it** (values for S-Log3 with the built-in transform):

| What you see | Meaning |
| --- | --- |
| Legal LUT: black at 0%. Full LUT: black near 6%, peaks near 91% | The box is `legal` |
| Full LUT: black at 0%. Legal LUT: black below 0%, peaks above 100% | The box is `full` |

**Result:** `legal` or `full`, with the readings.

### HB-05 Upload time and picture disturbance

**Purpose:** set `max_update_hz` and `streaming` for a driver.
**Gear:** the box with moving video through it, a recorder on its output.
**Steps:**
1. Record the output at the highest frame rate you can.
2. Upload a visibly different LUT to the active slot ten times. Then upload to the
   idle slot ten times.
3. Step through the recording frame by frame around each upload.

**Record:** time per upload, and for each case the number of frames that show a
freeze, black, tearing, a partly applied LUT or lost sync.
**Pass for `streaming = True`:** no disturbed frames when writing the active slot.

### HB-06 Slot switch

**Purpose:** confirm that standby and go is clean.
**Steps:** load two opposite LUTs (for example warm and monochrome) into the two slots.
Record the output while switching 20 times. Step through the recording.
**Pass:** every switch happens on a frame boundary with no disturbed frames.

### HB-07 Delay through the box

**Purpose:** know what the box adds to the camera path.
**Steps:** split a source carrying burned-in timecode or a frame counter. Send one leg
straight to a multiviewer and one through the box. Photograph or record the multiviewer.
**Record:** the difference in frames, per video format.

### HB-08 Interpolation check

**Purpose:** find out whether the box interpolates tetrahedrally or trilinearly, and
confirm that it applies the LUT we sent.
**Gear:** a signal generator or playback device that can show a known ramp image, and
an uncompressed capture of the box output.
**Steps:** load a strong test LUT, capture the ramp through the box, and compare the
captured values with `stagegrade.cube.apply_lut` on the same ramp.
**Record:** the largest and mean difference in 10-bit codes.

### HB-09 Soak and flash wear

**Purpose:** find out whether a box survives continuous live updates.
**Steps:**
1. Ask the vendor, or find in the manual, whether an uploaded LUT is written to flash
   memory on every upload.
2. If the box supports a volatile (RAM only) upload, note how.
3. Run 10,000 uploads at the box's safe rate and confirm the box still behaves.

**Why it matters:** flash memory wears out. A box that writes flash on every upload
should be used for scene changes, not for continuous trimming or fades.

### HB-10 Power cycle

**Steps:** with LUT 2 active and the LUT enabled on the SDI output, remove and restore
power.
**Record:** which LUT is active after boot, whether it is still enabled on SDI, and how
long until video passes.

### HB-11 Control loss

**Steps:** with a look on air, unplug the control network or USB cable, then quit
stagegrade.
**Pass:** the picture is unchanged in both cases, and control resumes when reconnected.

## Part C: show readiness

Run before the first service with a new installation.

- [ ] Every box passes HB-04, HB-06, HB-10 and HB-11
- [ ] Every scene in the show file recalls on every camera
- [ ] Standby and go has been tried on every transition in the service order
- [ ] A box has been unplugged mid-rehearsal and the rest of the system carried on
- [ ] The switcher can take an ungraded feed for every camera
- [ ] The show file and all LUT files are backed up
