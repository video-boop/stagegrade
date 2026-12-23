# stagegrade

An open live look engine for hardware 3D LUT boxes. It lets a church or live production
team build looks, group them into scenes, and fire them as cues, using inexpensive LUT
boxes in the SDI path of each camera.

[![tests](https://github.com/video-boop/stagegrade/actions/workflows/ci.yml/badge.svg)](https://github.com/video-boop/stagegrade/actions/workflows/ci.yml)

**Status: early, and looking for testers.** The color core, look and scene engine, OSC
control and test suite work today. There is no graphical interface yet: control is by
command line and OSC. No hardware box is driven over the network yet, because the
protocol of the cheapest boxes is not documented. If you own a Blackmagic
Teranex Mini SDI to HDMI 12G, a Micro Converter SDI to HDMI 12G, or a 2110 IP SDI to
HDMI 12G, you can move this project forward in ten minutes. See [Help wanted](#help-wanted).

## Why

Live color pipelines that shade cameras through a 3D LUT are common on tours and in
large churches. The usual build is a dedicated color box per camera plus commercial
live grading software. That works well and costs a lot.

Converters that many churches already own can hold a 33-point 3D LUT and apply it to
their SDI output. What is missing is open software that:

- turns a look plus live adjustments into a LUT fast enough to feel live,
- stores looks per camera and groups them into scenes,
- recalls scenes from the tools that already run a service (Bitfocus Companion,
  ProPresenter, a switcher macro, timecode),
- and sends the result to whatever LUT box is in the rack.

stagegrade is that software. It works on the video signal, so any camera brand works.

## How it works

```mermaid
flowchart LR
    subgraph Control
        P[Panels and cues<br/>Companion, Stream Deck, OSC]
    end
    subgraph stagegrade
        E[Look engine<br/>looks, scenes, fades]
        C[Color core<br/>OpenColorIO]
        D[Device drivers]
    end
    subgraph Video path
        CAM[Camera<br/>log over SDI] --> BOX[LUT box<br/>33-point 3D LUT] --> SW[Switcher]
    end
    P -- OSC --> E
    E <--> C
    E --> D
    D -- LUT upload, slot flip --> BOX
    E -. same LUT .-> PV[Operator preview<br/>planned]
```

1. Each camera sends a log signal through a LUT box on its way to the switcher.
2. The color core builds one chain per camera: camera log, look, live trim, Rec.709.
3. Every change is baked into a 33-point LUT. This takes about 13 ms.
4. A driver sends the LUT to the box. On a two-slot box the engine loads the idle
   slot and then flips, so a scene change is one clean switch.
5. The picture never passes through the computer. If the computer stops, each box
   keeps applying its last LUT.

## What works today

| Piece | State |
| --- | --- |
| Color core: 15 camera log formats to Rec.709, CDL looks, live trim | Working, tested |
| Lift / gamma / gain wheels on a look, contrast pivot on the trim | Working, tested |
| Pipelines: Rec.709 SDR, Rec.2020 HLG, Rec.2020 PQ, dual SDR + HDR with an SDR trim pass | Working, tested. Not yet checked on an HDR reference monitor |
| Grading under your own camera-log-to-Rec.709 `.cube` from Resolve | Working, tested |
| Looks, scenes and a YAML show file | Working, tested |
| Engine: cut, standby and go, crossfades, rate limiting, retry on failure | Working, tested against a simulated box |
| OSC control for Companion and other senders | Working, tested |
| Control API: operator actions and feedback over OSC and HTTP | Working, tested |
| Bitfocus Companion page export (`stagegrade companion-config`) | Generated and tested against the engine. Not yet imported into a running Companion |
| `folder` driver: writes `.cube` files to load with the vendor utility | Working |
| Teranex Mini driver | Probe only. Needs a protocol capture |
| Micro Converter (USB), 2110 IP converter, AJA ColorBox, FSI BoxIO drivers | Not started |
| Operator preview through a capture card | Designed, not built |
| Virtual web preview with Bethel Church camera stills | Working, in `preview/` |
| Colorist workspace in the preview: layouts, scopes, wheels, dual SDR + HDR | Working, in `preview/`. Simulated: it drives no hardware |
| MIDI, gamepad and Tangent / OSC bridge input in the preview | Built against the browser APIs. Not yet tried with real panels |
| Web UI connected to the engine | Not started |

## Quick start

Needs Python 3.10 or newer. No hardware required.

```bash
pip install git+https://github.com/video-boop/stagegrade.git

stagegrade cameras                                    # supported log formats
stagegrade bake --camera "S-Log3 S-Gamut3.Cine" --temp 0.2 --out warm.cube
stagegrade bench                                      # speed and accuracy on your machine

git clone https://github.com/video-boop/stagegrade.git && cd stagegrade
stagegrade check examples/show.yaml
stagegrade render examples/show.yaml praise-warm --out out    # one .cube per camera
stagegrade run examples/show.yaml                             # engine + OSC on udp 9000

# HDR: bake for a Rec.2020 PQ box, or the HDR master plus its tone-mapped Rec.709 LUT
stagegrade bake --camera "S-Log3 S-Gamut3.Cine" --pipeline rec2020_pq --out pq.cube
stagegrade bake --camera "S-Log3 S-Gamut3.Cine" --pipeline dual_sdr_hdr --out hdr.cube   # + hdr_sdr.cube

# Control surfaces
stagegrade control                                            # the action and feedback map
stagegrade companion-config examples/show.yaml --out stagegrade.companionconfig
stagegrade run examples/show.yaml --http-port 9001 --feedback 127.0.0.1:12321

# Browser preview with Bethel Church camera stills, no hardware:
python scripts/build_preview_assets.py
python -m http.server 8765 --directory preview
```

With `stagegrade run` going, send OSC from Companion or any OSC tool:

| Address | Arguments | Does |
| --- | --- | --- |
| `/stagegrade/scene/recall` | name, optional fade seconds | Put a scene on air |
| `/stagegrade/scene/preload` | name | Standby: bake and park the scene |
| `/stagegrade/go` | none | Take the preloaded scene |
| `/stagegrade/scene/store` | name | Save the current state as a scene |
| `/stagegrade/cam/<id>/look` | look name | Change one camera's look |
| `/stagegrade/cam/<id>/trim/<param>` | value | Set exposure, contrast, saturation, temp or tint |
| `/stagegrade/cam/<id>/nudge/<param>` | delta | Relative change, for encoders |
| `/stagegrade/cam/<id>/trim/reset` | none | Clear the trim |

Use `all` as the camera id to move every camera together.

Button panels work one level higher: select a slot, take it, nudge a wheel on whatever
is selected. Those actions are also OSC addresses, and HTTP routes when `--http-port`
is given. `stagegrade control` prints the full map from the code.

| Action | OSC address | Arguments |
| --- | --- | --- |
| `slot/select` | `/stagegrade/slot/select` | camera id |
| `take` | `/stagegrade/take` | none |
| `scene/preload`, `scene/go` | `/stagegrade/scene/preload`, `/stagegrade/go` | scene name, none |
| `grade/bypass`, `grade/false_color` | `/stagegrade/grade/bypass`, `/stagegrade/grade/false_color` | optional `on`, `off` or `toggle` |
| `grade/reset` | `/stagegrade/grade/reset` | optional `all`, `trim` or `wheels` |
| `pipeline/toggle_sdr_hdr` | `/stagegrade/pipeline/toggle_sdr_hdr` | none |
| `wheel/nudge` | `/stagegrade/wheel/nudge` | wheel, axis, delta |
| `trim/nudge` | `/stagegrade/trim/nudge` | param, delta |

Over HTTP the same action is `POST /api/v1/action/<action>` with the arguments as a JSON
object, and `GET /api/v1/feedback` reads the state a panel lights its keys from. The
HTTP API has no authentication and binds to 127.0.0.1 unless told otherwise.

`stagegrade companion-config` writes a Bitfocus Companion page (8 x 4 keys: cameras,
scenes, Go, Take, bypass, false colour, reset, SDR / HDR, wheel and trim nudges) that fires these
actions over the Generic OSC or Generic HTTP connection. Press its `SG SETUP` key once
to create the variables the key lamps read, and start stagegrade with `--feedback`
pointing at Companion's OSC listener to keep them current. The file is generated from
the same map the engine dispatches and every key is replayed against the engine in the
tests, but it has not yet been imported into a running Companion: please report what
you find.

## Colorist workspace (browser preview)

`preview/` is a virtual desk that runs in a browser with no hardware. It bakes the same
33-point LUTs as the engine and shows them on camera stills.

- **Layout.** Toggle the Viewer, Slots, Color, Scopes, Scenes / Looks and Panels / I/O
  panes, or pick a preset: Full Desk, External Monitor (no software viewer, large
  scopes, for shading against a reference monitor) and Dual SDR + HDR. Drag the
  splitters to resize. Layout and sizes are remembered in the browser.
- **Pipelines.** Rec.709 SDR, Rec.2020 HLG, Rec.2020 PQ, or dual: grade the HDR master
  and watch the tone-mapped Rec.709 deliverable beside it, with an SDR trim pass
  (exposure, highlight rolloff, saturation, lift, gamma, gain) that never moves the HDR.
- **Color.** CDL offset / power / slope wheels, lift / gamma / gain wheels, and log
  trims (exposure, contrast, pivot, saturation, temp, tint). Drag a puck, Shift-drag
  for fine moves, double-click to reset, or type R, G, B values.
- **Monitoring.** Graded, Bypass, Original (Log), Split and False Color views. False
  colour reads IRE in SDR and nits in HDR.
- **Scopes.** RGB parade, luma waveform or RGB overlay on an IRE, PQ nits or HLG %
  scale that follows the pipeline; a vectorscope with Rec.709 or Rec.2020 targets at
  75% and 100% and a skin-tone line; in dual, HDR and SDR scopes side by side.
- **Panels / I/O.** The Companion action map with test buttons and a Companion page
  download, WebMIDI with MIDI Learn, a gamepad mapping, and a WebSocket bridge
  protocol for Tangent panels and Sony MSU / RCP tally. The bridge process itself is
  not part of stagegrade yet: the drawer documents the protocol it expects.

Two limits to know. The browser has no OpenColorIO, so its HDR render is a simplified
analytic tone scale: it shows how the pipeline behaves, while the Python engine bakes
HDR through OpenColorIO's Rec.2100 output transforms, and the two HDR pictures are not
identical. And an HDR picture is shown tone-mapped on an ordinary SDR canvas: the
scopes and false colour read the real HDR signal, the picture is only a guide.

## Hardware

See [docs/HARDWARE.md](docs/HARDWARE.md) for the full table. Short version:

| Box | Approx. price | Control | Driver |
| --- | --- | --- | --- |
| Blackmagic Teranex Mini SDI to HDMI 12G | $655 | Ethernet | Needs protocol capture |
| Blackmagic Micro Converter SDI to HDMI 12G | $165 | USB | Needs protocol capture |
| Blackmagic 2110 IP SDI to HDMI 12G | $1,045 | Ethernet, REST API | Needs someone to check the API |
| AJA ColorBox | $2,241 | Ethernet, documented API | Planned reference driver |
| Flanders Scientific BoxIO | quote | Ethernet | Needs protocol from vendor |

Any LUT box works today through the `folder` driver if you load the files by hand.

## Help wanted

You do not need to write code to help.

1. **Own one of the Blackmagic boxes above?** Run bench tests HB-01 to HB-03 in
   [docs/TEST_PLAN.md](docs/TEST_PLAN.md) and open a
   [hardware report](https://github.com/video-boop/stagegrade/issues/new/choose).
   A network capture of the vendor utility loading a LUT is the most valuable thing
   anyone can contribute right now.
2. **Have a waveform monitor?** Run HB-04 to settle legal versus full range for your box.
3. **Colorist or shader?** Run `stagegrade render`, load the LUTs, and tell us where the
   looks or the trim controls feel wrong.
4. **Developer?** Pick an item from [docs/ROADMAP.md](docs/ROADMAP.md). A driver is one
   small class. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [docs/SPEC.md](docs/SPEC.md): the full specification
- [docs/HARDWARE.md](docs/HARDWARE.md): boxes, status and how to add one
- [docs/TEST_PLAN.md](docs/TEST_PLAN.md): automated tests and hardware bench tests
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): measured speed and accuracy
- [docs/ROADMAP.md](docs/ROADMAP.md): milestones
- [CONTRIBUTING.md](CONTRIBUTING.md): how to take part
- [SECURITY.md](SECURITY.md): network safety notes and how to report a problem

## License and trademarks

GNU AGPL-3.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

stagegrade is an independent project. It is not affiliated with, endorsed by or
supported by Blackmagic Design, AJA Video Systems, Flanders Scientific, Pomfort, Sony,
Canon, Panasonic, ARRI, Apple or any other company named here. Product names are
trademarks of their owners and are used only to describe compatibility.
