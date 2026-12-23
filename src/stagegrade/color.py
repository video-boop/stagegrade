"""Color core, built on OpenColorIO.

One chain per camera:

    LUT box axis -> camera log -> ACEScct -> look CDL -> lift/gamma/gain -> live trim -> display

``ColorChain.bake()`` turns the whole chain into one 3D LUT. That LUT goes to the
hardware box and to the operator preview, so the preview matches what is on air.

The display end depends on the pipeline: Rec.709 SDR (the default), or Rec.2020 HLG or
PQ for HDR. An HDR chain can also bake the tone-mapped Rec.709 deliverable of the dual
SDR + HDR pipeline with ``ColorChain.bake_sdr()``.
"""
from __future__ import annotations

import functools
from pathlib import Path

import numpy as np
import PyOpenColorIO as ocio

from . import hdr
from .cube import lattice, sanitize
from .looks import CDL, DEFAULT_PIPELINE, HDR_PIPELINES, Look, SdrTrim, Trim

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
# One stop of trim.pivot in the same units.
_PIVOT_PER_STOP = (1.0 / 17.52) / 0.5

# The OpenColorIO display each pipeline ends in.
PIPELINE_DISPLAYS = {
    "rec709_sdr": DEFAULT_DISPLAY,
    "rec2020_pq": "Rec.2100-PQ - Display",
    "rec2020_hlg": "Rec.2100-HLG - Display",
}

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


def pipeline_view(pipeline: str = DEFAULT_PIPELINE, peak_nits: float = 1000.0) -> tuple[str, str]:
    """The (display, view) pair of the built-in config for a single-output pipeline.

    HDR views are chosen by mastering peak; the Rec.2020-limited view is preferred when
    the config has one, and the nearest available peak is used otherwise.
    """
    if pipeline == "dual_sdr_hdr":
        raise ColorError("dual_sdr_hdr has two outputs; build the chain for its HDR primary "
                         "(Pipeline.primary) and call bake_sdr() for the Rec.709 deliverable")
    if pipeline not in PIPELINE_DISPLAYS:
        raise ColorError(f"unknown pipeline {pipeline!r}; expected one of {sorted(PIPELINE_DISPLAYS)}")
    display = PIPELINE_DISPLAYS[pipeline]
    if pipeline not in HDR_PIPELINES:
        return display, default_view(display)
    views = [v for v in config().getViews(display) if "HDR" in v and "nits" in v]
    if not views:
        raise ColorError(f"display {display!r} has no HDR view in the OpenColorIO config")

    def peak_of(view: str) -> float:
        words = view.replace("(", " ").split()
        return float(words[words.index("nits") - 1])

    nearest = min(abs(peak_of(v) - peak_nits) for v in views)
    best = [v for v in views if abs(peak_of(v) - peak_nits) == nearest]
    for view in best:
        if "Rec.2020" in view:
            return display, view
    return display, best[0]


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
    gp.pivot = _GREY_PIVOT + trim.pivot * _PIVOT_PER_STOP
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

    pipeline picks the display end: "rec709_sdr" (default), "rec2020_pq" or
    "rec2020_hlg". An explicit ``display`` (and ``view``) still wins, as before.
    """

    def __init__(self, camera_space: str, look: Look | None = None, *,
                 box_range: str = "legal", lut_path: str | Path | None = None,
                 display: str | None = None, view: str | None = None,
                 pipeline: str = DEFAULT_PIPELINE, peak_nits: float = 1000.0) -> None:
        if camera_space not in camera_spaces():
            raise ColorError(f"unknown camera color space {camera_space!r}; "
                             f"run 'stagegrade cameras' for the list")
        if box_range not in ("legal", "full"):
            raise ColorError("box_range must be 'legal' or 'full'")
        pipeline_display, pipeline_view_name = pipeline_view(pipeline, peak_nits)
        if display is None:
            display, view = pipeline_display, view or pipeline_view_name
        self.camera_space = camera_space
        self.look = look or Look("neutral")
        self.box_range = box_range
        self.pipeline = pipeline
        self.peak_nits = float(peak_nits)
        self.display = display
        self.view = view or default_view(display)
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
        if not self.look.lgg.is_identity:
            wheels = self.look.lgg.to_cdl()       # lift/gamma/gain is exactly a second CDL
            t = ocio.CDLTransform()
            t.setSlope(list(wheels.slope))
            t.setOffset(list(wheels.offset))
            t.setPower(list(wheels.power))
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
            if pipeline in HDR_PIPELINES:
                # A file LUT ends in Rec.709 SDR. Undo that display transform, then
                # render the same picture through the HDR one.
                group.appendTransform(ocio.DisplayViewTransform(
                    src=GRADING_SPACE, display=DEFAULT_DISPLAY, view=default_view(DEFAULT_DISPLAY),
                    direction=ocio.TRANSFORM_DIR_INVERSE))
                group.appendTransform(ocio.DisplayViewTransform(
                    src=GRADING_SPACE, display=self.display, view=self.view))
        else:
            group.appendTransform(ocio.DisplayViewTransform(
                src=GRADING_SPACE, display=self.display, view=self.view))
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

    @property
    def is_hdr(self) -> bool:
        return self.pipeline in HDR_PIPELINES

    def bake_sdr(self, size: int = 33, sdr_trim: SdrTrim | None = None) -> np.ndarray:
        """The Rec.709 SDR deliverable of an HDR chain, as an (size**3, 3) LUT.

        This is the second output of the dual SDR + HDR pipeline: the HDR bake, decoded
        to display light, tone-mapped and gamut-mapped to Rec.709, with the SDR trim
        pass on top (see stagegrade.hdr.sdr_from_hdr). The HDR master is not changed.
        """
        if not self.is_hdr:
            raise ColorError(f"bake_sdr needs an HDR chain; this one is {self.pipeline!r}, "
                             f"whose bake() already is the Rec.709 picture")
        signal = self.bake(size).astype(np.float64)
        if self.box_range == "full":                      # bake() put the picture in legal range
            signal = (signal - LEGAL_OFFSET) / LEGAL_SCALE
        sdr = hdr.sdr_from_hdr(signal, hdr.transfer_of(self.pipeline), self.peak_nits, sdr_trim)
        if self.box_range == "full":
            sdr = sdr * LEGAL_SCALE + LEGAL_OFFSET
        return sanitize(sdr.astype(np.float32))

    def shader_glsl(self) -> str:
        """GLSL source for the same chain, for a GPU viewer that wants exact math."""
        gpu = self._processor.getDefaultGPUProcessor()
        desc = ocio.GpuShaderDesc.CreateShaderDesc(language=ocio.GPU_LANGUAGE_GLSL_4_0)
        gpu.extractGpuShaderInfo(desc)
        return desc.getShaderText()
