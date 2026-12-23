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

# Colour pipelines a show can grade in. ``dual_sdr_hdr`` grades in an HDR primary
# and carries a tone-mapped Rec.709 deliverable alongside it (see stagegrade.hdr).
PIPELINES = ("rec709_sdr", "rec2020_hlg", "rec2020_pq", "dual_sdr_hdr")
HDR_PIPELINES = ("rec2020_hlg", "rec2020_pq")
DEFAULT_PIPELINE = "rec709_sdr"
PEAK_NITS_RANGE = (400.0, 10000.0)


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


@dataclass(frozen=True)
class LiftGammaGain:
    """Primary wheels, applied in ACEScct after the CDL and before the live trim.

    Per channel:  out = (gain * (x + lift * (1 - x))) ** (1 / gamma)

    That is exactly an ASC CDL with slope = gain * (1 - lift), offset = gain * lift and
    power = 1 / gamma, so the chain needs no second kind of operator. See ``to_cdl``.
    """

    lift: tuple[float, float, float] = (0.0, 0.0, 0.0)
    gamma: tuple[float, float, float] = (1.0, 1.0, 1.0)
    gain: tuple[float, float, float] = (1.0, 1.0, 1.0)

    def __post_init__(self) -> None:
        if any(g <= 0 for g in self.gamma):
            raise ShowError(f"lgg.gamma must be greater than zero, got {self.gamma!r}")

    @property
    def is_identity(self) -> bool:
        return self == LiftGammaGain()

    def to_cdl(self) -> CDL:
        """The same operator written as slope, offset and power (saturation 1)."""
        return CDL(
            slope=tuple(g * (1.0 - l) for g, l in zip(self.gain, self.lift)),   # type: ignore[arg-type]
            offset=tuple(g * l for g, l in zip(self.gain, self.lift)),          # type: ignore[arg-type]
            power=tuple(1.0 / g for g in self.gamma),                           # type: ignore[arg-type]
        )

    @classmethod
    def from_dict(cls, data: dict | None) -> "LiftGammaGain":
        data = data or {}
        unknown = set(data) - {"lift", "gamma", "gain"}
        if unknown:
            raise ShowError(f"unknown lift/gamma/gain keys: {sorted(unknown)}")
        return cls(
            lift=_triple(data.get("lift", (0, 0, 0)), "lgg.lift"),
            gamma=_triple(data.get("gamma", (1, 1, 1)), "lgg.gamma"),
            gain=_triple(data.get("gain", (1, 1, 1)), "lgg.gain"),
        )

    def to_dict(self) -> dict:
        return {"lift": list(self.lift), "gamma": list(self.gamma), "gain": list(self.gain)}


# name: (neutral value, minimum, maximum)
TRIM_RANGES: dict[str, tuple[float, float, float]] = {
    "exposure": (0.0, -3.0, 3.0),     # stops
    "contrast": (1.0, 0.5, 1.5),      # multiplier around 18% grey
    "saturation": (1.0, 0.0, 2.0),    # multiplier
    "temp": (0.0, -1.0, 1.0),         # stops: positive lifts red and lowers blue
    "tint": (0.0, -1.0, 1.0),         # stops: positive lowers green (toward magenta)
    "pivot": (0.0, -2.0, 2.0),        # stops: moves the contrast pivot away from 18% grey
}


@dataclass(frozen=True)
class Trim:
    """The live adjustment layer. Every value is clamped to TRIM_RANGES."""

    exposure: float = 0.0
    contrast: float = 1.0
    saturation: float = 1.0
    temp: float = 0.0
    tint: float = 0.0
    pivot: float = 0.0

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


# name: (neutral value, minimum, maximum)
SDR_TRIM_RANGES: dict[str, tuple[float, float, float]] = {
    "exposure": (0.0, -2.0, 2.0),     # stops, applied to display light before the tone map
    "rolloff": (0.5, 0.0, 1.0),       # highlight knee: 0 is a late hard knee, 1 a long soft shoulder
    "saturation": (1.0, 0.0, 2.0),    # multiplier around Rec.709 luma, on the SDR signal
    "lift": (0.0, -0.2, 0.2),         # master lift on the SDR signal
    "gamma": (1.0, 0.5, 2.0),         # master gamma on the SDR signal
    "gain": (1.0, 0.5, 1.5),          # master gain on the SDR signal
}


