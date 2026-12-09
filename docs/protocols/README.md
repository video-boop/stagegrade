# Protocol notes

One file per box, written from our own captures and tests. Nothing here yet.

When you document a protocol, include:

- Box model, firmware and vendor utility versions the notes were made with
- Transport (TCP or UDP port, USB endpoint), and how a session starts
- The exact bytes or text for: load a LUT into a slot, select a slot, enable the LUT on
  each output
- How the LUT data is encoded (order, bit depth, any header or checksum)
- Timing: how long an upload takes and what the box replies
- Anything that made the box misbehave

See the ground rules in [../HARDWARE.md](../HARDWARE.md) before posting captures.
