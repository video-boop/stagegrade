/* Colour wheels.
 *
 * A wheel edits one R, G, B triple (offset, power, slope, lift, gamma or gain). The
 * triple is the truth. The wheel only shows it two ways:
 *
 *   master   the Rec.709 luma of the triple, on the vertical fader and the outer ring
 *   puck     what is left once the master is taken out, a pure colour offset
 *
 * The puck moves on vectorscope axes: right is Cb (toward blue), up is Cr (toward
 * red). Because the puck offset has no luma, a balance move never changes exposure,
 * and triple -> (master, puck) -> triple is exact, so typing a number and dragging the
 * puck can be mixed freely.
 */

import { CB_TO_B, CR_TO_R } from "./companion.js";

const LUMA = [0.2126, 0.7152, 0.0722];
const RING = 0.84;          // the puck field ends here; outside is the master ring
const FINE = 0.2;           // Shift-drag gearing

export function splitTriple(rgb, range) {
  const master = LUMA[0] * rgb[0] + LUMA[1] * rgb[1] + LUMA[2] * rgb[2];
  return {
    master,
    x: (rgb[2] - master) / (CB_TO_B * range),
    y: (rgb[0] - master) / (CR_TO_R * range),
  };
}

export function joinTriple(master, x, y, range) {
  const dR = CR_TO_R * range * y;
  const dB = CB_TO_B * range * x;
  const dG = -(LUMA[0] * dR + LUMA[1] * 0 + LUMA[2] * dB) / LUMA[1];
  return [master + dR, master + dG, master + dB];
}

/* The colour a puck direction pushes toward, for painting the ring. */
function hueAt(x, y) {
  const d = joinTriple(0, x, y, 1);
  const peak = Math.max(Math.abs(d[0]), Math.abs(d[1]), Math.abs(d[2]), 1e-6);
  return d.map((v) => 0.5 + (0.5 * v) / peak);
}

const RESET_ICON = '<svg viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M2.6 7a4.4 4.4 0 1 0 1.35-3.17"/><path d="M2.4 1.9v2.5h2.5"/></svg>';

