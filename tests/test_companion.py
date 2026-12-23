"""The Companion / control API: the action map, the control surface, HTTP, OSC, the export."""
import json
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request

import numpy as np
import pytest
from pythonosc.osc_message_builder import OscMessageBuilder

from conftest import LUT_SIZE, REPO, SLOG3
from stagegrade import companion
from stagegrade.cli import main
from stagegrade.color import ColorChain
from stagegrade.companion import (ACTIONS, FEEDBACKS, ControlError, ControlSurface, FeedbackPusher,
                                  action, action_for_osc, bind_params, companion_config,
                                  companion_layout, control_map, feedback_messages, handle_request,
                                  nudge_wheel, serve_http)
from stagegrade.looks import CDL, LiftGammaGain, Show
from stagegrade.osc import OscError, dispatch, serve

EXAMPLE = REPO / "examples" / "show.yaml"
REQUIRED_ACTIONS = ["slot/select", "scene/preload", "scene/go", "take", "grade/bypass",
                    "grade/false_color", "grade/reset", "pipeline/toggle_sdr_hdr", "wheel/nudge"]


@pytest.fixture
def surface(engine) -> ControlSurface:
    return ControlSurface(engine)


def luma(rgb) -> float:
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


# ----------------------------------------------------------------- the control map
def test_the_map_has_every_action_a_panel_needs():
    ids = [a.id for a in ACTIONS]
    assert len(set(ids)) == len(ids)
    for needed in REQUIRED_ACTIONS:
        assert needed in ids
    assert {f.id for f in FEEDBACKS} >= {"selected", "program", "scene", "preloaded", "bypass",
                                         "false_color", "pipeline", "monitor"}


def test_every_action_has_an_osc_address_and_an_http_route():
    addresses = set()
    for act in ACTIONS:
        assert act.osc_address.startswith("/stagegrade/")
        assert act.http_method == "POST" and act.http_path == f"/api/v1/action/{act.id}"
        assert action(act.id) is act and action_for_osc(act.osc_address) is act
        addresses.add(act.osc_address)
    assert len(addresses) == len(ACTIONS)
    assert action("scene/go").osc_address == "/stagegrade/go"            # the address the engine always had
    assert action_for_osc("/stagegrade/nope") is None
    with pytest.raises(ControlError, match="unknown action"):
        action("grade/explode")


def test_control_map_is_plain_json():
    data = json.loads(json.dumps(control_map()))
    assert data["osc_prefix"] == "/stagegrade" and data["api_prefix"] == "/api/v1"
    nudge = next(a for a in data["actions"] if a["id"] == "wheel/nudge")
    assert nudge["osc"] == {"address": "/stagegrade/wheel/nudge", "args": ["wheel", "axis", "delta"]}
    assert [p["type"] for p in nudge["params"]] == ["string", "string", "float"]
    assert "lift" in nudge["params"][0]["choices"] and nudge["params"][2]["required"] is True
    bypass = next(a for a in data["actions"] if a["id"] == "grade/bypass")
    assert bypass["params"][0]["default"] == "toggle" and bypass["params"][0]["required"] is False
    selected = next(f for f in data["feedbacks"] if f["id"] == "selected")
    assert selected["osc"]["address"] == "/stagegrade/feedback/selected"
    assert selected["companion_variable"] == "sg_selected"


def test_bind_params_by_name_and_by_position():
    nudge = action("wheel/nudge")
    assert bind_params(nudge, {"wheel": "gain", "axis": "master", "delta": "0.02"}) == {
        "wheel": "gain", "axis": "master", "delta": 0.02}
    assert bind_params(nudge, ["lift", "x", 1]) == {"wheel": "lift", "axis": "x", "delta": 1.0}
    assert bind_params(action("grade/bypass"), None) == {"state": "toggle"}
    assert bind_params(action("take"), []) == {}
    for sent, meant in [(1, "on"), (0.0, "off"), (True, "on"), ("TRUE", "on"), ("0", "off"), ("Toggle", "toggle")]:
        assert bind_params(action("grade/bypass"), [sent]) == {"state": meant}


