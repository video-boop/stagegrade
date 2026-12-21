#!/usr/bin/env python3
"""Bake the OpenColorIO transforms the browser preview uses.

The web preview never talks to a LUT box. It still has to show the same picture
the hardware path would: camera log on the box axis, ACEScct grade, Rec.709 out,
then a 33-point LUT. These files are those transforms, sampled from the same
OpenColorIO config as ``stagegrade.color``.
"""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np
import PyOpenColorIO as ocio

from stagegrade.color import (
    DEFAULT_DISPLAY,
    GRADING_SPACE,
    LEGAL_OFFSET,
    LEGAL_SCALE,
    ColorChain,
    config,
    default_view,
)
from stagegrade.cube import lattice, write_cube
from stagegrade.looks import CDL, Look

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "preview" / "assets"
SIZE = 65
ACES_MIN = -0.5
ACES_MAX = 1.5
CAMERAS = {
    "slog3": "S-Log3 S-Gamut3.Cine",
    "canonlog3": "CanonLog3 CinemaGamut D55",
}


def write_lut(path: Path, lut: np.ndarray, size: int, domain_min: float, domain_max: float) -> None:
    data = np.ascontiguousarray(lut, dtype=np.float32)
    if data.shape != (size ** 3, 3):
        raise SystemExit(f"{path.name}: expected {(size ** 3, 3)}, got {data.shape}")
    header = struct.pack("<4sHHff", b"SGLT", size, 3, float(domain_min), float(domain_max))
    path.write_bytes(header + data.tobytes())


def apply_processor(processor, rgb: np.ndarray) -> np.ndarray:
    out = np.ascontiguousarray(rgb, dtype=np.float32).copy()
    processor.applyRGB(out)
    return out


def domain_lattice(size: int, domain_min: float, domain_max: float) -> np.ndarray:
    axis = np.linspace(domain_min, domain_max, size, dtype=np.float32)
    b, g, r = np.meshgrid(axis, axis, axis, indexing="ij")
    return np.ascontiguousarray(np.stack([r, g, b], axis=-1).reshape(-1, 3))


def bake_transform(processor, size: int, domain_min: float = 0.0, domain_max: float = 1.0) -> np.ndarray:
    src = lattice(size) if domain_min == 0.0 and domain_max == 1.0 else domain_lattice(size, domain_min, domain_max)
    return apply_processor(processor, src)


def group_processor(transforms: list) -> ocio.CPUProcessor:
    group = ocio.GroupTransform()
    for transform in transforms:
        group.appendTransform(transform)
    return config().getProcessor(group).getDefaultCPUProcessor()


def box_to_native(box_range: str):
    if box_range == "legal":
        return [ocio.MatrixTransform(
            matrix=[LEGAL_SCALE, 0, 0, 0, 0, LEGAL_SCALE, 0, 0, 0, 0, LEGAL_SCALE, 0, 0, 0, 0, 1],
            offset=[LEGAL_OFFSET, LEGAL_OFFSET, LEGAL_OFFSET, 0],
        )]
    return []


