# stagegrade specification

Version 0.1, December 2026. This document describes what stagegrade is, how it is
built, and what it must do. Sections marked **Built** exist in the code and are covered
by tests. Sections marked **Planned** are the design for work not yet done.

## 1. Purpose and scope

stagegrade gives a live production team control of camera looks through hardware 3D LUT
boxes, at low cost and with open software.

### Goals

1. Shade any camera brand by acting on its SDI signal, not on camera settings.
2. Use LUT boxes a church can afford, starting with converters many already own.
3. Store looks per camera, group them into scenes, and recall scenes as cues.
4. Let service automation trigger cues: Bitfocus Companion, ProPresenter, switcher
   macros, timecode, OSC and MIDI.
5. Give an operator live trim control that feels immediate.
6. Keep the computer out of the on-air video path.
7. Be testable without hardware, and easy for volunteers to verify on their own gear.

### Non-goals

- Replacing camera exposure control. Iris, gain, shutter and white balance stay on the
  camera, its RCP or CCU.
- Secondary color correction (keys, windows, tracking). A 3D LUT cannot do these.
- Passing program video through the computer.
- HDR delivery in the first versions. The data model leaves room for it.

## 2. Users and use cases

| User | Wants to | Uses |
| --- | --- | --- |
| Volunteer operator | Fire the right look for each part of the service | Stream Deck buttons through Companion |
| Shader or colorist | Match cameras and ride the look during a service | Trim controls on a panel or encoders |
| Technical director | Have looks follow the service automatically | Triggers from ProPresenter, switcher, timecode |
| Integrator | Install it and hand it over | Show file, bench tests, documentation |
| Contributor | Add support for a LUT box | Driver interface, simulated device, tests |

## 3. System overview

```mermaid
flowchart TB
    subgraph control[Control network]
        PANELS[Panels<br/>Stream Deck, MIDI, encoders]
        AUTO[Automation<br/>Companion, ProPresenter, switcher]
        PANELS --> OSC
        AUTO --> OSC
        OSC[OSC server]
        OSC --> ENGINE
        ENGINE[Look engine]
        ENGINE <--> COLOR[Color core<br/>OpenColorIO]
        ENGINE <--> SHOW[(Show file<br/>YAML)]
        ENGINE --> DRIVERS[Device drivers]
    end
    subgraph video[SDI video path]
        CAM[Camera, log output] --> BOX[LUT box] --> SWITCHER[Switcher] --> OUT[IMAG, stream, record]
    end
    DRIVERS -- LUT upload and slot switch --> BOX
    CAM -. tap .-> PREVIEW[Operator preview<br/>planned]
    ENGINE -. same baked LUT .-> PREVIEW
```

There are two separate paths:

- **The on-air path** is camera, LUT box, switcher. It is all hardware, so its delay is
  whatever the box adds and it keeps running if the computer stops.
- **The control path** is everything stagegrade does. It only ever sends a LUT or a
  slot-switch command to a box.

The operator preview (section 9) is a third, monitoring-only path.

## 4. Color pipeline

**Built.** Module `stagegrade.color`.

### 4.1 The chain

One chain exists per camera:

```
LUT box axis -> camera log decode -> ACEScct -> look CDL -> live trim -> output -> LUT box axis
```

| Stage | What it does | Notes |
| --- | --- | --- |
| Box axis in | Converts the LUT's 0..1 input axis to real SDI code values | See 4.5 |
| Camera decode | Camera log and gamut to ACEScct | From the ACES studio config built into OpenColorIO |
| Look CDL | Slope, offset, power, saturation | The saved part of a look |
| Live trim | Exposure, contrast, saturation, temp, tint | Dynamic: changes without rebuilding the chain |
| Output | ACEScct to Rec.709 display, or a user `.cube` | See 4.3 |
| Box axis out | Places the picture in legal range if the box does not | See 4.5 |

Grading happens in ACEScct because it is a log space in which equal steps are close to
equal stops, so one set of controls behaves the same for every camera.

### 4.2 Trim controls