@pytest.mark.parametrize("action_id, params, message", [
    ("wheel/nudge", {"wheel": "gain", "axis": "master"}, "needs 'delta'"),
    ("wheel/nudge", {"wheel": "hue", "axis": "x", "delta": 0.1}, "must be one of"),
    ("wheel/nudge", {"wheel": "gain", "axis": "z", "delta": 0.1}, "must be one of"),
    ("wheel/nudge", {"wheel": "gain", "axis": "x", "delta": "lots"}, "must be a number"),
    ("wheel/nudge", {"wheel": "gain", "axis": "x", "delta": float("nan")}, "finite"),
    ("wheel/nudge", ["gain", "x", 0.1, "extra"], "takes 3 argument"),
    ("take", {"camera": "cam1"}, "unknown parameter"),
    ("grade/bypass", {"state": "maybe"}, "must be one of"),
    ("slot/select", {}, "needs 'camera'"),
])
def test_bind_params_rejects_bad_input(action_id, params, message):
    with pytest.raises(ControlError, match=message):
        bind_params(action(action_id), params)


def test_nudge_wheel_moves_colour_without_moving_luma():
    start = (1.0, 1.0, 1.0)
    for axis in ("x", "y"):
        moved = nudge_wheel(start, axis, 0.05)
        assert luma(moved) == pytest.approx(1.0, abs=1e-12) and moved != start
    assert nudge_wheel(start, "x", 0.05)[2] > 1.0            # x is Cb: toward blue
    assert nudge_wheel(start, "y", 0.05)[0] > 1.0            # y is Cr: toward red
    assert nudge_wheel(start, "master", 0.1) == pytest.approx((1.1, 1.1, 1.1))
    assert nudge_wheel(start, "g", -0.2) == pytest.approx((1.0, 0.8, 1.0))
    assert nudge_wheel((0.95, 1.0, 1.0), "master", 0.2, 0.0, 1.1) == pytest.approx((1.1, 1.1, 1.1))
    with pytest.raises(ControlError):
        nudge_wheel(start, "hue", 0.1)


# -------------------------------------------------------------- the control surface
def test_surface_starts_on_the_first_camera(surface):
    assert surface.feedback() == {"selected": "cam1", "program": "cam1", "scene": "walk-in", "preloaded": "",
                                  "bypass": False, "false_color": False, "pipeline": "rec709_sdr",
                                  "monitor": "sdr"}


def test_select_and_take(surface):
    assert surface.execute("slot/select", {"camera": "cam2"}) == "select cam2"
    assert surface.feedback()["selected"] == "cam2" and surface.feedback()["program"] == "cam1"
    assert surface.execute("take") == "take cam2"
    assert surface.feedback()["program"] == "cam2"
    with pytest.raises(ControlError, match="no camera"):
        surface.execute("slot/select", ["cam9"])


def test_preload_and_go(surface, engine, devices):
    surface.execute("scene/preload", {"scene": "praise"})
    assert surface.feedback()["preloaded"] == "praise" and surface.feedback()["scene"] == "walk-in"
    uploads = devices["cam1"].count("upload")
    assert surface.execute("scene/go") == "go praise"
    assert devices["cam1"].count("upload") == uploads                 # a slot flip, no upload
    assert surface.feedback() == {**surface.feedback(), "scene": "praise", "preloaded": ""}
    with pytest.raises(ControlError, match="scene/go"):
        surface.execute("scene/go")
    with pytest.raises(ControlError, match="scene/preload"):
        surface.execute("scene/preload", ["no-such-scene"])


def test_bypass_acts_on_the_selected_slot(surface, devices):
    surface.execute("slot/select", ["cam2"])
    assert surface.execute("grade/bypass") == "cam2 bypass on"
    assert devices["cam2"].bypass and not devices["cam1"].bypass
    assert surface.feedback()["bypass"] is True
    surface.execute("slot/select", ["cam1"])
    assert surface.feedback()["bypass"] is False                      # feedback follows the selection
    surface.execute("slot/select", ["cam2"])
    assert surface.execute("grade/bypass", {"state": "on"}) == "cam2 bypass on"
    assert surface.execute("grade/bypass", [0]) == "cam2 bypass off"
    assert not devices["cam2"].bypass


def test_false_colour_is_operator_state_and_never_touches_the_boxes(surface, devices):
    history = [list(d.history) for d in devices.values()]
    assert surface.execute("grade/false_color") == "false colour on"
    assert surface.feedback()["false_color"] is True
    assert surface.execute("grade/false_color", ["off"]) == "false colour off"
    assert [list(d.history) for d in devices.values()] == history


