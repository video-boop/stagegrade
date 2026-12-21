"""The browser preview ships OpenColorIO samples. They must stay loadable."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

ASSETS = Path(__file__).resolve().parents[1] / "preview" / "assets"


def read_lut(path: Path):
    raw = path.read_bytes()
    magic, size, channels, dmin, dmax = struct.unpack_from("<4sHHff", raw, 0)
    data = np.frombuffer(raw, dtype="<f4", offset=16)
    return magic, size, channels, dmin, dmax, data


def test_preview_luts_have_headers_and_lattices():
    manifest = json.loads((ASSETS / "manifest.json").read_text())
    assert manifest["lut_size"] == 33
    for name, filename in manifest["files"].items():
        path = ASSETS / filename
        assert path.is_file(), name
        if path.suffix != ".bin":
            continue
        magic, size, channels, dmin, dmax, data = read_lut(path)
        assert magic == b"SGLT"
        assert channels == 3
        assert size == manifest["size"]
        assert data.size == size ** 3 * 3
        assert np.isfinite(data).all()
        assert dmax > dmin


BETHEL_STILLS = (
    "bethel-cam1-wide.jpg",
    "bethel-cam2-lead.jpg",
    "bethel-cam3-band.jpg",
    "bethel-cam4-vocals.jpg",
    "bethel-cam5-crowd.jpg",
    "bethel-cam6-stage.jpg",
)


def _jpeg_size(path: Path) -> tuple[int, int]:
    data = path.read_bytes()
    assert data[:2] == b"\xff\xd8", path.name
    i = 2
    while i < len(data) - 8:
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            height, width = struct.unpack_from(">HH", data, i + 5)
            return width, height
        if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        seglen = struct.unpack_from(">H", data, i + 2)[0]
        i += 2 + seglen
    raise AssertionError(f"{path.name} has no JPEG size marker")


def test_preview_bethel_stills_are_16x9_jpegs():
    folder = ASSETS / "bethel"
    for name in BETHEL_STILLS:
        path = folder / name
        assert path.is_file(), name
        width, height = _jpeg_size(path)
        assert (width, height) == (1280, 720), name
        assert width * 9 == height * 16


def test_preview_rec709_inverse_lut_is_present():
    manifest = json.loads((ASSETS / "manifest.json").read_text())
    assert manifest["files"]["rec709_to_acescct"] == "rec709_to_acescct.bin"
    magic, size, channels, dmin, dmax, data = read_lut(ASSETS / "rec709_to_acescct.bin")
    assert magic == b"SGLT"
    assert channels == 3
    assert size == manifest["size"]
    assert data.size == size ** 3 * 3
    assert dmin == 0.0 and dmax == 1.0
    assert np.isfinite(data).all()


def test_preview_display_lut_keeps_grey_neutral():
    _, size, _, dmin, dmax, data = read_lut(ASSETS / "display_legal.bin")
    lut = data.reshape(size, size, size, 3)  # blue, green, red in mesh order? 
    # lattice is red-fastest, matching cube order: index = r + n*g + n*n*b
    lut = data.reshape(-1, 3)
    mid = size // 2
    index = mid + size * mid + size * size * mid
    rgb = lut[index]
    assert abs(rgb[0] - rgb[1]) < 0.01 and abs(rgb[1] - rgb[2]) < 0.01
    assert dmin < 0 < dmax
