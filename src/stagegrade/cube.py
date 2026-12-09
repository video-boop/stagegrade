"""3D LUT arrays and .cube files.

Everywhere in stagegrade a LUT is a float32 array of shape (n**3, 3) with values in
0..1 and red changing fastest, which is the row order of a .cube file.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import PyOpenColorIO as ocio


class LutError(ValueError):
    pass


def lut_size(lut: np.ndarray) -> int:
    """Return n for an (n**3, 3) LUT, or raise if the shape is wrong."""
    if lut.ndim != 2 or lut.shape[1] != 3:
        raise LutError(f"a LUT must have shape (n**3, 3), got {lut.shape}")
    n = round(lut.shape[0] ** (1.0 / 3.0))
    if n < 2 or n ** 3 != lut.shape[0]:
        raise LutError(f"{lut.shape[0]} rows is not a cube of an integer size")
    return n


def lattice(n: int) -> np.ndarray:
    """The identity LUT of size n: every lattice point maps to itself."""
    if n < 2:
        raise LutError("LUT size must be at least 2")
    axis = np.linspace(0.0, 1.0, n, dtype=np.float32)
    b, g, r = np.meshgrid(axis, axis, axis, indexing="ij")
    return np.ascontiguousarray(np.stack([r, g, b], axis=-1).reshape(-1, 3))


def sanitize(lut: np.ndarray) -> np.ndarray:
    """Make a LUT safe to send to hardware: finite, float32, clamped to 0..1."""
    lut_size(lut)
    clean = np.nan_to_num(np.asarray(lut, dtype=np.float32), nan=0.0, posinf=1.0, neginf=0.0)
    return np.ascontiguousarray(np.clip(clean, 0.0, 1.0))


def blend(a: np.ndarray, b: np.ndarray, k: float) -> np.ndarray:
    """Linear mix of two LUTs. k=0 gives a, k=1 gives b."""
    if a.shape != b.shape:
        raise LutError(f"cannot blend LUTs of different sizes: {a.shape} and {b.shape}")
    k = min(1.0, max(0.0, float(k)))
    return (a * (1.0 - k) + b * k).astype(np.float32)


def cube_text(lut: np.ndarray, title: str | None = None) -> str:
    """Serialise a LUT as .cube text."""
    n = lut_size(lut)
    head = []
    if title:
        head.append('TITLE "%s"' % title.replace('"', "'"))
    head.append(f"LUT_3D_SIZE {n}")
    body = "\n".join("%.6f %.6f %.6f" % (r, g, b) for r, g, b in lut.tolist())
    return "\n".join(head) + "\n\n" + body + "\n"


def write_cube(path: str | Path, lut: np.ndarray, title: str | None = None) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(cube_text(lut, title), encoding="ascii")
    tmp.replace(path)   # atomic, so a watcher never reads a half-written file
    return path


def read_cube(path: str | Path) -> np.ndarray:
    """Read a 3D .cube file with the default 0..1 input domain."""
    size = None
    rows: list[list[float]] = []
    for raw in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        key = line.split()[0].upper()
        if key == "LUT_3D_SIZE":
            size = int(line.split()[1])
        elif key == "LUT_1D_SIZE":
            raise LutError(f"{path}: 1D LUTs are not supported")
        elif key in ("DOMAIN_MIN", "DOMAIN_MAX"):
            values = [float(v) for v in line.split()[1:4]]
            expected = [0.0] * 3 if key == "DOMAIN_MIN" else [1.0] * 3
            if values != expected:
                raise LutError(f"{path}: only the 0..1 input domain is supported")
        elif key[0].isalpha():
            continue    # TITLE and other keywords
        else:
            parts = line.split()
            if len(parts) < 3:
                raise LutError(f"{path}: bad data row {line!r}")
            rows.append([float(parts[0]), float(parts[1]), float(parts[2])])
    if size is None:
        raise LutError(f"{path}: no LUT_3D_SIZE line")
    if len(rows) != size ** 3:
        raise LutError(f"{path}: expected {size ** 3} rows, found {len(rows)}")
    return np.asarray(rows, dtype=np.float32)


def apply_lut(lut: np.ndarray, rgb: np.ndarray) -> np.ndarray:
    """Run colours through a LUT with tetrahedral interpolation, as a LUT box does.

    Used for the operator preview and for checking a baked LUT against exact math.
    """
    n = lut_size(lut)
    transform = ocio.Lut3DTransform(gridSize=n)
    transform.setInterpolation(ocio.INTERP_TETRAHEDRAL)
    # OCIO stores 3D LUTs indexed [red][green][blue]; ours is red-fastest.
    transform.setData(np.ascontiguousarray(lut.reshape(n, n, n, 3).transpose(2, 1, 0, 3)))
    cpu = ocio.Config.CreateRaw().getProcessor(transform).getDefaultCPUProcessor()
    out = np.ascontiguousarray(np.asarray(rgb, dtype=np.float32).reshape(-1, 3).copy())
    cpu.applyRGB(out)
    return out.reshape(np.asarray(rgb).shape)
