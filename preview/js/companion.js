/* Companion / Control API map for the preview.
 *
 * This is src/stagegrade/companion.py in the browser: the same actions, feedbacks,
 * OSC addresses and HTTP routes, and the same Bitfocus Companion page export.
 * tests/test_companion.py builds the export both ways and requires them to be equal.
 *
 * No DOM in this file: it runs under node for that test.
 */

export const OSC_PREFIX = "/stagegrade";
export const API_PREFIX = "/api/v1";
export const DEFAULT_OSC_PORT = 9000;
export const DEFAULT_HTTP_PORT = 9001;
export const COMPANION_OSC_PORT = 12321;

export const TOGGLE_CHOICES = ["toggle", "on", "off"];
export const RESET_SCOPES = ["all", "trim", "wheels"];
export const WHEELS = ["offset", "power", "slope", "lift", "gamma", "gain"];
export const WHEEL_AXES = ["x", "y", "master", "r", "g", "b"];
export const TRIM_PARAMS = ["exposure", "contrast", "saturation", "temp", "tint", "pivot"];

function param(name, type, description, extra = {}) {
  return { name, type, description, required: !("default" in extra), ...extra };
}

function action(id, label, description, params = [], osc = "") {
  return {
    id,
    label,
    description,
    params,
    osc: { address: osc || `${OSC_PREFIX}/${id}`, args: params.map((p) => p.name) },
    http: { method: "POST", path: `${API_PREFIX}/action/${id}` },
  };
}

export const ACTIONS = [
  action("slot/select", "Select slot",
    "Select the camera slot that trims, wheels, bypass and take act on.",
    [param("camera", "string", "Camera id from the show file.")]),
  action("scene/preload", "Preload scene",
    "Standby: bake a scene and park it in the idle LUT slots.",
    [param("scene", "string", "Scene name from the show file.")]),
  action("scene/go", "Go",
    "Take the preloaded scene. On two-slot boxes this is only a slot flip.",
    [], `${OSC_PREFIX}/go`),
  action("take", "Take",
    "Send the selected slot to program (the tally follows)."),
  action("grade/bypass", "Bypass",
    "Box bypass on the selected slot: the camera signal passes ungraded.",
    [param("state", "string", "on, off or toggle.", { default: "toggle", choices: TOGGLE_CHOICES })]),
  action("grade/false_color", "False colour",
    "Exposure false colour on the operator monitor. The on-air LUT is not touched.",
    [param("state", "string", "on, off or toggle.", { default: "toggle", choices: TOGGLE_CHOICES })]),
  action("grade/reset", "Reset grade",
    "Reset the selected slot: its live trim, its look's colour wheels, or both.",
    [param("scope", "string", "all, trim or wheels.", { default: "all", choices: RESET_SCOPES })]),
  action("pipeline/toggle_sdr_hdr", "SDR / HDR",
    "In the dual pipeline, flip the monitored deliverable between HDR and SDR. "
    + "In a single pipeline, switch between Rec.709 SDR and the HDR primary."),
  action("wheel/nudge", "Nudge wheel",
    "Move one colour wheel of the selected slot's look by a relative amount.",
    [param("wheel", "string", "Which wheel.", { choices: WHEELS }),
      param("axis", "string", "x and y move the puck, master the ring, r g b one channel.", { choices: WHEEL_AXES }),
      param("delta", "float", "Signed step, for example 0.01.")]),
  action("trim/nudge", "Nudge trim",
    "Move one live trim of the selected slot by a relative amount.",
    [param("param", "string", "Which trim.", { choices: TRIM_PARAMS }),
      param("delta", "float", "Signed step, for example 0.1.")]),
];

function feedback(id, label, type, description) {
  return {
    id,
    label,
    type,
    description,
    osc: { address: `${OSC_PREFIX}/feedback/${id}` },
    http: { method: "GET", path: `${API_PREFIX}/feedback`, key: id },
    companion_variable: `sg_${id}`,
  };
}

export const FEEDBACKS = [
  feedback("selected", "Selected slot", "string", "Camera id the controls act on."),
  feedback("program", "Program slot", "string", "Camera id that was last taken to program."),
  feedback("scene", "Scene on air", "string", "Name of the current scene."),
  feedback("preloaded", "Scene in standby", "string", "Name of the preloaded scene, or empty."),
  feedback("bypass", "Bypass", "bool", "True while the selected slot's box is bypassed."),
  feedback("false_color", "False colour", "bool", "True while false colour is on the monitor."),
  feedback("pipeline", "Pipeline", "string", "rec709_sdr, rec2020_hlg, rec2020_pq or dual_sdr_hdr."),
  feedback("monitor", "Monitored deliverable", "string", "hdr or sdr."),
];