def test_wheel_nudge_edits_the_selected_slots_look(surface, engine, devices, clock):
    engine.recall_scene("praise")                          # both cameras wear "warm"
    before = engine.show.look("warm")
    surface.execute("wheel/nudge", {"wheel": "gain", "axis": "master", "delta": 0.05})
    surface.execute("wheel/nudge", ["lift", "x", 0.01])
    surface.execute("wheel/nudge", ["slope", "r", -0.02])
    look = engine.show.look("warm")
    assert look.lgg.gain == pytest.approx((1.05, 1.05, 1.05))
    assert luma(look.lgg.lift) == pytest.approx(0.0, abs=1e-12) and look.lgg.lift[2] > 0
    assert look.cdl.slope == pytest.approx((before.cdl.slope[0] - 0.02, *before.cdl.slope[1:]))
    assert look.cdl.sat == before.cdl.sat
    clock.advance(1.0)
    engine.tick()
    assert np.array_equal(devices["cam1"].on_air, ColorChain(SLOG3, look).bake(LUT_SIZE))


def test_wheel_nudge_is_clamped(surface, engine):
    for _ in range(4):
        surface.execute("wheel/nudge", ["gamma", "master", -0.5])
    assert engine.show.look("neutral").lgg.gamma == pytest.approx((0.1, 0.1, 0.1))     # never reaches zero
    surface.execute("wheel/nudge", ["offset", "master", 5.0])
    assert engine.show.look("neutral").cdl.offset == (1.0, 1.0, 1.0)


def test_trim_nudge_and_reset(surface, engine):
    surface.execute("trim/nudge", {"param": "exposure", "delta": 0.3})
    surface.execute("trim/nudge", ["pivot", -0.5])
    trim = engine.snapshot()["cameras"]["cam1"]["trim"]
    assert trim["exposure"] == 0.3 and trim["pivot"] == -0.5
    assert engine.snapshot()["cameras"]["cam2"]["trim"]["exposure"] == 0.0
    surface.execute("wheel/nudge", ["gain", "master", 0.1])
    engine.update_look("neutral", cdl=CDL(slope=(1.1, 1.0, 1.0), sat=0.9))
    assert surface.execute("grade/reset", {"scope": "trim"}) == "cam1 reset trim"
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 0.0
    assert not engine.show.look("neutral").lgg.is_identity
    surface.execute("trim/nudge", ["exposure", 0.2])
    assert surface.execute("grade/reset", ["wheels"]) == "cam1 reset wheels"
    look = engine.show.look("neutral")
    assert look.lgg == LiftGammaGain() and look.cdl == CDL(sat=0.9)      # saturation is not a wheel
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 0.2
    surface.execute("grade/reset")
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["exposure"] == 0.0
    with pytest.raises(ControlError):
        surface.execute("trim/nudge", ["hue", 0.1])


def test_toggle_sdr_hdr_switches_a_single_pipeline(surface, engine, devices, show):
    assert surface.execute("pipeline/toggle_sdr_hdr") == "pipeline rec2020_pq"
    assert surface.feedback()["pipeline"] == "rec2020_pq" and surface.feedback()["monitor"] == "hdr"
    assert np.array_equal(devices["cam1"].on_air,
                          ColorChain(SLOG3, show.look("neutral"), pipeline="rec2020_pq").bake(LUT_SIZE))
    assert surface.execute("pipeline/toggle_sdr_hdr") == "pipeline rec709_sdr"
    assert surface.feedback()["monitor"] == "sdr"
    engine.set_pipeline("rec2020_hlg")
    surface.execute("pipeline/toggle_sdr_hdr")
    assert surface.execute("pipeline/toggle_sdr_hdr") == "pipeline rec2020_hlg"     # back to the same primary


def test_toggle_sdr_hdr_flips_the_monitor_in_dual(surface, engine, devices):
    engine.set_pipeline("dual_sdr_hdr")
    uploads = devices["cam1"].count("upload")
    first = surface.execute("pipeline/toggle_sdr_hdr")
    second = surface.execute("pipeline/toggle_sdr_hdr")
    assert {first, second} == {"monitor sdr", "monitor hdr"}
    assert surface.feedback()["pipeline"] == "dual_sdr_hdr"
    assert devices["cam1"].count("upload") == uploads                 # monitoring only


