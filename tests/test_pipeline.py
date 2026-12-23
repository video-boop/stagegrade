"""SDR / HDR / dual pipelines: the data model, the HDR math, the chains and the engine."""
import json
import shutil
import subprocess

import numpy as np
import pytest

from conftest import LUT_SIZE, REPO, SLOG3, show_dict
from stagegrade import hdr
from stagegrade.cli import main
from stagegrade.color import ColorChain, ColorError, pipeline_view
from stagegrade.cube import apply_lut, lattice, read_cube
from stagegrade.engine import Engine
from stagegrade.looks import (CDL, DEFAULT_PIPELINE, HDR_PIPELINES, PIPELINES, LiftGammaGain, Look,
                              Pipeline, SdrTrim, Show, ShowError, Trim)

EXAMPLE = REPO / "examples" / "show.yaml"
LEGAL_S, LEGAL_O = 876.0 / 1023.0, 64.0 / 1023.0
GREY_SLOG3 = 0.41       # roughly an 18% grey card in S-Log3, as a LUT axis value


def grey(lut: np.ndarray, value: float = GREY_SLOG3) -> np.ndarray:
    return apply_lut(lut, np.array([[value, value, value]]))[0]


# ---------------------------------------------------------------- the data model
def test_pipeline_names_and_defaults():
    assert PIPELINES == ("rec709_sdr", "rec2020_hlg", "rec2020_pq", "dual_sdr_hdr")
    assert DEFAULT_PIPELINE == "rec709_sdr" and set(HDR_PIPELINES) < set(PIPELINES)
    p = Pipeline()
    assert p.is_default and not p.is_hdr and not p.is_dual
    assert p.primary == "rec709_sdr" and p.outputs == ("rec709_sdr",)


@pytest.mark.parametrize("mode, primary, outputs, is_hdr", [
    ("rec709_sdr", "rec709_sdr", ("rec709_sdr",), False),
    ("rec2020_hlg", "rec2020_hlg", ("rec2020_hlg",), True),
    ("rec2020_pq", "rec2020_pq", ("rec2020_pq",), True),
    ("dual_sdr_hdr", "rec2020_pq", ("rec2020_pq", "rec709_sdr"), True),
])
def test_pipeline_primary_and_outputs(mode, primary, outputs, is_hdr):
    p = Pipeline(mode=mode)
    assert (p.primary, p.outputs, p.is_hdr, p.is_dual) == (primary, outputs, is_hdr, mode == "dual_sdr_hdr")


def test_dual_pipeline_can_grade_in_hlg():
    p = Pipeline(mode="dual_sdr_hdr", hdr="rec2020_hlg")
    assert p.primary == "rec2020_hlg" and p.outputs == ("rec2020_hlg", "rec709_sdr")


def test_pipeline_parses_a_name_a_mapping_or_nothing():
    assert Pipeline.from_dict(None) == Pipeline()
    assert Pipeline.from_dict("rec2020_hlg") == Pipeline(mode="rec2020_hlg")
    p = Pipeline.from_dict({"mode": "dual_sdr_hdr", "hdr": "rec2020_hlg", "peak_nits": 4000,
                            "sdr_trim": {"rolloff": 0.8, "exposure": -0.5}})
    assert p.mode == "dual_sdr_hdr" and p.peak_nits == 4000.0
    assert p.sdr_trim == SdrTrim(rolloff=0.8, exposure=-0.5)
    assert Pipeline.from_dict(p.to_dict()) == p
    assert Pipeline().to_dict() == {"mode": "rec709_sdr"}


@pytest.mark.parametrize("bad", [
    "rec601", {"mode": "nope"}, {"hdr": "rec709_sdr"}, {"peak_nits": 50}, {"peak_nits": "bright"},
    {"peak_nits": 20000}, {"colour": "yes"}, 7, {"sdr_trim": {"knee": 1}}, {"sdr_trim": [1, 2]},
])
def test_pipeline_rejects_bad_input(bad):
    with pytest.raises(ShowError):
        Pipeline.from_dict(bad)


def test_sdr_trim_clamps_and_round_trips():
    t = SdrTrim(exposure=9, rolloff=-1, saturation=5, lift=1, gamma=0, gain=3)
    assert (t.exposure, t.rolloff, t.saturation, t.lift, t.gamma, t.gain) == (2.0, 0.0, 2.0, 0.2, 0.5, 1.5)
    assert SdrTrim().is_neutral and SdrTrim().to_dict() == {}
    t = SdrTrim(rolloff=0.7, gamma=1.1)
    assert t.to_dict() == {"rolloff": 0.7, "gamma": 1.1}
    assert SdrTrim.from_dict(t.to_dict()) == t
    assert t.adjusted(exposure=0.5).exposure == 0.5 and t.adjusted(exposure=0.5).rolloff == 0.7
    with pytest.raises(ShowError):
        t.adjusted(knee=1)
    with pytest.raises(ShowError):
        SdrTrim(exposure=float("nan"))


