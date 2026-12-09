"""Command line entry point: ``stagegrade <command>``."""
from __future__ import annotations

import argparse
import logging
import sys
import threading
from pathlib import Path

from . import __version__


def _cmd_cameras(args) -> int:
    from .color import camera_spaces
    for name in camera_spaces():
        print(name)
    return 0


def _trim_from_args(args):
    from .looks import Trim
    return Trim(exposure=args.exposure, contrast=args.contrast, saturation=args.saturation,
                temp=args.temp, tint=args.tint)


def _cmd_bake(args) -> int:
    from .color import ColorChain
    from .cube import write_cube
    from .looks import Look
    look = Look("bake", lut_file=args.lut) if args.lut else None
    chain = ColorChain(args.camera, look, box_range=args.range)
    chain.set_trim(_trim_from_args(args))
    out = write_cube(args.out, chain.bake(args.size), title=Path(args.out).stem)
    print(f"wrote {out} ({args.size}-point, {args.camera}, {args.range} range)")
    return 0


def _cmd_check(args) -> int:
    from .looks import Show
    show = Show.load(args.show)
    print(f"OK: {len(show.cameras)} camera(s), {len(show.looks)} look(s), {len(show.scenes)} scene(s)")
    return 0


def _cmd_render(args) -> int:
    """Bake every camera of one scene to .cube files, for loading by hand."""
    from .color import ColorChain
    from .cube import write_cube
    from .looks import Show
    show = Show.load(args.show)
    scene = show.scene(args.scene)
    out_dir = Path(args.out)
    for camera in show.cameras:
        assignment = scene.for_camera(camera.id)
        if assignment is None:
            continue
        look = show.look(assignment.look)
        chain = ColorChain(camera.color_space, look, box_range=camera.box_range,
                           lut_path=show.resolve_lut_path(look))
        chain.set_trim(assignment.trim)
        path = write_cube(out_dir / f"{args.scene}_{camera.id}.cube", chain.bake(show.lut_size),
                          title=f"{args.scene}_{camera.id}")
        print(f"wrote {path}")
    return 0


def _cmd_bench(args) -> int:
    from .bench import bake_timing, lut_accuracy
    t = bake_timing(args.camera)
    print(f"Knob move to new {t['size']}-point LUT: median {t['median_ms']:.1f} ms, "
          f"worst {t['worst_ms']:.1f} ms")
    print(f"LUT as .cube text: {t['cube_text_kb']:.0f} KB in {t['cube_text_ms']:.0f} ms; "
          f"as 16-bit binary: {t['binary16_kb']:.0f} KB")
    print(f"30-step crossfade: {t['fade30_ms']:.1f} ms")
    print("\nBaked LUT vs exact math, error in 10-bit code values")
    print(f"{'content':10s} {'size':>4s} {'mean':>7s} {'99%':>7s} {'max':>7s}")
    for row in lut_accuracy(args.camera, count=args.samples):
        print(f"{row['content']:10s} {row['size']:4d} {row['mean']:7.2f} {row['p99']:7.2f} {row['max']:7.1f}")
    return 0


def _cmd_probe(args) -> int:
    from .drivers import DeviceError
    from .drivers.teranex import probe
    try:
        text = probe(args.host, args.port, timeout=args.timeout)
    except DeviceError as exc:
        print(f"closed: {exc}")
        return 1
    if not text:
        print(f"open: {args.host}:{args.port} accepted the connection but sent nothing")
    else:
        print(f"open: {args.host}:{args.port} sent {len(text)} characters:\n")
        print(text)
    print("\nPlease post this result, with the box model and firmware version, at "
          "https://github.com/video-boop/stagegrade/issues")
    return 0


def _cmd_run(args) -> int:
    from .engine import Engine
    from .looks import Show
    from .osc import serve
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s",
                        datefmt="%H:%M:%S")
    show = Show.load(args.show)
    engine = Engine(show)
    engine.start(args.scene)
    server, _ = serve(engine, args.host, args.osc_port)
    stop = threading.Event()
    print(f"stagegrade {__version__}: {len(show.cameras)} camera(s), OSC on udp {args.host}:{args.osc_port}. "
          f"Ctrl-C to stop.")
    try:
        engine.run(stop)
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.shutdown()
        engine.stop()
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="stagegrade",
                                     description="Open live look engine for hardware 3D LUT boxes.")
    parser.add_argument("--version", action="version", version=f"stagegrade {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("cameras", help="list supported camera log formats")
    p.set_defaults(func=_cmd_cameras)

    p = sub.add_parser("bake", help="bake a camera-log to Rec.709 look into a .cube file")
    p.add_argument("--camera", default="S-Log3 S-Gamut3.Cine")
    p.add_argument("--range", choices=["legal", "full"], default="legal",
                   help="how the LUT box maps SDI code values (see docs/TEST_PLAN.md HB-04)")
    p.add_argument("--lut", help="grade under this camera-log-to-display .cube instead of the built-in transform")
    p.add_argument("--exposure", type=float, default=0.0, help="stops")
    p.add_argument("--contrast", type=float, default=1.0)
    p.add_argument("--saturation", type=float, default=1.0)
    p.add_argument("--temp", type=float, default=0.0, help="stops, positive is warmer")
    p.add_argument("--tint", type=float, default=0.0, help="stops, positive is more magenta")
    p.add_argument("--size", type=int, default=33)
    p.add_argument("--out", default="look.cube")
    p.set_defaults(func=_cmd_bake)

    p = sub.add_parser("check", help="validate a show file")
    p.add_argument("show")
    p.set_defaults(func=_cmd_check)

    p = sub.add_parser("render", help="bake one scene to .cube files, one per camera")
    p.add_argument("show")
    p.add_argument("scene")
    p.add_argument("--out", default="out")
    p.set_defaults(func=_cmd_render)

    p = sub.add_parser("bench", help="measure bake speed and LUT accuracy on this machine")
    p.add_argument("--camera", default="S-Log3 S-Gamut3.Cine")
    p.add_argument("--samples", type=int, default=100_000)
    p.set_defaults(func=_cmd_bench)

    p = sub.add_parser("probe", help="check whether a Blackmagic box answers on its text control port")
    p.add_argument("host")
    p.add_argument("--port", type=int, default=9800)
    p.add_argument("--timeout", type=float, default=3.0)
    p.set_defaults(func=_cmd_probe)

    p = sub.add_parser("run", help="run the engine for a show file and listen for OSC")
    p.add_argument("show")
    p.add_argument("--scene", help="scene to put on air at start (default: the first one)")
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--osc-port", type=int, default=9000)
    p.set_defaults(func=_cmd_run)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, OSError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
