"""The virtual preview scopes keep the original canvases and expose matching math."""
from __future__ import annotations

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PREVIEW = ROOT / "preview"


def test_preview_scope_canvases_keep_original_ids_and_sizes():
    html = (PREVIEW / "index.html").read_text()
    assert 'id="waveform"' in html
    assert 'width="360" height="120"' in html
    assert 'id="vectorscope"' in html
    assert 'width="160" height="120"' in html
    assert 'class="scopes"' in html
    assert 'id="waveform-caption"' in html
    assert "Waveform · Parade" in html


def test_preview_scopes_read_the_graded_lut_unless_bypassed():
    app = (PREVIEW / "js" / "app.js").read_text()
    assert "cs.bypass ? null : cs.lut" in app
    assert "drawWaveform" in app
    assert "drawVectorscope" in app
    scopes = (PREVIEW / "js" / "scopes.js").read_text()
    assert "SKIN_LINE_DEGREES = 123" in scopes
    assert "parade" in scopes
    assert "vectorTargets" in scopes


def test_preview_scope_math_matches_rec709_targets():
    subprocess.check_call(["node", str(ROOT / "scripts" / "check_preview_scopes.mjs")])
