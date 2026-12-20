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
