"""Companion / Control API: the operator-level actions a panel fires, and what it reads back.

``stagegrade.osc`` addresses the engine directly (this camera, this trim). A button
panel thinks one level higher: *select* a slot, *take* it, nudge the wheel of whatever
is selected. This module holds that layer, with no network code of its own:

* ``ACTIONS`` and ``FEEDBACKS`` are the control map: every action a surface can fire
  and every state value it can show, each with its OSC address and its HTTP route.
* ``ControlSurface`` keeps the small amount of operator state the engine does not
  (selected slot, program slot, false colour, which deliverable is monitored) and
  turns an action into engine calls.
* ``companion_config`` writes a Bitfocus Companion page export whose buttons fire the
  actions over OSC or HTTP.
* ``serve_http`` exposes the same map as a small REST API, and ``FeedbackPusher`` sends
  changes back out over OSC.

Action map (``stagegrade control`` prints this from the code):

    slot/select            camera                    select the slot the controls act on
    scene/preload          scene                     standby a scene
    scene/go                                         take the preloaded scene
    take                                             selected slot to program
    grade/bypass           [on|off|toggle]           box bypass on the selected slot
    grade/false_color      [on|off|toggle]           false colour on the monitor
    grade/reset            [trim|wheels|all]         reset the selected slot's grade
    pipeline/toggle_sdr_hdr                          flip SDR / HDR
    wheel/nudge            wheel axis delta          move a colour wheel
    trim/nudge             param delta               move a live trim

Over OSC an action is ``/stagegrade/<id>`` with its parameters as arguments in order
(``scene/go`` keeps its original address, ``/stagegrade/go``). Over HTTP it is
``POST /api/v1/action/<id>`` with the parameters as a JSON object.

Neither transport has authentication. Keep them on a private control network; the HTTP
server binds to 127.0.0.1 unless told otherwise.
"""
from __future__ import annotations

import json
import logging
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Iterable, Mapping, Sequence
from urllib.parse import parse_qsl, urlsplit

from .drivers import DeviceError
from .engine import Engine
from .looks import CDL, TRIM_RANGES, LiftGammaGain, Show, ShowError

log = logging.getLogger("stagegrade.companion")

OSC_PREFIX = "/stagegrade"
API_PREFIX = "/api/v1"
DEFAULT_OSC_PORT = 9000
DEFAULT_HTTP_PORT = 9001
COMPANION_OSC_PORT = 12321          # Companion's own OSC listener, for feedback
MAX_BODY_BYTES = 64 * 1024

TOGGLE_CHOICES = ("toggle", "on", "off")
RESET_SCOPES = ("all", "trim", "wheels")
WHEELS = ("offset", "power", "slope", "lift", "gamma", "gain")
WHEEL_AXES = ("x", "y", "master", "r", "g", "b")

# Where each wheel lives on a look, its neutral value, and the range a nudge may reach.
_WHEEL_FIELDS: dict[str, tuple[str, float, float, float]] = {
    "offset": ("cdl", 0.0, -1.0, 1.0),
    "power": ("cdl", 1.0, 0.1, 4.0),
    "slope": ("cdl", 1.0, 0.0, 4.0),
    "lift": ("lgg", 0.0, -1.0, 1.0),
    "gamma": ("lgg", 1.0, 0.1, 4.0),
    "gain": ("lgg", 1.0, 0.0, 4.0),
}

# A wheel's puck moves colour without moving luma. x is Cb (toward blue), y is Cr
# (toward red), using the Rec.709 colour-difference weights, as a vectorscope does.
_LUMA_R, _LUMA_G, _LUMA_B = 0.2126, 0.7152, 0.0722
_CR_TO_R = 2.0 * (1.0 - _LUMA_R)
_CB_TO_B = 2.0 * (1.0 - _LUMA_B)


class ControlError(ValueError):
    """An action was unknown, badly formed, or could not be applied."""


# ------------------------------------------------------------------ the control map
@dataclass(frozen=True)
class Param:
    name: str
    kind: str                         # "string" or "float"
    description: str
    default: Any = None               # None means the parameter is required
    choices: tuple[str, ...] = ()

    @property
    def required(self) -> bool:
        return self.default is None

    def to_dict(self) -> dict:
        out: dict = {"name": self.name, "type": self.kind, "required": self.required,
                     "description": self.description}
        if not self.required:
            out["default"] = self.default
        if self.choices:
            out["choices"] = list(self.choices)
        return out