def test_lift_gamma_gain_is_an_exact_cdl():
    lgg = LiftGammaGain(lift=(0.02, 0.0, -0.01), gamma=(1.1, 1.0, 0.9), gain=(1.05, 1.0, 0.95))
    cdl = lgg.to_cdl()
    x = np.linspace(0.05, 0.95, 7)
    for ch in range(3):
        direct = (lgg.gain[ch] * (x + lgg.lift[ch] * (1 - x))) ** (1 / lgg.gamma[ch])
        as_cdl = (x * cdl.slope[ch] + cdl.offset[ch]) ** cdl.power[ch]
        assert np.allclose(direct, as_cdl, atol=1e-12)
    assert cdl.sat == 1.0
    assert LiftGammaGain().is_identity and LiftGammaGain().to_cdl().is_identity
    assert LiftGammaGain.from_dict(lgg.to_dict()) == lgg
    with pytest.raises(ShowError):
        LiftGammaGain(gamma=(1.0, 0.0, 1.0))
    with pytest.raises(ShowError):
        LiftGammaGain.from_dict({"lift": [0, 0, 0], "gammma": [1, 1, 1]})


def test_trim_has_a_pivot_that_defaults_to_neutral():
    assert Trim().pivot == 0.0 and Trim().is_neutral
    assert Trim(pivot=9).pivot == 2.0
    assert Trim(pivot=0.5).to_dict() == {"pivot": 0.5}
    assert Trim.from_dict({"exposure": 0.2}).pivot == 0.0


def test_a_look_carries_wheels_and_old_looks_still_load():
    old = Look.from_dict("warm", {"cdl": {"slope": [1.08, 1, 0.92]}})
    assert old.lgg.is_identity and "lgg" not in old.to_dict()
    new = Look.from_dict("wheels", {"lgg": {"gain": [1.1, 1.0, 0.9]}})
    assert new.lgg.gain == (1.1, 1.0, 0.9)
    assert Look.from_dict("wheels", new.to_dict()) == new
    with pytest.raises(ShowError):
        Look.from_dict("bad", {"wheels": {}})


# ------------------------------------------------------------------ the show file
def test_old_show_files_load_and_save_unchanged():
    data = show_dict()
    show = Show.from_dict(data)
    assert show.pipeline.is_default
    saved = show.to_dict()
    assert "pipeline" not in saved
    assert all("sdr_trim" not in entry for scene in saved["scenes"].values() for entry in scene.values())
    assert Show.from_dict(saved).to_dict() == saved


def test_the_example_show_is_still_plain_rec709():
    show = Show.load(EXAMPLE)
    assert show.pipeline == Pipeline()
    assert all(look.lgg.is_identity for look in show.looks.values())


def test_a_show_with_pipeline_wheels_and_sdr_trims_round_trips():
    data = show_dict()
    data["pipeline"] = {"mode": "dual_sdr_hdr", "hdr": "rec2020_hlg", "sdr_trim": {"rolloff": 0.7}}
    data["looks"]["warm"]["lgg"] = {"lift": [0.01, 0, 0], "gamma": [1, 1, 1.05], "gain": [1.02, 1, 0.98]}
    data["scenes"]["praise"]["cam2"]["sdr_trim"] = {"exposure": -0.3}
    data["scenes"]["prayer"]["*"]["trim"]["pivot"] = 0.5
    show = Show.from_dict(data)
    assert show.pipeline.is_dual and show.pipeline.sdr_trim.rolloff == 0.7
    assert show.scene("praise").for_camera("cam2").sdr_trim == SdrTrim(exposure=-0.3)
    assert show.scene("praise").for_camera("cam1").sdr_trim is None
    assert show.scene("prayer").for_camera("cam1").trim.pivot == 0.5
    again = Show.from_dict(show.to_dict())
    assert again.to_dict() == show.to_dict()
    assert again.pipeline == show.pipeline and again.look("warm") == show.look("warm")


def test_show_rejects_unknown_scene_and_pipeline_keys():
    data = show_dict()
    data["scenes"]["praise"]["cam2"]["hdr_trim"] = {}
    with pytest.raises(ShowError, match="unknown keys"):
        Show.from_dict(data)
    data = show_dict()
    data["pipeline"] = "rec2100"
    with pytest.raises(ShowError, match="pipeline must be one of"):
        Show.from_dict(data)


