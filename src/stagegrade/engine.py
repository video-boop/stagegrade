"""The look engine: holds what every camera should look like and keeps the boxes in step.

Control code (OSC, a panel, a script) calls methods such as ``recall_scene`` and
``trim`` from any thread. A loop calls ``tick`` many times a second; ``tick`` is the
only place that paces uploads, so a fast knob never floods a slow box.
"""
from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Callable

import numpy as np

from .color import ColorChain
from .cube import blend
from .drivers import DeviceError, DeviceNotSupported, LutDevice, create_device
from .looks import (CDL, HDR_PIPELINES, PIPELINES, Assignment, Camera, LiftGammaGain, Look,
                    Pipeline, Scene, Show, ShowError, SdrTrim, Trim)

log = logging.getLogger("stagegrade.engine")

RETRY_SECONDS = 2.0
ALL_CAMERAS = "all"


@dataclass
class _Fade:
    start: float
    duration: float
    lut_from: np.ndarray
    lut_to: np.ndarray


@dataclass
class _Pending:
    look: Look
    trim: Trim
    chain: ColorChain
    lut: np.ndarray
    slot: int | None = None      # slot the LUT is already sitting in, if preloaded
    sdr_trim: SdrTrim = SdrTrim()


class CameraState:
    def __init__(self, camera: Camera, device: LutDevice) -> None:
        self.camera = camera
        self.device = device
        self.look: Look | None = None
        self.trim = Trim()
        self.sdr_trim = SdrTrim()
        self.chain: ColorChain | None = None
        self.on_air: np.ndarray | None = None
        self.active_slot = 0
        self.dirty = False
        self.last_upload = float("-inf")
        self.fade: _Fade | None = None
        self.pending: _Pending | None = None
        self.online = False
        self.last_error: str | None = None
        self.retry_at = 0.0
        self.uploads = 0


