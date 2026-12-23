"""HDR transfer functions and the SDR deliverable of the dual pipeline.

The ``dual_sdr_hdr`` pipeline grades once, in an HDR primary (Rec.2020 PQ or HLG), and
derives a Rec.709 SDR picture from that master:

    HDR signal -> display light (nits, Rec.2020) -> SDR exposure
               -> Rec.2020 to Rec.709 with soft gamut compression
               -> highlight roll-off (knee) -> BT.1886 encode
               -> SDR saturation, lift, gamma, gain

Everything here is closed-form numpy on plain arrays. ``preview/js/pipeline.js`` is the
same math in the browser; the two are pinned to the same published constants by tests.

References: SMPTE ST 2084 (PQ), ITU-R BT.2100 (HLG, OOTF), ITU-R BT.2087 (Rec.2020 to
Rec.709), ITU-R BT.2408 (203 nit HDR reference white), ITU-R BT.1886 (SDR EOTF).
"""
from __future__ import annotations

import numpy as np

from .looks import HDR_PIPELINES, SdrTrim, ShowError

# ---- SMPTE ST 2084 (PQ) ---------------------------------------------------------
PQ_M1 = 2610.0 / 16384.0
PQ_M2 = 2523.0 / 4096.0 * 128.0
PQ_C1 = 3424.0 / 4096.0
PQ_C2 = 2413.0 / 4096.0 * 32.0
PQ_C3 = 2392.0 / 4096.0 * 32.0
PQ_PEAK_NITS = 10000.0

# ---- ITU-R BT.2100 HLG ----------------------------------------------------------
HLG_A = 0.17883277
HLG_B = 1.0 - 4.0 * HLG_A
HLG_C = 0.5 - HLG_A * np.log(4.0 * HLG_A)
HLG_SYSTEM_GAMMA = 1.2                 # nominal, for a 1000 nit display

# ---- levels ---------------------------------------------------------------------
HDR_REFERENCE_WHITE_NITS = 203.0       # BT.2408: where SDR peak white sits in HDR
SDR_PEAK_NITS = 100.0
SDR_GAMMA = 2.4                        # BT.1886

REC2020_LUMA = np.array([0.2627, 0.6780, 0.0593])
REC709_LUMA = np.array([0.2126, 0.7152, 0.0722])

REC2020_TO_REC709 = np.array([
    [1.660491, -0.587641, -0.072850],
    [-0.124550, 1.132900, -0.008349],
    [-0.018151, -0.100579, 1.118730],
])
REC709_TO_REC2020 = np.linalg.inv(REC2020_TO_REC709)

GAMUT_COMPRESS_THRESHOLD = 0.1


def transfer_of(pipeline: str) -> str:
    """ "pq" or "hlg" for an HDR pipeline name."""
    if pipeline not in HDR_PIPELINES:
        raise ShowError(f"{pipeline!r} is not an HDR pipeline; expected one of {HDR_PIPELINES}")
    return "pq" if pipeline == "rec2020_pq" else "hlg"


# ---- PQ -------------------------------------------------------------------------
def pq_encode(nits) -> np.ndarray:
    """Display light in nits to a PQ signal in 0..1 (the inverse EOTF)."""
    y = np.clip(np.asarray(nits, dtype=np.float64) / PQ_PEAK_NITS, 0.0, 1.0) ** PQ_M1
    return ((PQ_C1 + PQ_C2 * y) / (1.0 + PQ_C3 * y)) ** PQ_M2


def pq_decode(signal) -> np.ndarray:
    """A PQ signal in 0..1 to display light in nits (the EOTF)."""
    e = np.clip(np.asarray(signal, dtype=np.float64), 0.0, 1.0) ** (1.0 / PQ_M2)
    return PQ_PEAK_NITS * (np.maximum(e - PQ_C1, 0.0) / (PQ_C2 - PQ_C3 * e)) ** (1.0 / PQ_M1)


# ---- HLG ------------------------------------------------------------------------
def hlg_oetf(scene) -> np.ndarray:
    """Scene light in 0..1 to an HLG signal in 0..1."""
    e = np.clip(np.asarray(scene, dtype=np.float64), 0.0, 1.0)
    upper = HLG_A * np.log(np.maximum(12.0 * e - HLG_B, 1e-12)) + HLG_C
    return np.where(e <= 1.0 / 12.0, np.sqrt(3.0 * e), upper)


def hlg_inverse_oetf(signal) -> np.ndarray:
    """An HLG signal in 0..1 to scene light in 0..1."""
    s = np.clip(np.asarray(signal, dtype=np.float64), 0.0, 1.0)
    return np.where(s <= 0.5, s * s / 3.0, (np.exp((s - HLG_C) / HLG_A) + HLG_B) / 12.0)


def hlg_to_nits(signal_rgb, peak_nits: float = 1000.0) -> np.ndarray:
    """HLG Rec.2020 signal to display light, through the BT.2100 OOTF."""
    scene = hlg_inverse_oetf(signal_rgb)
    luma = np.sum(scene * REC2020_LUMA, axis=-1, keepdims=True)
    return peak_nits * scene * np.maximum(luma, 1e-9) ** (HLG_SYSTEM_GAMMA - 1.0)