# -------------------------------------------------------------------- HDR math
def test_pq_matches_the_published_code_values():
    # SMPTE ST 2084: 100 nits is 0.5081, 1000 nits is 0.7518, 10000 nits is 1.0.
    assert np.allclose(hdr.pq_encode([0.0, 100.0, 1000.0, 10000.0]), [0.0, 0.5081, 0.7518, 1.0], atol=2e-4)
    assert hdr.pq_encode(203.0) == pytest.approx(0.5807, abs=2e-4)       # BT.2408 reference white
    nits = np.array([0.01, 1.0, 26.0, 203.0, 1000.0, 4000.0])
    assert np.allclose(hdr.pq_decode(hdr.pq_encode(nits)), nits, rtol=1e-6)


def test_hlg_matches_bt2100():
    assert hdr.hlg_oetf(1.0 / 12.0) == pytest.approx(0.5, abs=1e-6)       # the curve's own knee
    assert hdr.hlg_oetf(1.0) == pytest.approx(1.0, abs=1e-6)
    scene = np.array([0.0, 0.01, 1.0 / 12.0, 0.3, 1.0])
    assert np.allclose(hdr.hlg_inverse_oetf(hdr.hlg_oetf(scene)), scene, atol=1e-7)
    # BT.2408: HDR reference white, 203 nits on a 1000 nit display, is the 75% HLG signal.
    assert hdr.nits_to_hlg([203.0, 203.0, 203.0], 1000.0)[0] == pytest.approx(0.75, abs=3e-3)
    rgb = np.array([[120.0, 300.0, 40.0], [5.0, 5.0, 5.0]])
    assert np.allclose(hdr.hlg_to_nits(hdr.nits_to_hlg(rgb, 1000.0), 1000.0), rgb, rtol=1e-5)


def test_transfer_names():
    assert hdr.transfer_of("rec2020_pq") == "pq" and hdr.transfer_of("rec2020_hlg") == "hlg"
    with pytest.raises(ValueError):
        hdr.transfer_of("rec709_sdr")
    with pytest.raises(ValueError):
        hdr.to_nits([0.5, 0.5, 0.5], "gamma")


def test_rec2020_to_rec709_keeps_white_and_expands_primaries():
    assert np.allclose(hdr.REC2020_TO_REC709 @ np.ones(3), np.ones(3), atol=1e-4)
    red = hdr.REC2020_TO_REC709 @ np.array([1.0, 0.0, 0.0])
    assert red[0] > 1.6 and red[1] < 0 and red[2] < 0                    # outside Rec.709
    assert np.allclose(hdr.REC709_TO_REC2020 @ hdr.REC2020_TO_REC709, np.eye(3), atol=1e-9)


def test_gamut_compression_brings_colours_inside_and_leaves_neutrals_alone():
    out_of_gamut = hdr.REC2020_TO_REC709 @ np.array([0.2, 1.0, 0.1])
    assert out_of_gamut.min() < 0
    fixed = hdr.gamut_compress(out_of_gamut)
    assert fixed.min() >= -1e-9
    assert np.dot(fixed, hdr.REC709_LUMA) == pytest.approx(np.dot(out_of_gamut, hdr.REC709_LUMA))
    neutral = np.array([0.4, 0.4, 0.4])
    assert np.allclose(hdr.gamut_compress(neutral), neutral)
    inside = np.array([0.5, 0.4, 0.3])
    assert np.allclose(hdr.gamut_compress(inside), inside)


def test_the_knee_is_linear_below_and_bounded_above():
    for rolloff in (0.0, 0.5, 1.0):
        knee = hdr.knee_start(rolloff)
        below = np.linspace(0.0, knee, 9)
        assert np.allclose(hdr.tone_map(below, rolloff), below)
        above = np.linspace(knee, 60.0, 400)
        mapped = hdr.tone_map(above, rolloff)
        assert np.all(np.diff(mapped) > -1e-12) and mapped.max() <= 1.0 + 1e-9
    assert hdr.knee_start(1.0) < hdr.knee_start(0.0)                      # more roll-off starts earlier
    assert hdr.tone_map(2.0, 1.0) < hdr.tone_map(2.0, 0.0)                # and holds highlights lower


def test_sdr_from_hdr_puts_reference_white_and_grey_where_sdr_expects_them():
    white = hdr.sdr_from_hdr(hdr.pq_encode([203.0, 203.0, 203.0]), "pq")
    assert np.allclose(white, white[0]) and 0.85 < white[0] <= 1.0          # just under the knee's top
    grey_sdr = hdr.sdr_from_hdr(hdr.pq_encode([26.0, 26.0, 26.0]), "pq")
    assert grey_sdr[0] == pytest.approx((26.0 / 203.0) ** (1 / 2.4), abs=1e-4)   # 42.5%: linear part
    hlg = hdr.sdr_from_hdr(hdr.nits_to_hlg([26.0, 26.0, 26.0]), "hlg")
    assert np.allclose(hlg, grey_sdr, atol=1e-4)                            # same light, same SDR
    peak = hdr.sdr_from_hdr(hdr.pq_encode([1000.0, 1000.0, 1000.0]), "pq")
    assert white[0] < peak[0] <= 1.0


