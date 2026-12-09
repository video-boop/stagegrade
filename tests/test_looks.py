import copy

import pytest

from conftest import REPO, show_dict
from stagegrade.cube import lattice, write_cube
from stagegrade.looks import CDL, Camera, Show, ShowError, Trim


def test_trim_clamps_to_its_ranges():
    trim = Trim(exposure=99, contrast=0.0, saturation=-1, temp=5, tint=-5)
    assert (trim.exposure, trim.contrast, trim.saturation, trim.temp, trim.tint) == (3.0, 0.5, 0.0, 1.0, -1.0)
    assert Trim().is_neutral and not trim.is_neutral


def test_trim_adjusted_and_bad_input():
    assert Trim().adjusted(exposure=0.5).exposure == 0.5
    with pytest.raises(ShowError, match="unknown trim"):
        Trim().adjusted(gamma=1.0)
    with pytest.raises(ShowError, match="not a number"):
        Trim(exposure=float("nan"))
    with pytest.raises(ShowError, match="unknown trim"):
        Trim.from_dict({"sharpness": 1})


def test_trim_to_dict_only_lists_changes():
    assert Trim().to_dict() == {}
    assert Trim(exposure=0.25, saturation=0.9).to_dict() == {"exposure": 0.25, "saturation": 0.9}


def test_cdl_parsing():
    cdl = CDL.from_dict({"slope": [1.1, 1, 0.9], "sat": 1.2})
    assert cdl.slope == (1.1, 1.0, 0.9) and cdl.sat == 1.2 and not cdl.is_identity
    assert CDL.from_dict(None).is_identity
    with pytest.raises(ShowError, match="three numbers"):
        CDL.from_dict({"slope": [1, 2]})
    with pytest.raises(ShowError, match="unknown CDL"):
        CDL.from_dict({"gain": [1, 1, 1]})


def test_camera_rejects_a_bad_range():
    with pytest.raises(ShowError, match="box_range"):
        Camera(id="c", color_space="x", box_range="video")
    with pytest.raises(ShowError, match="missing"):
        Camera.from_dict({"id": "c"})


def test_show_loads_and_resolves_scenes(show):
    assert [c.id for c in show.cameras] == ["cam1", "cam2"]
    praise = show.scene("praise")
    assert praise.for_camera("cam1").look == "warm" and praise.for_camera("cam1").trim.is_neutral
    assert praise.for_camera("cam2").trim.exposure == 0.25          # named camera beats "*"
    assert show.scene("cam1-only").for_camera("cam2") is None
    with pytest.raises(ShowError, match="no scene"):
        show.scene("encore")
    with pytest.raises(ShowError, match="no look"):
        show.look("sepia")
    with pytest.raises(ShowError, match="no camera"):
        show.camera("cam9")


@pytest.mark.parametrize("mutate, message", [
    (lambda d: d["cameras"].append(dict(d["cameras"][0])), "unique"),
    (lambda d: d["scenes"]["praise"].update({"cam9": {"look": "warm"}}), "unknown camera"),
    (lambda d: d["scenes"]["praise"].update({"cam1": {"look": "sepia"}}), "unknown look"),
    (lambda d: d["scenes"]["praise"].update({"cam1": {"trim": {}}}), "needs a 'look'"),
    (lambda d: d["cameras"][0].update({"id": "all"}), "reserved"),
    (lambda d: d["cameras"][0].update({"id": "cam/1"}), "no '/'"),
    (lambda d: d.update({"version": 2}), "not supported"),
    (lambda d: d.update({"cues": {}}), "unknown top-level"),
    (lambda d: d.update({"cameras": []}), "at least one camera"),
    (lambda d: d.update({"looks": {}}), "at least one look"),
    (lambda d: d.update({"lut_size": 129}), "lut_size"),
    (lambda d: d["looks"].update({"film": {"lut_file": "missing.cube"}}), "not found"),
    (lambda d: d["looks"].update({"film": {"gamma": 2}}), "unknown keys"),
])
def test_show_validation_catches_mistakes(mutate, message):
    data = copy.deepcopy(show_dict())
    mutate(data)
    with pytest.raises(ShowError, match=message):
        Show.from_dict(data)


def test_show_save_and_load_round_trip(tmp_path, show):
    path = tmp_path / "show.yaml"
    show.save(path)
    again = Show.load(path)
    assert again.to_dict() == show.to_dict()
    assert again.base_dir == tmp_path


def test_lut_files_resolve_relative_to_the_show_file(tmp_path):
    write_cube(tmp_path / "luts" / "film.cube", lattice(5))
    data = show_dict()
    data["looks"]["film"] = {"lut_file": "luts/film.cube"}
    show = Show.from_dict(data, base_dir=tmp_path)
    assert show.resolve_lut_path(show.look("film")) == tmp_path / "luts" / "film.cube"
    assert show.resolve_lut_path(show.look("neutral")) is None


def test_the_example_show_is_valid():
    show = Show.load(REPO / "examples" / "show.yaml")
    assert len(show.cameras) == 3 and "praise-warm" in show.scenes