def test_state_is_the_snapshot_plus_the_operator_state(surface):
    state = surface.state()
    assert state["control"] == surface.feedback()
    assert state["scene"] == "walk-in" and "cam1" in state["cameras"]


# ------------------------------------------------------------------------ feedback
def test_feedback_messages_for_panels_and_for_companion():
    values = {"selected": "cam2", "bypass": True, "unknown": 1}
    assert feedback_messages(values, companion=False) == [
        ("/stagegrade/feedback/selected", "cam2"), ("/stagegrade/feedback/bypass", 1)]
    both = feedback_messages(values)
    assert ("/custom-variable/sg_selected/value", "cam2") in both
    assert ("/custom-variable/sg_bypass/value", "1") in both and len(both) == 4


def test_feedback_pusher_sends_everything_once_then_only_changes(surface):
    sent = []
    pusher = FeedbackPusher(surface, lambda address, value: sent.append((address, value)), companion=False)
    assert pusher.poll() == len(FEEDBACKS)
    assert ("/stagegrade/feedback/scene", "walk-in") in sent
    sent.clear()
    assert pusher.poll() == 0
    surface.execute("slot/select", ["cam2"])
    surface.execute("grade/false_color")
    assert pusher.poll() == 2
    assert sent == [("/stagegrade/feedback/selected", "cam2"), ("/stagegrade/feedback/false_color", 1)]


def test_feedback_pusher_survives_a_dead_listener(surface):
    calls = []

    def send(address, value):
        calls.append(address)
        raise OSError("network is unreachable")

    stop = threading.Event()
    thread = threading.Thread(target=FeedbackPusher(surface, send).run, args=(stop, 200.0), daemon=True)
    thread.start()
    time.sleep(0.05)
    stop.set()
    thread.join(timeout=2.0)
    assert not thread.is_alive() and len(calls) >= 2          # it kept trying


# ---------------------------------------------------------------------------- HTTP
def test_http_routes(surface):
    status, body = handle_request(surface, "GET", "/api/v1/feedback")
    assert status == 200 and body == surface.feedback()
    status, body = handle_request(surface, "GET", "/api/v1/actions")
    assert status == 200 and body == control_map()
    status, body = handle_request(surface, "GET", "/api/v1/state/")
    assert status == 200 and body["control"]["selected"] == "cam1"
    status, body = handle_request(surface, "GET", "/api/v1/companion.json")
    assert status == 200 and body["type"] == "page"
    status, body = handle_request(surface, "GET", "/api/v1/companion.json", companion_options={"transport": "http"})
    assert next(iter(body["instances"].values()))["instance_type"] == "generic-http"


def test_http_actions(surface, engine):
    status, body = handle_request(surface, "POST", "/api/v1/action/slot/select", b'{"camera": "cam2"}')
    assert status == 200 and body["ok"] and body["result"] == "select cam2"
    assert body["feedback"]["selected"] == "cam2"
    status, body = handle_request(surface, "POST", "/api/v1/action/trim/nudge?param=exposure&delta=0.25")
    assert status == 200 and engine.snapshot()["cameras"]["cam2"]["trim"]["exposure"] == 0.25
    status, body = handle_request(surface, "POST", "/api/v1/action/take")
    assert status == 200 and body["feedback"]["program"] == "cam2"


@pytest.mark.parametrize("method, target, body, status", [
    ("GET", "/nope", b"", 404),
    ("GET", "/api/v1/nope", b"", 404),
    ("GET", "/api/v1/action/take", b"", 405),
    ("DELETE", "/api/v1/state", b"", 405),
    ("POST", "/api/v1/state", b"", 405),
    ("POST", "/api/v1/action/nope", b"", 400),
    ("POST", "/api/v1/action/slot/select", b"", 400),
    ("POST", "/api/v1/action/slot/select", b"{not json", 400),
    ("POST", "/api/v1/action/slot/select", b'["cam2"]', 400),
    ("POST", "/api/v1/action/slot/select", b'{"camera": "cam9"}', 400),
    ("POST", "/api/v1/action/scene/go", b"", 400),
    ("POST", "/api/v1/action/take", b"\xff\xfe", 400),
])
def test_http_errors_are_json_and_never_raise(surface, method, target, body, status):
    got, payload = handle_request(surface, method, target, body)
    assert got == status and payload["ok"] is False and payload["error"]
    assert surface.feedback()["selected"] == "cam1"


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _call(port: int, method: str, path: str, body: bytes | None = None):
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body, method=method)
    try:
        with urllib.request.urlopen(request, timeout=5) as reply:
            return reply.status, dict(reply.headers), json.loads(reply.read())
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), json.loads(err.read())