def test_the_sdr_trim_pass_moves_only_what_it_names():
    signal = hdr.pq_encode(np.array([[26.0, 26.0, 26.0], [400.0, 400.0, 400.0], [60.0, 20.0, 10.0]]))
    base = hdr.sdr_from_hdr(signal, "pq")
    assert np.all(hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(exposure=0.5))[:2] > base[:2])
    soft = hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(rolloff=1.0))
    assert soft[0] == pytest.approx(base[0], abs=1e-6) and soft[1, 0] < base[1, 0]   # grey holds, highlight eases
    mono = hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(saturation=0.0))
    assert np.allclose(mono[2], mono[2, 0], atol=1e-6) and np.allclose(mono[0], base[0], atol=1e-6)
    assert np.all(hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(lift=0.1)) >= base - 1e-9)
    assert hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(gain=0.8))[1, 0] < base[1, 0]
    assert hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(gamma=1.3))[0, 0] > base[0, 0]
    out = hdr.sdr_from_hdr(signal, "pq", trim=SdrTrim(exposure=2, gain=1.5, lift=0.2, saturation=2))
    assert out.min() >= 0.0 and out.max() <= 1.0


# ------------------------------------------------------------------- the chains
def test_pipeline_view_picks_the_display_and_peak():
    assert pipeline_view("rec709_sdr")[0] == "Rec.1886 Rec.709 - Display"
    display, view = pipeline_view("rec2020_pq", 1000)
    assert display == "Rec.2100-PQ - Display" and "1000 nits" in view and "Rec.2020" in view
    assert "4000 nits" in pipeline_view("rec2020_pq", 4000)[1]
    assert "1000 nits" in pipeline_view("rec2020_pq", 1200)[1]             # nearest peak on offer
    display, view = pipeline_view("rec2020_hlg")
    assert display == "Rec.2100-HLG - Display" and "HDR" in view
    with pytest.raises(ColorError, match="two outputs"):
        pipeline_view("dual_sdr_hdr")
    with pytest.raises(ColorError, match="unknown pipeline"):
        pipeline_view("rec601")


def test_the_default_chain_is_unchanged_by_the_new_arguments():
    plain = ColorChain(SLOG3).bake(LUT_SIZE)
    assert np.array_equal(plain, ColorChain(SLOG3, pipeline="rec709_sdr").bake(LUT_SIZE))
    assert np.array_equal(plain, ColorChain(SLOG3, Look("n", lgg=LiftGammaGain())).bake(LUT_SIZE))
    chain = ColorChain(SLOG3)
    assert chain.pipeline == "rec709_sdr" and not chain.is_hdr
    with pytest.raises(ColorError, match="needs an HDR chain"):
        chain.bake_sdr(LUT_SIZE)


@pytest.mark.parametrize("pipeline", ["rec2020_pq", "rec2020_hlg"])
def test_hdr_chains_bake_an_hdr_signal(pipeline):
    chain = ColorChain(SLOG3, pipeline=pipeline)
    assert chain.is_hdr and chain.display.startswith("Rec.2100")
    lut = chain.bake(LUT_SIZE)
    assert lut.shape == (LUT_SIZE ** 3, 3) and np.isfinite(lut).all()
    assert not np.allclose(lut, ColorChain(SLOG3).bake(LUT_SIZE), atol=1e-3)
    nits = hdr.to_nits(grey(chain.bake(33)), hdr.transfer_of(pipeline))
    assert np.allclose(nits, nits[1], rtol=0.03)                           # grey stays neutral
    assert 8.0 < nits[1] < 40.0                                            # near BT.2408's 26 nit grey card
    bright = hdr.to_nits(grey(chain.bake(33), 0.75), hdr.transfer_of(pipeline))
    assert bright[1] > 203.0                                               # highlights above SDR white


def test_a_higher_peak_lets_highlights_go_brighter():
    top_1k = hdr.pq_decode(ColorChain(SLOG3, pipeline="rec2020_pq", peak_nits=1000).bake(LUT_SIZE).max())
    top_4k = hdr.pq_decode(ColorChain(SLOG3, pipeline="rec2020_pq", peak_nits=4000).bake(LUT_SIZE).max())
    assert 700 < top_1k <= 1050 and top_4k > 1.5 * top_1k