def nits_to_hlg(nits_rgb, peak_nits: float = 1000.0) -> np.ndarray:
    """Display light to an HLG Rec.2020 signal, through the inverse OOTF."""
    display = np.clip(np.asarray(nits_rgb, dtype=np.float64) / peak_nits, 0.0, None)
    luma = np.sum(display * REC2020_LUMA, axis=-1, keepdims=True)
    scene = display * np.maximum(luma, 1e-9) ** ((1.0 - HLG_SYSTEM_GAMMA) / HLG_SYSTEM_GAMMA)
    return hlg_oetf(scene)


def to_nits(signal_rgb, transfer: str, peak_nits: float = 1000.0) -> np.ndarray:
    """Decode an HDR signal (``"pq"`` or ``"hlg"``) to display light in nits."""
    if transfer == "pq":
        return pq_decode(signal_rgb)
    if transfer == "hlg":
        return hlg_to_nits(signal_rgb, peak_nits)
    raise ShowError(f"unknown HDR transfer {transfer!r}; expected 'pq' or 'hlg'")


# ---- gamut and tone mapping -----------------------------------------------------
def gamut_compress(rgb, luma=REC709_LUMA, threshold: float = GAMUT_COMPRESS_THRESHOLD) -> np.ndarray:
    """Pull out-of-gamut colours inside by desaturating toward their own luminance.

    A colour is out of gamut when a channel goes negative. Each pixel is scaled toward
    its luminance just far enough that its lowest channel stays above zero; the scale
    eases in below ``threshold`` (lowest channel as a fraction of luminance), so the
    edge of the gamut does not show as a hard line. In-gamut colours are untouched.
    """
    rgb = np.asarray(rgb, dtype=np.float64)
    y = np.sum(rgb * luma, axis=-1, keepdims=True)
    safe_y = np.maximum(y, 1e-9)
    low = np.min(rgb, axis=-1, keepdims=True) / safe_y          # 1 is grey, below 0 is out of gamut
    eased = np.where(low >= threshold, low,
                     threshold * np.exp((np.minimum(low, threshold) - threshold) / threshold))
    scale = np.where(low >= threshold, 1.0, (1.0 - eased) / np.maximum(1.0 - low, 1e-9))
    out = y + scale * (rgb - y)
    return np.where(y > 0.0, out, 0.0)


def knee_start(rolloff: float) -> float:
    """Where the highlight shoulder begins, as a fraction of SDR peak white."""
    return 0.9 - 0.6 * min(1.0, max(0.0, float(rolloff)))


def tone_map(relative, rolloff: float = 0.5) -> np.ndarray:
    """Highlight roll-off. Input and output are linear, 1.0 is SDR peak white.

    Below the knee the picture is untouched. Above it an exponential shoulder carries
    on from the knee with the same slope and approaches 1.0, so HDR highlights fold
    into the SDR range without a visible corner and never clip hard.
    """
    x = np.maximum(np.asarray(relative, dtype=np.float64), 0.0)
    knee = knee_start(rolloff)
    span = 1.0 - knee
    shoulder = knee + span * (1.0 - np.exp(-(np.maximum(x, knee) - knee) / span))
    return np.where(x <= knee, x, shoulder)


def apply_sdr_grade(signal_rgb, trim: SdrTrim) -> np.ndarray:
    """SDR saturation then master lift, gamma, gain, on a Rec.709 signal."""
    v = np.asarray(signal_rgb, dtype=np.float64)
    luma = np.sum(v * REC709_LUMA, axis=-1, keepdims=True)
    v = luma + trim.saturation * (v - luma)
    v = trim.gain * (v + trim.lift * (1.0 - v))
    return np.where(v > 0.0, np.maximum(v, 0.0) ** (1.0 / trim.gamma), v)


def sdr_from_hdr(signal_rgb, transfer: str = "pq", peak_nits: float = 1000.0,
                 trim: SdrTrim | None = None) -> np.ndarray:
    """The tone-mapped Rec.709 SDR signal for an HDR Rec.2020 signal.

    ``signal_rgb`` is an (..., 3) array of PQ or HLG code values in 0..1. The result is
    a BT.1886 Rec.709 signal in 0..1. HDR reference white (203 nits) lands on SDR peak
    white before the knee, as BT.2408 recommends, so mid tones keep their place and
    only the highlights are folded.
    """
    trim = trim or SdrTrim()
    nits = to_nits(signal_rgb, transfer, peak_nits)
    relative = nits * (2.0 ** trim.exposure) / HDR_REFERENCE_WHITE_NITS
    rec709 = gamut_compress(relative @ REC2020_TO_REC709.T)
    mapped = np.clip(tone_map(rec709, trim.rolloff), 0.0, 1.0)
    signal = apply_sdr_grade(mapped ** (1.0 / SDR_GAMMA), trim)
    return np.clip(signal, 0.0, 1.0)
