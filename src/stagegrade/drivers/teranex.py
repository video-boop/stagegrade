"""Blackmagic Teranex Mini SDI to HDMI 12G: probe only, for now.

Blackmagic has not published how Teranex Setup loads a LUT or switches LUT 1 / LUT 2
over Ethernet. Until someone captures and documents that (bench tests HB-01 and HB-02
in docs/TEST_PLAN.md), this driver can only check whether a box answers on the text
control port that the full-size Teranex processors use.

If you own one of these boxes, running ``stagegrade probe <ip>`` and posting the
output in a GitHub issue is the single most useful thing you can do for the project.
"""
from __future__ import annotations

import socket

import numpy as np

from .base import DeviceError, DeviceNotSupported, LutDevice

#: Text control port documented for the full-size Teranex processors.
TERANEX_TEXT_PORT = 9800


def probe(host: str, port: int = TERANEX_TEXT_PORT, timeout: float = 3.0,
          max_bytes: int = 65536) -> str:
    """Connect and return whatever the box sends first, without sending anything.

    Raises DeviceError if the port is closed or the host is unreachable. An empty
    string means the port is open but the box stayed silent.
    """
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.settimeout(timeout)
            chunks: list[bytes] = []
            total = 0
            try:
                while total < max_bytes:
                    data = sock.recv(4096)
                    if not data:
                        break
                    chunks.append(data)
                    total += len(data)
            except socket.timeout:
                pass
    except OSError as exc:
        raise DeviceError(f"{host}:{port} did not accept a connection: {exc}") from exc
    return b"".join(chunks).decode("utf-8", errors="replace")


class TeranexMiniDevice(LutDevice):
    driver = "teranex-mini"
    slots = 2
    lut_size = 33
    max_update_hz = 1.0     # placeholder until bench test HB-05 measures it

    def __init__(self, host: str, port: int = TERANEX_TEXT_PORT) -> None:
        self.host = host
        self.port = int(port)

    def connect(self) -> None:
        probe(self.host, self.port)

    def upload(self, slot: int, lut: np.ndarray) -> None:
        raise DeviceNotSupported(
            "teranex-mini: LUT upload is not implemented because the protocol is not "
            "documented yet. See docs/TEST_PLAN.md (HB-01, HB-02) for how to help.")

    def activate(self, slot: int) -> None:
        raise DeviceNotSupported(
            "teranex-mini: LUT slot switching is not implemented yet. See docs/TEST_PLAN.md.")