@dataclass(frozen=True)
class Action:
    id: str
    label: str
    description: str
    params: tuple[Param, ...] = ()
    osc: str = ""                     # set only when the address is not /stagegrade/<id>

    @property
    def osc_address(self) -> str:
        return self.osc or f"{OSC_PREFIX}/{self.id}"

    @property
    def http_method(self) -> str:
        return "POST"

    @property
    def http_path(self) -> str:
        return f"{API_PREFIX}/action/{self.id}"

    def to_dict(self) -> dict:
        return {"id": self.id, "label": self.label, "description": self.description,
                "params": [p.to_dict() for p in self.params],
                "osc": {"address": self.osc_address, "args": [p.name for p in self.params]},
                "http": {"method": self.http_method, "path": self.http_path}}


@dataclass(frozen=True)
class Feedback:
    id: str
    label: str
    kind: str                         # "string" or "bool"
    description: str

    @property
    def osc_address(self) -> str:
        return f"{OSC_PREFIX}/feedback/{self.id}"

    @property
    def variable(self) -> str:
        """The Companion custom variable this feedback is pushed into."""
        return f"sg_{self.id}"

    def to_dict(self) -> dict:
        return {"id": self.id, "label": self.label, "type": self.kind,
                "description": self.description,
                "osc": {"address": self.osc_address},
                "http": {"method": "GET", "path": f"{API_PREFIX}/feedback", "key": self.id},
                "companion_variable": self.variable}


ACTIONS: tuple[Action, ...] = (
    Action("slot/select", "Select slot",
           "Select the camera slot that trims, wheels, bypass and take act on.",
           (Param("camera", "string", "Camera id from the show file."),)),
    Action("scene/preload", "Preload scene",
           "Standby: bake a scene and park it in the idle LUT slots.",
           (Param("scene", "string", "Scene name from the show file."),)),
    Action("scene/go", "Go",
           "Take the preloaded scene. On two-slot boxes this is only a slot flip.",
           osc=f"{OSC_PREFIX}/go"),
    Action("take", "Take",
           "Send the selected slot to program (the tally follows)."),
    Action("grade/bypass", "Bypass",
           "Box bypass on the selected slot: the camera signal passes ungraded.",
           (Param("state", "string", "on, off or toggle.", "toggle", TOGGLE_CHOICES),)),
    Action("grade/false_color", "False colour",
           "Exposure false colour on the operator monitor. The on-air LUT is not touched.",
           (Param("state", "string", "on, off or toggle.", "toggle", TOGGLE_CHOICES),)),
    Action("grade/reset", "Reset grade",
           "Reset the selected slot: its live trim, its look's colour wheels, or both.",
           (Param("scope", "string", "all, trim or wheels.", "all", RESET_SCOPES),)),
    Action("pipeline/toggle_sdr_hdr", "SDR / HDR",
           "In the dual pipeline, flip the monitored deliverable between HDR and SDR. "
           "In a single pipeline, switch between Rec.709 SDR and the HDR primary."),
    Action("wheel/nudge", "Nudge wheel",
           "Move one colour wheel of the selected slot's look by a relative amount.",
           (Param("wheel", "string", "Which wheel.", choices=WHEELS),
            Param("axis", "string", "x and y move the puck, master the ring, r g b one channel.",
                  choices=WHEEL_AXES),
            Param("delta", "float", "Signed step, for example 0.01."))),
    Action("trim/nudge", "Nudge trim",
           "Move one live trim of the selected slot by a relative amount.",
           (Param("param", "string", "Which trim.", choices=tuple(TRIM_RANGES)),
            Param("delta", "float", "Signed step, for example 0.1."))),
)

FEEDBACKS: tuple[Feedback, ...] = (
    Feedback("selected", "Selected slot", "string", "Camera id the controls act on."),
    Feedback("program", "Program slot", "string", "Camera id that was last taken to program."),
    Feedback("scene", "Scene on air", "string", "Name of the current scene."),
    Feedback("preloaded", "Scene in standby", "string", "Name of the preloaded scene, or empty."),
    Feedback("bypass", "Bypass", "bool", "True while the selected slot's box is bypassed."),
    Feedback("false_color", "False colour", "bool", "True while false colour is on the monitor."),
    Feedback("pipeline", "Pipeline", "string", "rec709_sdr, rec2020_hlg, rec2020_pq or dual_sdr_hdr."),
    Feedback("monitor", "Monitored deliverable", "string", "hdr or sdr."),
)

