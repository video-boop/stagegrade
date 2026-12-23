/* The modular workspace: which panes are open, which layout preset is active, and how
 * big the resizable panes are. All of it is kept in localStorage.
 *
 * The DOM contract is small. Each pane is an element with data-pane="<name>"; this
 * module sets its hidden attribute. Layout is done in CSS from classes on <body>
 * (no-viewer, no-scopes, no-side, has-io ...) and two custom properties on <html>
 * (--scopes-h, --panel-w).
 */

export const PANES = ["viewer", "slots", "color", "scopes", "scenes", "io"];

export const PRESETS = {
  full: {
    label: "Full Desk",
    panes: { viewer: true, slots: true, color: true, scopes: true, scenes: true, io: false },
    sizes: { scopesH: 236, panelW: 372 },
  },
  shading: {
    label: "External Monitor",
    panes: { viewer: false, slots: true, color: true, scopes: true, scenes: false, io: false },
    sizes: { scopesH: 236, panelW: 520 },
  },
  dual: {
    label: "Dual SDR + HDR",
    panes: { viewer: true, slots: true, color: true, scopes: true, scenes: false, io: false },
    sizes: { scopesH: 272, panelW: 372 },
  },
};

export const SIZE_LIMITS = {
  scopesH: [150, 560],
  panelW: [320, 640],
};

const STORAGE_KEY = "stagegrade.workspace.v1";

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;       // storage can be blocked; the workspace still works for the session
  }
}

export function loadJson(key, fallback) {
  try {
    const raw = storage()?.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function saveJson(key, value) {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    /* quota or privacy mode: nothing to do */
  }
}

function clampSize(name, value) {
  const [lo, hi] = SIZE_LIMITS[name];
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : PRESETS.full.sizes[name];
}

export class Workspace {
  /* onChange(workspace, reason) fires after every change. onPreset(id) fires when a
   * preset is applied, so the app can set what belongs to it (the dual pipeline). */
  constructor({ onChange = () => {}, onPreset = () => {}, accepts = () => true } = {}) {
    this.onChange = onChange;
    this.onPreset = onPreset;
    this.accepts = accepts;      // accepts(id): may this preset be shown as active right now?
    const saved = loadJson(STORAGE_KEY, null);
    const base = PRESETS.full;
    this.preset = saved && (saved.preset === null || PRESETS[saved.preset]) ? saved.preset : "full";
    this.panes = { ...base.panes };
    this.sizes = { ...base.sizes };
    this.extra = {};
    if (saved) {
      for (const name of PANES) {
        if (typeof saved.panes?.[name] === "boolean") this.panes[name] = saved.panes[name];
      }
      for (const name of Object.keys(SIZE_LIMITS)) {
        if (saved.sizes?.[name] !== undefined) this.sizes[name] = clampSize(name, saved.sizes[name]);
      }
      if (saved.extra && typeof saved.extra === "object") this.extra = saved.extra;
    }
  }

  save() {
    saveJson(STORAGE_KEY, { preset: this.preset, panes: this.panes, sizes: this.sizes, extra: this.extra });
  }

  /* Anything else the app wants remembered with the layout (pipeline, scope setup). */
  remember(key, value) {
    this.extra[key] = value;
    this.save();
  }

  recall(key, fallback) {
    return key in this.extra ? this.extra[key] : fallback;
  }

  /* The preset whose panes match what is open now, or null for a custom layout. */
  matchPreset() {
    for (const id of [this.preset, ...Object.keys(PRESETS)]) {
      if (!id || !PRESETS[id] || !this.accepts(id)) continue;
      const want = PRESETS[id].panes;
      if (PANES.every((name) => want[name] === this.panes[name])) return id;
    }
    return null;
  }

  /* Call when something a preset depends on changed outside the workspace. */
  refreshPreset() {
    const next = this.matchPreset();
    if (next !== this.preset) {
      this.preset = next;
      this.apply("preset-match");
    }
  }

  setPane(name, on) {
    if (!PANES.includes(name) || this.panes[name] === !!on) return;
    this.panes[name] = !!on;
    this.preset = this.matchPreset();
    this.apply("pane");
  }

  togglePane(name) {
    this.setPane(name, !this.panes[name]);
  }

  applyPreset(id) {
    const preset = PRESETS[id];
    if (!preset) return;
    this.preset = id;
    this.panes = { ...preset.panes };
    this.sizes = { ...this.sizes, ...preset.sizes };
    this.onPreset(id);
    this.apply("preset");
  }

  setSize(name, value, { save = true } = {}) {
    this.sizes[name] = clampSize(name, value);
    this.applySizes();
    if (save) this.save();
  }

  applySizes() {
    const root = document.documentElement;
    root.style.setProperty("--scopes-h", `${this.sizes.scopesH}px`);
    root.style.setProperty("--panel-w", `${this.sizes.panelW}px`);
  }

  apply(reason = "init") {
    const body = document.body;
    for (const name of PANES) {
      document.querySelectorAll(`[data-pane="${name}"]`).forEach((el) => { el.hidden = !this.panes[name]; });
      body.classList.toggle(`no-${name}`, !this.panes[name]);
      document.querySelectorAll(`[data-pane-toggle="${name}"]`).forEach((btn) => {
        btn.setAttribute("aria-pressed", String(this.panes[name]));
      });
    }
    body.classList.toggle("no-side", !this.panes.color && !this.panes.scenes);
    body.classList.toggle("has-io", this.panes.io);
    body.classList.toggle("no-stage", !this.panes.viewer && !this.panes.slots && !this.panes.scopes);
    body.dataset.preset = this.preset || "custom";
    document.querySelectorAll("[data-preset-btn]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.presetBtn === this.preset));
    });
    this.applySizes();
    this.save();
    this.onChange(this, reason);
  }
}

/* A draggable splitter. axis "x" resizes a width, "y" a height. sign is +1 when
 * dragging toward positive x / y grows the pane, -1 when it shrinks it. */
export function bindSplitter(handle, { axis, sign, get, set, reset }) {
  let drag = null;
  let frame = 0;
  let pending = null;
  const flush = () => {
    frame = 0;
    if (pending !== null) set(pending, false);
    pending = null;
  };
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    handle.setPointerCapture(e.pointerId);
    drag = { start: axis === "x" ? e.clientX : e.clientY, size: get() };
    handle.classList.add("dragging");
    document.body.classList.add(axis === "x" ? "resizing-x" : "resizing-y");
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const now = axis === "x" ? e.clientX : e.clientY;
    pending = drag.size + (now - drag.start) * sign;
    if (!frame) frame = requestAnimationFrame(flush);
  });
  const end = (e) => {
    if (!drag) return;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const now = axis === "x" ? e.clientX : e.clientY;
    set(drag.size + (now - drag.start) * sign, true);
    pending = null;
    drag = null;
    handle.classList.remove("dragging");
    document.body.classList.remove("resizing-x", "resizing-y");
    if (handle.hasPointerCapture?.(e.pointerId)) handle.releasePointerCapture(e.pointerId);
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("dblclick", () => reset());
  handle.addEventListener("keydown", (e) => {
    const grow = axis === "x" ? "ArrowRight" : "ArrowDown";
    const shrink = axis === "x" ? "ArrowLeft" : "ArrowUp";
    const step = e.shiftKey ? 48 : 12;
    if (e.key === grow) { e.preventDefault(); set(get() + step * sign, true); }
    else if (e.key === shrink) { e.preventDefault(); set(get() - step * sign, true); }
    else if (e.key === "Home") { e.preventDefault(); reset(); }
  });
}