export function controlMap() {
  return { osc_prefix: OSC_PREFIX, api_prefix: API_PREFIX, actions: ACTIONS, feedbacks: FEEDBACKS };
}

export function actionById(id) {
  const found = ACTIONS.find((a) => a.id === id);
  if (!found) throw new Error(`unknown action ${id}`);
  return found;
}

function asChoice(value) {
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") return value ? "on" : "off";
  const text = String(value).trim().toLowerCase();
  return { 1: "on", true: "on", 0: "off", false: "off" }[text] ?? text;
}

/* Check and convert an action's parameters: an object by name, or an array in order. */
export function bindParams(act, params = {}) {
  let given = params;
  if (Array.isArray(params)) {
    if (params.length > act.params.length) {
      throw new Error(`${act.id} takes ${act.params.length} argument(s), got ${params.length}`);
    }
    given = {};
    params.forEach((value, i) => { given[act.params[i].name] = value; });
  }
  const names = act.params.map((p) => p.name);
  const unknown = Object.keys(given).filter((k) => !names.includes(k));
  if (unknown.length) throw new Error(`${act.id}: unknown parameter(s) ${unknown.sort().join(", ")}`);
  const out = {};
  for (const p of act.params) {
    let value = given[p.name] ?? p.default;
    if (value === undefined || value === null) throw new Error(`${act.id} needs ${p.name}`);
    if (p.type === "float") {
      value = Number(value);
      if (!Number.isFinite(value)) throw new Error(`${act.id}: ${p.name} must be a finite number`);
    } else {
      value = p.choices === TOGGLE_CHOICES ? asChoice(value) : String(value);
      if (p.choices && !p.choices.includes(value)) {
        throw new Error(`${act.id}: ${p.name} must be one of ${p.choices.join(", ")}, got ${value}`);
      }
    }
    out[p.name] = value;
  }
  return out;
}

/* A float the way Python's "%g" prints it, so both exporters write the same text. */
function oscArgument(value) {
  if (typeof value !== "number") return String(value);
  return String(Number(value.toPrecision(6)));
}

/* The OSC message for an action: { address, args }. */
export function oscMessage(id, params = {}) {
  const act = actionById(id);
  const bound = bindParams(act, params);
  return { address: act.osc.address, args: act.params.map((p) => bound[p.name]) };
}

export function oscText(id, params = {}) {
  const msg = oscMessage(id, params);
  return [msg.address, ...msg.args.map(oscArgument)].join(" ");
}

function sortedJson(obj) {
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}: ${JSON.stringify(obj[k])}`).join(", ")}}`;
}

/* The HTTP request for an action: { method, url, body }. */
export function httpRequest(id, params = {}, base = "") {
  const act = actionById(id);
  return { method: act.http.method, url: `${base}${act.http.path}`, body: sortedJson(bindParams(act, params)) };
}

export function curlText(id, params = {}, base = `http://127.0.0.1:${DEFAULT_HTTP_PORT}`) {
  const req = httpRequest(id, params, base);
  return `curl -X ${req.method} ${req.url} -H 'Content-Type: application/json' -d '${req.body}'`;
}

/* Move a wheel's R, G, B triple along one axis. x and y are the puck: a colour
 * offset with zero Rec.709 luma (x is Cb, toward blue; y is Cr, toward red). */
const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
export const CR_TO_R = 2 * (1 - LUMA_R);
export const CB_TO_B = 2 * (1 - LUMA_B);

export function nudgeWheel(rgb, axis, delta, lo = -Infinity, hi = Infinity) {
  let [r, g, b] = rgb.map(Number);
  if (axis === "master") { r += delta; g += delta; b += delta; }
  else if (axis === "r") r += delta;
  else if (axis === "g") g += delta;
  else if (axis === "b") b += delta;
  else if (axis === "x" || axis === "y") {
    const dR = axis === "y" ? CR_TO_R * delta : 0;
    const dB = axis === "x" ? CB_TO_B * delta : 0;
    r += dR;
    g += -(LUMA_R * dR + LUMA_B * dB) / LUMA_G;
    b += dB;
  } else {
    throw new Error(`unknown wheel axis ${axis}`);
  }
  const fit = (v) => Math.min(hi, Math.max(lo, v));
  return [fit(r), fit(g), fit(b)];
}