_ACTIONS_BY_ID = {a.id: a for a in ACTIONS}
_ACTIONS_BY_OSC = {a.osc_address: a for a in ACTIONS}


def action(action_id: str) -> Action:
    try:
        return _ACTIONS_BY_ID[action_id]
    except KeyError:
        raise ControlError(f"unknown action {action_id!r}; have {sorted(_ACTIONS_BY_ID)}") from None


def action_for_osc(address: str) -> Action | None:
    """The action an OSC address fires, or None if the address is not in the map."""
    return _ACTIONS_BY_OSC.get(address.rstrip("/"))


def control_map() -> dict:
    """The whole action and feedback map as plain data."""
    return {"osc_prefix": OSC_PREFIX, "api_prefix": API_PREFIX,
            "actions": [a.to_dict() for a in ACTIONS],
            "feedbacks": [f.to_dict() for f in FEEDBACKS]}


def bind_params(act: Action, params: Mapping[str, Any] | Sequence[Any] | None) -> dict:
    """Check and convert an action's parameters.

    ``params`` is a mapping by name (HTTP) or a sequence in order (OSC arguments).
    """
    if params is None:
        params = {}
    if not isinstance(params, Mapping):
        values = list(params)
        if len(values) > len(act.params):
            raise ControlError(f"{act.id} takes {len(act.params)} argument(s), got {len(values)}")
        params = {p.name: v for p, v in zip(act.params, values)}
    unknown = set(params) - {p.name for p in act.params}
    if unknown:
        raise ControlError(f"{act.id}: unknown parameter(s) {sorted(unknown)}")
    out: dict = {}
    for p in act.params:
        value = params.get(p.name, p.default)
        if value is None:
            raise ControlError(f"{act.id} needs {p.name!r}")
        if p.kind == "float":
            try:
                value = float(value)
            except (TypeError, ValueError):
                raise ControlError(f"{act.id}: {p.name} must be a number, got {value!r}") from None
            if value != value or value in (float("inf"), float("-inf")):
                raise ControlError(f"{act.id}: {p.name} must be a finite number")
        else:
            value = _as_choice(value) if p.choices == TOGGLE_CHOICES else str(value)
            if p.choices and value not in p.choices:
                raise ControlError(f"{act.id}: {p.name} must be one of {list(p.choices)}, got {value!r}")
        out[p.name] = value
    return out


def _as_choice(value: Any) -> str:
    """Panels send toggles many ways: "on", 1, 1.0, True. Normalise them."""
    if isinstance(value, bool):
        return "on" if value else "off"
    if isinstance(value, (int, float)):
        return "on" if value else "off"
    text = str(value).strip().lower()
    return {"1": "on", "true": "on", "0": "off", "false": "off"}.get(text, text)


def nudge_wheel(rgb: Sequence[float], axis: str, delta: float,
                lo: float = float("-inf"), hi: float = float("inf")) -> tuple[float, float, float]:
    """Move a wheel's R, G, B triple along one axis, clamped to ``lo``..``hi``.

    ``master`` moves all three together. ``r``, ``g`` and ``b`` move one channel.
    ``x`` and ``y`` are the puck: they add a colour offset with zero Rec.709 luma, so a
    balance move does not change exposure.
    """
    r, g, b = (float(v) for v in rgb)
    if axis == "master":
        r, g, b = r + delta, g + delta, b + delta
    elif axis == "r":
        r += delta
    elif axis == "g":
        g += delta
    elif axis == "b":
        b += delta
    elif axis in ("x", "y"):
        d_r = _CR_TO_R * delta if axis == "y" else 0.0
        d_b = _CB_TO_B * delta if axis == "x" else 0.0
        d_g = -(_LUMA_R * d_r + _LUMA_B * d_b) / _LUMA_G
        r, g, b = r + d_r, g + d_g, b + d_b
    else:
        raise ControlError(f"unknown wheel axis {axis!r}; expected one of {list(WHEEL_AXES)}")
    return (min(hi, max(lo, r)), min(hi, max(lo, g)), min(hi, max(lo, b)))


