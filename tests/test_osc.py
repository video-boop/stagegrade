import time

import numpy as np
import pytest

from stagegrade.osc import OscError, dispatch, serve


def test_scene_messages(engine):
    assert dispatch(engine, "/stagegrade/scene/recall", ["praise"]) == "recall praise fade 0s"
    assert engine.current_scene == "praise"
    dispatch(engine, "/stagegrade/scene/preload", ["prayer"])
    assert engine.snapshot()["preloaded"] == "prayer"
    dispatch(engine, "/stagegrade/go")
    assert engine.current_scene == "prayer"
    dispatch(engine, "/stagegrade/scene/store", ["snapshot-1"])
    assert "snapshot-1" in engine.show.scenes


def test_recall_with_a_fade_time(engine):
    dispatch(engine, "/stagegrade/scene/recall", ["praise", 3])
    assert engine.snapshot()["cameras"]["cam1"]["fading"] is True


def test_camera_messages(engine, devices):
    dispatch(engine, "/stagegrade/cam/cam1/trim/exposure", [0.5])
    dispatch(engine, "/stagegrade/cam/cam1/nudge/exposure", [0.25])
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 0.75
    dispatch(engine, "/stagegrade/cam/all/trim/saturation", [0.9])
    assert engine.snapshot()["cameras"]["cam2"]["trim"]["saturation"] == 0.9
    dispatch(engine, "/stagegrade/cam/cam1/trim/reset")
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 0.0
    dispatch(engine, "/stagegrade/cam/cam2/look", ["cool"])
    assert engine.snapshot()["cameras"]["cam2"]["look"] == "cool"
    dispatch(engine, "/stagegrade/cam/cam1/bypass", [1])
    assert devices["cam1"].bypass is True


@pytest.mark.parametrize("address, args, message", [
    ("/other/go", [], "must start with"),
    ("/stagegrade/dance", [], "unknown address"),
    ("/stagegrade/scene/recall", [], "needs 1 argument"),
    ("/stagegrade/scene/recall", ["encore"], "no scene"),
    ("/stagegrade/cam/cam1/trim/gamma", [1.0], "unknown trim parameter"),
    ("/stagegrade/cam/cam9/trim/exposure", [1.0], "no camera"),
    ("/stagegrade/cam/cam1/trim/exposure", ["loud"], "could not convert"),
    ("/stagegrade/cam/cam1/look", ["sepia"], "no look"),
    ("/stagegrade/go", [], "nothing is preloaded"),
])
def test_bad_messages_are_rejected_without_side_effects(engine, address, args, message):
    before = engine.snapshot()
    with pytest.raises(OscError, match=message):
        dispatch(engine, address, args)
    assert engine.snapshot() == before


def test_messages_arrive_over_udp(engine, devices):
    from pythonosc.udp_client import SimpleUDPClient
    server, thread = serve(engine, "127.0.0.1", 0)
    try:
        port = server.server_address[1]
        client = SimpleUDPClient("127.0.0.1", port)
        client.send_message("/stagegrade/scene/recall", "praise")
        client.send_message("/stagegrade/nonsense", 1)      # must be ignored, not fatal
        client.send_message("/stagegrade/cam/cam1/trim/temp", 0.2)
        deadline = time.time() + 3
        while time.time() < deadline:
            snap = engine.snapshot()
            if snap["scene"] == "praise" and snap["cameras"]["cam1"]["trim"]["temp"] == pytest.approx(0.2):
                break
            time.sleep(0.02)
        snap = engine.snapshot()
        assert snap["scene"] == "praise"
        assert snap["cameras"]["cam1"]["trim"]["temp"] == pytest.approx(0.2)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