/* ---- Bitfocus Companion page export ------------------------------------------- */
export const COMPANION_EXPORT_VERSION = 4;
export const COMPANION_COLUMNS = 8;
export const COMPANION_ROWS = 4;
const MAX_CAMERAS = COMPANION_COLUMNS - 1;
const MAX_SCENES = COMPANION_COLUMNS - 2;
const OSC_CONNECTION_ID = "stagegrade-osc";
const HTTP_CONNECTION_ID = "stagegrade-http";

const WHITE = 0xffffff;
const BLACK = 0x000000;
const GRAPHITE = 0x202225;
const COPPER = 0xffa26d;
const COPPER_INK = 0x1d1109;
const PGM_RED = 0xff5d50;
const OK_GREEN = 0x6fd3a0;
const WELL = 0x0c0d0e;

/* Every key on the page: row, column, text, action, parameters and lamps. */
export function companionLayout(cameras, scenes) {
  const keys = [];
  cameras.slice(0, MAX_CAMERAS).forEach(([camId, name], column) => {
    keys.push({
      row: 0,
      column,
      text: name ? `${camId.toUpperCase()}\\n${name}` : camId.toUpperCase(),
      action: "slot/select",
      params: { camera: camId },
      lamps: [["selected", camId, COPPER, COPPER_INK], ["program", camId, PGM_RED, WHITE]],
    });
  });
  keys.push({ row: 0, column: COMPANION_COLUMNS - 1, text: "SG\\nSETUP", setup: true, bgcolor: WELL, color: COPPER, lamps: [] });
  scenes.slice(0, MAX_SCENES).forEach((scene, column) => {
    keys.push({
      row: 1,
      column,
      text: scene,
      action: "scene/preload",
      params: { scene },
      lamps: [["preloaded", scene, OK_GREEN, BLACK], ["scene", scene, COPPER, COPPER_INK]],
    });
  });
  keys.push({ row: 1, column: COMPANION_COLUMNS - 2, text: "GO", action: "scene/go", params: {}, bgcolor: OK_GREEN, color: BLACK, lamps: [] });
  keys.push({ row: 1, column: COMPANION_COLUMNS - 1, text: "TAKE", action: "take", params: {}, bgcolor: PGM_RED, color: WHITE, lamps: [] });
  const row2 = [
    ["BYPASS", "grade/bypass", { state: "toggle" }, [["bypass", "1", PGM_RED, WHITE]]],
    ["FALSE\\nCOLOUR", "grade/false_color", { state: "toggle" }, [["false_color", "1", COPPER, COPPER_INK]]],
    ["RESET\\nGRADE", "grade/reset", { scope: "all" }, []],
    ["SDR / HDR", "pipeline/toggle_sdr_hdr", {}, [["monitor", "hdr", COPPER, COPPER_INK]]],
    ["EXP -", "trim/nudge", { param: "exposure", delta: -0.1 }, []],
    ["EXP +", "trim/nudge", { param: "exposure", delta: 0.1 }, []],
    ["SAT -", "trim/nudge", { param: "saturation", delta: -0.05 }, []],
    ["SAT +", "trim/nudge", { param: "saturation", delta: 0.05 }, []],
  ];
  const row3 = [
    ["LIFT -", "wheel/nudge", { wheel: "lift", axis: "master", delta: -0.005 }, []],
    ["LIFT +", "wheel/nudge", { wheel: "lift", axis: "master", delta: 0.005 }, []],
    ["GAMMA -", "wheel/nudge", { wheel: "gamma", axis: "master", delta: -0.02 }, []],
    ["GAMMA +", "wheel/nudge", { wheel: "gamma", axis: "master", delta: 0.02 }, []],
    ["GAIN -", "wheel/nudge", { wheel: "gain", axis: "master", delta: -0.02 }, []],
    ["GAIN +", "wheel/nudge", { wheel: "gain", axis: "master", delta: 0.02 }, []],
    ["TEMP -", "trim/nudge", { param: "temp", delta: -0.05 }, []],
    ["TEMP +", "trim/nudge", { param: "temp", delta: 0.05 }, []],
  ];
  [[2, row2], [3, row3]].forEach(([row, entries]) => {
    entries.forEach(([text, actionId, params, lamps], column) => {
      keys.push({ row, column, text, action: actionId, params, lamps });
    });
  });
  return keys;
}

