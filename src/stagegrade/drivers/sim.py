"""A simulated LUT box. Used by the tests, demos and for trying cues with no hardware."""
from __future__ import annotations

import time

import numpy as np

from ..cube import lut_size
from .base import DeviceError, LutDevice


class SimDevice(LutDevice):
    driver = "sim"

    def __init__(self, slots: int = 2, lut_size: int = 33, max_update_hz: float = 30.0,
                 streaming: bool = True, upload_seconds: float = 0.0,
                 fail_uploads: int = 0) -> None:
        self.slots = int(slots)
        self.lut_size = int(lut_size)
        self.max_update_hz = float(max_update_hz)
        self.streaming = bool(streaming)
        self.upload_seconds = float(upload_seconds)
        self.fail_uploads = int(fail_uploads)     # make the next N uploads fail (for tests)
        self.connected = False
        self.bypass = False
        self.active = 0
        self.slot_data: list[np.ndarray | None] = [None] * self.slots
        self.history: list[tuple] = []            # ("upload", slot) / ("activate", slot) / ...

    def connect(self) -> None:
        self.connected = True
        self.history.append(("connect",))

    def close(self) -> None:
        self.connected = False

    def upload(self, slot: int, lut: np.ndarray) -> None:
        self._check_slot(slot)
        if not self.connected:
            raise DeviceError("sim: not connected")
        if self.fail_uploads > 0:
            self.fail_uploads -= 1
            raise DeviceError("sim: simulated upload failure")
        if lut_size(lut) != self.lut_size:
            raise DeviceError(f"sim: expected a {self.lut_size}-point LUT")
        if not np.isfinite(lut).all() or lut.min() < 0.0 or lut.max() > 1.0:
            raise DeviceError("sim: LUT has values outside 0..1")
        if self.upload_seconds:
            time.sleep(self.upload_seconds)
        self.slot_data[slot] = lut.copy()
        self.history.append(("upload", slot))

    def activate(self, slot: int) -> None:
        self._check_slot(slot)
        if self.slot_data[slot] is None:
            raise DeviceError(f"sim: slot {slot} is empty")
        self.active = slot
        self.history.append(("activate", slot))

    def set_bypass(self, on: bool) -> None:
        self.bypass = bool(on)
        self.history.append(("bypass", self.bypass))

    @property
    def on_air(self) -> np.ndarray | None:
        """The LUT the simulated box is applying right now."""
        return self.slot_data[self.active]

    def count(self, event: str) -> int:
        return sum(1 for item in self.history if item[0] == event)
