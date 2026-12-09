"""The contract every LUT box driver implements.

The engine only ever talks to this interface, so supporting a new box means writing
one small class. See docs/SPEC.md section 6 and docs/HARDWARE.md.
"""
from __future__ import annotations

from abc import ABC, abstractmethod

import numpy as np


class DeviceError(RuntimeError):
    """The box could not be reached or refused a command."""


class DeviceNotSupported(DeviceError):
    """The driver exists but the box's control protocol is not implemented yet."""


class LutDevice(ABC):
    """One hardware (or simulated) 3D LUT processor in a camera's SDI path."""

    #: Short driver name used in show files, such as "sim" or "folder".
    driver: str = "base"
    #: How many LUT slots the box holds. Two or more allows preload-then-flip cues.
    slots: int = 1
    #: LUT edge length the box wants. The engine bakes to this size.
    lut_size: int = 33
    #: Fastest rate the box accepts new LUTs without glitching. The engine never
    #: uploads faster than this, and coalesces knob moves in between.
    max_update_hz: float = 2.0
    #: True if an upload to the slot that is on air is clean enough for fades.
    streaming: bool = False

    def connect(self) -> None:
        """Open the connection. Raise DeviceError if the box is unreachable."""

    def close(self) -> None:
        """Release the connection."""

    @abstractmethod
    def upload(self, slot: int, lut: np.ndarray) -> None:
        """Store an (n**3, 3) float32 LUT, values 0..1 and red fastest, in a slot."""

    def activate(self, slot: int) -> None:
        """Put a slot on air. Single-slot boxes can leave this as a no-op."""

    def set_bypass(self, on: bool) -> None:
        """Pass the picture through untouched. Optional."""
        raise DeviceNotSupported(f"{self.driver}: bypass is not implemented")

    def describe(self) -> dict:
        return {"driver": self.driver, "slots": self.slots, "lut_size": self.lut_size,
                "max_update_hz": self.max_update_hz, "streaming": self.streaming}

    def _check_slot(self, slot: int) -> None:
        if not 0 <= slot < self.slots:
            raise DeviceError(f"{self.driver}: slot {slot} out of range (box has {self.slots})")
