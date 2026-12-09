"""Show data model: cameras, looks, scenes, and the YAML show file.

A *look* is a saved grade (CDL and/or a .cube file). A *trim* is the small live
adjustment an operator makes on top of a look. A *scene* assigns a look and a trim to
every camera, and is what a cue recalls.
"""
from __future__ import annotations

from dataclasses import dataclass, field, fields, replace
from pathlib import Path
from typing import Any

import yaml

SHOW_VERSION = 1
BOX_RANGES = ("legal", "full")


class ShowError(ValueError):
    """The show file is missing something or contradicts itself."""


def _triple(value: Any, name: str) -> tuple[float, float, float]:
    try:
        out = tuple(float(v) for v in value)
    except (TypeError, ValueError):
        raise ShowError(f"{name} must be three numbers, got {value!r}") from None
    if len(out) != 3:
        raise ShowError(f"{name} must be three numbers, got {value!r}")
    return out  # type: ignore[return-value]


@dataclass(frozen=True)
class CDL:
    """ASC CDL values, applied in the ACEScct grading space."""

    slope: tuple[float, float, float] = (1.0, 1.0, 1.0)
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0)
    power: tuple[float, float, float] = (1.0, 1.0, 1.0)
    sat: float = 1.0

    @property
    def is_identity(self) -> bool:
        return self == CDL()

    @classmethod
    def from_dict(cls, data: dict | None) -> "CDL":
        data = data or {}
        unknown = set(data) - {"slope", "offset", "power", "sat"}
        if unknown:
            raise ShowError(f"unknown CDL keys: {sorted(unknown)}")
        return cls(
            slope=_triple(data.get("slope", (1, 1, 1)), "cdl.slope"),
            offset=_triple(data.get("offset", (0, 0, 0)), "cdl.offset"),
            power=_triple(data.get("power", (1, 1, 1)), "cdl.power"),
            sat=float(data.get("sat", 1.0)),
        )

    def to_dict(self) -> dict:
        return {"slope": list(self.slope), "offset": list(self.offset),
                "power": list(self.power), "sat": self.sat}


# name: (neutral value, minimum, maximum)
TRIM_RANGES: dict[str, tuple[float, float, float]] = {
    "exposure": (0.0, -3.0, 3.0),     # stops
    "contrast": (1.0, 0.5, 1.5),      # multiplier around 18% grey
    "saturation": (1.0, 0.0, 2.0),    # multiplier
    "temp": (0.0, -1.0, 1.0),         # stops: positive lifts red and lowers blue
    "tint": (0.0, -1.0, 1.0),         # stops: positive lowers green (toward magenta)
}


@dataclass(frozen=True)
class Trim:
    """The live adjustment layer. Every value is clamped to TRIM_RANGES."""

    exposure: float = 0.0
    contrast: float = 1.0
    saturation: float = 1.0
    temp: float = 0.0
    tint: float = 0.0

    def __post_init__(self) -> None:
        for name, (_, lo, hi) in TRIM_RANGES.items():
            value = float(getattr(self, name))
            if value != value:  # NaN
                raise ShowError(f"trim.{name} is not a number")
            object.__setattr__(self, name, min(hi, max(lo, value)))

    @property
    def is_neutral(self) -> bool:
        return self == Trim()

    def adjusted(self, **changes: float) -> "Trim":
        unknown = set(changes) - set(TRIM_RANGES)
        if unknown:
            raise ShowError(f"unknown trim parameters: {sorted(unknown)}")
        return replace(self, **changes)

    @classmethod
    def from_dict(cls, data: dict | None) -> "Trim":
        data = data or {}
        unknown = set(data) - set(TRIM_RANGES)
        if unknown:
            raise ShowError(f"unknown trim parameters: {sorted(unknown)}")
        return cls(**{k: float(v) for k, v in data.items()})

    def to_dict(self) -> dict:
        return {f.name: getattr(self, f.name) for f in fields(self)
                if getattr(self, f.name) != TRIM_RANGES[f.name][0]}