function companionAction(transport, act, params, ident) {
  const values = act.params.filter((p) => p.name in params).map((p) => params[p.name]);
  if (transport === "http") {
    return {
      id: ident,
      action: "post",
      instance: HTTP_CONNECTION_ID,
      delay: 0,
      options: { url: act.http.path, body: sortedJson(params), header: "", contenttype: "application/json" },
    };
  }
  let kind;
  let options;
  if (!values.length) {
    kind = "send_blank";
    options = { path: act.osc.address };
  } else if (values.length === 1 && typeof values[0] === "number") {
    kind = "send_float";
    options = { path: act.osc.address, float: oscArgument(values[0]) };
  } else if (values.length === 1) {
    kind = "send_string";
    options = { path: act.osc.address, string: String(values[0]) };
  } else {
    kind = "send_multiple";
    options = { path: act.osc.address, arguments: values.map(oscArgument).join(" ") };
  }
  return { id: ident, action: kind, instance: OSC_CONNECTION_ID, delay: 0, options };
}

function setupActions(ident) {
  return FEEDBACKS.map((fb, n) => ({
    id: `${ident}-${n}`,
    action: "custom_variable_create_value",
    instance: "internal",
    delay: 0,
    options: { name: fb.companion_variable, value: fb.type === "bool" ? "0" : "" },
  }));
}

function variableFeedback(ident, feedbackId, value, bgcolor, color) {
  const variable = FEEDBACKS.find((f) => f.id === feedbackId).companion_variable;
  return {
    id: ident,
    type: "variable_value",
    instance_id: "internal",
    options: { variable: `internal:custom_${variable}`, op: "eq", value },
    style: { bgcolor, color },
    isInverted: false,
  };
}

function button(text, actions, bgcolor, color, feedbacks) {
  return {
    type: "button",
    style: {
      text,
      textExpression: false,
      size: "auto",
      png64: null,
      alignment: "center:center",
      pngalignment: "center:center",
      color,
      bgcolor,
      show_topbar: "default",
    },
    options: { relativeDelay: false, rotaryActions: false, stepAutoProgress: true },
    feedbacks,
    steps: { 0: { action_sets: { down: actions, up: [] }, options: { runWhileHeld: [] } } },
  };
}

/* A Bitfocus Companion page export (.companionconfig) whose keys fire the control map.
 *
 * Export version 4 is what Companion 3.2 to 3.4 writes; 3.5 and 4.x upgrade it on
 * import. cameras is [[id, name], ...], scenes is [name, ...].
 */
export function companionConfig({
  cameras = [],
  scenes = [],
  host = "127.0.0.1",
  oscPort = DEFAULT_OSC_PORT,
  httpPort = DEFAULT_HTTP_PORT,
  transport = "osc",
  pageName = "StageGrade",
} = {}) {
  if (transport !== "osc" && transport !== "http") throw new Error(`transport must be osc or http, got ${transport}`);
  const controls = {};
  for (const key of companionLayout(cameras, scenes)) {
    const where = `${key.row}-${key.column}`;
    let actions;
    if (key.setup) {
      actions = setupActions(`sg-act-${where}`);
    } else {
      const act = actionById(key.action);
      actions = [companionAction(transport, act, bindParams(act, key.params), `sg-act-${where}`)];
    }
    const feedbacks = key.lamps.map(([fid, value, bg, fg], n) => variableFeedback(`sg-fb-${where}-${n}`, fid, value, bg, fg));
    if (!controls[key.row]) controls[key.row] = {};
    controls[key.row][key.column] = button(key.text, actions, key.bgcolor ?? GRAPHITE, key.color ?? WHITE, feedbacks);
  }
  const instances = transport === "osc"
    ? {
      [OSC_CONNECTION_ID]: {
        instance_type: "generic-osc",
        label: "stagegrade",
        enabled: true,
        sortOrder: 1,
        isFirstInit: false,
        lastUpgradeIndex: -1,
        config: { host, port: String(oscPort), targetPort: String(oscPort), protocol: "udp", listen: false },
      },
    }
    : {
      [HTTP_CONNECTION_ID]: {
        instance_type: "generic-http",
        label: "stagegrade",
        enabled: true,
        sortOrder: 1,
        isFirstInit: false,
        lastUpgradeIndex: -1,
        config: { prefix: `http://${host}:${httpPort}`, rejectUnauthorized: true },
      },
    };
  return {
    version: COMPANION_EXPORT_VERSION,
    type: "page",
    page: {
      name: pageName,
      gridSize: { minColumn: 0, maxColumn: COMPANION_COLUMNS - 1, minRow: 0, maxRow: COMPANION_ROWS - 1 },
      controls,
    },
    instances,
    oldPageNumber: 1,
  };
}