def test_http_server_end_to_end(surface, engine):
    port = _free_port()
    server, thread = serve_http(surface, port=port)
    try:
        status, headers, body = _call(port, "GET", "/api/v1/feedback")
        assert status == 200 and body["scene"] == "walk-in"
        assert headers["Content-Type"] == "application/json"
        assert "Access-Control-Allow-Origin" not in headers          # a web page cannot drive it
        status, _, body = _call(port, "POST", "/api/v1/action/scene/preload", b'{"scene": "praise"}')
        assert status == 200 and body["feedback"]["preloaded"] == "praise"
        status, _, body = _call(port, "POST", "/api/v1/action/scene/go", b"")
        assert status == 200 and engine.current_scene == "praise"
        status, _, body = _call(port, "POST", "/api/v1/action/scene/go", b"")
        assert status == 400 and body["ok"] is False
        status, _, body = _call(port, "POST", "/api/v1/action/take", b"x" * (companion.MAX_BODY_BYTES + 1))
        assert status == 413
        status, _, body = _call(port, "GET", "/api/v1/companion.json")
        assert status == 200 and body["version"] == companion.COMPANION_EXPORT_VERSION
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


# ----------------------------------------------------------------------------- OSC
def test_osc_dispatch_routes_operator_actions_to_the_surface(engine, surface):
    assert dispatch(engine, "/stagegrade/slot/select", ["cam2"], surface) == "select cam2"
    assert dispatch(engine, "/stagegrade/take", [], surface) == "take cam2"
    assert dispatch(engine, "/stagegrade/grade/bypass", [1], surface) == "cam2 bypass on"
    assert dispatch(engine, "/stagegrade/grade/false_color", [], surface) == "false colour on"
    dispatch(engine, "/stagegrade/wheel/nudge", ["gain", "master", 0.05], surface)
    assert engine.show.look("neutral").lgg.gain == pytest.approx((1.05, 1.05, 1.05))
    dispatch(engine, "/stagegrade/trim/nudge", ["exposure", 0.5], surface)
    assert engine.snapshot()["cameras"]["cam2"]["trim"]["exposure"] == 0.5
    dispatch(engine, "/stagegrade/grade/reset", ["all"], surface)
    assert engine.show.look("neutral").lgg.is_identity
    assert dispatch(engine, "/stagegrade/pipeline/toggle_sdr_hdr", [], surface) == "pipeline rec2020_pq"


def test_osc_engine_addresses_are_unchanged_with_or_without_a_surface(engine, surface):
    for extra in ((), (surface,)):
        assert dispatch(engine, "/stagegrade/scene/preload", ["prayer"], *extra) == "preload prayer"
        assert dispatch(engine, "/stagegrade/go", [], *extra).startswith("go")
        assert engine.current_scene == "prayer"
        dispatch(engine, "/stagegrade/scene/recall", ["walk-in"], *extra)
    dispatch(engine, "/stagegrade/cam/cam1/trim/pivot", [0.5], surface)
    assert engine.snapshot()["cameras"]["cam1"]["trim"]["pivot"] == 0.5


def test_osc_operator_actions_need_a_surface_and_report_bad_arguments(engine, surface):
    with pytest.raises(OscError, match="needs a control surface"):
        dispatch(engine, "/stagegrade/take")
    with pytest.raises(OscError, match="no camera"):
        dispatch(engine, "/stagegrade/slot/select", ["cam9"], surface)
    with pytest.raises(OscError, match="must be one of"):
        dispatch(engine, "/stagegrade/wheel/nudge", ["hue", "x", 0.1], surface)
    with pytest.raises(OscError):
        dispatch(engine, "/stagegrade/grade/explode", [], surface)


