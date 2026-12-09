"""Writes LUTs to a folder as .cube files.

This driver works today with any LUT box: load the files with the vendor's own
utility. It is also a simple hand-off to other software that watches a folder.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

from ..cube import write_cube
from .base import LutDevice


class FolderDevice(LutDevice):
    driver = "folder"
    streaming = False

    def __init__(self, path: str | Path, slots: int = 2, lut_size: int = 33,
                 max_update_hz: float = 5.0, name: str = "lut") -> None:
        self.path = Path(path)
        self.slots = int(slots)
        self.lut_size = int(lut_size)
        self.max_update_hz = float(max_update_hz)
        self.name = name

    def connect(self) -> None:
        self.path.mkdir(parents=True, exist_ok=True)

    def slot_path(self, slot: int) -> Path:
        return self.path / f"{self.name}_slot{slot + 1}.cube"

    def upload(self, slot: int, lut: np.ndarray) -> None:
        self._check_slot(slot)
        write_cube(self.slot_path(slot), lut, title=f"{self.name}_slot{slot + 1}")

    def activate(self, slot: int) -> None:
        self._check_slot(slot)
        (self.path / "ACTIVE.txt").write_text(self.slot_path(slot).name + "\n", encoding="ascii")
