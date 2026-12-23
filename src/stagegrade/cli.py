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
                temp=args.temp, tint=args.tint, pivot=args.pivot)


def _cmd_bake(args) -> int:
    from .color import ColorChain
    from .cube import write_cube
    from .looks import Look, Pipeline
    pipeline = Pipeline(mode=args.pipeline, hdr=args.hdr, peak_nits=args.peak_nits)
    look = Look("bake", lut_file=args.lut) if args.lut else None
    chain = ColorChain(args.camera, look, box_range=args.range,
                       pipeline=pipeline.primary, peak_nits=pipeline.peak_nits)
    chain.set_trim(_trim_from_args(args))
    out = write_cube(args.out, chain.bake(args.size), title=Path(args.out).stem)
    if pipeline.mode == "rec709_sdr":
        print(f"wrote {out} ({args.size}-point, {args.camera}, {args.range} range)")
    else:
        print(f"wrote {out} ({args.size}-point, {args.camera}, {args.range} range, {pipeline.primary})")
    if pipeline.is_dual:
        target = Path(args.out)
        sdr_out = write_cube(target.with_name(f"{target.stem}_sdr{target.suffix}"),
                             chain.bake_sdr(args.size, pipeline.sdr_trim), title=f"{target.stem}_sdr")
        print(f"wrote {sdr_out} ({args.size}-point, tone-mapped rec709_sdr deliverable)")
    return 0


def _cmd_check(args) -> int:
    from .looks import Show
    show = Show.load(args.show)
    print(f"OK: {len(show.cameras)} camera(s), {len(show.looks)} look(s), {len(show.scenes)} scene(s)")
    if not show.pipeline.is_default:
        print(f"pipeline: {show.pipeline.mode} -> {', '.join(show.pipeline.outputs)} "
              f"({show.pipeline.peak_nits:g} nit peak)")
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
                           lut_path=show.resolve_lut_path(look),
                           pipeline=show.pipeline.primary, peak_nits=show.pipeline.peak_nits)
        chain.set_trim(assignment.trim)
        path = write_cube(out_dir / f"{args.scene}_{camera.id}.cube", chain.bake(show.lut_size),
                          title=f"{args.scene}_{camera.id}")
        print(f"wrote {path}")
        if show.pipeline.is_dual:      # the tone-mapped Rec.709 deliverable rides alongside
            sdr_trim = show.pipeline.sdr_trim if assignment.sdr_trim is None else assignment.sdr_trim
            path = write_cube(out_dir / f"{args.scene}_{camera.id}_sdr.cube",
                              chain.bake_sdr(show.lut_size, sdr_trim),
                              title=f"{args.scene}_{camera.id}_sdr")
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


def _host_port(text: str, default_port: int) -> tuple[str, int]:
    host, _, port = text.rpartition(":")
    if not host:
        return text, default_port
    return host, int(port)


def _cmd_control(args) -> int:
    """Print the action and feedback map that panels and Companion drive."""
    import json

    from .companion import ACTIONS, FEEDBACKS, control_map
    if args.format == "json":
        print(json.dumps(control_map(), indent=2))
        return 0
    print("Actions (OSC arguments in order; HTTP takes the same names in a JSON body)\n")
    print("| Action | OSC | HTTP | Parameters |")
    print("| --- | --- | --- | --- |")
    for act in ACTIONS:
        params = ", ".join(p.name if p.required else f"[{p.name}={p.default}]" for p in act.params) or "none"
        print(f"| `{act.id}` | `{act.osc_address}` | `{act.http_method} {act.http_path}` | {params} |")
    print("\nFeedbacks (also at GET /api/v1/feedback)\n")
    print("| Feedback | Type | OSC | Companion variable |")
    print("| --- | --- | --- | --- |")
    for fb in FEEDBACKS:
        print(f"| `{fb.id}` | {fb.kind} | `{fb.osc_address}` | `$(internal:custom_{fb.variable})` |")
    return 0