# -------------------------------------------------------------- the control surface
class ControlSurface:
    """Operator state on top of an engine, and the one place actions are applied."""

    def __init__(self, engine: Engine) -> None:
        self.engine = engine
        ids = list(engine.cameras)
        self.selected = ids[0]
        self.program = ids[0]
        self.false_color = False
        self.monitor = "hdr" if engine.pipeline.is_hdr else "sdr"
        self.bypass: dict[str, bool] = {cid: False for cid in ids}
        self._lock = threading.RLock()

    # ---- actions ----------------------------------------------------------------
    def execute(self, action_id: str, params: Mapping[str, Any] | Sequence[Any] | None = None) -> str:
        """Apply one action. Returns a short description of what it did."""
        act = action(action_id)
        args = bind_params(act, params)
        with self._lock:
            try:
                return getattr(self, "_do_" + act.id.replace("/", "_"))(**args)
            except ControlError:
                raise
            except (ShowError, DeviceError) as exc:
                raise ControlError(f"{act.id}: {exc}") from exc

    def _do_slot_select(self, camera: str) -> str:
        if camera not in self.engine.cameras:
            raise ControlError(f"slot/select: no camera {camera!r}; have {sorted(self.engine.cameras)}")
        self.selected = camera
        return f"select {camera}"

    def _do_scene_preload(self, scene: str) -> str:
        self.engine.preload_scene(scene)
        return f"preload {scene}"

    def _do_scene_go(self) -> str:
        self.engine.go()
        return f"go {self.engine.current_scene}"

    def _do_take(self) -> str:
        self.program = self.selected
        return f"take {self.program}"

    def _do_grade_bypass(self, state: str) -> str:
        on = (not self.bypass[self.selected]) if state == "toggle" else state == "on"
        self.engine.set_bypass(self.selected, on)
        self.bypass[self.selected] = on
        return f"{self.selected} bypass {'on' if on else 'off'}"

    def _do_grade_false_color(self, state: str) -> str:
        self.false_color = (not self.false_color) if state == "toggle" else state == "on"
        return f"false colour {'on' if self.false_color else 'off'}"

    def _do_grade_reset(self, scope: str) -> str:
        if scope in ("all", "trim"):
            self.engine.reset_trim(self.selected)
            self.engine.reset_sdr_trim(self.selected)
        if scope in ("all", "wheels"):
            look = self._selected_look()
            self.engine.update_look(look.name, cdl=CDL(sat=look.cdl.sat), lgg=LiftGammaGain())
        return f"{self.selected} reset {scope}"

    def _do_pipeline_toggle_sdr_hdr(self) -> str:
        pipeline = self.engine.pipeline
        if pipeline.is_dual:
            self.monitor = "sdr" if self.monitor == "hdr" else "hdr"
            return f"monitor {self.monitor}"
        pipeline = self.engine.set_pipeline(pipeline.hdr if pipeline.mode == "rec709_sdr" else "rec709_sdr")
        self.monitor = "hdr" if pipeline.is_hdr else "sdr"
        return f"pipeline {pipeline.mode}"

    def _do_wheel_nudge(self, wheel: str, axis: str, delta: float) -> str:
        owner, _, lo, hi = _WHEEL_FIELDS[wheel]
        look = self._selected_look()
        if owner == "cdl":
            values = nudge_wheel(getattr(look.cdl, wheel), axis, delta, lo, hi)
            cdl = CDL(**{**{k: getattr(look.cdl, k) for k in ("slope", "offset", "power", "sat")},
                         wheel: values})
            self.engine.update_look(look.name, cdl=cdl)
        else:
            values = nudge_wheel(getattr(look.lgg, wheel), axis, delta, lo, hi)
            lgg = LiftGammaGain(**{**{k: getattr(look.lgg, k) for k in ("lift", "gamma", "gain")},
                                   wheel: values})
            self.engine.update_look(look.name, lgg=lgg)
        return f"{look.name} {wheel} {axis} {delta:+g}"

    def _do_trim_nudge(self, param: str, delta: float) -> str:
        self.engine.nudge(self.selected, **{param: delta})
        return f"{self.selected} nudge {param} {delta:+g}"

    def _selected_look(self):
        look = self.engine.cameras[self.selected].look
        if look is None:
            raise ControlError(f"camera {self.selected!r} has no look yet")
        return look

    # ---- feedback ---------------------------------------------------------------
    def feedback(self) -> dict:
        """Every feedback value, keyed by feedback id."""
        with self._lock:
            return {
                "selected": self.selected,
                "program": self.program,
                "scene": self.engine.current_scene or "",
                "preloaded": self.engine.preloaded_scene or "",
                "bypass": self.bypass[self.selected],
                "false_color": self.false_color,
                "pipeline": self.engine.pipeline.mode,
                "monitor": self.monitor,
            }

    def state(self) -> dict:
        """The engine snapshot with the operator state alongside it."""
        with self._lock:
            return {**self.engine.snapshot(), "control": self.feedback()}


