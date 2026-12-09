import threading
import time

import numpy as np
import pytest

from conftest import LUT_SIZE
from stagegrade.color import ColorChain
from stagegrade.cube import blend
from stagegrade.drivers import DeviceNotSupported, LutDevice, SimDevice
from stagegrade.engine import RETRY_SECONDS, Engine
from stagegrade.looks import ShowError, Trim


def expected(show, camera_id, look, trim=Trim()):
    """What the color core says a camera should have on air."""
    camera = show.camera(camera_id)
    chain = ColorChain(camera.color_space, show.look(look), box_range=camera.box_range)
    chain.set_trim(trim)
    return chain.bake(LUT_SIZE)


def test_start_puts_the_first_scene_on_air(engine, devices, show):
    assert engine.current_scene == "walk-in"
    for cam in ("cam1", "cam2"):
        assert np.array_equal(devices[cam].on_air, expected(show, cam, "neutral"))
        assert devices[cam].count("upload") == 1
    assert engine.snapshot()["cameras"]["cam1"]["online"] is True


def test_start_without_a_scene_uses_the_first_one(show, devices, clock):
    eng = Engine(show, devices=devices, clock=clock)
    eng.start()
    assert eng.current_scene == "walk-in"


def test_recall_loads_the_idle_slot_then_flips(engine, devices, show):
    dev = devices["cam1"]
    before = dev.active
    dev.history.clear()
    engine.recall_scene("praise")
    assert dev.history == [("upload", 1 - before), ("activate", 1 - before)]
    assert np.array_equal(dev.on_air, expected(show, "cam1", "warm"))
    assert np.array_equal(devices["cam2"].on_air, expected(show, "cam2", "warm", Trim(exposure=0.25)))
    assert engine.current_scene == "praise"


def test_single_slot_boxes_are_updated_in_place(show, clock):
    devices = {c: SimDevice(slots=1, lut_size=LUT_SIZE) for c in ("cam1", "cam2")}
    eng = Engine(show, devices=devices, clock=clock)
    eng.start("walk-in")
    eng.recall_scene("prayer")
    assert all(item[1] == 0 for item in devices["cam1"].history if item[0] in ("upload", "activate"))
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "cool", Trim(saturation=0.8)))


def test_a_scene_that_skips_a_camera_leaves_it_alone(engine, devices, show):
    uploads = devices["cam2"].count("upload")
    engine.recall_scene("cam1-only")
    assert devices["cam2"].count("upload") == uploads
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "cool"))
    assert np.array_equal(devices["cam2"].on_air, expected(show, "cam2", "neutral"))


# ------------------------------------------------------------------------- trims
def test_fast_knob_moves_are_coalesced_to_the_box_rate(engine, devices, show, clock):
    dev = devices["cam1"]                     # accepts 10 uploads a second
    start = dev.count("upload")
    for step in range(200):                   # a knob spun for one second at 200 messages/s
        engine.trim("cam1", exposure=step / 200)
        clock.advance(0.005)
        engine.tick()
    assert dev.count("upload") - start <= 11
    clock.advance(0.2)
    engine.tick()
    assert np.array_equal(dev.on_air, expected(show, "cam1", "neutral", Trim(exposure=199 / 200)))
    assert engine.snapshot()["cameras"]["cam1"]["pending_change"] is False


def test_trim_does_not_upload_until_the_box_is_ready(engine, devices, clock):
    dev = devices["cam1"]
    start = dev.count("upload")
    engine.trim("cam1", temp=0.3)
    engine.tick()                             # no time has passed since the last upload
    assert dev.count("upload") == start
    clock.advance(0.11)
    engine.tick()
    assert dev.count("upload") == start + 1


def test_trim_all_links_every_camera(engine, devices, show, clock):
    engine.trim("all", saturation=0.5)
    clock.advance(1)
    engine.tick()
    for cam in ("cam1", "cam2"):
        assert np.array_equal(devices[cam].on_air, expected(show, cam, "neutral", Trim(saturation=0.5)))


