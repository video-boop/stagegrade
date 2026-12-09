import numpy as np
import pytest

from stagegrade.cube import (LutError, apply_lut, blend, cube_text, lattice, lut_size, read_cube,
                             sanitize, write_cube)


def test_lattice_is_red_fastest():
    lut = lattice(3)
    assert lut.shape == (27, 3)
    assert lut[0].tolist() == [0.0, 0.0, 0.0]
    assert lut[1].tolist() == [0.5, 0.0, 0.0]      # red moves first
    assert lut[3].tolist() == [0.0, 0.5, 0.0]      # then green
    assert lut[9].tolist() == [0.0, 0.0, 0.5]      # then blue
    assert lut[-1].tolist() == [1.0, 1.0, 1.0]


def test_lut_size_rejects_bad_shapes():
    assert lut_size(lattice(33)) == 33
    with pytest.raises(LutError):
        lut_size(np.zeros((10, 3), dtype=np.float32))
    with pytest.raises(LutError):
        lut_size(np.zeros((27, 4), dtype=np.float32))


def test_cube_round_trip(tmp_path):
    rng = np.random.default_rng(0)
    lut = rng.random((5 ** 3, 3), dtype=np.float32)
    path = write_cube(tmp_path / "sub" / "look.cube", lut, title="round trip")
    back = read_cube(path)
    assert back.shape == lut.shape
    assert np.abs(back - lut).max() < 1e-6
    assert not (tmp_path / "sub" / "look.cube.tmp").exists()


def test_cube_text_header():
    text = cube_text(lattice(2), title='my "look"')
    lines = text.splitlines()
    assert lines[0] == "TITLE \"my 'look'\""
    assert lines[1] == "LUT_3D_SIZE 2"
    assert len([l for l in lines[2:] if l.strip()]) == 8


def test_read_cube_rejects_bad_files(tmp_path):
    short = tmp_path / "short.cube"
    short.write_text("LUT_3D_SIZE 2\n0 0 0\n1 1 1\n")
    with pytest.raises(LutError, match="expected 8 rows"):
        read_cube(short)
    one_d = tmp_path / "1d.cube"
    one_d.write_text("LUT_1D_SIZE 2\n0 0 0\n1 1 1\n")
    with pytest.raises(LutError, match="1D"):
        read_cube(one_d)
    no_size = tmp_path / "nosize.cube"
    no_size.write_text("0 0 0\n")
    with pytest.raises(LutError, match="LUT_3D_SIZE"):
        read_cube(no_size)
    domain = tmp_path / "domain.cube"
    domain.write_text("LUT_3D_SIZE 2\nDOMAIN_MAX 2 2 2\n" + "0 0 0\n" * 8)
    with pytest.raises(LutError, match="domain"):
        read_cube(domain)


def test_read_cube_accepts_comments_and_default_domain(tmp_path):
    path = tmp_path / "ok.cube"
    rows = "\n".join("%f %f %f" % tuple(r) for r in lattice(2).tolist())
    path.write_text("# made by a test\nTITLE \"x\"\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\nLUT_3D_SIZE 2\n" + rows)
    assert np.allclose(read_cube(path), lattice(2))


def test_apply_identity_lut_returns_input():
    rng = np.random.default_rng(1)
    colours = rng.random((500, 3), dtype=np.float32)
    assert np.abs(apply_lut(lattice(17), colours) - colours).max() < 1e-5


def test_apply_lut_reproduces_a_linear_grade_exactly():
    # Tetrahedral interpolation is exact for any linear function, so this also
    # proves the channel order going into OpenColorIO is right.
    grid = lattice(9)
    lut = np.stack([grid[:, 0] * 0.5, grid[:, 1] * 0.25 + 0.1, 1.0 - grid[:, 2]], axis=1)
    rng = np.random.default_rng(2)
    colours = rng.random((500, 3), dtype=np.float32)
    expected = np.stack([colours[:, 0] * 0.5, colours[:, 1] * 0.25 + 0.1, 1.0 - colours[:, 2]], axis=1)
    assert np.abs(apply_lut(lut.astype(np.float32), colours) - expected).max() < 1e-5


def test_apply_lut_keeps_image_shape():
    image = np.random.default_rng(3).random((4, 6, 3), dtype=np.float32)
    assert apply_lut(lattice(5), image).shape == (4, 6, 3)


def test_blend():
    a, b = lattice(3), 1.0 - lattice(3)
    assert np.array_equal(blend(a, b, 0.0), a)
    assert np.array_equal(blend(a, b, 1.0), b)
    assert np.allclose(blend(a, b, 0.5), 0.5)
    assert np.array_equal(blend(a, b, 7.0), b)            # k is clamped
    with pytest.raises(LutError):
        blend(lattice(3), lattice(5), 0.5)


def test_sanitize_makes_a_lut_safe_for_hardware():
    lut = lattice(3).copy()
    lut[0] = [np.nan, -2.0, 5.0]
    lut[1] = [np.inf, -np.inf, 0.5]
    clean = sanitize(lut)
    assert clean.dtype == np.float32
    assert np.isfinite(clean).all()
    assert clean.min() >= 0.0 and clean.max() <= 1.0
    assert clean[0].tolist() == [0.0, 0.0, 1.0]
    assert clean[1].tolist() == [1.0, 0.0, 0.5]