# ------------------------------------------------------------------- feedback push
def feedback_messages(values: Mapping[str, Any], *, companion: bool = True) -> list[tuple[str, Any]]:
    """The OSC messages that report a set of feedback values.

    Every value goes to ``/stagegrade/feedback/<id>``. With ``companion`` set, each is
    also sent as ``/custom-variable/sg_<id>/value``, which Companion's own OSC listener
    (port 12321) stores in the custom variable of that name. Booleans are sent as 1 or 0.
    """
    by_id = {f.id: f for f in FEEDBACKS}
    out: list[tuple[str, Any]] = []
    for key, value in values.items():
        fb = by_id.get(key)
        if fb is None:
            continue
        wire = int(value) if isinstance(value, bool) else value
        out.append((fb.osc_address, wire))
        if companion:
            out.append((f"/custom-variable/{fb.variable}/value", str(wire)))
    return out


class FeedbackPusher:
    """Sends feedback over OSC, and only what changed since the last call."""

    def __init__(self, surface: ControlSurface, send: Callable[[str, Any], None], *,
                 companion: bool = True) -> None:
        self.surface = surface
        self.send = send
        self.companion = companion
        self._last: dict = {}

    def poll(self) -> int:
        """Send every value that changed. Returns how many messages went out."""
        now = self.surface.feedback()
        changed = {k: v for k, v in now.items() if self._last.get(k, _UNSENT) != v}
        messages = feedback_messages(changed, companion=self.companion)
        for address, value in messages:
            self.send(address, value)
        self._last = now
        return len(messages)

    def run(self, stop: threading.Event, hz: float = 10.0) -> None:
        while not stop.is_set():
            try:
                self.poll()
            except OSError as exc:              # the listener is down; keep the show running
                log.warning("feedback not sent: %s", exc)
            stop.wait(1.0 / hz)


_UNSENT = object()


# --------------------------------------------------------------------- HTTP / REST
def handle_request(surface: ControlSurface, method: str, target: str, body: bytes = b"",
                   companion_options: Mapping[str, Any] | None = None) -> tuple[int, dict]:
    """Route one HTTP request. Returns (status, JSON-ready body). No sockets here.

        GET  /api/v1/state            engine snapshot plus operator state
        GET  /api/v1/feedback         feedback values by id
        GET  /api/v1/actions          the action and feedback map
        GET  /api/v1/companion.json   a Companion page export for this show
        POST /api/v1/action/<id>      fire an action; parameters as a JSON object
    """
    url = urlsplit(target)
    path = url.path.rstrip("/")
    if not path.startswith(API_PREFIX):
        return 404, {"ok": False, "error": f"unknown path {url.path}; the API lives under {API_PREFIX}"}
    route = path[len(API_PREFIX):]
    if method == "GET":
        if route == "/state":
            return 200, surface.state()
        if route == "/feedback":
            return 200, surface.feedback()
        if route == "/actions":
            return 200, control_map()
        if route == "/companion.json":
            return 200, companion_config(surface.engine.show, **dict(companion_options or {}))
        if route.startswith("/action/"):
            return 405, {"ok": False, "error": "actions are fired with POST"}
        return 404, {"ok": False, "error": f"unknown path {url.path}"}
    if method == "POST" and route.startswith("/action/"):
        params: dict = dict(parse_qsl(url.query))
        if body.strip():
            try:
                parsed = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                return 400, {"ok": False, "error": f"the body is not JSON: {exc}"}
            if not isinstance(parsed, dict):
                return 400, {"ok": False, "error": "the body must be a JSON object of parameters"}
            params.update(parsed)
        try:
            result = surface.execute(route[len("/action/"):], params)
        except ControlError as exc:
            return 400, {"ok": False, "error": str(exc)}
        return 200, {"ok": True, "result": result, "feedback": surface.feedback()}
    return 405, {"ok": False, "error": f"{method} is not supported on {url.path}"}


