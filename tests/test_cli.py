import socket

from conftest import REPO
from stagegrade.cli import main
from stagegrade.cube import read_cube

EXAMPLE = str(REPO / "examples" / "show.yaml")


def test_cameras_lists_log_formats(capsys):
    assert main(["cameras"]) == 0
    out = capsys.readouterr().out
    assert "S-Log3 S-Gamut3.Cine" in out and "V-Log V-Gamut" in out


def test_bake_writes_a_33_point_cube(tmp_path, capsys):
    out = tmp_path / "warm.cube"
    assert main(["bake", "--camera", "V-Log V-Gamut", "--temp", "0.2", "--exposure", "0.3",
                 "--range", "full", "--out", str(out)]) == 0
    assert read_cube(out).shape == (33 ** 3, 3)
    assert "33-point" in capsys.readouterr().out


def test_bake_trims_change_the_result(tmp_path):
    a, b = tmp_path / "a.cube", tmp_path / "b.cube"
    main(["bake", "--size", "9", "--out", str(a)])
    main(["bake", "--size", "9", "--temp", "0.5", "--out", str(b)])
    la, lb = read_cube(a), read_cube(b)
    centre = (9 ** 3) // 2
    assert lb[centre][0] > la[centre][0] and lb[centre][2] < la[centre][2]     # warmer


def test_bake_reports_an_unknown_camera(capsys):
    assert main(["bake", "--camera", "Betacam"]) == 2
    assert "unknown camera" in capsys.readouterr().err


def test_check_accepts_the_example_and_rejects_a_broken_show(tmp_path, capsys):
    assert main(["check", EXAMPLE]) == 0
    assert "3 camera(s)" in capsys.readouterr().out
    bad = tmp_path / "bad.yaml"
    bad.write_text("version: 1\ncameras: []\nlooks: {a: {}}\n")
    assert main(["check", str(bad)]) == 2
    assert "at least one camera" in capsys.readouterr().err


def test_render_bakes_one_file_per_camera(tmp_path):
    assert main(["render", EXAMPLE, "praise-warm", "--out", str(tmp_path)]) == 0
    for cam in ("cam1", "cam2", "cam3"):
        assert read_cube(tmp_path / f"praise-warm_{cam}.cube").shape == (33 ** 3, 3)


def test_probe_reports_a_closed_port(capsys):
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    assert main(["probe", "127.0.0.1", "--port", str(port), "--timeout", "1"]) == 1
    assert "closed" in capsys.readouterr().out


def test_bench_runs_and_prints_a_table(capsys):
    assert main(["bench", "--samples", "2000"]) == 0
    out = capsys.readouterr().out
    assert "Knob move" in out and "vivid" in out