def test_bake_sdr_is_the_tone_mapped_rec709_deliverable():
    chain = ColorChain(SLOG3, pipeline="rec2020_pq")
    master = chain.bake(LUT_SIZE)
    sdr = chain.bake_sdr(LUT_SIZE)
    assert sdr.shape == master.shape and sdr.min() >= 0.0 and sdr.max() <= 1.0
    assert np.allclose(sdr, hdr.sdr_from_hdr(master.astype(np.float64), "pq", 1000.0), atol=1e-6)
    assert np.array_equal(chain.bake(LUT_SIZE), master)                    # the master is untouched
    # The derived picture is a normal SDR exposure: mid grey lands near the direct SDR chain's.
    direct = grey(ColorChain(SLOG3).bake(33))
    derived = grey(chain.bake_sdr(33))
    assert np.allclose(derived, direct, atol=0.12) and np.ptp(derived) < 0.02


def test_bake_sdr_takes_the_sdr_trim_and_leaves_the_master_alone():
    chain = ColorChain(SLOG3, pipeline="rec2020_hlg")
    master = chain.bake(LUT_SIZE)
    base = chain.bake_sdr(LUT_SIZE)
    darker = chain.bake_sdr(LUT_SIZE, SdrTrim(exposure=-1.0))
    assert darker.mean() < base.mean() - 0.02
    assert np.array_equal(chain.bake(LUT_SIZE), master)


def test_full_range_boxes_keep_both_deliverables_in_legal_range():
    chain = ColorChain(SLOG3, pipeline="rec2020_pq", box_range="full")
    for lut in (chain.bake(LUT_SIZE), chain.bake_sdr(LUT_SIZE)):
        assert lut.min() >= LEGAL_O - 1e-6 and lut.max() <= LEGAL_O + LEGAL_S + 1e-6
    legal = ColorChain(SLOG3, pipeline="rec2020_pq")
    centre = np.array([[0.5, 0.5, 0.5]])
    on_axis_full = centre * LEGAL_S + LEGAL_O
    assert np.allclose((apply_lut(chain.bake_sdr(33), on_axis_full) - LEGAL_O) / LEGAL_S,
                       apply_lut(legal.bake_sdr(33), centre), atol=5e-3)