def serve_http(surface: ControlSurface, host: str = "127.0.0.1", port: int = DEFAULT_HTTP_PORT,
               companion_options: Mapping[str, Any] | None = None):
    """Start the REST API in a background thread. Returns (server, thread).

    There is no authentication and no CORS header, so a web page in a browser cannot
    drive it. Bind it to a private control network only.
    """

    class Handler(BaseHTTPRequestHandler):
        server_version = "stagegrade"

        def _reply(self, status: int, payload: dict) -> None:
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _handle(self, method: str) -> None:
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if length < 0 or length > MAX_BODY_BYTES:
                self._reply(413, {"ok": False, "error": f"body must be at most {MAX_BODY_BYTES} bytes"})
                return
            body = self.rfile.read(length) if length else b""
            try:
                status, payload = handle_request(surface, method, self.path, body, companion_options)
            except Exception:                     # a bad request must never stop the show
                log.exception("error handling %s %s", method, self.path)
                status, payload = 500, {"ok": False, "error": "internal error; see the stagegrade log"}
            self._reply(status, payload)

        def do_GET(self) -> None:                 # noqa: N802 (http.server naming)
            self._handle("GET")

        def do_POST(self) -> None:                # noqa: N802
            self._handle("POST")

        def log_message(self, fmt: str, *args) -> None:
            log.info("%s %s", self.address_string(), fmt % args)

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, name="stagegrade-http", daemon=True)
    thread.start()
    return server, thread


# --------------------------------------------------------- Bitfocus Companion export
# A Companion "page" export (the .companionconfig file that Import / Export reads).
# The layout fills a Stream Deck XL, 8 columns by 4 rows:
#
#   row 0   one slot/select key per camera (up to seven), then SETUP at the right
#   row 1   one scene/preload key per scene (up to six), then GO and TAKE
#   row 2   BYPASS, FALSE COLOUR, RESET, SDR/HDR, exposure and saturation nudges
#   row 3   master nudges for lift, gamma and gain, then temp
#
# The file is export version 4, the format Companion 3.2 to 3.4 writes. Later releases
# (3.5, 4.x) upgrade it on import; 3.0 and 3.1 refuse it as too new.
#
# Key lamps read Companion custom variables named sg_<feedback id>. A page export
# cannot create variables, so the SETUP key does it: press it once after importing.
# stagegrade then keeps them current over OSC (see FeedbackPusher).
#
# preview/js/companion.js builds the same file in the browser; tests keep them equal.
COMPANION_EXPORT_VERSION = 4
COMPANION_COLUMNS = 8
COMPANION_ROWS = 4
COMPANION_MAX_CAMERAS = COMPANION_COLUMNS - 1
COMPANION_MAX_SCENES = COMPANION_COLUMNS - 2
TRANSPORTS = ("osc", "http")
OSC_CONNECTION_ID = "stagegrade-osc"
HTTP_CONNECTION_ID = "stagegrade-http"

_WHITE = 0xFFFFFF
_BLACK = 0x000000
_GRAPHITE = 0x202225
_COPPER = 0xFFA26D
_COPPER_INK = 0x1D1109
_PGM_RED = 0xFF5D50
_OK_GREEN = 0x6FD3A0
_WELL = 0x0C0D0E


def _osc_argument(value: Any) -> str:
    return f"{value:g}" if isinstance(value, float) else str(value)


def _companion_action(transport: str, act: Action, params: Mapping[str, Any], ident: str) -> dict:
    """One Companion action that fires a stagegrade action."""
    values = [params[p.name] for p in act.params if p.name in params]
    if transport == "http":
        return {"id": ident, "action": "post", "instance": HTTP_CONNECTION_ID, "delay": 0,
                "options": {"url": act.http_path, "body": json.dumps(dict(params), sort_keys=True),
                            "header": "", "contenttype": "application/json"}}
    if not values:
        kind, options = "send_blank", {"path": act.osc_address}
    elif len(values) == 1 and isinstance(values[0], float):
        kind, options = "send_float", {"path": act.osc_address, "float": _osc_argument(values[0])}
    elif len(values) == 1:
        kind, options = "send_string", {"path": act.osc_address, "string": str(values[0])}
    else:
        kind, options = "send_multiple", {"path": act.osc_address,
                                          "arguments": " ".join(_osc_argument(v) for v in values)}
    return {"id": ident, "action": kind, "instance": OSC_CONNECTION_ID, "delay": 0, "options": options}