export class ColorWheel {
  /* options: name, label, neutral, range (puck at the rim), masterSpan (fader half
   * travel), min, max, step, digits, onChange(rgb, { live }) */
  constructor(root, options) {
    this.root = root;
    this.opt = { digits: 3, step: 0.001, ...options };
    this.rgb = [this.opt.neutral, this.opt.neutral, this.opt.neutral];
    this.drag = null;
    this.build();
    this.paintDisc();
    this.render();
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => { this.paintDisc(); this.render(); });
      this.observer.observe(this.disc);
    }
  }

  build() {
    const { name, label } = this.opt;
    this.root.classList.add("wheel");
    this.root.dataset.wheel = name;
    this.root.innerHTML = `
      <div class="wheel-head">
        <span class="wheel-name">${label}</span>
        <button type="button" class="wheel-reset icon-btn" title="Reset ${label}" aria-label="Reset ${label}">${RESET_ICON}</button>
      </div>
      <div class="wheel-body">
        <div class="wheel-disc" tabindex="0" role="group" aria-label="${label} colour balance. Drag the puck, hold Shift for fine, drag the outer ring for master, double-click to reset.">
          <canvas class="wheel-canvas"></canvas>
          <span class="wheel-puck" aria-hidden="true"></span>
        </div>
        <div class="wheel-master" tabindex="0" role="slider" aria-orientation="vertical" aria-label="${label} master">
          <span class="wheel-master-zero" aria-hidden="true"></span>
          <span class="wheel-master-cap" aria-hidden="true"></span>
        </div>
      </div>
      <div class="wheel-rgb">
        <label class="ch r"><span>R</span><input type="number" id="${name}-r" inputmode="decimal" aria-label="${label} red"></label>
        <label class="ch g"><span>G</span><input type="number" id="${name}-g" inputmode="decimal" aria-label="${label} green"></label>
        <label class="ch b"><span>B</span><input type="number" id="${name}-b" inputmode="decimal" aria-label="${label} blue"></label>
      </div>`;
    this.disc = this.root.querySelector(".wheel-disc");
    this.canvas = this.root.querySelector(".wheel-canvas");
    this.puck = this.root.querySelector(".wheel-puck");
    this.fader = this.root.querySelector(".wheel-master");
    this.cap = this.root.querySelector(".wheel-master-cap");
    this.inputs = [...this.root.querySelectorAll(".wheel-rgb input")];
    for (const input of this.inputs) {
      input.step = String(this.opt.step);
      input.min = String(this.opt.min);
      input.max = String(this.opt.max);
    }
    this.root.querySelector(".wheel-reset").addEventListener("click", () => this.reset());
    this.bindDisc();
    this.bindFader();
    this.inputs.forEach((input, channel) => {
      const commit = () => {
        const value = Number(input.value);
        if (input.value === "" || !Number.isFinite(value)) { this.render(false); return; }
        const next = [...this.rgb];
        next[channel] = value;
        this.commit(next, { keep: false });
      };
      input.addEventListener("input", () => {
        const value = Number(input.value);
        if (input.value !== "" && Number.isFinite(value)) {
          const next = [...this.rgb];
          next[channel] = value;
          this.commit(next, { keep: input });
        }
      });
      input.addEventListener("change", commit);
      input.addEventListener("keydown", (e) => { e.stopPropagation(); });
    });
  }

  clampTriple(rgb) {
    return rgb.map((v) => Math.min(this.opt.max, Math.max(this.opt.min, v)));
  }

  /* Programmatic update: no onChange. */
  set(rgb) {
    this.rgb = rgb.map(Number);
    this.render();
  }

  get() {
    return [...this.rgb];
  }

  commit(rgb, { keep = null } = {}) {
    this.rgb = this.clampTriple(rgb);
    this.render(keep);
    this.opt.onChange?.([...this.rgb]);
  }

  reset() {
    this.commit([this.opt.neutral, this.opt.neutral, this.opt.neutral]);
  }

  /* Relative moves, used by gamepads, MIDI and the Companion wheel/nudge action. */
  nudge(axis, delta) {
    const { range } = this.opt;
    const parts = splitTriple(this.rgb, range);
    if (axis === "master") parts.master += delta;
    else if (axis === "x") parts.x += delta / range;
    else if (axis === "y") parts.y += delta / range;
    else {
      const next = [...this.rgb];
      next["rgb".indexOf(axis)] += delta;
      this.commit(next);
      return;
    }
    this.commit(joinTriple(parts.master, parts.x, parts.y, range));
  }

  setMaster(master) {
    const { range } = this.opt;
    const parts = splitTriple(this.rgb, range);
    this.commit(joinTriple(master, parts.x, parts.y, range));
  }

  render(keep = null) {
    const { range, neutral, masterSpan, digits } = this.opt;
    const parts = splitTriple(this.rgb, range);
    // The puck stays inside the field even when typed values go further.
    const len = Math.hypot(parts.x, parts.y);
    const k = len > 1 ? 1 / len : 1;
    this.puck.style.left = `${50 + parts.x * k * RING * 50}%`;
    this.puck.style.top = `${50 - parts.y * k * RING * 50}%`;
    this.puck.classList.toggle("off", len > 1.0001);
    this.disc.classList.toggle("moved", len > 0.004);
    const m = Math.min(1, Math.max(-1, (parts.master - neutral) / masterSpan));
    this.cap.style.top = `${50 - m * 50}%`;
    this.fader.setAttribute("aria-valuenow", parts.master.toFixed(digits));
    this.fader.setAttribute("aria-valuemin", (neutral - masterSpan).toFixed(digits));
    this.fader.setAttribute("aria-valuemax", (neutral + masterSpan).toFixed(digits));
    this.fader.classList.toggle("moved", Math.abs(parts.master - neutral) > 10 ** -digits / 2);
    this.inputs.forEach((input, channel) => {
      if (input === keep || (document.activeElement === input && keep !== false)) return;
      input.value = this.rgb[channel].toFixed(digits);
    });
  }

  paintDisc() {
    const css = this.disc.clientWidth || 96;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = Math.max(32, Math.round(css * dpr));
    if (this.canvas.width === size) return;
    this.canvas.width = size;
    this.canvas.height = size;
    const ctx = this.canvas.getContext("2d");
    const img = ctx.createImageData(size, size);
    const c = (size - 1) / 2;
    const radius = size / 2;
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const x = (px - c) / radius;
        const y = -(py - c) / radius;
        const r = Math.hypot(x, y);
        const i = (py * size + px) * 4;
        if (r > 1) continue;
        const hue = hueAt(x / (r || 1), y / (r || 1));
        const edge = Math.min(1, (1 - r) * radius);                 // antialias the rim
        if (r >= RING + 0.035) {
          // Master ring: the hue it pushes toward, slightly muted.
          img.data[i] = 40 + hue[0] * 190;
          img.data[i + 1] = 40 + hue[1] * 190;
          img.data[i + 2] = 40 + hue[2] * 190;
          img.data[i + 3] = 255 * edge;
        } else if (r >= RING) {
          img.data[i] = 9; img.data[i + 1] = 10; img.data[i + 2] = 11;
          img.data[i + 3] = 255;
        } else {
          // Puck field: graphite, with the hue just showing toward the edge.
          const t = (r / RING) ** 2 * 0.2;
          const base = 20 + (1 - r / RING) * 12;
          img.data[i] = base + hue[0] * 255 * t;
          img.data[i + 1] = base + 1 + hue[1] * 255 * t;
          img.data[i + 2] = base + 2 + hue[2] * 255 * t;
          img.data[i + 3] = 255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    ctx.strokeStyle = "rgba(255,255,255,0.09)";
    ctx.lineWidth = Math.max(1, dpr);
    ctx.beginPath();
    ctx.moveTo(radius, radius * (1 - RING) + 2);
    ctx.lineTo(radius, radius * (1 + RING) - 2);
    ctx.moveTo(radius * (1 - RING) + 2, radius);
    ctx.lineTo(radius * (1 + RING) - 2, radius);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(radius, radius, radius * RING * 0.5, 0, Math.PI * 2);
    ctx.stroke();
  }

  bindDisc() {
    const disc = this.disc;
    disc.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const rect = disc.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const radius = rect.width / 2;
      const dist = Math.hypot(e.clientX - cx, e.clientY - cy) / radius;
      disc.setPointerCapture(e.pointerId);
      disc.focus({ preventScroll: true });
      const parts = splitTriple(this.rgb, this.opt.range);
      this.drag = dist >= RING
        ? { kind: "ring", cx, cy, angle: Math.atan2(e.clientY - cy, e.clientX - cx), master: parts.master, x: parts.x, y: parts.y }
        : { kind: "puck", lastX: e.clientX, lastY: e.clientY, radius: radius * RING, master: parts.master, x: parts.x, y: parts.y };
      disc.classList.add("dragging");
      e.preventDefault();
    });
    disc.addEventListener("pointermove", (e) => {
      const drag = this.drag;
      if (!drag) return;
      const gear = e.shiftKey ? FINE : 1;
      if (drag.kind === "puck") {
        // Relative, so the puck never jumps to the pointer and Shift can gear it down.
        drag.x += ((e.clientX - drag.lastX) / drag.radius) * gear;
        drag.y -= ((e.clientY - drag.lastY) / drag.radius) * gear;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        const len = Math.hypot(drag.x, drag.y);
        if (len > 1) { drag.x /= len; drag.y /= len; }
      } else {
        const angle = Math.atan2(e.clientY - drag.cy, e.clientX - drag.cx);
        let delta = angle - drag.angle;
        if (delta > Math.PI) delta -= 2 * Math.PI;
        if (delta < -Math.PI) delta += 2 * Math.PI;
        drag.angle = angle;
        // One full clockwise turn of the ring is the whole fader travel.
        drag.master += (delta / (2 * Math.PI)) * 2 * this.opt.masterSpan * gear;
      }
      this.commit(joinTriple(drag.master, drag.x, drag.y, this.opt.range));
    });
    const end = (e) => {
      if (!this.drag) return;
      this.drag = null;
      disc.classList.remove("dragging");
      if (disc.hasPointerCapture?.(e.pointerId)) disc.releasePointerCapture(e.pointerId);
    };
    disc.addEventListener("pointerup", end);
    disc.addEventListener("pointercancel", end);
    disc.addEventListener("dblclick", (e) => { e.preventDefault(); this.reset(); });
    disc.addEventListener("wheel", (e) => {
      e.preventDefault();
      const step = (this.opt.masterSpan / 40) * (e.shiftKey ? FINE : 1);
      this.nudge("master", e.deltaY < 0 ? step : -step);
    }, { passive: false });
    disc.addEventListener("keydown", (e) => {
      const step = this.opt.range * (e.shiftKey ? 0.01 : 0.05);
      const moves = { ArrowLeft: ["x", -step], ArrowRight: ["x", step], ArrowUp: ["y", step], ArrowDown: ["y", -step] };
      if (moves[e.key]) {
        e.preventDefault();
        e.stopPropagation();
        this.nudge(...moves[e.key]);
      } else if (e.key === "Delete" || e.key === "Backspace" || e.key === "Home") {
        e.preventDefault();
        e.stopPropagation();
        this.reset();
      }
    });
  }

  bindFader() {
    const fader = this.fader;
    let drag = null;
    fader.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      fader.setPointerCapture(e.pointerId);
      fader.focus({ preventScroll: true });
      const parts = splitTriple(this.rgb, this.opt.range);
      drag = { lastY: e.clientY, height: fader.getBoundingClientRect().height, master: parts.master };
      e.preventDefault();
    });
    fader.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const gear = e.shiftKey ? FINE : 1;
      drag.master -= ((e.clientY - drag.lastY) / drag.height) * 2 * this.opt.masterSpan * gear;
      drag.lastY = e.clientY;
      const { neutral, masterSpan } = this.opt;
      drag.master = Math.min(neutral + masterSpan, Math.max(neutral - masterSpan, drag.master));
      this.setMaster(drag.master);
    });
    const end = (e) => {
      drag = null;
      if (fader.hasPointerCapture?.(e.pointerId)) fader.releasePointerCapture(e.pointerId);
    };
    fader.addEventListener("pointerup", end);
    fader.addEventListener("pointercancel", end);
    fader.addEventListener("dblclick", (e) => { e.preventDefault(); this.setMaster(this.opt.neutral); });
    fader.addEventListener("keydown", (e) => {
      const step = (this.opt.masterSpan / (e.shiftKey ? 200 : 40));
      if (e.key === "ArrowUp" || e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); this.nudge("master", step); }
      else if (e.key === "ArrowDown" || e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); this.nudge("master", -step); }
      else if (e.key === "Home" || e.key === "Delete") { e.preventDefault(); e.stopPropagation(); this.setMaster(this.opt.neutral); }
    });
  }
}
