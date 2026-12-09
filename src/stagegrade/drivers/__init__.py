"""LUT box drivers and the registry that builds them from a show file entry."""
from __future__ import annotations

from .base import DeviceError, DeviceNotSupported, LutDevice
from .folder import FolderDevice
from .sim import SimDevice
from .teranex import TeranexMiniDevice

DRIVERS: dict[str, type[LutDevice]] = {
    SimDevice.driver: SimDevice,
    FolderDevice.driver: FolderDevice,
    TeranexMiniDevice.driver: TeranexMiniDevice,
}


def create_device(spec: dict) -> LutDevice:
    """Build a device from a show file entry such as {"driver": "folder", "path": "out/cam1"}."""
    spec = dict(spec or {})
    name = spec.pop("driver", None)
    if name not in DRIVERS:
        raise DeviceError(f"unknown driver {name!r}; available: {sorted(DRIVERS)}")
    try:
        return DRIVERS[name](**spec)
    except TypeError as exc:
        raise DeviceError(f"driver {name!r}: bad settings {spec!r}: {exc}") from exc


__all__ = ["DRIVERS", "DeviceError", "DeviceNotSupported", "FolderDevice", "LutDevice",
           "SimDevice", "TeranexMiniDevice", "create_device"]