def test_osc_server_shares_one_surface_with_http(engine, surface):
    port = _free_port()
    server, thread = serve(engine, "127.0.0.1", port, surface)
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        for address, args in [("/stagegrade/slot/select", ["cam2"]), ("/stagegrade/take", []),
                              ("/stagegrade/grade/false_color", ["on"])]:
            builder = OscMessageBuilder(address=address)
            for arg in args:
                builder.add_arg(arg)
            sock.sendto(builder.build().dgram, ("127.0.0.1", port))
        deadline = time.time() + 3.0
        while time.time() < deadline and not surface.feedback()["false_color"]:
            time.sleep(0.02)
        sock.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)
    assert handle_request(surface, "GET", "/api/v1/feedback")[1] == {
        **surface.feedback(), "selected": "cam2", "program": "cam2", "false_color": True}


# ------------------------------------------------------------- the Companion export
def _keys(config: dict) -> dict:
    return {(int(r), int(c)): key for r, row in config["page"]["controls"].items() for c, key in row.items()}


def test_companion_export_is_a_version_4_page(show):
    config = companion_config(show)
    assert json.loads(json.dumps(config)) == config
    assert config["version"] == 4 and config["type"] == "page" and config["oldPageNumber"] == 1
    assert config["page"]["name"] == "StageGrade"
    assert config["page"]["gridSize"] == {"minColumn": 0, "maxColumn": 7, "minRow": 0, "maxRow": 3}
    keys = _keys(config)
    assert all(0 <= r <= 3 and 0 <= c <= 7 for r, c in keys)
    assert len(keys) == 2 + 1 + 4 + 2 + 8 + 8          # cameras, SETUP, scenes, GO and TAKE, two full rows
    for key in keys.values():
        assert key["type"] == "button"
        assert set(key["style"]) >= {"text", "size", "color", "bgcolor", "alignment"}
        assert isinstance(key["style"]["color"], int) and isinstance(key["style"]["bgcolor"], int)
        down = key["steps"]["0"]["action_sets"]["down"]
        assert down and key["steps"]["0"]["action_sets"]["up"] == []
        for step in down:
            assert set(step) == {"id", "action", "instance", "delay", "options"}
        for lamp in key["feedbacks"]:
            assert lamp["type"] == "variable_value" and lamp["instance_id"] == "internal"
            assert lamp["options"]["variable"].startswith("internal:custom_sg_")
    ids = [s["id"] for k in keys.values() for s in k["steps"]["0"]["action_sets"]["down"]]
    ids += [f["id"] for k in keys.values() for f in k["feedbacks"]]
    assert len(set(ids)) == len(ids)


def test_companion_osc_keys_fire_the_control_map(show):
    config = companion_config(show, host="10.0.0.20", osc_port=9100)
    (conn_id, conn), = config["instances"].items()
    assert conn["instance_type"] == "generic-osc" and conn["enabled"] is True
    assert conn["config"] == {"host": "10.0.0.20", "port": "9100", "targetPort": "9100",
                              "protocol": "udp", "listen": False}
    keys = _keys(config)
    select = keys[(0, 1)]
    assert select["style"]["text"] == "CAM2\\nTight"
    step, = select["steps"]["0"]["action_sets"]["down"]
    assert step == {"id": "sg-act-0-1", "action": "send_string", "instance": conn_id, "delay": 0,
                    "options": {"path": "/stagegrade/slot/select", "string": "cam2"}}
    assert [f["options"]["value"] for f in select["feedbacks"]] == ["cam2", "cam2"]
    assert select["feedbacks"][0]["options"]["variable"] == "internal:custom_sg_selected"
    assert select["feedbacks"][1]["options"]["variable"] == "internal:custom_sg_program"
    go, = keys[(1, 6)]["steps"]["0"]["action_sets"]["down"]
    assert go["action"] == "send_blank" and go["options"] == {"path": "/stagegrade/go"}
    lift, = keys[(3, 0)]["steps"]["0"]["action_sets"]["down"]
    assert lift["action"] == "send_multiple"
    assert lift["options"] == {"path": "/stagegrade/wheel/nudge", "arguments": "lift master -0.005"}
    # Every OSC key, replayed through the real dispatcher, is a message stagegrade accepts.
    for key in keys.values():
        for step in key["steps"]["0"]["action_sets"]["down"]:
            if step["instance"] != conn_id:
                continue
            assert action_for_osc(step["options"]["path"]) is not None, step


