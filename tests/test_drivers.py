import socket
import threading

import numpy as np
import pytest

from stagegrade.cube import lattice, read_cube
from stagegrade.drivers import (DeviceError, DeviceNotSupported, FolderDevice, SimDevice,
                                TeranexMiniDevice, create_device)
from stagegrade.drivers.teranex import probe


def test_create_device_from_show_entries(tmp_path):
    assert isinstance(create_device({"driver": "sim", "slots": 1}), SimDevice)
    folder = create_device({"driver": "folder", "path": str(tmp_path / "x")})
    assert isinstance(folder, FolderDevice)
    with pytest.raises(DeviceError, match="unknown driver"):
        create_device({"driver": "colorbox9000"})
    with pytest.raises(DeviceError, match="bad settings"):
        create_device({"driver": "sim", "colour": "red"})


def test_sim_device_behaves_like_a_two_slot_box():
    dev = SimDevice(lut_size=5)
    with pytest.raises(DeviceError, match="not connected"):
        dev.upload(0, lattice(5))
    dev.connect()
    with pytest.raises(DeviceError, match="empty"):
        dev.activate(1)
    dev.upload(1, lattice(5))
    assert dev.on_air is None            # slot 1 is loaded but slot 0 is still on air
    dev.activate(1)
    assert np.array_equal(dev.on_air, lattice(5))
    assert dev.count("upload") == 1 and dev.count("activate") == 1
    assert dev.describe()["slots"] == 2


def test_sim_device_refuses_unsafe_luts():
    dev = SimDevice(lut_size=5)
    dev.connect()
    with pytest.raises(DeviceError, match="5-point"):
        dev.upload(0, lattice(9))
    with pytest.raises(DeviceError, match="outside"):
        dev.upload(0, lattice(5) * 2.0)
    with pytest.raises(DeviceError, match="out of range"):
        dev.upload(2, lattice(5))


def test_folder_device_writes_loadable_cube_files(tmp_path):
    dev = FolderDevice(tmp_path / "cam1", lut_size=5, name="cam1")
    dev.connect()
    dev.upload(0, lattice(5))
    dev.upload(1, 1.0 - lattice(5))
    dev.activate(1)
    assert np.allclose(read_cube(tmp_path / "cam1" / "cam1_slot1.cube"), lattice(5))
    assert np.allclose(read_cube(tmp_path / "cam1" / "cam1_slot2.cube"), 1.0 - lattice(5), atol=1e-6)
    assert (tmp_path / "cam1" / "ACTIVE.txt").read_text().strip() == "cam1_slot2.cube"
    with pytest.raises(DeviceNotSupported):
        dev.set_bypass(True)


# ------------------------------------------------------------------ Teranex probe
def _serve_once(payload: bytes | None):
    """A local TCP server that accepts one connection and optionally sends a banner."""
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(1)

    def run():
        conn, _ = server.accept()
        if payload:
            conn.sendall(payload)
        conn.close()
        server.close()

    threading.Thread(target=run, daemon=True).start()
    return server.getsockname()[1]


def test_probe_reads_a_banner():
    port = _serve_once(b"PROTOCOL PREAMBLE:\nVersion: 1.15\n\n")
    assert "PROTOCOL PREAMBLE" in probe("127.0.0.1", port, timeout=2)


def test_probe_reports_a_silent_open_port():
    port = _serve_once(None)
    assert probe("127.0.0.1", port, timeout=1) == ""


def test_probe_reports_a_closed_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    with pytest.raises(DeviceError, match="did not accept"):
        probe("127.0.0.1", port, timeout=1)


def test_teranex_driver_is_honest_about_what_it_cannot_do_yet():
    dev = TeranexMiniDevice("192.0.2.10")
    with pytest.raises(DeviceNotSupported, match="TEST_PLAN"):
        dev.upload(0, lattice(33))
    with pytest.raises(DeviceNotSupported):
        dev.activate(1)
