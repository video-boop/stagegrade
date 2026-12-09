# Contributing to stagegrade

Thanks for helping. This project moves forward mostly through people testing real
hardware, so non-programmers are as useful here as developers.

## Ways to help

| You have | You can |
| --- | --- |
| A LUT box from the [hardware table](docs/HARDWARE.md) | Run the bench tests in [docs/TEST_PLAN.md](docs/TEST_PLAN.md) and open a hardware report |
| A waveform monitor | Run HB-04 and report legal or full range for your box |
| A capture device | Run HB-05 to HB-08 |
| An eye for color | Load baked looks and tell us what looks wrong |
| A church service to run | Try the cue workflow and report what gets in the way |
| Python | Take an item from [docs/ROADMAP.md](docs/ROADMAP.md) |
| C++ or GPU experience | Help with the operator preview |

## Reporting hardware results

Use the "Hardware report" issue template. Include the box model, firmware or utility
version, video format, computer OS, and which bench test you ran. Attach captures and
recordings. A result that says "it did not work" is still a result.

## Development setup

```bash
git clone https://github.com/video-boop/stagegrade.git
cd stagegrade
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
pytest
```

## Pull requests

1. Open an issue first for anything larger than a small fix.
2. Add tests. New behaviour needs a test that fails without it. Tests must run with no
   hardware.
3. Keep `pytest` green.
4. Update the docs you touched: the spec if behaviour changed, the hardware table if a
   box's status changed.
5. Keep changes focused. One topic per pull request.

Code style: plain Python, type hints on public functions, docstrings that say what and
why. No new dependency without a reason in the pull request.

## Drivers

See "Writing a driver" in [docs/HARDWARE.md](docs/HARDWARE.md) for the template and the
checklist. A driver pull request needs bench results on real hardware.

## Ground rules for protocol work

- Capture only traffic between your own computer and your own device.
- Do not post vendor software, firmware, SDK files or anything covered by an NDA.
- Describe protocols in your own words and write your own code.
- Remove private data from captures before uploading them.

## Conduct

Be direct, be kind, and assume the other person is trying to help. Volunteers at
churches and working professionals are both welcome here, and questions at any level
are fine.

## License

By contributing you agree that your contribution is licensed under the Apache License
2.0, the same license as the project.