def test_companion_export_keys_run_against_a_live_engine(engine, surface, show):
    """Decode each exported OSC key the way the Generic OSC module sends it, and dispatch it."""
    config = companion_config(show)
    conn_id = next(iter(config["instances"]))
    order = sorted(_keys(config).items())
    fired = 0
    for (row, column), key in order:
        for step in key["steps"]["0"]["action_sets"]["down"]:
            if step["instance"] != conn_id:
                continue
            opts = step["options"]
            if step["action"] == "send_blank":
                args = []
            elif step["action"] == "send_string":
                args = [opts["string"]]
            elif step["action"] == "send_float":
                args = [float(opts["float"])]
            else:
                args = [float(a) if a.lstrip("-").replace(".", "", 1).isdigit() else a
                        for a in opts["arguments"].split(" ")]
            if opts["path"] == "/stagegrade/go" and engine.snapshot()["preloaded"] is None:
                dispatch(engine, "/stagegrade/scene/preload", ["praise"], surface)
            dispatch(engine, opts["path"], args, surface)
            fired += 1
    assert fired == len(order) - 1                 # every key but SETUP, which is Companion-internal


def test_companion_http_keys_post_json(show):
    config = companion_config(show, transport="http", host="10.0.0.20", http_port=9101)
    (conn_id, conn), = config["instances"].items()
    assert conn["instance_type"] == "generic-http"
    assert conn["config"] == {"prefix": "http://10.0.0.20:9101", "rejectUnauthorized": True}
    keys = _keys(config)
    step, = keys[(2, 4)]["steps"]["0"]["action_sets"]["down"]
    assert step["action"] == "post" and step["instance"] == conn_id
    assert step["options"]["url"] == "/api/v1/action/trim/nudge"
    assert step["options"]["contenttype"] == "application/json"
    assert json.loads(step["options"]["body"]) == {"param": "exposure", "delta": -0.1}


def test_companion_http_keys_run_against_the_http_router(surface, show):
    config = companion_config(show, transport="http")
    surface.execute("scene/preload", ["praise"])
    for (row, column), key in sorted(_keys(config).items()):
        for step in key["steps"]["0"]["action_sets"]["down"]:
            if step["action"] != "post":
                continue
            status, body = handle_request(surface, "POST", step["options"]["url"], step["options"]["body"].encode())
            assert status == 200 and body["ok"], (row, column, body)


def test_setup_key_creates_every_feedback_variable(show):
    setup = _keys(companion_config(show))[(0, 7)]
    assert setup["style"]["text"] == "SG\\nSETUP" and setup["feedbacks"] == []
    steps = setup["steps"]["0"]["action_sets"]["down"]
    assert [s["action"] for s in steps] == ["custom_variable_create_value"] * len(FEEDBACKS)
    assert all(s["instance"] == "internal" for s in steps)
    assert [s["options"]["name"] for s in steps] == [f.variable for f in FEEDBACKS]
    by_name = {s["options"]["name"]: s["options"]["value"] for s in steps}
    assert by_name["sg_bypass"] == "0" and by_name["sg_scene"] == ""
    # Every lamp on the page reads a variable SETUP creates and FeedbackPusher keeps current.
    pushed = {address.split("/")[2] for address, _ in feedback_messages({f.id: "" for f in FEEDBACKS})
              if address.startswith("/custom-variable/")}
    lamps = {f["options"]["variable"].removeprefix("internal:custom_")
             for key in _keys(companion_config(show)).values() for f in key["feedbacks"]}
    assert lamps <= set(by_name) == pushed


def test_companion_layout_caps_cameras_and_scenes_to_the_page():
    cameras = [(f"cam{i}", f"Camera {i}") for i in range(1, 12)]
    scenes = [f"scene-{i}" for i in range(1, 12)]
    layout = companion_layout(cameras, scenes)
    assert len({(k["row"], k["column"]) for k in layout}) == len(layout) == 32
    assert sum(1 for k in layout if k.get("action") == "slot/select") == 7
    assert sum(1 for k in layout if k.get("action") == "scene/preload") == 6
    assert _keys(companion_config(cameras=cameras, scenes=scenes))[(0, 7)]["style"]["text"] == "SG\\nSETUP"
    empty = companion_config()
    assert len(_keys(empty)) == 1 + 2 + 16
    with pytest.raises(ControlError, match="transport"):
        companion_config(transport="midi")


