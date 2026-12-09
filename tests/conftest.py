from pathlib import Path

import pytest

from stagegrade.drivers import SimDevice
from stagegrade.engine import Engine
from stagegrade.looks import Show

REPO = Path(__file__).resolve().parents[1]
SLOG3 = "S-Log3 S-Gamut3.Cine"
LUT_SIZE = 9      # small LUTs keep the engine tests fast; color accuracy tests use 33


class FakeClock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def show_dict() -> dict:
    return {
        "version": 1,
        "lut_size": LUT_SIZE,
        "cameras": [
            {"id": "cam1", "name": "Wide", "color_space": SLOG3, "device": {"driver": "sim"}},
            {"id": "cam2", "name": "Tight", "color_space": "V-Log V-Gamut", "box_range": "full",
             "device": {"driver": "sim"}},
        ],
        "looks": {
            "neutral": {},
            "warm": {"cdl": {"slope": [1.08, 1.0, 0.92], "sat": 1.1}},
            "cool": {"cdl": {"slope": [0.92, 1.0, 1.08]}},
        },
        "scenes": {
            "walk-in": {"*": {"look": "neutral"}},
            "praise": {"*": {"look": "warm"}, "cam2": {"look": "warm", "trim": {"exposure": 0.25}}},
            "prayer": {"*": {"look": "cool", "trim": {"saturation": 0.8}}},
            "cam1-only": {"cam1": {"look": "cool"}},
        },
    }


@pytest.fixture
def show() -> Show:
    return Show.from_dict(show_dict())


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def devices() -> dict:
    return {"cam1": SimDevice(lut_size=LUT_SIZE, max_update_hz=10.0),
            "cam2": SimDevice(lut_size=LUT_SIZE, max_update_hz=10.0)}


@pytest.fixture
def engine(show, devices, clock) -> Engine:
    eng = Engine(show, devices=devices, clock=clock)
    eng.start("walk-in")
    return eng
