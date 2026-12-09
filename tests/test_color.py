import time

import numpy as np
import PyOpenColorIO as ocio
import pytest

from stagegrade import color
from stagegrade.color import ColorChain, ColorError, camera_spaces
from stagegrade.cube import apply_lut, lattice, write_cube
from stagegrade.looks import CDL, Look, Trim

SLOG3 = "S-Log3 S-Gamut3.Cine"
LEGAL_S, LEGAL_O = 876.0 / 1023.0, 64.0 / 1023.0


def on_axis(code: float, box_range: str) -> float:
    """A real 10-bit SDI code value as the LUT box presents it to the LUT."""
    return (code - 64.0) / 876.0 if box_range == "legal" else code / 1023.0


def on_wire(value: float, box_range: str) -> float:
    """A LUT output value as the 10-bit SDI code the box sends."""
    return value * 876.0 + 64.0 if box_range == "legal" else value * 1023.0


def grade_raw(trim: Trim, rgb):
    """The live trim layer alone, applied to ACEScct values."""
    t = ocio.GradingPrimaryTransform(ocio.GRADING_LOG)
    t.setValue(color._grading_primary(trim))
    cpu = ocio.Config.CreateRaw().getProcessor(t).getDefaultCPUProcessor()
    px = np.array([rgb], dtype=np.float32)
    cpu.applyRGB(px)
    return px[0]


# ---------------------------------------------------------------- camera spaces
def test_camera_spaces_cover_the_common_cameras():
    spaces = camera_spaces()
    for wanted in (SLOG3, "V-Log V-Gamut", "CanonLog3 CinemaGamut D55", "ARRI LogC4",
                   "BMDFilm WideGamut Gen5", "Apple Log"):
        assert wanted in spaces
    assert "ACEScct" not in spaces


def test_unknown_camera_and_range_are_rejected():
    with pytest.raises(ColorError, match="unknown camera"):
        ColorChain("Not A Camera")
    with pytest.raises(ColorError, match="box_range"):
        ColorChain(SLOG3, box_range="extended")


# ------------------------------------------------------------------------ baking
def test_bake_is_a_clean_33_point_lut():
    lut = ColorChain(SLOG3).bake()
    assert lut.shape == (33 ** 3, 3) and lut.dtype == np.float32
    assert np.isfinite(lut).all() and lut.min() >= 0.0 and lut.max() <= 1.0


@pytest.mark.parametrize("space", camera_spaces())
def test_grey_ramp_stays_neutral_and_rises(space):
    chain = ColorChain(space)
    ramp = np.repeat(np.linspace(0.0, 1.0, 64, dtype=np.float32)[:, None], 3, axis=1)
    out = chain.apply(ramp)
    assert np.all(np.diff(out[:, 1]) >= -1e-5), "more light must never come out darker"
    assert np.abs(out - out[:, 1:2]).max() < 2e-3, "grey in must be grey out"


@pytest.mark.parametrize("box_range", ["legal", "full"])
def test_slog3_reference_levels_land_where_rec709_expects(box_range):
    chain = ColorChain(SLOG3, box_range=box_range)
    # Sony's S-Log3 reference codes: black 95, 18% grey 420, 90% white 598.
    codes = {name: on_wire(chain.apply([[on_axis(c, box_range)] * 3])[0][1], box_range)
             for name, c in (("black", 95), ("grey", 420), ("white", 598))}
    assert abs(codes["black"] - 64) < 3
    assert 370 < codes["grey"] < 430
    assert 600 < codes["white"] < 780
    assert codes["black"] < codes["grey"] < codes["white"]


def test_legal_and_full_range_boxes_put_the_same_picture_on_the_wire():
    legal, full = ColorChain(SLOG3, box_range="legal"), ColorChain(SLOG3, box_range="full")
    for code in (95, 200, 420, 598, 800):
        for tint in ((0, 0, 0), (40, 0, -40)):
            rgb = [code + t for t in tint]
            a = [on_wire(v, "legal") for v in legal.apply([[on_axis(c, "legal") for c in rgb]])[0]]
            b = [on_wire(v, "full") for v in full.apply([[on_axis(c, "full") for c in rgb]])[0]]
            assert np.abs(np.array(a) - np.array(b)).max() < 0.75


# -------------------------------------------------------------------------- trim
def test_exposure_is_calibrated_in_stops():
    one_stop = 1.0 / 17.52
    assert grade_raw(Trim(exposure=1.0), [0.4, 0.4, 0.4])[0] == pytest.approx(0.4 + one_stop, abs=1e-5)
    assert grade_raw(Trim(exposure=-2.0), [0.4, 0.4, 0.4])[0] == pytest.approx(0.4 - 2 * one_stop, abs=1e-5)


def test_contrast_pivots_on_18_percent_grey():
    grey = 0.4135884
    assert grade_raw(Trim(contrast=1.5), [grey] * 3)[0] == pytest.approx(grey, abs=1e-5)
    assert grade_raw(Trim(contrast=1.5), [0.6] * 3)[0] > 0.6
    assert grade_raw(Trim(contrast=1.5), [0.2] * 3)[0] < 0.2


