# Hardware

Boxes that apply a 3D LUT to an SDI signal, and where each one stands. Prices are US
list or dealer prices seen in December 2026. Check current pricing before you buy.

Nothing in this table has been verified on a bench by this project yet. Every "needs"
entry is a chance to help. When you test a box, open a hardware report issue and this
table will be updated with your result and your name.

## Status table

| Box | Price | SDI | LUT | Control path | Driver status | What is needed |
| --- | --- | --- | --- | --- | --- | --- |
| Blackmagic Teranex Mini SDI to HDMI 12G | $655 | 12G | 33-point, 2 slots, LUT on SDI loop out | Ethernet, USB | Probe only | HB-01, HB-02: protocol capture |
| Blackmagic Micro Converter SDI to HDMI 12G | $165 | 12G | 33-point, LUT on SDI loop out | USB | None | HB-03: USB capture, HB-05: upload time |
| Blackmagic Micro Converter BiDirectional SDI/HDMI 12G | $189 | 12G | 33-point, 1 slot | USB | None | Useful for HDMI cameras only: SDI out follows the HDMI input |
| Blackmagic 2110 IP SDI to HDMI 12G | $1,045 | 12G | 3D LUT | Ethernet, REST API | None | Someone to read the box's API documentation for LUT calls |
| AJA ColorBox / OG-ColorBox | $2,241 | 12G | 33-point plus 1D LUTs and matrices | Ethernet, documented API | Planned | A unit to develop against |
| Flanders Scientific BoxIO | quote | 3G | 33-point single channel, 17-point dual | Ethernet, Wi-Fi | None | Protocol documentation from the vendor |
| TVLogic IS-mini 4K | about $1,394 | 12G | 26-point plus 1D before and after | LAN, USB | None | Protocol documentation from the vendor |
| Any box at all | | | | Load files by hand | `folder` driver works | Nothing |

Things that are not LUT boxes, to save you the search: Decimator 12G-CROSS and MD
series converters (scalers and cross converters, no 3D LUT), and ATEM camera control
(Blackmagic cameras only, changes the camera, not the signal).

## What makes a box a good fit

1. **LUT on an SDI output.** Many monitoring converters only apply the LUT to HDMI.
2. **Network control.** USB works but needs a computer near the box.
3. **Two or more LUT slots.** This allows standby and go with no visible load.
4. **Clean updates.** If a box glitches when a LUT is written to the active slot, the
   engine avoids that by using the idle slot, but fades will not be possible.
5. **A published protocol.** Without one, the driver depends on reverse engineering.

## Using any box today

The `folder` driver writes `.cube` files you can load with the vendor's own utility:

```yaml
device: {driver: folder, path: out/cam1, name: cam1}
```

or without a show file:

```bash
stagegrade render examples/show.yaml praise-warm --out out
```

## Writing a driver

A driver is one class in `src/stagegrade/drivers/`:

```python
import numpy as np
from .base import DeviceError, LutDevice


class MyBoxDevice(LutDevice):
    driver = "mybox"          # the name used in show files
    slots = 2
    lut_size = 33
    max_update_hz = 2.0       # stay conservative until HB-05 is measured
    streaming = False         # set True only after HB-05 shows clean live updates

    def __init__(self, host: str, port: int = 1234) -> None:
        self.host, self.port = host, port

    def connect(self) -> None:
        ...                   # raise DeviceError if unreachable

    def upload(self, slot: int, lut: np.ndarray) -> None:
        self._check_slot(slot)
        ...                   # lut is (n**3, 3) float32, 0..1, red changing fastest

    def activate(self, slot: int) -> None:
        self._check_slot(slot)
        ...
```

Then register it in `drivers/__init__.py`, add tests that run against a fake server
(see `tests/test_drivers.py` for the pattern), and add a row to the table above.

Checklist for a driver pull request:

- [ ] Raises `DeviceError` on every failure, with a message an operator can act on
- [ ] Never retries or sleeps on its own
- [ ] Tests run without the hardware, against a local fake of the protocol
- [ ] Bench results for HB-04, HB-05, HB-06, HB-10 and HB-11 on real hardware in the pull request
- [ ] Protocol notes added under `docs/protocols/`

## Reverse engineering ground rules

- Capture traffic only between your own computer and your own device.
- Do not post vendor software, firmware files or anything received under an NDA.
- Describe protocols in your own words and code. Do not copy vendor source.
- Check the capture for anything private (Wi-Fi names, other hosts) before uploading.
