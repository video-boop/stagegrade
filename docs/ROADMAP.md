# Roadmap

Milestones are ordered by what unblocks the most. Items marked **help wanted** can be
done by someone outside the core project. Open an issue before starting large work so
two people do not build the same thing.

## M0: Foundation (done, v0.1)

- [x] Color core on OpenColorIO: camera log to Rec.709, CDL looks, live trim
- [x] Grading under a user `.cube`
- [x] Legal and full range handling
- [x] Show file with cameras, looks and scenes
- [x] Engine: cut, standby and go, crossfade, rate limiting, retry
- [x] Simulated box and folder driver
- [x] OSC control
- [x] 121 automated tests, CI on every push
- [x] Benchmarks for speed and LUT accuracy

## M1: Hardware discovery (help wanted)

The goal is one inexpensive box driven over the network.

- [ ] HB-01 and HB-02 on a Teranex Mini SDI to HDMI 12G
- [ ] HB-03 and HB-05 on a Micro Converter SDI to HDMI 12G
- [ ] Read the REST API documentation served by a 2110 IP SDI to HDMI 12G and report
      whether it covers LUT upload and LUT on the SDI output
- [ ] HB-04 range result for each of the above
- [ ] Ask Blackmagic developer support whether the Teranex Mini LUT interface is
      available to third parties

## M2: First real drivers

- [ ] Driver for whichever box M1 opens first, with protocol notes in `docs/protocols/`
- [ ] AJA ColorBox driver against its documented API, as the reference implementation
      (help wanted: needs a unit)
- [ ] HB-05, HB-06, HB-10 and HB-11 results recorded for each driver
- [ ] Per-driver measured `max_update_hz` and `streaming`

## M3: Operator preview and UI

- [ ] DeckLink capture of each camera tap
- [ ] GPU viewer applying the baked LUT with tetrahedral interpolation
- [ ] Multi-camera view with waveform and vectorscope
- [ ] Web UI: scenes, per-camera look and trim, device status
- [ ] HTTP and WebSocket API with state feedback

## M4: Control surfaces

- [ ] MIDI controller mapping (faders and encoders to trims)
- [ ] Companion module with feedback (current scene, tally of the selected camera)
- [ ] Stream Deck + dial profile
- [ ] Link groups: trim a subset of cameras together

## M5: Show features

- [ ] Cue list with standby, go and timed fades
- [ ] Timecode and schedule triggers
- [ ] Import CDL and export looks as CDL and `.cube` for post
- [ ] Per-scene fade times in the show file
- [ ] HDR outputs (HLG, PQ)

## M6: Packaging

- [ ] Installers for macOS and Windows
- [ ] CI on macOS and Windows
- [ ] Documentation site with setup guides per box
- [ ] Example shows for common church camera packages

## Ideas not yet scheduled

- 1D shaper LUT support on boxes that have one, to reduce error on saturated colors
- Automatic camera matching from a chart
- NDI or SRT preview inputs for sites without a capture card
- A small FPGA LUT box with an open protocol