| Control | Unit | Range | Neutral | Definition |
| --- | --- | --- | --- | --- |
| exposure | stops | -3 to 3 | 0 | Adds stops x 1/17.52 to every channel in ACEScct |
| contrast | multiplier | 0.5 to 1.5 | 1 | Scales around 18% grey (0.4136 in ACEScct) |
| saturation | multiplier | 0 to 2 | 1 | Scales distance from Rec.709 luma |
| temp | stops | -1 to 1 | 0 | Positive raises red and lowers blue by that many stops |
| tint | stops | -1 to 1 | 0 | Positive lowers green by that many stops |

Values outside a range are clamped. The calibration of exposure and the contrast pivot
are pinned by tests, so an OpenColorIO update cannot change them silently.

### 4.3 Looks

A look is a name plus either or both of:

- **A CDL.** The chain ends in the standard display transform: the ACES SDR Rec.709
  output transform from the built-in config.
- **A LUT file.** A `.cube` that maps the camera's log signal to the display, such as
  one exported from DaVinci Resolve. The chain converts back from ACEScct to camera log
  and then applies the file. CDL and trim therefore act underneath the file LUT, the
  same way a node before a LUT works in a grading application.

The built-in ACES transform has a film-style tone curve. With S-Log3 it places 18% grey
near 38% and 90% white near 70% on a waveform. Teams that want a brighter broadcast
look should use a LUT file as the base of their looks.

### 4.4 Baking

`ColorChain.bake(size)` evaluates the chain at every point of a size x size x size
lattice and returns a float32 array of shape (size^3, 3), red changing fastest, clamped
to 0..1 with any non-finite value replaced. Default size is 33.

Measured accuracy of a baked LUT against the exact math is in
[BENCHMARKS.md](BENCHMARKS.md). The short version: greys are exact to within one 10-bit
code, skin tones are within a few codes, and strongly saturated stage colors can differ
by a few percent. This is a property of every 33-point LUT box, not of stagegrade. Two
design rules follow:

1. The operator preview must show the baked LUT, not the exact math.
2. Looks should roll off smoothly. A hard clip inside a look multiplies LUT error.

### 4.5 Range handling

Camera log curves are defined on real SDI code values (for S-Log3: black 95, 18% grey
420, 90% white 598 in 10-bit). A LUT box maps code values to the LUT's 0..1 axis in one
of two ways, and the chain must undo whichever the box does:

| `box_range` | The box does | The chain adds |
| --- | --- | --- |
| `legal` | Stretches 64..940 to 0..1 going in, and back going out | Axis to code value before decoding |
| `full` | Passes 0..1023 as 0..1 | A scale into legal range after the output transform |

Both settings put the same picture on the wire when matched to the right box. A test
enforces that. Which setting a given box needs is found with bench test HB-04.

### 4.6 Supported cameras

Any color space the built-in config marks as a log encoding, currently: Apple Log,
Apple Log 2, ARRI LogC3 (EI800), ARRI LogC4, BMDFilm WideGamut Gen5, Canon Log 2 and
Log 3 (Cinema Gamut), DaVinci Intermediate, DJI D-Log, Panasonic V-Log, RED Log3G10,
Sony S-Log3 (S-Gamut3, S-Gamut3.Cine, and the Venice variants). `stagegrade cameras`
prints the list for the installed OpenColorIO version.

## 5. Data model

**Built.** Module `stagegrade.looks`. A show is one YAML file.

```yaml
version: 1
lut_size: 33

cameras:
  - id: cam1                      # used in OSC addresses
    name: Wide
    color_space: "S-Log3 S-Gamut3.Cine"
    box_range: legal              # legal or full, see 4.5
    device: {driver: folder, path: out/cam1}

looks:
  neutral: {}
  warm:
    cdl: {slope: [1.06, 1.0, 0.93], sat: 1.08}
  film:
    lut_file: luts/film.cube      # relative to the show file

scenes:
  walk-in:
    "*": {look: neutral}          # "*" means every camera not named below
  praise-warm:
    "*": {look: warm}
    cam3: {look: warm, trim: {exposure: 0.2}}
```