def film_look_lut(camera_space: str, size: int = 33) -> np.ndarray:
    """A camera-log to Rec.709 cube with a mild print-film grade."""
    group = ocio.GroupTransform()
    group.appendTransform(ocio.ColorSpaceTransform(src=camera_space, dst=GRADING_SPACE))
    cdl = ocio.CDLTransform()
    cdl.setSlope([1.04, 1.0, 0.96])
    cdl.setOffset([0.005, 0.0, -0.004])
    cdl.setPower([0.98, 1.0, 1.03])
    cdl.setSat(0.92)
    group.appendTransform(cdl)
    group.appendTransform(ocio.DisplayViewTransform(
        src=GRADING_SPACE, display=DEFAULT_DISPLAY, view=default_view()))
    return bake_transform(config().getProcessor(group).getDefaultCPUProcessor(), size)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    manifest = {
        "size": SIZE,
        "lut_size": 33,
        "aces_domain": [ACES_MIN, ACES_MAX],
        "cameras": CAMERAS,
        "files": {},
    }

    display = group_processor([
        ocio.DisplayViewTransform(
            src=GRADING_SPACE, display=DEFAULT_DISPLAY, view=default_view()),
    ])
    display_full = group_processor([
        ocio.DisplayViewTransform(
            src=GRADING_SPACE, display=DEFAULT_DISPLAY, view=default_view()),
        ocio.MatrixTransform(
            matrix=[LEGAL_SCALE, 0, 0, 0, 0, LEGAL_SCALE, 0, 0, 0, 0, LEGAL_SCALE, 0, 0, 0, 0, 1],
            offset=[LEGAL_OFFSET, LEGAL_OFFSET, LEGAL_OFFSET, 0],
        ),
    ])
    write_lut(OUT / "display_legal.bin", bake_transform(display, SIZE, ACES_MIN, ACES_MAX), SIZE, ACES_MIN, ACES_MAX)
    write_lut(OUT / "display_full.bin", bake_transform(display_full, SIZE, ACES_MIN, ACES_MAX), SIZE, ACES_MIN, ACES_MAX)
    manifest["files"]["display_legal"] = "display_legal.bin"
    manifest["files"]["display_full"] = "display_full.bin"

    # Inverse of the SDR Rec.709 display transform. Preview stills are
    # display-referred; this puts them back on the ACEScct grading axis so the
    # camera-log encode and the baked LUT round-trip to the original picture.
    inverse_display = ocio.DisplayViewTransform(
        src=GRADING_SPACE, display=DEFAULT_DISPLAY, view=default_view())
    inverse_display.setDirection(ocio.TRANSFORM_DIR_INVERSE)
    rec709_to_aces = group_processor([inverse_display])
    write_lut(OUT / "rec709_to_acescct.bin", bake_transform(rec709_to_aces, SIZE), SIZE, 0.0, 1.0)
    manifest["files"]["rec709_to_acescct"] = "rec709_to_acescct.bin"

    for key, space in CAMERAS.items():
        to_aces = config().getProcessor(space, GRADING_SPACE).getDefaultCPUProcessor()
        from_aces = config().getProcessor(GRADING_SPACE, space).getDefaultCPUProcessor()
        write_lut(OUT / f"{key}_to_acescct.bin", bake_transform(to_aces, SIZE), SIZE, 0.0, 1.0)
        write_lut(
            OUT / f"acescct_to_{key}.bin",
            bake_transform(from_aces, SIZE, ACES_MIN, ACES_MAX),
            SIZE, ACES_MIN, ACES_MAX,
        )
        manifest["files"][f"{key}_to_acescct"] = f"{key}_to_acescct.bin"
        manifest["files"][f"acescct_to_{key}"] = f"acescct_to_{key}.bin"

        for box_range in ("legal", "full"):
            inbound = group_processor([
                *box_to_native(box_range),
                ocio.ColorSpaceTransform(src=space, dst=GRADING_SPACE),
            ])
            write_lut(OUT / f"{key}_{box_range}_to_acescct.bin", bake_transform(inbound, SIZE), SIZE, 0.0, 1.0)
            manifest["files"][f"{key}_{box_range}_to_acescct"] = f"{key}_{box_range}_to_acescct.bin"

        film = film_look_lut(space)
        write_cube(OUT / f"film_{key}.cube", film, title=f"stagegrade film {key}")
        manifest["files"][f"film_{key}"] = f"film_{key}.cube"

    refs = {}
    for key, space in CAMERAS.items():
        chain = ColorChain(space)
        refs[f"{key}_neutral"] = chain.bake(33).reshape(-1).tolist()
        chain.set_trim(chain.trim.adjusted(exposure=0.4, contrast=1.1, temp=0.15))
        refs[f"{key}_trim"] = chain.bake(33).reshape(-1).tolist()
        warm = ColorChain(space, Look("warm", CDL(slope=(1.06, 1.0, 0.93), sat=1.08)))
        refs[f"{key}_warm"] = warm.bake(33).reshape(-1).tolist()
    (OUT / "reference_luts.json").write_text(json.dumps({
        "size": 33,
        "samples": {
            name: [values[i] for i in (0, 3, 100, 1000, 10000, len(values) - 3)]
            for name, values in refs.items()
        },
    }), encoding="utf-8")

    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote preview assets to {OUT}")


if __name__ == "__main__":
    main()