@dataclass(frozen=True)
class Look:
    """A saved grade.

    With no ``lut_file`` the look ends in the standard display transform.
    With a ``lut_file`` the grade happens under that LUT: the file must map the
    camera's log signal to the display, as a LUT exported from DaVinci Resolve does.
    """

    name: str
    cdl: CDL = CDL()
    lut_file: str | None = None

    @classmethod
    def from_dict(cls, name: str, data: dict | None) -> "Look":
        data = data or {}
        unknown = set(data) - {"cdl", "lut_file"}
        if unknown:
            raise ShowError(f"look {name!r}: unknown keys {sorted(unknown)}")
        lut_file = data.get("lut_file")
        return cls(name=name, cdl=CDL.from_dict(data.get("cdl")),
                   lut_file=str(lut_file) if lut_file else None)

    def to_dict(self) -> dict:
        out: dict = {}
        if not self.cdl.is_identity:
            out["cdl"] = self.cdl.to_dict()
        if self.lut_file:
            out["lut_file"] = self.lut_file
        return out


@dataclass(frozen=True)
class Camera:
    id: str
    color_space: str
    name: str = ""
    box_range: str = "legal"
    device: dict = field(default_factory=lambda: {"driver": "sim"})

    def __post_init__(self) -> None:
        if self.box_range not in BOX_RANGES:
            raise ShowError(f"camera {self.id!r}: box_range must be one of {BOX_RANGES}")

    @classmethod
    def from_dict(cls, data: dict) -> "Camera":
        missing = {"id", "color_space"} - set(data)
        if missing:
            raise ShowError(f"camera entry is missing {sorted(missing)}: {data!r}")
        unknown = set(data) - {"id", "color_space", "name", "box_range", "device"}
        if unknown:
            raise ShowError(f"camera {data['id']!r}: unknown keys {sorted(unknown)}")
        return cls(id=str(data["id"]), color_space=str(data["color_space"]),
                   name=str(data.get("name", "")), box_range=str(data.get("box_range", "legal")),
                   device=dict(data.get("device") or {"driver": "sim"}))

    def to_dict(self) -> dict:
        out = {"id": self.id, "color_space": self.color_space, "box_range": self.box_range,
               "device": dict(self.device)}
        if self.name:
            out["name"] = self.name
        return out


@dataclass(frozen=True)
class Assignment:
    """What one camera shows in one scene."""

    look: str
    trim: Trim = Trim()

    def to_dict(self) -> dict:
        out: dict = {"look": self.look}
        if not self.trim.is_neutral:
            out["trim"] = self.trim.to_dict()
        return out


@dataclass
class Scene:
    name: str
    assignments: dict[str, Assignment]   # camera id, or "*" for every camera not named

    def for_camera(self, camera_id: str) -> Assignment | None:
        return self.assignments.get(camera_id) or self.assignments.get("*")

    def to_dict(self) -> dict:
        return {cam: a.to_dict() for cam, a in self.assignments.items()}