Rules, all enforced when a show loads:

- Camera ids are unique. `*` and `all` are reserved.
- Every scene entry names a look that exists and a camera that exists.
- A look's LUT file must exist.
- A scene may leave cameras out. Recalling it leaves those cameras unchanged.
- Unknown keys are errors, so a typo cannot be silently ignored.

## 6. Device drivers

**Built:** interface, simulated box, folder driver, Teranex probe.
**Planned:** real boxes.

Module `stagegrade.drivers`. The engine talks to every box through one interface:

| Member | Type | Meaning |
| --- | --- | --- |
| `slots` | int | LUT slots in the box. Two or more enables preload and flip |
| `lut_size` | int | Lattice size the box wants. The engine bakes to it |
| `max_update_hz` | float | Fastest safe upload rate. The engine never exceeds it |
| `streaming` | bool | True if uploads are clean enough for crossfades |
| `connect()`, `close()` | | Open and release the connection |
| `upload(slot, lut)` | | Store a LUT in a slot. Required |
| `activate(slot)` | | Put a slot on air |
| `set_bypass(on)` | | Optional |

Driver rules:

1. `upload` must not change the picture unless `slot` is the active slot.
2. A driver raises `DeviceError` when the box is unreachable or refuses a command. It
   must not swallow failures.
3. A driver never retries on its own. The engine owns retry timing.
4. A driver declares conservative capabilities until bench tests HB-05 and HB-06 give
   measured values for that box.

How the engine puts a LUT on air (`Engine._cut`):

- Box with two or more slots: upload to the idle slot, then `activate` it. The active
  slot is never written while it is on air.
- Box with one slot: upload in place.

Included drivers:

| Driver | Purpose |
| --- | --- |
| `sim` | In-memory box with configurable slots, rate and failures. Used by the tests |
| `folder` | Writes `.cube` files and an `ACTIVE.txt` marker. Works with any box by hand |
| `teranex-mini` | Probe of the text control port only. Upload raises `DeviceNotSupported` |

Adding a box is one class. See [HARDWARE.md](HARDWARE.md).

## 7. Control interface

**Built:** OSC over UDP. **Planned:** HTTP and WebSocket API with state feedback, MIDI.

Module `stagegrade.osc`. All logic sits in `dispatch(engine, address, args)`, which has
no network code, so other transports can reuse it.

| Address | Arguments | Effect |
| --- | --- | --- |
| `/stagegrade/scene/recall` | name, [fade seconds] | Recall now, with an optional crossfade |
| `/stagegrade/scene/preload` | name | Standby |
| `/stagegrade/go` | | Take the preloaded scene |
| `/stagegrade/scene/store` | name | Save current looks and trims as a scene |
| `/stagegrade/cam/<id>/look` | look | Change the look, keep the trim |
| `/stagegrade/cam/<id>/trim/<param>` | value | Absolute trim value |
| `/stagegrade/cam/<id>/nudge/<param>` | delta | Relative trim change |
| `/stagegrade/cam/<id>/trim/reset` | | Neutral trim |
| `/stagegrade/cam/<id>/bypass` | 0 or 1 | Box bypass, if the driver supports it |

`<id>` is a camera id or `all`. A malformed or unknown message is logged and ignored. It
never changes state and never stops the server.

OSC has no authentication. Run stagegrade on a private control network or VLAN.

## 8. Cue model

**Built.** Module `stagegrade.engine`.

| Action | Behaviour |
| --- | --- |
| Recall | Bake the target for each camera in the scene and cut to it |
| Recall with fade | On boxes with `streaming`, send blended LUTs from the current picture to the target over the fade time. Other boxes cut |
| Preload | Bake the scene. On multi-slot boxes, upload it to the idle slot. The picture does not change |
| Go | On multi-slot boxes, switch slots. No upload happens at go time. Single-slot boxes upload now |
| Trim | Mark the camera changed. The next due tick bakes and sends the latest value |

Pacing rules:

- `tick()` is the only place that sends paced updates. It runs about 50 times a second.
- A camera is sent at most `max_update_hz` times a second. Knob moves in between are
  coalesced, and the final value is always sent.
- A trim made during a fade is applied when the fade ends.
- A trim made between preload and go overwrites the parked slot (that is how a
  two-slot box is updated). The engine notices and re-uploads the cue at go time.

## 9. Operator preview

**Planned.**

The operator needs to see a change the moment a control moves, without waiting for the
box. Design:

1. Tap each camera (or a router output) into a capture card. Blackmagic DeckLink is the
   first target, through its SDK.
2. Apply the camera's current baked LUT to the captured frames on the GPU with
   tetrahedral interpolation.
3. Show cameras side by side with scopes.

The preview deliberately uses the baked LUT so that it matches the box. A few frames of
delay are acceptable because this feed never goes to air. `stagegrade.cube.apply_lut`
is the CPU reference for the GPU implementation.

## 10. Performance requirements

| Requirement | Target | Measured (see BENCHMARKS.md) |
| --- | --- | --- |
| Knob move to a new 33-point LUT | under 20 ms | 13 ms median |
| Scene recall across 8 cameras, chain build and bake | under 250 ms | about 170 ms, one after another |
| Go on multi-slot boxes | one command per box, no upload | Built, tested on simulated box |
| Engine tick rate | 50 Hz or better | Built |
| Upload time per box | to be measured per box | Bench test HB-05 |
| Added on-air video delay | none from stagegrade | By design |

## 11. Failure behaviour

| Event | Required behaviour | State |
| --- | --- | --- |
| A box does not answer | Mark it offline, keep the last look on air, retry every 2 seconds, keep serving other cameras | Built, tested |
| An upload fails halfway | The active slot was not touched, so the picture is unchanged | Built for multi-slot boxes |
| A LUT has NaN, infinity or out-of-range values | Never sent. `sanitize` clamps before any driver sees it | Built, tested |
| stagegrade or its computer stops | Every box keeps applying its last LUT | By design. Verify per box in HB-11 |
| Control network unplugged | Same as above | Verify per box in HB-11 |
| A box loses power | Depends on the box. Document per box | Bench test HB-10 |
| Bad OSC message | Logged and ignored | Built, tested |
| Driver not implemented | Engine refuses to start with a clear message | Built, tested |

An installation should also give the switcher a way to take an ungraded camera feed
(router or distribution amplifier around the box) in case a box itself fails.

## 12. Testing

See [TEST_PLAN.md](TEST_PLAN.md). In short: an automated suite runs with no hardware on
every push, and a set of numbered bench tests lets anyone with a box verify and report
its behaviour.

## 13. Open questions

1. How does Teranex Setup load a LUT and switch LUT 1 and LUT 2 over Ethernet? (HB-01, HB-02)
2. Can the Micro Converter SDI to HDMI 12G take LUTs over USB fast and cleanly enough? (HB-03, HB-05)
3. Does the REST API of the 2110 IP SDI to HDMI 12G cover LUT upload and LUT on the SDI output?
4. Which boxes write the LUT to flash on every upload? Flash wear would limit live
   trimming and fades on those boxes. (HB-09)
5. Legal or full range, per box. (HB-04)
6. Tetrahedral or trilinear interpolation, per box. (HB-08)
7. Should the preview support NDI or SRT inputs for sites without a capture card?
8. Is a 1D shaper before the 3D LUT available on any target box? It would cut the error
   on saturated colors.

## 14. Glossary

| Term | Meaning |
| --- | --- |
| 3D LUT | A lattice of colors. A box looks up each pixel in it and interpolates |
| CDL | ASC Color Decision List: slope, offset, power and saturation |
| Look | A saved grade for a camera |
| Trim | A live adjustment on top of a look |
| Scene | A look and trim for every camera. What a cue recalls |
| Bake | Evaluating the color chain into a LUT |
| Slot | One LUT memory in a box |
| Legal range | 10-bit video codes 64 to 940 |
| ACEScct | The log working space used for grading |