class Engine:
    def __init__(self, show: Show, devices: dict[str, LutDevice] | None = None,
                 clock: Callable[[], float] = time.monotonic) -> None:
        show.validate()
        self.show = show
        self.clock = clock
        self._lock = threading.RLock()
        self.pipeline: Pipeline = show.pipeline
        self.current_scene: str | None = None
        self.preloaded_scene: str | None = None
        self.cameras: dict[str, CameraState] = {}
        for camera in show.cameras:
            if devices and camera.id in devices:
                device = devices[camera.id]
            else:
                spec = dict(camera.device)
                if spec.get("driver") in ("sim", "folder"):
                    spec.setdefault("lut_size", show.lut_size)
                device = create_device(spec)
            self.cameras[camera.id] = CameraState(camera, device)
            self.cameras[camera.id].sdr_trim = show.pipeline.sdr_trim

    # ------------------------------------------------------------------ lifecycle
    def start(self, scene: str | None = None) -> None:
        """Connect every box and put a first look on air."""
        with self._lock:
            for state in self.cameras.values():
                try:
                    state.device.connect()
                    state.online = True
                except DeviceError as exc:
                    self._mark_offline(state, exc)
            if scene is None and self.show.scenes:
                scene = next(iter(self.show.scenes))
            first_look = next(iter(self.show.looks.values()))
            covered = self.show.scene(scene) if scene is not None else None
            for state in self.cameras.values():
                if covered is None or covered.for_camera(state.camera.id) is None:
                    self._set_target(state, first_look, Trim(), fade=0.0)
            if scene is not None:
                self.recall_scene(scene)

    def stop(self) -> None:
        with self._lock:
            for state in self.cameras.values():
                try:
                    state.device.close()
                except DeviceError:
                    pass

    def run(self, stop: threading.Event, hz: float = 50.0) -> None:
        """Call tick() at a steady rate until ``stop`` is set."""
        period = 1.0 / hz
        while not stop.is_set():
            self.tick()
            stop.wait(period)

    # ------------------------------------------------------------------- control
    def recall_scene(self, name: str, fade: float = 0.0) -> None:
        """Put a scene on air now. With fade > 0, boxes that allow it cross-fade."""
        with self._lock:
            scene = self.show.scene(name)
            for state in self.cameras.values():
                assignment = scene.for_camera(state.camera.id)
                if assignment is None:
                    continue
                self._set_target(state, self.show.look(assignment.look), assignment.trim, fade)
                state.sdr_trim = self._sdr_trim_for(assignment)
            self.current_scene = name
            self.preloaded_scene = None

    def preload_scene(self, name: str) -> None:
        """Standby: bake a scene and, on two-slot boxes, park it in the idle slot."""
        with self._lock:
            scene = self.show.scene(name)
            for state in self.cameras.values():
                assignment = scene.for_camera(state.camera.id)
                if assignment is None:
                    state.pending = None
                    continue
                look = self.show.look(assignment.look)
                chain = self._chain_for(state, look)
                chain.set_trim(assignment.trim)
                pending = _Pending(look, assignment.trim, chain, chain.bake(state.device.lut_size),
                                   sdr_trim=self._sdr_trim_for(assignment))
                if state.device.slots >= 2:
                    slot = (state.active_slot + 1) % state.device.slots
                    try:
                        state.device.upload(slot, pending.lut)
                        state.uploads += 1
                        state.last_upload = self.clock()
                        pending.slot = slot
                    except DeviceError as exc:
                        self._mark_offline(state, exc)
                state.pending = pending
            self.preloaded_scene = name

    def go(self) -> None:
        """Take the preloaded scene. On two-slot boxes this is only a slot flip."""
        with self._lock:
            if self.preloaded_scene is None:
                raise ShowError("nothing is preloaded; call preload_scene first")
            for state in self.cameras.values():
                pending, state.pending = state.pending, None
                if pending is None:
                    continue
                state.look, state.trim, state.chain = pending.look, pending.trim, pending.chain
                state.sdr_trim = pending.sdr_trim
                state.chain.set_trim(pending.trim)
                state.fade = None
                done = False
                if pending.slot is not None:
                    try:
                        state.device.activate(pending.slot)
                        state.active_slot = pending.slot
                        state.on_air = pending.lut
                        done = True
                    except DeviceError as exc:
                        self._mark_offline(state, exc)
                else:
                    done = self._cut(state, pending.lut)
                state.dirty = not done
            self.current_scene, self.preloaded_scene = self.preloaded_scene, None

    def set_look(self, camera_id: str, look_name: str) -> None:
        """Change one camera's look and keep its current trim."""
        with self._lock:
            look = self.show.look(look_name)
            for state in self._select(camera_id):
                self._set_target(state, look, state.trim, fade=0.0)

    def trim(self, camera_id: str, **changes: float) -> None:
        """Set trim values, for example trim("cam1", exposure=0.3). "all" links every camera."""
        with self._lock:
            for state in self._select(camera_id):
                self._apply_trim(state, state.trim.adjusted(**changes))

    def nudge(self, camera_id: str, **deltas: float) -> None:
        """Relative trim change, for encoders and plus/minus buttons."""
        with self._lock:
            for state in self._select(camera_id):
                changes = {k: getattr(state.trim, k) + float(v) for k, v in deltas.items()
                           if hasattr(state.trim, k)}
                unknown = set(deltas) - set(changes)
                if unknown:
                    raise ShowError(f"unknown trim parameters: {sorted(unknown)}")
                self._apply_trim(state, state.trim.adjusted(**changes))

    def reset_trim(self, camera_id: str) -> None:
        with self._lock:
            for state in self._select(camera_id):
                self._apply_trim(state, Trim())

    def set_bypass(self, camera_id: str, on: bool) -> None:
        with self._lock:
            for state in self._select(camera_id):
                state.device.set_bypass(on)

    # ------------------------------------------------- pipeline, wheels, SDR trim
    def set_pipeline(self, mode: str, *, hdr: str | None = None,
                     peak_nits: float | None = None) -> Pipeline:
        """Switch the colour pipeline and re-bake every camera into it.

        mode is one of looks.PIPELINES. Looks, trims and SDR trims are kept; only the
        display end of each chain changes, so this cuts (it never fades).
        """
        with self._lock:
            if mode not in PIPELINES:
                raise ShowError(f"pipeline must be one of {PIPELINES}, got {mode!r}")
            if mode in HDR_PIPELINES and hdr is None:
                hdr = mode                    # keep the dual-mode primary in step
            pipeline = Pipeline(mode=mode, hdr=hdr or self.pipeline.hdr,
                                peak_nits=self.pipeline.peak_nits if peak_nits is None else peak_nits,
                                sdr_trim=self.pipeline.sdr_trim)
            rebuild = (pipeline.primary, pipeline.peak_nits) != (self.pipeline.primary,
                                                                 self.pipeline.peak_nits)
            self.pipeline = self.show.pipeline = pipeline
            if rebuild:
                self.preloaded_scene = None
                for state in self.cameras.values():
                    state.pending = None
                    if state.look is not None:
                        state.chain = None        # force a new chain for the new display end
                        self._set_target(state, state.look, state.trim, fade=0.0)
            return pipeline

    def update_look(self, name: str, *, cdl: CDL | None = None,
                    lgg: LiftGammaGain | None = None) -> Look:
        """Change a look's CDL and/or lift/gamma/gain live, as colour wheels do.

        The look is replaced in the show and every camera wearing it is re-baked on the
        next due tick, so a fast wheel is paced exactly like a trim knob.
        """
        with self._lock:
            old = self.show.look(name)
            look = Look(name, cdl=old.cdl if cdl is None else cdl, lut_file=old.lut_file,
                        lgg=old.lgg if lgg is None else lgg)
            self.show.looks[name] = look
            for state in self.cameras.values():
                if state.look is not None and state.look.name == name:
                    state.look = look
                    state.chain = self._chain_for(state, look)
                    state.chain.set_trim(state.trim)
                    state.dirty = True
                if state.pending is not None and state.pending.look.name == name:
                    state.pending = None          # the parked LUT no longer matches the look
                    self.preloaded_scene = None
            return look

    def sdr_trim(self, camera_id: str, **changes: float) -> None:
        """Set SDR trim pass values, for example sdr_trim("cam1", rolloff=0.7)."""
        with self._lock:
            for state in self._select(camera_id):
                state.sdr_trim = state.sdr_trim.adjusted(**changes)

    def reset_sdr_trim(self, camera_id: str) -> None:
        with self._lock:
            for state in self._select(camera_id):
                state.sdr_trim = self.pipeline.sdr_trim

    def sdr_lut(self, camera_id: str) -> np.ndarray:
        """The tone-mapped Rec.709 deliverable for one camera, baked right now.

        Only an HDR pipeline has one. In ``dual_sdr_hdr`` this is the LUT for the SDR
        output (a second box, or the SDR side of a dual-output box); the HDR master is
        whatever is on air.
        """
        with self._lock:
            if not self.pipeline.is_hdr:
                raise ShowError(f"pipeline {self.pipeline.mode!r} is already Rec.709 SDR; "
                                f"there is no separate SDR deliverable")
            if camera_id not in self.cameras:
                raise ShowError(f"no camera {camera_id!r}; have {sorted(self.cameras)}")
            state = self.cameras[camera_id]
            if state.chain is None:
                raise ShowError(f"camera {camera_id!r} has no look yet; call start() first")
            return state.chain.bake_sdr(state.device.lut_size, state.sdr_trim)

    def store_scene(self, name: str) -> Scene:
        """Save what every camera shows right now as a scene in the show."""
        with self._lock:
            default = self.pipeline.sdr_trim
            assignments = {cid: Assignment(state.look.name, state.trim,
                                           None if state.sdr_trim == default else state.sdr_trim)
                           for cid, state in self.cameras.items() if state.look is not None}
            scene = Scene(name, assignments)
            self.show.scenes[name] = scene
            return scene

    # ---------------------------------------------------------------------- loop
    def tick(self) -> None:
        """Send whatever is due: fade steps, coalesced trim changes, retries."""
        with self._lock:
            now = self.clock()
            for state in self.cameras.values():
                if not state.online and now < state.retry_at:
                    continue
                min_interval = 1.0 / max(state.device.max_update_hz, 1e-6)
                due = now - state.last_upload >= min_interval
                if state.fade is not None:
                    progress = (now - state.fade.start) / state.fade.duration
                    if progress >= 1.0:
                        target, state.fade = state.fade.lut_to, None
                        if not self._cut(state, target):
                            state.dirty = True
                    elif due:
                        self._cut(state, blend(state.fade.lut_from, state.fade.lut_to, progress))
                    continue
                if state.dirty and due and state.chain is not None:
                    if self._cut(state, state.chain.bake(state.device.lut_size)):
                        state.dirty = False

    def snapshot(self) -> dict:
        """Current state as plain data, for a UI, feedback to a panel, or logging."""
        with self._lock:
            return {
                "scene": self.current_scene,
                "preloaded": self.preloaded_scene,
                "pipeline": {"mode": self.pipeline.mode, "primary": self.pipeline.primary,
                             "outputs": list(self.pipeline.outputs),
                             "peak_nits": self.pipeline.peak_nits},
                "cameras": {
                    cid: {
                        "name": s.camera.name,
                        "look": s.look.name if s.look else None,
                        "trim": {k: getattr(s.trim, k) for k in
                                 ("exposure", "contrast", "saturation", "temp", "tint", "pivot")},
                        "sdr_trim": {k: getattr(s.sdr_trim, k) for k in
                                     ("exposure", "rolloff", "saturation", "lift", "gamma", "gain")},
                        "driver": s.device.driver,
                        "online": s.online,
                        "error": s.last_error,
                        "active_slot": s.active_slot,
                        "fading": s.fade is not None,
                        "pending_change": s.dirty,
                        "uploads": s.uploads,
                    } for cid, s in self.cameras.items()},
            }

    # ------------------------------------------------------------------ internals
    def _select(self, camera_id: str) -> list[CameraState]:
        if camera_id == ALL_CAMERAS:
            return list(self.cameras.values())
        if camera_id not in self.cameras:
            raise ShowError(f"no camera {camera_id!r}; have {sorted(self.cameras)}")
        return [self.cameras[camera_id]]

    def _chain_for(self, state: CameraState, look: Look) -> ColorChain:
        return ColorChain(state.camera.color_space, look, box_range=state.camera.box_range,
                          lut_path=self.show.resolve_lut_path(look),
                          pipeline=self.pipeline.primary, peak_nits=self.pipeline.peak_nits)

    def _sdr_trim_for(self, assignment: Assignment) -> SdrTrim:
        return self.pipeline.sdr_trim if assignment.sdr_trim is None else assignment.sdr_trim

    def _apply_trim(self, state: CameraState, trim: Trim) -> None:
        state.trim = trim
        if state.chain is not None:
            state.chain.set_trim(trim)
        state.dirty = True

    def _set_target(self, state: CameraState, look: Look, trim: Trim, fade: float) -> None:
        if state.chain is None or state.look != look:
            state.chain = self._chain_for(state, look)
        state.look, state.trim = look, trim
        state.chain.set_trim(trim)
        state.pending = None
        target = state.chain.bake(state.device.lut_size)
        if fade > 0 and state.device.streaming and state.on_air is not None:
            start_lut = state.on_air
            if state.fade is not None:      # re-targeting in the middle of a fade
                progress = (self.clock() - state.fade.start) / state.fade.duration
                start_lut = blend(state.fade.lut_from, state.fade.lut_to, progress)
            state.fade = _Fade(self.clock(), float(fade), start_lut, target)
            state.dirty = False
        else:
            state.fade = None
            state.dirty = not self._cut(state, target)

    def _cut(self, state: CameraState, lut: np.ndarray) -> bool:
        """Put a LUT on air. Two-slot boxes load the idle slot first, then flip."""
        device = state.device
        try:
            if device.slots >= 2:
                slot = (state.active_slot + 1) % device.slots
                device.upload(slot, lut)
                device.activate(slot)
                state.active_slot = slot
            else:
                device.upload(0, lut)
                device.activate(0)
        except DeviceNotSupported:
            raise
        except DeviceError as exc:
            self._mark_offline(state, exc)
            return False
        if state.pending is not None:
            state.pending.slot = None       # the idle slot was just overwritten
        state.on_air = lut
        state.uploads += 1
        state.last_upload = self.clock()
        state.online, state.last_error = True, None
        return True

    def _mark_offline(self, state: CameraState, exc: Exception) -> None:
        if state.online or state.last_error != str(exc):
            log.warning("camera %s (%s): %s", state.camera.id, state.device.driver, exc)
        state.online = False
        state.last_error = str(exc)
        state.retry_at = self.clock() + RETRY_SECONDS