def test_temp_and_tint_move_the_right_channels():
    r, g, b = grade_raw(Trim(temp=0.5), [0.4, 0.4, 0.4])
    assert r > 0.4 and b < 0.4 and g == pytest.approx(0.4, abs=1e-6)
    r, g, b = grade_raw(Trim(tint=0.5), [0.4, 0.4, 0.4])
    assert g < 0.4 and r == pytest.approx(0.4, abs=1e-6) and b == pytest.approx(0.4, abs=1e-6)


def test_zero_saturation_gives_a_grey_picture():
    chain = ColorChain(SLOG3)
    chain.set_trim(Trim(saturation=0.0))
    out = chain.apply([[0.55, 0.40, 0.30]])[0]
    assert np.ptp(out) < 2e-3


def test_exposure_trim_brightens_the_picture():
    chain = ColorChain(SLOG3)
    before = chain.apply([[0.4, 0.4, 0.4]])[0][1]
    chain.set_trim(Trim(exposure=1.0))
    assert chain.apply([[0.4, 0.4, 0.4]])[0][1] > before + 0.03


def test_trim_is_live_and_returns_to_the_same_lut():
    chain = ColorChain(SLOG3)
    neutral = chain.bake(9)
    chain.set_trim(Trim(exposure=0.5, temp=0.2))
    assert np.abs(chain.bake(9) - neutral).max() > 0.01
    chain.set_trim(Trim())
    assert np.array_equal(chain.bake(9), neutral)


# ------------------------------------------------------------------------- looks
def test_identity_cdl_changes_nothing_and_a_real_cdl_does():
    plain = ColorChain(SLOG3).bake(9)
    assert np.array_equal(ColorChain(SLOG3, Look("id", CDL())).bake(9), plain)
    warm = ColorChain(SLOG3, Look("warm", CDL(slope=(1.1, 1.0, 0.9)))).bake(9)
    centre = (9 ** 3) // 2
    assert warm[centre][0] > plain[centre][0] and warm[centre][2] < plain[centre][2]


def test_grading_under_an_identity_file_lut_returns_the_camera_signal(tmp_path):
    path = write_cube(tmp_path / "identity.cube", lattice(17))
    chain = ColorChain(SLOG3, Look("file", lut_file=str(path)), box_range="full")
    codes = np.linspace(0.12, 0.85, 40, dtype=np.float32)
    signal = np.stack([codes, codes * 0.95 + 0.02, codes * 0.9 + 0.04], axis=1)
    out = chain.apply(signal)
    # full-range box: the LUT's picture is placed into legal range on the way out
    assert np.abs(out - (signal * LEGAL_S + LEGAL_O)).max() < 3e-3


def test_file_look_trim_happens_under_the_lut(tmp_path):
    path = write_cube(tmp_path / "identity.cube", lattice(17))
    chain = ColorChain(SLOG3, Look("file", lut_file=str(path)), box_range="full")
    before = chain.apply([[0.4, 0.4, 0.4]])[0][1]
    chain.set_trim(Trim(exposure=1.0))
    assert chain.apply([[0.4, 0.4, 0.4]])[0][1] > before


def test_missing_lut_file_is_reported():
    with pytest.raises(ColorError, match="not found"):
        ColorChain(SLOG3, Look("gone", lut_file="/nowhere/missing.cube"))


def test_gpu_shader_exposes_the_live_controls():
    source = ColorChain(SLOG3).shader_glsl()
    assert "ocio_grading_primary_brightness" in source
    assert "ocio_grading_primary_saturation" in source


# ------------------------------------------------------- accuracy and performance
def test_33_point_lut_tracks_the_exact_math_on_neutrals_and_skin():
    chain = ColorChain(SLOG3)
    lut = chain.bake(33)
    rng = np.random.default_rng(7)
    greys = np.repeat(rng.uniform(0.05, 0.85, (20000, 1)).astype(np.float32), 3, axis=1)
    err = np.abs(apply_lut(lut, greys) - np.clip(chain.apply(greys), 0, 1)).max(axis=1) * 1023
    assert err.max() < 2.5, "greys must stay within about 2 ten-bit codes"
    base = rng.uniform(0.15, 0.70, (20000, 1)).astype(np.float32)
    skin = np.clip(base + rng.normal(0, 0.02, (20000, 3)).astype(np.float32), 0, 1)
    err = np.abs(apply_lut(lut, skin) - np.clip(chain.apply(skin), 0, 1)).max(axis=1) * 1023
    assert np.percentile(err, 99) < 10.0


def test_a_knob_move_bakes_well_inside_a_tenth_of_a_second():
    chain = ColorChain(SLOG3)
    chain.bake(33)
    times = []
    for i in range(10):
        start = time.perf_counter()
        chain.set_trim(Trim(exposure=0.05 * i))
        chain.bake(33)
        times.append(time.perf_counter() - start)
    assert np.median(times) < 0.1