@dataclass(frozen=True)
class SdrTrim:
    """The SDR trim pass: adjustments that touch only the Rec.709 deliverable.

    In the ``dual_sdr_hdr`` pipeline the grade is made in HDR and the SDR picture is
    derived from it. These values let a colourist shape that derived picture without
    moving the HDR master. Every value is clamped to SDR_TRIM_RANGES.
    """

    exposure: float = 0.0
    rolloff: float = 0.5
    saturation: float = 1.0
    lift: float = 0.0
    gamma: float = 1.0
    gain: float = 1.0

    def __post_init__(self) -> None:
        for name, (_, lo, hi) in SDR_TRIM_RANGES.items():
            value = float(getattr(self, name))
            if value != value:  # NaN
                raise ShowError(f"sdr_trim.{name} is not a number")
            object.__setattr__(self, name, min(hi, max(lo, value)))

    @property
    def is_neutral(self) -> bool:
        return self == SdrTrim()

    def adjusted(self, **changes: float) -> "SdrTrim":
        unknown = set(changes) - set(SDR_TRIM_RANGES)
        if unknown:
            raise ShowError(f"unknown SDR trim parameters: {sorted(unknown)}")
        return replace(self, **changes)

    @classmethod
    def from_dict(cls, data: dict | None) -> "SdrTrim":
        data = data or {}
        if not isinstance(data, dict):
            raise ShowError(f"sdr_trim must be a mapping, got {data!r}")
        unknown = set(data) - set(SDR_TRIM_RANGES)
        if unknown:
            raise ShowError(f"unknown SDR trim parameters: {sorted(unknown)}")
        return cls(**{k: float(v) for k, v in data.items()})

    def to_dict(self) -> dict:
        return {f.name: getattr(self, f.name) for f in fields(self)
                if getattr(self, f.name) != SDR_TRIM_RANGES[f.name][0]}


