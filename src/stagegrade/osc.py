"""OSC control surface.

Any OSC sender can drive the engine: Bitfocus Companion, TouchOSC, QLab, a lighting
desk, or a script. ``dispatch`` holds all the logic and has no network code, so it is
easy to test and to reuse behind another transport later (HTTP, MIDI).

Address map (see docs/SPEC.md section 7):

    /stagegrade/scene/recall   name [fade_seconds]
    /stagegrade/scene/preload  name
    /stagegrade/scene/store    name
    /stagegrade/go
    /stagegrade/cam/<id>/look            look_name
    /stagegrade/cam/<id>/trim/<param>    value
    /stagegrade/cam/<id>/nudge/<param>   delta
    /stagegrade/cam/<id>/trim/reset
    /stagegrade/cam/<id>/bypass          0 or 1

<id> is a camera id from the show file, or "all". <param> is one of exposure,
contrast, saturation, temp, tint.
"""
from __future__ import annotations

import logging
import threading

from .drivers import DeviceError
from .engine import Engine
from .looks import TRIM_RANGES, ShowError

log = logging.getLogger("stagegrade.osc")
PREFIX = "/stagegrade"


class OscError(ValueError):
    pass


def _need(args: tuple, count: int, address: str) -> None:
    if len(args) < count:
        raise OscError(f"{address} needs {count} argument(s), got {len(args)}")


def dispatch(engine: Engine, address: str, args: tuple | list = ()) -> str:
    """Apply one OSC message to the engine. Returns a short description of what it did."""
    args = tuple(args)
    if not address.startswith(PREFIX + "/"):
        raise OscError(f"address must start with {PREFIX}/")
    parts = address[len(PREFIX) + 1:].strip("/").split("/")
    try:
        if parts == ["go"]:
            engine.go()
            return "go"
        if parts[0] == "scene" and len(parts) == 2:
            _need(args, 1, address)
            name = str(args[0])
            if parts[1] == "recall":
                fade = float(args[1]) if len(args) > 1 else 0.0
                engine.recall_scene(name, fade=fade)
                return f"recall {name} fade {fade:g}s"
            if parts[1] == "preload":
                engine.preload_scene(name)
                return f"preload {name}"
            if parts[1] == "store":
                engine.store_scene(name)
                return f"store {name}"
        if parts[0] == "cam" and len(parts) >= 3:
            cam = parts[1]
            if parts[2:] == ["look"]:
                _need(args, 1, address)
                engine.set_look(cam, str(args[0]))
                return f"{cam} look {args[0]}"
            if parts[2:] == ["trim", "reset"]:
                engine.reset_trim(cam)
                return f"{cam} trim reset"
            if parts[2] in ("trim", "nudge") and len(parts) == 4:
                param = parts[3]
                if param not in TRIM_RANGES:
                    raise OscError(f"unknown trim parameter {param!r}")
                _need(args, 1, address)
                value = float(args[0])
                (engine.trim if parts[2] == "trim" else engine.nudge)(cam, **{param: value})
                return f"{cam} {parts[2]} {param} {value:g}"
            if parts[2:] == ["bypass"]:
                _need(args, 1, address)
                engine.set_bypass(cam, bool(int(args[0])))
                return f"{cam} bypass {int(args[0])}"
    except (ShowError, DeviceError, TypeError, ValueError) as exc:
        if isinstance(exc, OscError):
            raise
        raise OscError(f"{address}: {exc}") from exc
    raise OscError(f"unknown address {address}")


def serve(engine: Engine, host: str = "0.0.0.0", port: int = 9000):
    """Start an OSC UDP server in a background thread. Returns (server, thread)."""
    from pythonosc.dispatcher import Dispatcher
    from pythonosc.osc_server import ThreadingOSCUDPServer

    def handler(address: str, *args) -> None:
        try:
            log.info("%s", dispatch(engine, address, args))
        except OscError as exc:
            log.warning("ignored: %s", exc)
        except Exception:                         # a bad message must never stop the show
            log.exception("error handling %s", address)

    router = Dispatcher()
    router.set_default_handler(handler)
    server = ThreadingOSCUDPServer((host, port), router)
    thread = threading.Thread(target=server.serve_forever, name="stagegrade-osc", daemon=True)
    thread.start()
    return server, thread