def _variable_feedback(ident: str, feedback_id: str, value: str, bgcolor: int, color: int) -> dict:
    """Light a key while a feedback custom variable equals a value."""
    variable = next(f.variable for f in FEEDBACKS if f.id == feedback_id)
    return {"id": ident, "type": "variable_value", "instance_id": "internal",
            "options": {"variable": f"internal:custom_{variable}", "op": "eq", "value": value},
            "style": {"bgcolor": bgcolor, "color": color}, "isInverted": False}


def _setup_actions(ident: str) -> list[dict]:
    """Internal actions that create every feedback custom variable with a blank value."""
    return [{"id": f"{ident}-{n}", "action": "custom_variable_create_value", "instance": "internal",
             "delay": 0, "options": {"name": fb.variable, "value": "0" if fb.kind == "bool" else ""}}
            for n, fb in enumerate(FEEDBACKS)]


def _button(text: str, actions: list[dict], *, bgcolor: int = _GRAPHITE, color: int = _WHITE,
            feedbacks: list[dict] | None = None) -> dict:
    return {
        "type": "button",
        "style": {"text": text, "textExpression": False, "size": "auto", "png64": None,
                  "alignment": "center:center", "pngalignment": "center:center",
                  "color": color, "bgcolor": bgcolor, "show_topbar": "default"},
        "options": {"relativeDelay": False, "rotaryActions": False, "stepAutoProgress": True},
        "feedbacks": feedbacks or [],
        "steps": {"0": {"action_sets": {"down": actions, "up": []}, "options": {"runWhileHeld": []}}},
    }


def companion_layout(cameras: Sequence[tuple[str, str]], scenes: Sequence[str]) -> list[dict]:
    """Every key on the page as plain data: row, column, text, action, parameters, lamps.

    ``cameras`` is (id, name) pairs. This is the single description both the Python and
    the browser exporter build from.
    """
    keys: list[dict] = []
    for column, (cam_id, name) in enumerate(cameras[:COMPANION_MAX_CAMERAS]):
        keys.append({"row": 0, "column": column, "text": f"{cam_id.upper()}\\n{name}" if name else cam_id.upper(),
                     "action": "slot/select", "params": {"camera": cam_id},
                     "lamps": [["selected", cam_id, _COPPER, _COPPER_INK], ["program", cam_id, _PGM_RED, _WHITE]]})
    keys.append({"row": 0, "column": COMPANION_COLUMNS - 1, "text": "SG\\nSETUP", "setup": True,
                 "bgcolor": _WELL, "color": _COPPER, "lamps": []})
    for column, scene in enumerate(scenes[:COMPANION_MAX_SCENES]):
        keys.append({"row": 1, "column": column, "text": scene, "action": "scene/preload",
                     "params": {"scene": scene},
                     "lamps": [["preloaded", scene, _OK_GREEN, _BLACK], ["scene", scene, _COPPER, _COPPER_INK]]})
    keys.append({"row": 1, "column": COMPANION_COLUMNS - 2, "text": "GO", "action": "scene/go", "params": {},
                 "bgcolor": _OK_GREEN, "color": _BLACK, "lamps": []})
    keys.append({"row": 1, "column": COMPANION_COLUMNS - 1, "text": "TAKE", "action": "take", "params": {},
                 "bgcolor": _PGM_RED, "color": _WHITE, "lamps": []})
    row2 = [
        ("BYPASS", "grade/bypass", {"state": "toggle"}, [["bypass", "1", _PGM_RED, _WHITE]]),
        ("FALSE\\nCOLOUR", "grade/false_color", {"state": "toggle"}, [["false_color", "1", _COPPER, _COPPER_INK]]),
        ("RESET\\nGRADE", "grade/reset", {"scope": "all"}, []),
        ("SDR / HDR", "pipeline/toggle_sdr_hdr", {}, [["monitor", "hdr", _COPPER, _COPPER_INK]]),
        ("EXP -", "trim/nudge", {"param": "exposure", "delta": -0.1}, []),
        ("EXP +", "trim/nudge", {"param": "exposure", "delta": 0.1}, []),
        ("SAT -", "trim/nudge", {"param": "saturation", "delta": -0.05}, []),
        ("SAT +", "trim/nudge", {"param": "saturation", "delta": 0.05}, []),
    ]
    row3 = [
        ("LIFT -", "wheel/nudge", {"wheel": "lift", "axis": "master", "delta": -0.005}, []),
        ("LIFT +", "wheel/nudge", {"wheel": "lift", "axis": "master", "delta": 0.005}, []),
        ("GAMMA -", "wheel/nudge", {"wheel": "gamma", "axis": "master", "delta": -0.02}, []),
        ("GAMMA +", "wheel/nudge", {"wheel": "gamma", "axis": "master", "delta": 0.02}, []),
        ("GAIN -", "wheel/nudge", {"wheel": "gain", "axis": "master", "delta": -0.02}, []),
        ("GAIN +", "wheel/nudge", {"wheel": "gain", "axis": "master", "delta": 0.02}, []),
        ("TEMP -", "trim/nudge", {"param": "temp", "delta": -0.05}, []),
        ("TEMP +", "trim/nudge", {"param": "temp", "delta": 0.05}, []),
    ]
    for row, entries in ((2, row2), (3, row3)):
        for column, (text, action_id, params, lamps) in enumerate(entries):
            keys.append({"row": row, "column": column, "text": text, "action": action_id,
                         "params": params, "lamps": lamps})
    return keys


