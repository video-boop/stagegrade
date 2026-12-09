"""Color core, built on OpenColorIO.

One chain per camera:

    LUT box axis -> camera log -> ACEScct -> look CDL -> live trim -> display

``ColorChain.bake()`` turns the whole chain into one 3D LUT. That LUT goes to the
hardware box and to the operator preview, so the preview matches what is on air.
"""
from __future__ import annotations

import functools
from pathlib import Path

import numpy as np
import PyOpenColorIO as ocio

from .cube import lattice, sanitize
from .looks import CDL, Look, Trim

GRADING_SPACE = "ACEScct"
DEFAULT_DISPLAY = "Rec.1886 Rec.709 - Display"

# Legal-range video (10-bit codes 64..940) as a fraction of full range (0..1023).
LEGAL_SCALE = 876.0 / 1023.0
LEGAL_OFFSET = 64.0 / 1023.0

# OpenColorIO's log-style GradingPrimary adds brightness * 6.25/1023 to the signal.
# One stop in ACEScct is 1/17.52, so this many brightness units make one stop.
_BRIGHTNESS_PER_STOP = (1.0 / 17.52) / (6.25 / 1023.0)
# Contrast pivots on 18% grey in ACEScct (0.4136), written in OCIO's pivot units.
_GREY_PIVOT = (0.4135884 - 0.5) / 0.5

_NOT_CAMERA_SPACES = {"ACEScc", "ACEScct", "ADX10", "ADX16"}


class ColorError(ValueError):
    pass


@functools.lru_cache(maxsize=1)
def config() -> ocio.Config:
    """The ACES studio config that ships inside OpenColorIO. No files to install."""
    return ocio.Config.CreateFromBuiltinConfig("studio-config-latest")


def camera_spaces() -> list[str]:
    """Camera log encodings the built-in config can decode."""
    return sorted(cs.getName() for cs in config().getColorSpaces()
                  if cs.getEncoding() == "log" and cs.getName() not in _NOT_CAMERA_SPACES)


def default_view(display: str = DEFAULT_DISPLAY) -> str:
    """Pick the SDR Rec.709 output transform, whatever this OCIO version calls it."""
    views = list(config().getViews(display))
    if not views:
        raise ColorError(f"display {display!r} is not in the OpenColorIO config")
    for wanted in ("SDR 100 nits (Rec.709)", "SDR Video"):
        for view in views:
            if wanted in view:
                return view
    return views[0]


def _scale(scale: float, offset: float) -> ocio.MatrixTransform:
    return ocio.MatrixTransform(
        matrix=[scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, 1],
        offset=[offset, offset, offset, 0])


def _grading_primary(trim: Trim) -> ocio.GradingPrimary:
    gp = ocio.GradingPrimary(ocio.GRADING_LOG)
    unit = _BRIGHTNESS_PER_STOP
    gp.brightness = ocio.GradingRGBM(trim.temp * unit, -trim.tint * unit, -trim.temp * unit,
                                     trim.exposure * unit)
    gp.contrast = ocio.GradingRGBM(1.0, 1.0, 1.0, trim.contrast)
    gp.pivot = _GREY_PIVOT
    gp.saturation = trim.saturation
    return gp


class ColorChain:
    """The full color path for one camera, ready to bake into a LUT.

    box_range says how the LUT box maps SDI code values onto the LUT's 0..1 axis:
      "legal": the box stretches 64..940 to 0..1 going in, and back coming out.
      "full":  the box passes code values 0..1023 as 0..1 untouched.
    Camera log curves are defined on real code values, so the chain undoes whichever
    the box does. Hardware bench test HB-04 in docs/TEST_PLAN.md settles which one a
    given box uses.
    """

    def __init__(self, camera_space: str, look: Look | None = None, *,
                 box_range: str = "legal", lut_path: str | Path | None = None,
                 display: str = DEFAULT_DISPLAY, view: str | None = None) -> None:
        if camera_space not in camera_spaces():
            raise ColorError(f"unknown camera color space {camera_space!r}; "
                             f"run 'stagegrade cameras' for the list")
        if box_range not in ("legal", "full"):
            raise ColorError("box_range must be 'legal' or 'full'")
        self.camera_space = camera_space
        self.look = look or Look("neutral")
        self.box_range = box_range
        self.trim = Trim()

        cdl: CDL = self.look.cdl
        group = ocio.GroupTransform()
        if box_range == "legal":
            group.appendTransform(_scale(LEGAL_SCALE, LEGAL_OFFSET))   # box axis -> real code value
        group.appendTransform(ocio.ColorSpaceTransform(src=camera_space, dst=GRADING_SPACE))
        if not cdl.is_identity:
            t = ocio.CDLTransform()
            t.setSlope(list(cdl.slope))
            t.setOffset(list(cdl.offset))
            t.setPower(list(cdl.power))
            t.setSat(cdl.sat)
            group.appendTransform(t)
        live = ocio.GradingPrimaryTransform(ocio.GRADING_LOG)
        live.makeDynamic()    # knob moves change this layer without rebuilding the chain
        group.appendTransform(live)
        if self.look.lut_file:
            path = Path(lut_path or self.look.lut_file)
            if not path.is_file():
                raise ColorError(f"look {self.look.name!r}: LUT file not found: {path}")
            group.appendTransform(ocio.ColorSpaceTransform(src=GRADING_SPACE, dst=camera_space))
            group.appendTransform(ocio.FileTransform(src=str(path),
                                                     interpolation=ocio.INTERP_TETRAHEDRAL))
        else:
            group.appendTransform(ocio.DisplayViewTransform(
                src=GRADING_SPACE, display=display, view=view or default_view(display)))
        if box_range == "full":
            group.appendTransform(_scale(LEGAL_SCALE, LEGAL_OFFSET))   # picture into legal range
        self._processor = config().getProcessor(group)
        self._cpu = self._processor.getDefaultCPUProcessor()
        self.set_trim(self.trim)

    def set_trim(self, trim: Trim) -> None:
        """Update the live layer. Cheap: no rebuild, the next bake picks it up."""
        self.trim = trim
        prop = self._cpu.getDynamicProperty(ocio.DYNAMIC_PROPERTY_GRADING_PRIMARY)
        prop.setGradingPrimary(_grading_primary(trim))

    def apply(self, rgb: np.ndarray) -> np.ndarray:
        """Exact math on arbitrary colours (values on the LUT box axis, 0..1)."""
        shape = np.asarray(rgb).shape
        out = np.ascontiguousarray(np.asarray(rgb, dtype=np.float32).reshape(-1, 3).copy())
        self._cpu.applyRGB(out)
        return out.reshape(shape)

    def bake(self, size: int = 33) -> np.ndarray:
        """The chain as an (size**3, 3) LUT, clamped and safe to send to hardware."""
        lut = lattice(size).copy()
        self._cpu.applyRGB(lut)
        return sanitize(lut)

    def shader_glsl(self) -> str:
        """GLSL source for the same chain, for a GPU viewer that wants exact math."""
        gpu = self._processor.getDefaultGPUProcessor()
        desc = ocio.GpuShaderDesc.CreateShaderDesc(language=ocio.GPU_LANGUAGE_GLSL_4_0)
        gpu.extractGpuShaderInfo(desc)
        return desc.getShaderText()