def test_wheels_grade_like_the_cdl_they_stand_for():
    lgg = LiftGammaGain(lift=(0.01, 0.0, -0.01), gamma=(1.05, 1.0, 0.95), gain=(1.04, 1.0, 0.96))
    with_wheels = ColorChain(SLOG3, Look("w", lgg=lgg)).bake(LUT_SIZE)
    as_cdl = ColorChain(SLOG3, Look("c", cdl=lgg.to_cdl())).bake(LUT_SIZE)
    assert np.allclose(with_wheels, as_cdl, atol=1e-5)
    assert not np.allclose(with_wheels, ColorChain(SLOG3).bake(LUT_SIZE), atol=1e-3)
    # Wheels come after the look's CDL, so both act.
    both = ColorChain(SLOG3, Look("b", cdl=CDL(sat=0.0), lgg=LiftGammaGain(gain=(1.1, 1.0, 0.9)))).bake(LUT_SIZE)
    mid = both[(LUT_SIZE ** 3) // 2]
    assert mid[0] > mid[1] > mid[2]


def test_pivot_moves_where_contrast_turns():
    def at(value, trim):
        chain = ColorChain(SLOG3)
        chain.set_trim(trim)
        return grey(chain.bake(33), value)[1]

    assert at(0.41, Trim(pivot=1.0)) == pytest.approx(at(0.41, Trim()), abs=1e-6)     # no contrast, no effect
    low, high = at(0.30, Trim(contrast=1.3)), at(0.30, Trim(contrast=1.3, pivot=-2.0))
    assert high > low                                # a lower pivot leaves more of the picture above it
    assert at(0.41, Trim(contrast=1.3, pivot=1.0)) < at(0.41, Trim(contrast=1.3))


def test_a_file_lut_look_renders_in_hdr(tmp_path):
    from stagegrade.cube import write_cube
    path = write_cube(tmp_path / "film.cube", ColorChain(SLOG3).bake(17), title="film")
    look = Look("film", lut_file=str(path))
    sdr = ColorChain(SLOG3, look, lut_path=path)
    pq = ColorChain(SLOG3, look, lut_path=path, pipeline="rec2020_pq")
    out = pq.bake(LUT_SIZE)
    assert np.isfinite(out).all() and not np.allclose(out, sdr.bake(LUT_SIZE), atol=1e-3)
    assert 5.0 < hdr.pq_decode(grey(pq.bake(33))[1]) < 60.0


# -------------------------------------------------------------------- the engine
def test_engine_starts_in_the_shows_pipeline(show, devices, clock):
    assert Engine(show, devices=devices, clock=clock).pipeline == Pipeline()
    data = show_dict()
    data["pipeline"] = {"mode": "dual_sdr_hdr", "sdr_trim": {"rolloff": 0.8}}
    hdr_show = Show.from_dict(data)
    eng = Engine(hdr_show, devices=devices, clock=clock)
    eng.start("walk-in")
    expected = ColorChain(SLOG3, hdr_show.look("neutral"), pipeline="rec2020_pq").bake(LUT_SIZE)
    assert np.array_equal(devices["cam1"].on_air, expected)
    snap = eng.snapshot()
    assert snap["pipeline"] == {"mode": "dual_sdr_hdr", "primary": "rec2020_pq",
                                "outputs": ["rec2020_pq", "rec709_sdr"], "peak_nits": 1000.0}
    assert snap["cameras"]["cam1"]["sdr_trim"]["rolloff"] == 0.8


def test_snapshot_reports_the_default_pipeline_and_new_trim_fields(engine):
    snap = engine.snapshot()
    assert snap["pipeline"]["mode"] == "rec709_sdr" and snap["pipeline"]["outputs"] == ["rec709_sdr"]
    cam = snap["cameras"]["cam1"]
    assert cam["trim"]["pivot"] == 0.0
    assert cam["sdr_trim"] == {"exposure": 0.0, "rolloff": 0.5, "saturation": 1.0,
                               "lift": 0.0, "gamma": 1.0, "gain": 1.0}


def test_set_pipeline_rebakes_every_camera_and_keeps_the_grade(engine, devices, show):
    engine.recall_scene("praise")
    sdr_on_air = devices["cam1"].on_air.copy()
    pipeline = engine.set_pipeline("rec2020_pq")
    assert pipeline.primary == "rec2020_pq" and engine.show.pipeline is pipeline
    expected = ColorChain(SLOG3, show.look("warm"), pipeline="rec2020_pq").bake(LUT_SIZE)
    assert np.array_equal(devices["cam1"].on_air, expected)
    assert engine.snapshot()["cameras"]["cam2"]["trim"]["exposure"] == 0.25
    assert engine.current_scene == "praise"
    engine.set_pipeline("rec709_sdr")
    assert np.array_equal(devices["cam1"].on_air, sdr_on_air)


def test_switching_to_dual_keeps_the_same_hdr_master_on_air(engine, devices):
    engine.set_pipeline("rec2020_hlg")
    uploads = devices["cam1"].count("upload")
    pipeline = engine.set_pipeline("dual_sdr_hdr")
    assert pipeline.hdr == "rec2020_hlg" and pipeline.outputs == ("rec2020_hlg", "rec709_sdr")
    assert devices["cam1"].count("upload") == uploads          # same primary: nothing to re-send
    engine.set_pipeline("dual_sdr_hdr", hdr="rec2020_pq", peak_nits=4000)
    assert devices["cam1"].count("upload") == uploads + 1
    assert engine.pipeline.peak_nits == 4000.0
    with pytest.raises(ShowError):
        engine.set_pipeline("rec601")


def test_set_pipeline_drops_a_preloaded_scene(engine):
    engine.preload_scene("prayer")
    engine.set_pipeline("rec2020_pq")
    assert engine.snapshot()["preloaded"] is None
    with pytest.raises(ShowError):
        engine.go()


def test_sdr_lut_is_the_second_deliverable(engine, devices, show):
    with pytest.raises(ShowError, match="already Rec.709"):
        engine.sdr_lut("cam1")
    engine.set_pipeline("dual_sdr_hdr")
    chain = ColorChain(SLOG3, show.look("neutral"), pipeline="rec2020_pq")
    assert np.array_equal(engine.sdr_lut("cam1"), chain.bake_sdr(LUT_SIZE))
    on_air = devices["cam1"].on_air.copy()
    engine.sdr_trim("cam1", exposure=-0.5, rolloff=0.9)
    assert np.array_equal(engine.sdr_lut("cam1"), chain.bake_sdr(LUT_SIZE, SdrTrim(exposure=-0.5, rolloff=0.9)))
    assert np.array_equal(devices["cam1"].on_air, on_air)       # the HDR master did not move
    assert engine.snapshot()["cameras"]["cam2"]["sdr_trim"]["exposure"] == 0.0
    engine.sdr_trim("all", saturation=0.9)
    assert engine.snapshot()["cameras"]["cam2"]["sdr_trim"]["saturation"] == 0.9
    engine.reset_sdr_trim("cam1")
    assert engine.snapshot()["cameras"]["cam1"]["sdr_trim"]["exposure"] == 0.0
    with pytest.raises(ShowError):
        engine.sdr_lut("cam9")
    with pytest.raises(ShowError):
        engine.sdr_trim("cam1", knee=1.0)


def test_scenes_carry_sdr_trims(devices, clock):
    data = show_dict()
    data["pipeline"] = {"mode": "dual_sdr_hdr", "sdr_trim": {"rolloff": 0.6}}
    data["scenes"]["praise"]["cam2"]["sdr_trim"] = {"exposure": -0.4}
    eng = Engine(Show.from_dict(data), devices=devices, clock=clock)
    eng.start("walk-in")
    eng.sdr_trim("cam1", gain=0.9)
    eng.recall_scene("praise")
    cams = eng.snapshot()["cameras"]
    assert cams["cam1"]["sdr_trim"]["gain"] == 1.0 and cams["cam1"]["sdr_trim"]["rolloff"] == 0.6
    assert cams["cam2"]["sdr_trim"]["exposure"] == -0.4 and cams["cam2"]["sdr_trim"]["rolloff"] == 0.5
    eng.preload_scene("walk-in")
    eng.go()
    assert eng.snapshot()["cameras"]["cam2"]["sdr_trim"]["exposure"] == 0.0


def test_store_scene_keeps_only_sdr_trims_that_differ(engine):
    engine.set_pipeline("dual_sdr_hdr")
    engine.sdr_trim("cam2", lift=0.05)
    engine.store_scene("kept")
    scene = engine.show.scene("kept")
    assert scene.for_camera("cam1").sdr_trim is None
    assert scene.for_camera("cam2").sdr_trim == SdrTrim(lift=0.05)
    assert "sdr_trim" not in scene.to_dict()["cam1"] and scene.to_dict()["cam2"]["sdr_trim"] == {"lift": 0.05}


def test_update_look_regrades_every_camera_wearing_it(engine, devices, clock, show):
    engine.recall_scene("praise")
    lgg = LiftGammaGain(gain=(1.1, 1.0, 0.9))
    look = engine.update_look("warm", lgg=lgg)
    assert look.cdl == show.look("warm").cdl and engine.show.look("warm").lgg == lgg
    clock.advance(1.0)
    engine.tick()
    expected = ColorChain(SLOG3, look).bake(LUT_SIZE)
    assert np.array_equal(devices["cam1"].on_air, expected)
    cam2 = ColorChain("V-Log V-Gamut", look, box_range="full")
    cam2.set_trim(Trim(exposure=0.25))
    assert np.array_equal(devices["cam2"].on_air, cam2.bake(LUT_SIZE))     # the live trim stayed on
    engine.update_look("warm", cdl=CDL())
    assert engine.show.look("warm").lgg == lgg and engine.show.look("warm").cdl.is_identity
    with pytest.raises(ShowError):
        engine.update_look("nope", cdl=CDL())


def test_update_look_leaves_other_looks_and_drops_a_stale_preload(engine, devices, clock):
    engine.preload_scene("praise")                    # praise wears "warm"
    uploads = devices["cam1"].count("upload")
    engine.update_look("cool", lgg=LiftGammaGain(lift=(0.02, 0.02, 0.02)))
    clock.advance(1.0)
    engine.tick()
    assert devices["cam1"].count("upload") == uploads          # nobody on air wears "cool"
    assert engine.snapshot()["preloaded"] == "praise"
    engine.update_look("warm", lgg=LiftGammaGain(gain=(1.05, 1.0, 1.0)))
    assert engine.snapshot()["preloaded"] is None              # the parked LUT was the old warm


# ----------------------------------------------------------------------- the CLI
def test_bake_cli_writes_hdr_and_dual_cubes(tmp_path, capsys):
    plain, pq = tmp_path / "plain.cube", tmp_path / "pq.cube"
    assert main(["bake", "--size", "9", "--out", str(plain)]) == 0
    assert main(["bake", "--size", "9", "--pipeline", "rec2020_pq", "--out", str(pq)]) == 0
    assert "rec2020_pq" in capsys.readouterr().out
    assert not np.allclose(read_cube(plain), read_cube(pq), atol=1e-3)
    assert not (tmp_path / "pq_sdr.cube").exists()
    dual = tmp_path / "dual.cube"
    assert main(["bake", "--size", "9", "--pipeline", "dual_sdr_hdr", "--hdr", "rec2020_hlg",
                 "--out", str(dual)]) == 0
    out = capsys.readouterr().out
    assert "rec2020_hlg" in out and "tone-mapped rec709_sdr" in out
    chain = ColorChain(SLOG3, pipeline="rec2020_hlg")
    assert np.allclose(read_cube(dual), chain.bake(9), atol=1e-5)
    assert np.allclose(read_cube(tmp_path / "dual_sdr.cube"), chain.bake_sdr(9), atol=1e-5)


def test_bake_cli_pivot_only_matters_with_contrast(tmp_path):
    a, b, c = (tmp_path / n for n in ("a.cube", "b.cube", "c.cube"))
    main(["bake", "--size", "9", "--contrast", "1.2", "--out", str(a)])
    main(["bake", "--size", "9", "--contrast", "1.2", "--pivot", "1", "--out", str(b)])
    main(["bake", "--size", "9", "--pivot", "1", "--out", str(c)])
    assert not np.allclose(read_cube(a), read_cube(b), atol=1e-4)
    plain = tmp_path / "plain.cube"
    main(["bake", "--size", "9", "--out", str(plain)])
    assert np.allclose(read_cube(c), read_cube(plain), atol=1e-6)


def test_check_and_render_follow_the_shows_pipeline(tmp_path, capsys):
    import yaml
    data = show_dict()
    data["pipeline"] = {"mode": "dual_sdr_hdr"}
    path = tmp_path / "hdr.yaml"
    path.write_text(yaml.safe_dump(data))
    assert main(["check", str(path)]) == 0
    assert "dual_sdr_hdr" in capsys.readouterr().out
    out = tmp_path / "out"
    assert main(["render", str(path), "praise", "--out", str(out)]) == 0
    names = sorted(p.name for p in out.iterdir())
    assert names == ["praise_cam1.cube", "praise_cam1_sdr.cube", "praise_cam2.cube", "praise_cam2_sdr.cube"]
    show = Show.from_dict(data)
    chain = ColorChain(SLOG3, show.look("warm"), pipeline="rec2020_pq")
    assert np.allclose(read_cube(out / "praise_cam1.cube"), chain.bake(LUT_SIZE), atol=1e-5)
    assert np.allclose(read_cube(out / "praise_cam1_sdr.cube"), chain.bake_sdr(LUT_SIZE), atol=1e-5)


def test_check_says_nothing_new_about_a_plain_show(capsys):
    assert main(["check", str(EXAMPLE)]) == 0
    assert "pipeline" not in capsys.readouterr().out
    assert lattice(2).shape == (8, 3)


# ------------------------------------------------ the browser preview stays in step
NODE = shutil.which("node")
JS_PIPELINE = (REPO / "preview" / "js" / "pipeline.js").as_uri()


def _node(script: str):
    result = subprocess.run([NODE, "--input-type=module", "-e", script], capture_output=True,
                            text=True, timeout=60, check=False)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_the_preview_encodes_pq_and_hlg_the_same_way():
    nits = [0.0, 0.05, 1.0, 26.0, 100.0, 203.0, 640.0, 1000.0, 4000.0]
    colours = [[26.0, 26.0, 26.0], [203.0, 120.0, 40.0], [900.0, 500.0, 5.0], [0.5, 0.2, 3.0]]
    js = _node(f'import {{ pqEncode, hlgOetf, encodeHdr }} from "{JS_PIPELINE}"; console.log(JSON.stringify({{'
               f"pq: {json.dumps(nits)}.map(pqEncode), hlg: [0, 0.01, 1 / 12, 0.3, 1].map(hlgOetf), "
               f'rgb: {json.dumps(colours)}.map((c) => encodeHdr(c, "hlg", 1000)) }}));')
    assert js["pq"] == pytest.approx(hdr.pq_encode(nits).tolist(), abs=1e-9)
    assert js["hlg"] == pytest.approx(hdr.hlg_oetf([0, 0.01, 1 / 12, 0.3, 1]).tolist(), abs=1e-9)
    assert np.allclose(js["rgb"], hdr.nits_to_hlg(colours, 1000.0), atol=1e-9)


@pytest.mark.skipif(NODE is None, reason="node is not installed")
@pytest.mark.parametrize("transfer", ["pq", "hlg"])
def test_the_preview_derives_the_same_sdr_picture(transfer):
    """hdr.sdr_from_hdr and pipeline.js sdrFromHdr are one algorithm written twice."""
    rng = np.random.default_rng(7)
    signals = np.vstack([rng.uniform(0.0, 0.8, (40, 3)), np.repeat(np.linspace(0, 1, 9), 3).reshape(9, 3),
                         [[0.75, 0.05, 0.05], [0.05, 0.05, 0.75], [0.1, 0.7, 0.1]]])
    trims = [{}, {"exposure": -0.5, "rolloff": 0.9, "saturation": 0.8},
             {"exposure": 0.4, "rolloff": 0.0, "saturation": 1.3, "lift": 0.03, "gamma": 1.15, "gain": 0.95}]
    js = _node(f'import {{ sdrFromHdr, neutralSdrTrim }} from "{JS_PIPELINE}"; '
               f"const signals = {json.dumps(signals.tolist())}; const trims = {json.dumps(trims)}; "
               f'console.log(JSON.stringify(trims.map((t) => signals.map((s) => sdrFromHdr(s, "{transfer}", 1000, '
               f"{{ ...neutralSdrTrim(), ...t }})))));")
    for trim, got in zip(trims, js):
        want = hdr.sdr_from_hdr(signals, transfer, 1000.0, SdrTrim(**trim))
        assert np.allclose(got, want, atol=1e-6), trim