def companion_config(show: Show | None = None, *, host: str = "127.0.0.1",
                     osc_port: int = DEFAULT_OSC_PORT, http_port: int = DEFAULT_HTTP_PORT,
                     transport: str = "osc", page_name: str = "StageGrade",
                     cameras: Iterable[tuple[str, str]] | None = None,
                     scenes: Iterable[str] | None = None) -> dict:
    """A Bitfocus Companion page export whose keys fire the control map.

    ``transport`` picks the connection the keys use: ``"osc"`` (the Generic OSC module,
    talking to ``stagegrade run``) or ``"http"`` (the Generic HTTP module, talking to
    ``stagegrade run --http-port``). Cameras and scenes come from ``show``, or pass them
    directly. Import the result in Companion under Import / Export.
    """
    if transport not in TRANSPORTS:
        raise ControlError(f"transport must be one of {TRANSPORTS}, got {transport!r}")
    if cameras is None:
        cameras = [(c.id, c.name) for c in show.cameras] if show is not None else []
    if scenes is None:
        scenes = list(show.scenes) if show is not None else []
    controls: dict[str, dict[str, dict]] = {}
    for key in companion_layout(list(cameras), list(scenes)):
        where = f"{key['row']}-{key['column']}"
        if key.get("setup"):
            actions = _setup_actions(f"sg-act-{where}")
        else:
            act = action(key["action"])
            actions = [_companion_action(transport, act, bind_params(act, key["params"]), f"sg-act-{where}")]
        feedbacks = [_variable_feedback(f"sg-fb-{where}-{n}", fid, value, bg, fg)
                     for n, (fid, value, bg, fg) in enumerate(key["lamps"])]
        button = _button(key["text"], actions, bgcolor=key.get("bgcolor", _GRAPHITE),
                         color=key.get("color", _WHITE), feedbacks=feedbacks)
        controls.setdefault(str(key["row"]), {})[str(key["column"])] = button
    if transport == "osc":
        # The Generic OSC module renamed "port" to "targetPort" in 2.4; write both so
        # the connection works whichever module version the Companion install bundles.
        instances = {OSC_CONNECTION_ID: {
            "instance_type": "generic-osc", "label": "stagegrade", "enabled": True, "sortOrder": 1,
            "isFirstInit": False, "lastUpgradeIndex": -1,
            "config": {"host": host, "port": str(osc_port), "targetPort": str(osc_port),
                       "protocol": "udp", "listen": False}}}
    else:
        instances = {HTTP_CONNECTION_ID: {
            "instance_type": "generic-http", "label": "stagegrade", "enabled": True, "sortOrder": 1,
            "isFirstInit": False, "lastUpgradeIndex": -1,
            "config": {"prefix": f"http://{host}:{http_port}", "rejectUnauthorized": True}}}
    return {
        "version": COMPANION_EXPORT_VERSION,
        "type": "page",
        "page": {"name": page_name,
                 "gridSize": {"minColumn": 0, "maxColumn": COMPANION_COLUMNS - 1,
                              "minRow": 0, "maxRow": COMPANION_ROWS - 1},
                 "controls": controls},
        "instances": instances,
        "oldPageNumber": 1,
    }