def test_nudge_is_relative_and_clamped(engine):
    engine.nudge("cam1", exposure=0.25)
    engine.nudge("cam1", exposure=0.25)
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 0.5
    for _ in range(40):
        engine.nudge("cam1", exposure=0.25)
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 3.0
    with pytest.raises(ShowError, match="unknown trim"):
        engine.nudge("cam1", gamma=0.1)


def test_reset_trim_returns_to_the_look(engine, devices, show, clock):
    engine.trim("cam1", exposure=1.0, temp=0.5)
    clock.advance(1)
    engine.tick()
    engine.reset_trim("cam1")
    clock.advance(1)
    engine.tick()
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "neutral"))


def test_set_look_keeps_the_current_trim(engine, devices, show, clock):
    engine.trim("cam1", exposure=0.5)
    engine.set_look("cam1", "warm")
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "warm", Trim(exposure=0.5)))


# --------------------------------------------------------------- standby and go
def test_preload_parks_the_scene_and_go_only_flips(engine, devices, show):
    dev = devices["cam1"]
    on_air_before, active_before = dev.on_air.copy(), dev.active
    dev.history.clear()
    engine.preload_scene("praise")
    assert dev.history == [("upload", 1 - active_before)]
    assert np.array_equal(dev.on_air, on_air_before), "preload must not change the picture"
    assert engine.snapshot()["preloaded"] == "praise" and engine.current_scene == "walk-in"
    dev.history.clear()
    engine.go()
    assert dev.history == [("activate", 1 - active_before)], "go must not upload anything"
    assert np.array_equal(dev.on_air, expected(show, "cam1", "warm"))
    assert engine.current_scene == "praise" and engine.snapshot()["preloaded"] is None


def test_go_without_a_preload_is_an_error(engine):
    with pytest.raises(ShowError, match="nothing is preloaded"):
        engine.go()


def test_a_trim_between_preload_and_go_does_not_lose_the_cue(engine, devices, show, clock):
    engine.preload_scene("praise")
    engine.trim("cam1", exposure=0.4)         # operator rides the current look
    clock.advance(1)
    engine.tick()                             # this upload overwrites the parked slot
    engine.go()
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "warm"))


def test_preload_on_single_slot_boxes_uploads_on_go(show, clock):
    devices = {c: SimDevice(slots=1, lut_size=LUT_SIZE) for c in ("cam1", "cam2")}
    eng = Engine(show, devices=devices, clock=clock)
    eng.start("walk-in")
    uploads = devices["cam1"].count("upload")
    eng.preload_scene("praise")
    assert devices["cam1"].count("upload") == uploads
    eng.go()
    assert devices["cam1"].count("upload") == uploads + 1
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "warm"))


# ------------------------------------------------------------------------- fades
def test_fade_passes_through_the_midpoint_and_lands_exactly(show, clock):
    devices = {c: SimDevice(lut_size=LUT_SIZE, max_update_hz=30.0) for c in ("cam1", "cam2")}
    eng = Engine(show, devices=devices, clock=clock)
    eng.start("walk-in")
    dev = devices["cam1"]
    a, b = expected(show, "cam1", "neutral"), expected(show, "cam1", "warm")
    start = dev.count("upload")
    eng.recall_scene("praise", fade=2.0)
    assert np.array_equal(dev.on_air, a), "a fade starts from the current picture"
    for _ in range(60):
        clock.advance(1 / 60)
        eng.tick()
    assert np.allclose(dev.on_air, blend(a, b, 0.5), atol=0.02)
    for _ in range(70):
        clock.advance(1 / 60)
        eng.tick()
    assert np.array_equal(dev.on_air, b)
    assert dev.count("upload") - start <= 62, "fade steps are paced to the box rate"
    assert eng.snapshot()["cameras"]["cam1"]["fading"] is False


def test_boxes_that_cannot_stream_cut_instead_of_fading(show, clock):
    devices = {c: SimDevice(lut_size=LUT_SIZE, streaming=False) for c in ("cam1", "cam2")}
    eng = Engine(show, devices=devices, clock=clock)
    eng.start("walk-in")
    eng.recall_scene("praise", fade=5.0)
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "warm"))