@dataclass
class Show:
    cameras: list[Camera]
    looks: dict[str, Look]
    scenes: dict[str, Scene]
    lut_size: int = 33
    base_dir: Path = field(default_factory=Path.cwd)

    # ---- lookups ---------------------------------------------------------------
    def camera(self, camera_id: str) -> Camera:
        for cam in self.cameras:
            if cam.id == camera_id:
                return cam
        raise ShowError(f"no camera {camera_id!r}; have {[c.id for c in self.cameras]}")

    def look(self, name: str) -> Look:
        try:
            return self.looks[name]
        except KeyError:
            raise ShowError(f"no look {name!r}; have {sorted(self.looks)}") from None

    def scene(self, name: str) -> Scene:
        try:
            return self.scenes[name]
        except KeyError:
            raise ShowError(f"no scene {name!r}; have {sorted(self.scenes)}") from None

    def resolve_lut_path(self, look: Look) -> Path | None:
        if not look.lut_file:
            return None
        path = Path(look.lut_file)
        return path if path.is_absolute() else self.base_dir / path

    # ---- validation -------------------------------------------------------------
    def validate(self) -> None:
        if not self.cameras:
            raise ShowError("a show needs at least one camera")
        ids = [c.id for c in self.cameras]
        if len(set(ids)) != len(ids):
            raise ShowError(f"camera ids must be unique: {ids}")
        for reserved in ("*", "all"):
            if reserved in ids:
                raise ShowError(f'"{reserved}" is reserved and cannot be a camera id')
        for cam_id in ids:
            if "/" in cam_id or not cam_id.strip():
                raise ShowError(f"camera id {cam_id!r} must be non-empty and contain no '/'")
        if self.lut_size < 2 or self.lut_size > 65:
            raise ShowError("lut_size must be between 2 and 65")
        if not self.looks:
            raise ShowError("a show needs at least one look")
        for look in self.looks.values():
            path = self.resolve_lut_path(look)
            if path is not None and not path.is_file():
                raise ShowError(f"look {look.name!r}: LUT file not found: {path}")
        for scene in self.scenes.values():
            for cam_id, assignment in scene.assignments.items():
                if cam_id != "*" and cam_id not in ids:
                    raise ShowError(f"scene {scene.name!r} names unknown camera {cam_id!r}")
                if assignment.look not in self.looks:
                    raise ShowError(f"scene {scene.name!r} uses unknown look {assignment.look!r}")

    # ---- file I/O ---------------------------------------------------------------
    @classmethod
    def from_dict(cls, data: dict, base_dir: Path | None = None) -> "Show":
        if not isinstance(data, dict):
            raise ShowError("the show file must be a mapping at the top level")
        version = data.get("version", SHOW_VERSION)
        if version != SHOW_VERSION:
            raise ShowError(f"show file version {version} is not supported (expected {SHOW_VERSION})")
        unknown = set(data) - {"version", "lut_size", "cameras", "looks", "scenes"}
        if unknown:
            raise ShowError(f"unknown top-level keys: {sorted(unknown)}")
        cameras = [Camera.from_dict(c) for c in data.get("cameras") or []]
        looks = {str(n): Look.from_dict(str(n), d) for n, d in (data.get("looks") or {}).items()}
        scenes: dict[str, Scene] = {}
        for name, entries in (data.get("scenes") or {}).items():
            assignments = {}
            for cam_id, entry in (entries or {}).items():
                if not isinstance(entry, dict) or "look" not in entry:
                    raise ShowError(f"scene {name!r}, camera {cam_id!r}: needs a 'look'")
                unknown = set(entry) - {"look", "trim"}
                if unknown:
                    raise ShowError(f"scene {name!r}, camera {cam_id!r}: unknown keys {sorted(unknown)}")
                assignments[str(cam_id)] = Assignment(str(entry["look"]), Trim.from_dict(entry.get("trim")))
            scenes[str(name)] = Scene(str(name), assignments)
        show = cls(cameras=cameras, looks=looks, scenes=scenes,
                   lut_size=int(data.get("lut_size", 33)), base_dir=Path(base_dir or Path.cwd()))
        show.validate()
        return show

    @classmethod
    def load(cls, path: str | Path) -> "Show":
        path = Path(path)
        with path.open("r", encoding="utf-8") as handle:
            data = yaml.safe_load(handle)
        return cls.from_dict(data, base_dir=path.parent)

    def to_dict(self) -> dict:
        return {
            "version": SHOW_VERSION,
            "lut_size": self.lut_size,
            "cameras": [c.to_dict() for c in self.cameras],
            "looks": {n: l.to_dict() for n, l in self.looks.items()},
            "scenes": {n: s.to_dict() for n, s in self.scenes.items()},
        }

    def save(self, path: str | Path) -> None:
        with Path(path).open("w", encoding="utf-8") as handle:
            yaml.safe_dump(self.to_dict(), handle, sort_keys=False)