def _cmd_companion_config(args) -> int:
    """Write a Bitfocus Companion page export for a show."""
    import json

    from .companion import companion_config
    from .looks import Show
    show = Show.load(args.show) if args.show else None
    config = companion_config(show, host=args.host, osc_port=args.osc_port, http_port=args.http_port,
                              transport=args.transport, page_name=args.page_name)
    text = json.dumps(config, indent=2) + "\n"
    if args.out in (None, "-"):
        sys.stdout.write(text)
        return 0
    Path(args.out).write_text(text, encoding="utf-8")
    keys = sum(len(row) for row in config["page"]["controls"].values())
    print(f"wrote {args.out} ({keys} keys, {args.transport} to {args.host}). "
          f"Import it in Companion under Import / Export, then press SG SETUP once.")
    return 0


def _cmd_run(args) -> int:
    from .companion import ControlSurface, FeedbackPusher, serve_http
    from .engine import Engine
    from .looks import Show
    from .osc import serve
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s",
                        datefmt="%H:%M:%S")
    show = Show.load(args.show)
    engine = Engine(show)
    engine.start(args.scene)
    surface = ControlSurface(engine)
    server, _ = serve(engine, args.host, args.osc_port, surface)
    stop = threading.Event()
    extras = ""
    http_server = None
    if args.http_port:
        http_server, _ = serve_http(surface, args.http_host, args.http_port,
                                    {"host": args.http_host, "osc_port": args.osc_port,
                                     "http_port": args.http_port})
        extras += f", HTTP on {args.http_host}:{args.http_port}"
    if args.feedback:
        from pythonosc.udp_client import SimpleUDPClient
        fb_host, fb_port = _host_port(args.feedback, 12321)
        client = SimpleUDPClient(fb_host, fb_port)
        pusher = FeedbackPusher(surface, client.send_message)
        threading.Thread(target=pusher.run, args=(stop,), name="stagegrade-feedback", daemon=True).start()
        extras += f", feedback to udp {fb_host}:{fb_port}"
    print(f"stagegrade {__version__}: {len(show.cameras)} camera(s), OSC on udp {args.host}:{args.osc_port}"
          f"{extras}. Ctrl-C to stop.")
    try:
        engine.run(stop)
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.shutdown()
        if http_server is not None:
            http_server.shutdown()
            http_server.server_close()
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
    p.add_argument("--pivot", type=float, default=0.0, help="stops, moves the contrast pivot off 18%% grey")
    p.add_argument("--pipeline", choices=["rec709_sdr", "rec2020_hlg", "rec2020_pq", "dual_sdr_hdr"],
                   default="rec709_sdr", help="display end of the chain; dual also writes <out>_sdr")
    p.add_argument("--hdr", choices=["rec2020_pq", "rec2020_hlg"], default="rec2020_pq",
                   help="HDR primary graded in the dual pipeline")
    p.add_argument("--peak-nits", type=float, default=1000.0, help="HDR mastering peak")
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
    p.add_argument("--http-port", type=int, default=0,
                   help="also serve the control API over HTTP on this port (off by default)")
    p.add_argument("--http-host", default="127.0.0.1",
                   help="address the HTTP API binds to; it has no authentication")
    p.add_argument("--feedback", metavar="HOST[:PORT]",
                   help="push feedback over OSC, for example to Companion on 127.0.0.1:12321")
    p.set_defaults(func=_cmd_run)

    p = sub.add_parser("control", help="print the action and feedback map for panels and Companion")
    p.add_argument("--format", choices=["table", "json"], default="table")
    p.set_defaults(func=_cmd_control)

    p = sub.add_parser("companion-config", help="write a Bitfocus Companion page export for a show")
    p.add_argument("show", nargs="?", help="show file to take cameras and scenes from")
    p.add_argument("--transport", choices=["osc", "http"], default="osc",
                   help="Companion connection the keys use: Generic OSC or Generic HTTP")
    p.add_argument("--host", default="127.0.0.1", help="address of the machine running stagegrade")
    p.add_argument("--osc-port", type=int, default=9000)
    p.add_argument("--http-port", type=int, default=9001)
    p.add_argument("--page-name", default="StageGrade")
    p.add_argument("--out", help="file to write (default: print to stdout)")
    p.set_defaults(func=_cmd_companion_config)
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