def test_the_example_show_exports(tmp_path):
    show = Show.load(EXAMPLE)
    config = companion_config(show)
    texts = [key["style"]["text"] for key in _keys(config).values()]
    for camera in show.cameras:
        assert any(text.startswith(camera.id.upper()) for text in texts)
    for scene in list(show.scenes)[:6]:
        assert scene in texts


# ------------------------------------------------------------------------- the CLI
def test_control_cli_prints_the_map(capsys):
    assert main(["control"]) == 0
    out = capsys.readouterr().out
    for needed in REQUIRED_ACTIONS:
        assert f"`{needed}`" in out
    assert "/stagegrade/feedback/selected" in out and "$(internal:custom_sg_selected)" in out
    assert main(["control", "--format", "json"]) == 0
    assert json.loads(capsys.readouterr().out) == json.loads(json.dumps(control_map()))


def test_companion_config_cli(tmp_path, capsys):
    assert main(["companion-config", str(EXAMPLE)]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert printed == json.loads(json.dumps(companion_config(Show.load(EXAMPLE))))
    out = tmp_path / "stagegrade.companionconfig"
    assert main(["companion-config", str(EXAMPLE), "--transport", "http", "--host", "10.1.1.5",
                 "--http-port", "9200", "--page-name", "Sunday", "--out", str(out)]) == 0
    assert "Import it in Companion" in capsys.readouterr().out
    written = json.loads(out.read_text())
    assert written["page"]["name"] == "Sunday"
    assert next(iter(written["instances"].values()))["config"]["prefix"] == "http://10.1.1.5:9200"
    assert main(["companion-config"]) == 0                        # no show: the generic keys only
    assert len(_keys(json.loads(capsys.readouterr().out))) == 19


# ------------------------------------------------ the browser preview stays in step
NODE = shutil.which("node")
JS_MODULE = (REPO / "preview" / "js" / "companion.js").as_uri()


def _node(script: str) -> dict:
    result = subprocess.run([NODE, "--input-type=module", "-e", script], capture_output=True,
                            text=True, timeout=60, check=False)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_the_preview_has_the_same_control_map():
    js = _node(f'import {{ controlMap }} from "{JS_MODULE}"; console.log(JSON.stringify(controlMap()));')
    assert js == json.loads(json.dumps(control_map()))


@pytest.mark.skipif(NODE is None, reason="node is not installed")
@pytest.mark.parametrize("transport", ["osc", "http"])
def test_the_preview_exports_the_same_companion_file(transport):
    show = Show.load(EXAMPLE)
    cameras = [[c.id, c.name] for c in show.cameras]
    scenes = list(show.scenes)
    options = {"cameras": cameras, "scenes": scenes, "host": "10.0.0.7", "oscPort": 9010,
               "httpPort": 9011, "transport": transport, "pageName": "Parity"}
    js = _node(f'import {{ companionConfig }} from "{JS_MODULE}"; '
               f"console.log(JSON.stringify(companionConfig({json.dumps(options)})));")
    py = companion_config(show, host="10.0.0.7", osc_port=9010, http_port=9011, transport=transport,
                          page_name="Parity")
    assert js == json.loads(json.dumps(py))


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_the_preview_nudges_wheels_the_same_way():
    cases = [[[1.0, 1.0, 1.0], "x", 0.03], [[0.0, 0.01, -0.02], "y", -0.015], [[1.2, 0.9, 1.0], "master", 0.1],
             [[1.0, 1.0, 1.0], "g", -0.25], [[3.95, 4.0, 3.9], "master", 0.2]]
    js = _node(f'import {{ nudgeWheel }} from "{JS_MODULE}"; '
               f"console.log(JSON.stringify({json.dumps(cases)}.map(([rgb, axis, d]) => nudgeWheel(rgb, axis, d, 0, 4))));")
    for (rgb, axis, delta), got in zip(cases, js):
        assert got == pytest.approx(nudge_wheel(rgb, axis, delta, 0.0, 4.0), abs=1e-12)