def test_trim_during_a_fade_is_applied_when_it_ends(show, clock):
    devices = {c: SimDevice(lut_size=LUT_SIZE, max_update_hz=30.0) for c in ("cam1", "cam2")}
    eng = Engine(show, devices=devices, clock=clock)
    eng.start("walk-in")
    eng.recall_scene("praise", fade=1.0)
    eng.trim("cam1", exposure=0.3)
    for _ in range(80):
        clock.advance(1 / 30)
        eng.tick()
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "warm", Trim(exposure=0.3)))


# ---------------------------------------------------------------------- failures
def test_a_failed_upload_is_retried_and_the_show_recovers(engine, devices, show, clock):
    dev = devices["cam1"]
    good = dev.on_air.copy()
    dev.fail_uploads = 1
    engine.recall_scene("praise")
    snap = engine.snapshot()["cameras"]["cam1"]
    assert snap["online"] is False and "simulated" in snap["error"]
    assert np.array_equal(dev.on_air, good), "a failed upload must leave the old look on air"
    assert np.array_equal(devices["cam2"].on_air, expected(show, "cam2", "warm", Trim(exposure=0.25))), \
        "one bad box must not hold up the others"
    clock.advance(RETRY_SECONDS / 2)
    engine.tick()
    assert np.array_equal(dev.on_air, good)
    clock.advance(RETRY_SECONDS)
    engine.tick()
    assert np.array_equal(dev.on_air, expected(show, "cam1", "warm"))
    assert engine.snapshot()["cameras"]["cam1"]["online"] is True


def test_an_unimplemented_driver_fails_loudly_at_start(show, clock):
    class Stub(LutDevice):
        driver = "stub"

        def upload(self, slot, lut):
            raise DeviceNotSupported("stub: not implemented")

    eng = Engine(show, devices={"cam1": Stub(), "cam2": SimDevice(lut_size=LUT_SIZE)}, clock=clock)
    with pytest.raises(DeviceNotSupported):
        eng.start("walk-in")


# -------------------------------------------------------------------------- misc
def test_store_scene_captures_the_current_state(engine, devices, show, clock):
    engine.recall_scene("praise")
    engine.trim("cam1", temp=0.25)
    scene = engine.store_scene("praise-tweaked")
    assert scene.for_camera("cam1").trim.temp == 0.25 and scene.for_camera("cam2").trim.exposure == 0.25
    engine.recall_scene("walk-in")
    engine.recall_scene("praise-tweaked")
    assert np.array_equal(devices["cam1"].on_air, expected(show, "cam1", "warm", Trim(temp=0.25)))
    assert "praise-tweaked" in show.to_dict()["scenes"]


def test_unknown_names_raise_clear_errors(engine):
    with pytest.raises(ShowError, match="no scene"):
        engine.recall_scene("encore")
    with pytest.raises(ShowError, match="no camera"):
        engine.trim("cam9", exposure=1)
    with pytest.raises(ShowError, match="no look"):
        engine.set_look("cam1", "sepia")


def test_bypass_reaches_the_box(engine, devices):
    engine.set_bypass("cam1", True)
    assert devices["cam1"].bypass is True and devices["cam2"].bypass is False


def test_engine_builds_its_own_devices_from_the_show(show):
    eng = Engine(show)
    eng.start()
    assert eng.cameras["cam1"].device.lut_size == LUT_SIZE
    assert eng.cameras["cam1"].on_air is not None


def test_run_loop_and_control_calls_share_the_engine_safely(show):
    devices = {c: SimDevice(lut_size=LUT_SIZE, max_update_hz=200.0) for c in ("cam1", "cam2")}
    eng = Engine(show, devices=devices)
    eng.start("walk-in")
    stop = threading.Event()
    loop = threading.Thread(target=eng.run, args=(stop, 200.0))
    loop.start()
    try:
        for i in range(60):
            eng.trim("all", exposure=i / 100)
            if i % 20 == 0:
                eng.recall_scene("praise" if i % 40 else "prayer")
            time.sleep(0.002)
        time.sleep(0.1)
    finally:
        stop.set()
        loop.join(timeout=2)
    assert not loop.is_alive()
    assert eng.snapshot()["cameras"]["cam1"]["pending_change"] is False
