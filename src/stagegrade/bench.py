"""Measurements that back the numbers in docs/BENCHMARKS.md.

Run ``stagegrade bench`` on your own machine and compare.
"""
from __future__ import annotations

import time

import numpy as np

from .color import ColorChain
from .cube import apply_lut, blend, cube_text
from .looks import CDL, Look, Trim


def bake_timing(camera_space: str = "S-Log3 S-Gamut3.Cine", size: int = 33,
                rounds: int = 100) -> dict:
    """Time a knob move: update the trim, then bake a fresh LUT."""
    chain = ColorChain(camera_space, Look("bench", CDL(slope=(1.06, 1.0, 0.94), sat=1.1)))
    times = []
    for i in range(rounds):
        start = time.perf_counter()
        chain.set_trim(Trim(exposure=0.01 * i, contrast=1 + 0.001 * i, temp=0.002 * i))
        lut = chain.bake(size)
        times.append((time.perf_counter() - start) * 1000.0)
    start = time.perf_counter()
    text = cube_text(lut)
    text_ms = (time.perf_counter() - start) * 1000.0
    start = time.perf_counter()
    for k in np.linspace(0, 1, 30):
        blend(lut, lut, k)
    fade_ms = (time.perf_counter() - start) * 1000.0
    return {"size": size, "median_ms": float(np.median(times)), "worst_ms": float(np.max(times)),
            "cube_text_ms": text_ms, "cube_text_kb": len(text) / 1024.0,
            "binary16_kb": lut.size * 2 / 1024.0, "fade30_ms": fade_ms}


def _samples(kind: str, count: int, rng: np.random.Generator) -> np.ndarray:
    if kind == "neutral":
        return np.repeat(rng.uniform(0.05, 0.85, (count, 1)).astype(np.float32), 3, axis=1)
    sigma = {"skin": 0.02, "moderate": 0.05, "vivid": 0.10}[kind]
    base = rng.uniform(0.15, 0.70, (count, 1)).astype(np.float32)
    return np.clip(base + rng.normal(0, sigma, (count, 3)).astype(np.float32), 0, 1)


def lut_accuracy(camera_space: str = "S-Log3 S-Gamut3.Cine", sizes: tuple = (17, 33, 65),
                 count: int = 100_000, seed: int = 1) -> list[dict]:
    """How far a baked LUT sits from the exact math, in 10-bit code values."""
    chain = ColorChain(camera_space)
    rng = np.random.default_rng(seed)
    rows = []
    for kind in ("neutral", "skin", "moderate", "vivid"):
        samples = _samples(kind, count, rng)
        exact = np.clip(chain.apply(samples), 0, 1)
        for size in sizes:
            err = np.abs(apply_lut(chain.bake(size), samples) - exact).max(axis=1) * 1023.0
            rows.append({"content": kind, "size": size, "mean": float(err.mean()),
                         "p99": float(np.percentile(err, 99)), "max": float(err.max())})
    return rows