@dataclass(frozen=True)
class Pipeline:
    """Which colour pipeline a show grades in.

    mode       one of PIPELINES. The default, ``rec709_sdr``, is the original chain.
    hdr        the HDR primary used by ``dual_sdr_hdr`` (``rec2020_pq`` or ``rec2020_hlg``).
    peak_nits  mastering peak of the HDR output.
    sdr_trim   show-wide SDR trim pass; a scene entry can override it per camera.

    In a show file ``pipeline`` may be just the mode name, or a mapping of these keys.
    """

    mode: str = DEFAULT_PIPELINE
    hdr: str = "rec2020_pq"
    peak_nits: float = 1000.0
    sdr_trim: SdrTrim = SdrTrim()

    def __post_init__(self) -> None:
        if self.mode not in PIPELINES:
            raise ShowError(f"pipeline must be one of {PIPELINES}, got {self.mode!r}")
        if self.hdr not in HDR_PIPELINES:
            raise ShowError(f"pipeline.hdr must be one of {HDR_PIPELINES}, got {self.hdr!r}")
        peak = float(self.peak_nits)
        lo, hi = PEAK_NITS_RANGE
        if peak != peak or not lo <= peak <= hi:
            raise ShowError(f"pipeline.peak_nits must be between {lo:g} and {hi:g}, got {self.peak_nits!r}")
        object.__setattr__(self, "peak_nits", peak)

    @property
    def is_default(self) -> bool:
        return self == Pipeline()

    @property
    def is_dual(self) -> bool:
        return self.mode == "dual_sdr_hdr"

    @property
    def primary(self) -> str:
        """The pipeline of the LUT that is graded and put on air."""
        return self.hdr if self.is_dual else self.mode

    @property
    def is_hdr(self) -> bool:
        return self.primary in HDR_PIPELINES

    @property
    def outputs(self) -> tuple[str, ...]:
        """Every deliverable this pipeline produces, primary first."""
        return (self.primary, "rec709_sdr") if self.is_dual else (self.primary,)

    @classmethod
    def from_dict(cls, data: Any) -> "Pipeline":
        if data is None:
            return cls()
        if isinstance(data, str):
            return cls(mode=data)
        if not isinstance(data, dict):
            raise ShowError(f"pipeline must be a name or a mapping, got {data!r}")
        unknown = set(data) - {"mode", "hdr", "peak_nits", "sdr_trim"}
        if unknown:
            raise ShowError(f"unknown pipeline keys: {sorted(unknown)}")
        try:
            peak = float(data.get("peak_nits", 1000.0))
        except (TypeError, ValueError):
            raise ShowError(f"pipeline.peak_nits must be a number, got {data.get('peak_nits')!r}") from None
        return cls(mode=str(data.get("mode", DEFAULT_PIPELINE)), hdr=str(data.get("hdr", "rec2020_pq")),
                   peak_nits=peak, sdr_trim=SdrTrim.from_dict(data.get("sdr_trim")))

    def to_dict(self) -> dict:
        out: dict = {"mode": self.mode}
        if self.hdr != "rec2020_pq":
            out["hdr"] = self.hdr
        if self.peak_nits != 1000.0:
            out["peak_nits"] = self.peak_nits
        if not self.sdr_trim.is_neutral:
            out["sdr_trim"] = self.sdr_trim.to_dict()
        return out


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
    lgg: LiftGammaGain = LiftGammaGain()

    @classmethod
    def from_dict(cls, name: str, data: dict | None) -> "Look":
        data = data or {}
        unknown = set(data) - {"cdl", "lgg", "lut_file"}
        if unknown:
            raise ShowError(f"look {name!r}: unknown keys {sorted(unknown)}")
        lut_file = data.get("lut_file")
        return cls(name=name, cdl=CDL.from_dict(data.get("cdl")),
                   lut_file=str(lut_file) if lut_file else None,
                   lgg=LiftGammaGain.from_dict(data.get("lgg")))

    def to_dict(self) -> dict:
        out: dict = {}
        if not self.cdl.is_identity:
            out["cdl"] = self.cdl.to_dict()
        if not self.lgg.is_identity:
            out["lgg"] = self.lgg.to_dict()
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
    sdr_trim: SdrTrim | None = None      # None: use the show's pipeline.sdr_trim

    def to_dict(self) -> dict:
        out: dict = {"look": self.look}
        if not self.trim.is_neutral:
            out["trim"] = self.trim.to_dict()
        if self.sdr_trim is not None:
            out["sdr_trim"] = self.sdr_trim.to_dict()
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
    pipeline: Pipeline = field(default_factory=Pipeline)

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
        unknown = set(data) - {"version", "lut_size", "pipeline", "cameras", "looks", "scenes"}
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
                unknown = set(entry) - {"look", "trim", "sdr_trim"}
                if unknown:
                    raise ShowError(f"scene {name!r}, camera {cam_id!r}: unknown keys {sorted(unknown)}")
                sdr_trim = SdrTrim.from_dict(entry["sdr_trim"]) if "sdr_trim" in entry else None
                assignments[str(cam_id)] = Assignment(str(entry["look"]), Trim.from_dict(entry.get("trim")),
                                                      sdr_trim)
            scenes[str(name)] = Scene(str(name), assignments)
        show = cls(cameras=cameras, looks=looks, scenes=scenes,
                   lut_size=int(data.get("lut_size", 33)), base_dir=Path(base_dir or Path.cwd()),
                   pipeline=Pipeline.from_dict(data.get("pipeline")))
        show.validate()
        return show

    @classmethod
    def load(cls, path: str | Path) -> "Show":
        path = Path(path)
        with path.open("r", encoding="utf-8") as handle:
            data = yaml.safe_load(handle)
        return cls.from_dict(data, base_dir=path.parent)

    def to_dict(self) -> dict:
        out: dict = {"version": SHOW_VERSION, "lut_size": self.lut_size}
        if not self.pipeline.is_default:      # the default is left out, so old shows save unchanged
            out["pipeline"] = self.pipeline.to_dict()
        out["cameras"] = [c.to_dict() for c in self.cameras]
        out["looks"] = {n: l.to_dict() for n, l in self.looks.items()}
        out["scenes"] = {n: s.to_dict() for n, s in self.scenes.items()}
        return out

    def save(self, path: str | Path) -> None:
        with Path(path).open("w", encoding="utf-8") as handle:
            yaml.safe_dump(self.to_dict(), handle, sort_keys=False)
