"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const tls = require("tls");

const { loadShared } = require("./shared-loader");
const { resolveAppDataDir } = loadShared("app-kit");

const CAD_DATA_DIR = resolveAppDataDir("cad-studio");
const DEFAULT_PRINTERS_PATH = path.join(CAD_DATA_DIR, "printers.json");
const ORCA_DIR = process.env.ORCA_SLICER_DIR || resolveAppDataDir("orcaslicer");
const ORCA_BIN = path.join(ORCA_DIR, "squashfs-root", "AppRun");
const PROFILES_DIR = path.join(ORCA_DIR, "profiles");

function loadPrintersFile(printersPath = process.env.CAD_PRINTERS_FILE || DEFAULT_PRINTERS_PATH) {
  if (!fs.existsSync(printersPath)) {
    return { default: null, printers: {} };
  }
  return JSON.parse(fs.readFileSync(printersPath, "utf8"));
}

function loadPrinterConfig(printerId = null, printersPath = undefined) {
  const data = loadPrintersFile(printersPath);
  const id = printerId || data.default || Object.keys(data.printers || {})[0];
  if (!id || !data.printers || !data.printers[id]) {
    throw Object.assign(new Error(`Printer '${printerId || "default"}' not configured`), { statusCode: 404 });
  }
  return data.printers[id];
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      {
        timeout: opts.timeout || 180000,
        maxBuffer: opts.maxBuffer || 8 * 1024 * 1024,
        cwd: opts.cwd || os.tmpdir(),
        env: { ...process.env, ...(opts.env || {}) },
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
    if (opts.stdinInput !== undefined && child.stdin) {
      child.stdin.end(opts.stdinInput);
    }
  });
}

// --- Minimal MQTT 3.1.1 over TLS client (zero external dependencies) ---
function mqttEncStr(s) {
  const b = Buffer.from(String(s), "utf8");
  return Buffer.concat([Buffer.from([(b.length >> 8) & 0xff, b.length & 0xff]), b]);
}

function mqttEncLen(n) {
  const out = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 128;
    out.push(d);
  } while (n > 0);
  return Buffer.from(out);
}

function mqttPacket(typeByte, body) {
  return Buffer.concat([Buffer.from([typeByte]), mqttEncLen(body.length), body]);
}

function withBambuMqtt(printer, { timeoutMs = 7000, onConnect, onMessage }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const sock = tls.connect(
      { host: printer.ip, port: 8883, rejectUnauthorized: false },
      () => {
        const vh = Buffer.concat([mqttEncStr("MQTT"), Buffer.from([4, 0xc2, 0, 30])]);
        const pl = Buffer.concat([
          mqttEncStr(`cad-studio-${process.pid}-${Date.now()}`),
          mqttEncStr("bblp"),
          mqttEncStr(printer.accessCode),
        ]);
        sock.write(mqttPacket(0x10, Buffer.concat([vh, pl])));
      }
    );

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.end();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => finish(null, { timedOut: true }), timeoutMs);

    const publish = (obj) => {
      const topic = `device/${printer.serial}/request`;
      sock.write(mqttPacket(0x30, Buffer.concat([mqttEncStr(topic), Buffer.from(JSON.stringify(obj), "utf8")])));
    };

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const pktType = buf[0] >> 4;
        let mult = 1;
        let len = 0;
        let idx = 1;
        do {
          if (idx >= buf.length) return;
          len += (buf[idx] & 127) * mult;
          mult *= 128;
        } while ((buf[idx++] & 128) !== 0);
        if (buf.length < idx + len) return;
        const body = buf.subarray(idx, idx + len);
        buf = buf.subarray(idx + len);

        if (pktType === 2) {
          const rc = body[1];
          if (rc !== 0) {
            return finish(new Error(`Bambu MQTT CONNACK error code ${rc}`));
          }
          const subTopic = `device/${printer.serial}/report`;
          sock.write(mqttPacket(0x82, Buffer.concat([Buffer.from([0, 1]), mqttEncStr(subTopic), Buffer.from([0])])));
          if (onConnect) onConnect({ publish, finish });
        } else if (pktType === 3) {
          const tlen = (body[0] << 8) | body[1];
          const payloadStr = body.subarray(2 + tlen).toString("utf8");
          try {
            const msg = JSON.parse(payloadStr);
            if (onMessage) onMessage(msg, { publish, finish });
          } catch {}
        }
      }
    });

    sock.on("error", (err) => finish(err));
  });
}

const STAGE_LABELS = {
  0: "Printing",
  1: "Auto Bed Leveling",
  2: "Heatbed Preheating",
  3: "Sweeping XY Mech Mode",
  4: "Changing Filament",
  5: "M400 Pause",
  6: "Paused (Filament Runout)",
  7: "Heating Hotend",
  8: "Calibrating Extrusion",
  9: "Scanning Bed",
  10: "Inspecting First Layer",
  11: "Identifying Build Plate",
  12: "Calibrating Micro Lidar",
  13: "Homing Toolhead",
  14: "Cleaning Nozzle",
  15: "Checking Extruder Temp",
  16: "Paused by User",
  17: "Pause (Front Cover Off)",
  255: "Idle",
};

const SPEED_LABELS = {
  1: "Silent",
  2: "Standard",
  3: "Sport",
  4: "Ludicrous",
};

function formatRemainingMinutes(mins) {
  if (mins === null || mins === undefined || !Number.isFinite(Number(mins))) return null;
  const m = Math.max(0, Math.round(Number(mins)));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h <= 0) return `${rem}m`;
  return `${h}h ${rem}m`;
}

const KNOWN_BAMBU_COLORS = {
  "#FFFFFF": "White",
  "#F9F9F9": "Jade White",
  "#161616": "Black",
  "#000000": "Black",
  "#8E9089": "Gray",
  "#A6A9AA": "Silver",
  "#545454": "Dark Gray",
  "#A03CF7": "Purple",
  "#5E43B7": "Indigo Purple",
  "#C12E1F": "Red",
  "#FF6A13": "Orange",
  "#F4EE2A": "Yellow",
  "#00AE42": "Bambu Green",
  "#0A2989": "Blue",
  "#0086D6": "Cyan",
  "#0078BF": "Cobalt Blue",
  "#E8AFCF": "Pink",
  "#9D432C": "Brown",
  "#E4BD68": "Gold",
  "#D3C5A3": "Beige",
};

function describeFilamentColor(rawColor) {
  if (!rawColor) return "Unknown";
  let clean = String(rawColor).trim().replace(/^#/, "").toUpperCase();
  if (clean.length === 8) clean = clean.slice(0, 6);
  if (!/^[0-9A-F]{6}$/.test(clean)) return "Unknown";

  const hex = `#${clean}`;
  if (KNOWN_BAMBU_COLORS[hex]) return KNOWN_BAMBU_COLORS[hex];

  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));

  if (s < 0.14) {
    if (l >= 0.90) return "White";
    if (l >= 0.72) return "Light Gray";
    if (l >= 0.42) return "Gray";
    if (l >= 0.18) return "Dark Gray";
    return "Black";
  }

  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }

  if (h < 15 || h >= 345) {
    if (l >= 0.72) return "Pink";
    if (l < 0.30) return "Dark Red";
    return "Red";
  }
  if (h < 42) {
    if (l >= 0.76) return "Peach";
    if (l < 0.32) return "Brown";
    return "Orange";
  }
  if (h < 68) {
    if (l >= 0.80) return "Cream";
    if (l < 0.34) return "Olive";
    return "Yellow";
  }
  if (h < 95) return "Lime";
  if (h < 155) {
    if (l >= 0.72) return "Mint";
    if (l < 0.28) return "Dark Green";
    return "Green";
  }
  if (h < 185) return "Teal";
  if (h < 205) return "Cyan";
  if (h < 252) {
    if (l >= 0.70) return "Sky Blue";
    if (l < 0.28) return "Navy";
    return "Blue";
  }
  if (h < 292) {
    if (l >= 0.72) return "Lavender";
    return "Purple";
  }
  if (h < 345) {
    if (l >= 0.70) return "Pink";
    return "Magenta";
  }
  return "Unknown";
}

function fanSpeedToPct(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  // Bambu P1S reports fan speeds on a 0..15 scale
  return Math.min(100, Math.max(0, Math.round((n / 15) * 100)));
}

const statusCache = new Map();
const statusInflight = new Map();
const cameraCache = new Map();
const cameraInflight = new Map();

async function fetchPrinterStatusRaw(printer) {
  const state = {
    ok: true,
    id: printer.id,
    name: printer.name,
    model: printer.model,
    ip: printer.ip,
    serial: printer.serial,
    firmware: null,
    gcode_state: null,
    isPrinting: false,
    mc_percent: null,
    mc_remaining_time: null,
    remainingMinutes: null,
    remainingFormatted: null,
    etaIso: null,
    subtask_name: null,
    layer_num: null,
    total_layer_num: null,
    nozzle_temper: null,
    nozzle_target_temper: null,
    bed_temper: null,
    bed_target_temper: null,
    chamber_temper: null,
    coolingFanPct: null,
    auxFanPct: null,
    chamberFanPct: null,
    speedLevel: null,
    speedLabel: null,
    speedPct: null,
    stageCode: null,
    stageLabel: null,
    wifi_signal: null,
    chamberLight: null,
    nozzle_diameter: printer.nozzle || 0.4,
    nozzle_type: null,
    sdcard: null,
    home_flag: null,
    amsTrays: [],
    amsHumidity: null,
    amsTemp: null,
    tray_now: null,
    activeTray: null,
    hms: [],
    updatedAt: null,
  };

  let gotPrint = false;
  let gotVer = false;

  await withBambuMqtt(printer, {
    timeoutMs: 6500,
    onConnect({ publish }) {
      publish({ pushing: { sequence_id: "101", command: "pushall" } });
      publish({ info: { sequence_id: "102", command: "get_version" } });
    },
    onMessage(msg, { finish }) {
      if (msg.info && Array.isArray(msg.info.module)) {
        gotVer = true;
        const ota = msg.info.module.find((m) => m.name === "ota");
        if (ota) state.firmware = ota.sw_ver || null;
      }
      if (msg.print && (msg.print.gcode_state || msg.print.ams || msg.print.nozzle_temper !== undefined)) {
        gotPrint = true;
        const p = msg.print;
        if (p.gcode_state !== undefined) state.gcode_state = p.gcode_state;
        if (p.mc_percent !== undefined) state.mc_percent = p.mc_percent;
        if (p.mc_remaining_time !== undefined) {
          state.mc_remaining_time = p.mc_remaining_time;
          state.remainingMinutes = Math.max(0, Math.round(Number(p.mc_remaining_time)));
          state.remainingFormatted = formatRemainingMinutes(state.remainingMinutes);
        }
        if (p.subtask_name !== undefined) state.subtask_name = p.subtask_name;
        if (p.layer_num !== undefined) state.layer_num = p.layer_num;
        if (p.total_layer_num !== undefined) state.total_layer_num = p.total_layer_num;
        if (p.nozzle_temper !== undefined) state.nozzle_temper = Number(Number(p.nozzle_temper).toFixed(1));
        if (p.nozzle_target_temper !== undefined) state.nozzle_target_temper = Number(Number(p.nozzle_target_temper).toFixed(0));
        if (p.bed_temper !== undefined) state.bed_temper = Number(Number(p.bed_temper).toFixed(1));
        if (p.bed_target_temper !== undefined) state.bed_target_temper = Number(Number(p.bed_target_temper).toFixed(0));
        if (p.chamber_temper !== undefined) state.chamber_temper = Number(Number(p.chamber_temper).toFixed(1));
        if (p.cooling_fan_speed !== undefined) state.coolingFanPct = fanSpeedToPct(p.cooling_fan_speed);
        if (p.big_fan1_speed !== undefined) state.auxFanPct = fanSpeedToPct(p.big_fan1_speed);
        if (p.big_fan2_speed !== undefined) state.chamberFanPct = fanSpeedToPct(p.big_fan2_speed);
        if (p.spd_lvl !== undefined) {
          state.speedLevel = p.spd_lvl;
          state.speedLabel = SPEED_LABELS[p.spd_lvl] || `Mode ${p.spd_lvl}`;
        }
        if (p.spd_mag !== undefined) state.speedPct = p.spd_mag;
        if (p.stg_cur !== undefined) {
          state.stageCode = p.stg_cur;
          state.stageLabel = STAGE_LABELS[p.stg_cur] || `Stage ${p.stg_cur}`;
        }
        if (p.wifi_signal !== undefined) state.wifi_signal = p.wifi_signal;
        if (Array.isArray(p.lights_report)) {
          const cl = p.lights_report.find((l) => l.node === "chamber_light");
          if (cl) state.chamberLight = cl.mode || null;
        }
        if (p.nozzle_diameter !== undefined) state.nozzle_diameter = p.nozzle_diameter;
        if (p.nozzle_type !== undefined) state.nozzle_type = p.nozzle_type;
        if (p.sdcard !== undefined) state.sdcard = Boolean(p.sdcard);
        if (p.home_flag !== undefined) state.home_flag = p.home_flag;
        if (Array.isArray(p.hms)) state.hms = p.hms;
        if (p.ams) {
          state.tray_now = p.ams.tray_now !== undefined ? String(p.ams.tray_now) : null;
          if (Array.isArray(p.ams.ams)) {
            const trays = [];
            for (const unit of p.ams.ams) {
              const unitIdx = Number(unit.id || 0);
              if (state.amsHumidity === null && unit.humidity_raw !== undefined && Number.isFinite(Number(unit.humidity_raw))) {
                state.amsHumidity = Number(unit.humidity_raw);
              }
              if (state.amsTemp === null && unit.temp !== undefined && Number.isFinite(Number(unit.temp))) {
                state.amsTemp = Number(Number(unit.temp).toFixed(1));
              }
              const unitTrays = [...(unit.tray || [])].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
              for (const t of unitTrays) {
                const slotIdx = Number(t.id || 0);
                const idx = unitIdx * 4 + slotIdx;
                const shortCode = `${String.fromCharCode(65 + unitIdx)}${slotIdx + 1}`;
                const loaded = Boolean(t.tray_type);
                const color = loaded && t.tray_color
                  ? `#${String(t.tray_color).replace(/^#/, "").slice(0, 6).toUpperCase()}`
                  : "#475569";
                const colorName = loaded ? describeFilamentColor(color) : "Empty";
                const remain = t.remain !== undefined && Number.isFinite(Number(t.remain)) && Number(t.remain) >= 0
                  ? Number(t.remain)
                  : null;
                trays.push({
                  index: idx,
                  amsUnit: unitIdx,
                  slotInUnit: slotIdx,
                  shortCode,
                  slotLabel: `AMS Slot ${idx + 1}`,
                  empty: !loaded,
                  type: loaded ? t.tray_type : "Empty",
                  subBrands: loaded ? (t.tray_sub_brands || "") : "",
                  color,
                  colorName,
                  remain,
                  tempMin: loaded ? (t.nozzle_temp_min || null) : null,
                  tempMax: loaded ? (t.nozzle_temp_max || null) : null,
                });
              }
            }
            state.amsTrays = trays;
          }
        }
      }
      if (gotPrint && gotVer) {
        finish(null, state);
      }
    },
  });

  if (!gotPrint && !gotVer) {
    throw Object.assign(new Error(`No telemetry received from Bambu P1S at ${printer.ip}`), { statusCode: 504 });
  }

  state.isPrinting = ["RUNNING", "PREPARE", "PAUSE"].includes(state.gcode_state);
  if (state.isPrinting && state.remainingMinutes !== null && state.remainingMinutes > 0) {
    state.etaIso = new Date(Date.now() + state.remainingMinutes * 60000).toISOString();
  } else {
    state.etaIso = null;
  }
  if (state.tray_now !== null && state.amsTrays.length) {
    state.activeTray = state.amsTrays.find((t) => !t.empty && String(t.index) === String(state.tray_now)) || null;
  }
  state.updatedAt = new Date().toISOString();
  return state;
}

async function getPrinterStatus(printerId = null, { force = false } = {}) {
  const printer = loadPrinterConfig(printerId);
  const key = printer.id;
  const ttlMs = force ? 4000 : 10000;
  const cached = statusCache.get(key);
  if (cached && Date.now() - cached.at < ttlMs) {
    return cached.data;
  }
  if (statusInflight.has(key)) {
    return statusInflight.get(key);
  }
  const p = fetchPrinterStatusRaw(printer)
    .then((data) => {
      statusCache.set(key, { at: Date.now(), data });
      return data;
    })
    .finally(() => statusInflight.delete(key));
  statusInflight.set(key, p);
  return p;
}

function normalizeHexColor(raw, fallback = "#00AE42") {
  const clean = String(raw || "").trim().replace(/^#/, "").toUpperCase();
  if (/^[0-9A-F]{6}$/.test(clean)) return `#${clean}`;
  if (/^[0-9A-F]{8}$/.test(clean)) return `#${clean.slice(0, 6)}`;
  return fallback;
}

function buildMultiColorSlicePlan({
  project,
  colorMode = "single",
  partColors = null,
  amsTray = 0,
  amsTrays = [],
} = {}) {
  const fallbackTray = Number.isInteger(Number(amsTray)) && Number(amsTray) >= 0 ? Number(amsTray) : 0;
  if (colorMode !== "multi" || !Array.isArray(partColors) || partColors.length < 2) {
    return {
      multiColor: false,
      assemble: false,
      inputStls: null,
      filamentIds: null,
      filaments: null,
      amsMapping: [fallbackTray],
      assignments: [],
    };
  }

  const files = (project && project.metrics && project.metrics.files) || {};
  const colorParts = Array.isArray(files.colorParts) ? files.colorParts : [];
  const extraParts = Array.isArray(files.extraParts) ? files.extraParts : [];

  const colorByStl = new Map();
  for (const cp of colorParts) {
    if (cp && cp.stl) colorByStl.set(String(cp.stl), { ...cp, source: "colorParts" });
  }
  const extraByStl = new Map();
  for (const ep of extraParts) {
    if (ep && ep.stl) {
      extraByStl.set(String(ep.stl), {
        key: ep.name || ep.stl,
        label: ep.name || ep.stl,
        color: "",
        stl: ep.stl,
        source: "extraParts",
      });
    }
  }

  const resolved = [];
  for (const pc of partColors) {
    const rawStl = String((pc && pc.stl) || "");
    const safeStl = path.basename(rawStl);
    if (!safeStl || safeStl !== rawStl) {
      throw Object.assign(new Error(`Invalid part STL name: '${rawStl}'`), { statusCode: 400 });
    }
    const meta = colorByStl.get(safeStl) || extraByStl.get(safeStl);
    if (!meta) {
      throw Object.assign(new Error(`Unknown color part STL '${safeStl}' for project '${project && project.id}'`), {
        statusCode: 400,
      });
    }
    const trayIdx = Number(pc.amsTray);
    if (!Number.isInteger(trayIdx) || trayIdx < 0) {
      throw Object.assign(new Error(`Invalid amsTray '${pc.amsTray}' for '${safeStl}'`), { statusCode: 400 });
    }
    resolved.push({
      key: String(pc.key || meta.key || safeStl),
      label: String(pc.label || meta.label || safeStl),
      stl: safeStl,
      amsTray: trayIdx,
      color: normalizeHexColor(pc.color || meta.color, ""),
      source: meta.source,
    });
  }

  const hasColor = resolved.some((r) => r.source === "colorParts");
  const hasExtra = resolved.some((r) => r.source === "extraParts");
  if (hasColor && hasExtra) {
    throw Object.assign(new Error("Cannot mix assembled colorParts and separate extraParts in one slice plan"), {
      statusCode: 400,
    });
  }
  const assemble = hasColor && !hasExtra;

  const uniqueTrays = [];
  for (const r of resolved) {
    if (!uniqueTrays.includes(r.amsTray)) uniqueTrays.push(r.amsTray);
  }

  if (uniqueTrays.length === 1) {
    return {
      multiColor: false,
      assemble,
      inputStls: assemble ? null : resolved.map((r) => r.stl),
      filamentIds: null,
      filaments: null,
      amsMapping: [uniqueTrays[0]],
      assignments: resolved,
    };
  }

  const trayMap = new Map();
  if (Array.isArray(amsTrays)) {
    for (const t of amsTrays) {
      if (t && t.index !== undefined) trayMap.set(Number(t.index), t);
    }
  }

  const filaments = uniqueTrays.map((trayIdx) => {
    const tray = trayMap.get(trayIdx);
    const matchingPart = resolved.find((r) => r.amsTray === trayIdx && r.color);
    const trayHex = tray && !tray.empty && tray.color ? normalizeHexColor(tray.color, "") : "";
    const color = trayHex || (matchingPart && matchingPart.color) || "#00AE42";
    const type = tray && !tray.empty && tray.type ? String(tray.type) : "PLA";
    return {
      trayIndex: trayIdx,
      shortCode: (tray && tray.shortCode) || `Slot ${trayIdx + 1}`,
      color,
      type,
      colorName: (tray && !tray.empty && tray.colorName) || describeFilamentColor(color),
    };
  });

  const filamentIds = resolved.map((r) => uniqueTrays.indexOf(r.amsTray) + 1);
  return {
    multiColor: true,
    assemble,
    inputStls: resolved.map((r) => r.stl),
    filamentIds,
    filaments,
    amsMapping: uniqueTrays,
    assignments: resolved,
  };
}

function computeTileLayout(sx, sy, copies, { gapMm = 8, maxBedMm = 242 } = {}) {
  const n = Number(copies);
  if (!Number.isInteger(n) || n < 1 || n > 9) {
    throw Object.assign(new Error(`copies must be an integer between 1 and 9 (got ${copies})`), { statusCode: 400 });
  }
  const w = Number(sx);
  const h = Number(sy);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw Object.assign(new Error("Invalid part dimensions for tiling"), { statusCode: 400 });
  }
  if (n === 1) {
    return { cols: 1, rows: 1, totalX: w, totalY: h, offsets: [{ dx: 0, dy: 0 }] };
  }
  const cols = n * w + (n - 1) * gapMm <= 220 ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const totalX = cols * w + (cols - 1) * gapMm;
  const totalY = rows * h + (rows - 1) * gapMm;
  if (totalX > maxBedMm || totalY > maxBedMm) {
    throw Object.assign(
      new Error(`${n} copies (${totalX.toFixed(1)}×${totalY.toFixed(1)}mm) exceed ${maxBedMm}mm P1S bed`),
      { statusCode: 400 }
    );
  }
  const offsets = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const dx = (c - (cols - 1) / 2) * (w + gapMm);
    const dy = ((rows - 1) / 2 - r) * (h + gapMm);
    offsets.push({ dx, dy });
  }
  return { cols, rows, totalX, totalY, offsets };
}

async function sliceProjectForP1S({
  project,
  pythonBin,
  bedType = "Textured PEI Plate",
  support = true,
  brim = true,
  infill = "20%",
  selectedParts = null,
  colorMode = "single",
  partColors = null,
  amsTray = 0,
  amsTrays = [],
  copies = 1,
} = {}) {
  const parsedCopies = Number(copies);
  if (!Number.isInteger(parsedCopies) || parsedCopies < 1 || parsedCopies > 9) {
    throw Object.assign(new Error(`copies must be an integer between 1 and 9 (got ${copies})`), { statusCode: 400 });
  }
  if (!fs.existsSync(ORCA_BIN)) {
    throw Object.assign(new Error(`OrcaSlicer not installed at ${ORCA_BIN}`), { statusCode: 500 });
  }
  const latestDir = project.latestBuildDir;
  if (!fs.existsSync(latestDir)) {
    throw Object.assign(new Error("Project has no build yet — build 3D model first"), { statusCode: 400 });
  }

  const plan = buildMultiColorSlicePlan({ project, colorMode, partColors, amsTray, amsTrays });

  let inputStls = [];
  if (Array.isArray(plan.inputStls) && plan.inputStls.length > 0) {
    inputStls = plan.inputStls.map((stlName) => {
      const abs = path.join(latestDir, stlName);
      if (!fs.existsSync(abs)) {
        throw Object.assign(new Error(`Missing STL '${stlName}' in latest build — rebuild project`), { statusCode: 400 });
      }
      return abs;
    });
  } else {
    // Prefer split halves when present so 290mm+ models fit the 256x256 P1S bed
    const extraParts = (project.metrics && project.metrics.files && project.metrics.files.extraParts) || [];
    let chosenParts = extraParts;
    if (Array.isArray(selectedParts) && selectedParts.length > 0) {
      const wanted = new Set(selectedParts.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean));
      chosenParts = extraParts.filter(
        (ep) => wanted.has(String(ep.name || "").toLowerCase()) || wanted.has(String(ep.stl || "").toLowerCase())
      );
      if (!chosenParts.length) {
        throw Object.assign(
          new Error(`None of requested parts [${selectedParts.join(", ")}] found in project extraParts`),
          { statusCode: 400 }
        );
      }
    }
    inputStls = chosenParts
      .map((ep) => path.join(latestDir, ep.stl))
      .filter((f) => fs.existsSync(f));
    if (!inputStls.length) {
      const singleStl = path.join(latestDir, "model.stl");
      if (!fs.existsSync(singleStl)) {
        throw Object.assign(new Error("No STL found in latest build"), { statusCode: 400 });
      }
      inputStls = [singleStl];
    }
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cad-orca-"));
  try {
    if (parsedCopies > 1) {
      const tileScript = `
import json, math, pathlib, sys, trimesh, numpy as np
copies = int(sys.argv[1])
work_dir = pathlib.Path(sys.argv[2])
in_paths = [pathlib.Path(p) for p in sys.argv[3:]]
meshes = []
for p in in_paths:
    m = trimesh.load_mesh(str(p), force="mesh")
    if isinstance(m, trimesh.Scene):
        geoms = [g for g in m.geometry.values() if hasattr(g, "faces") and len(g.faces) > 0]
        m = trimesh.util.concatenate(geoms)
    meshes.append(m)
all_min = np.min([m.bounds[0] for m in meshes], axis=0)
all_max = np.max([m.bounds[1] for m in meshes], axis=0)
sx, sy = float(all_max[0] - all_min[0]), float(all_max[1] - all_min[1])
gap = 8.0
cols = copies if (copies * sx + (copies - 1) * gap <= 220.0) else int(math.ceil(math.sqrt(copies)))
rows = int(math.ceil(copies / cols))
total_x = cols * sx + (cols - 1) * gap
total_y = rows * sy + (rows - 1) * gap
if total_x > 242.0 or total_y > 242.0:
    raise SystemExit(f"{copies} copies ({total_x:.1f}x{total_y:.1f}mm) exceed 242mm P1S bed")
offsets = []
for i in range(copies):
    r, c = divmod(i, cols)
    offsets.append(((c - (cols - 1) / 2.0) * (sx + gap), ((rows - 1) / 2.0 - r) * (sy + gap)))
tiled = []
for idx, m in enumerate(meshes):
    parts = []
    for dx, dy in offsets:
        mc = m.copy()
        mc.apply_translation([dx, dy, 0.0])
        parts.append(mc)
    out_p = work_dir / f"tiled-{idx}.stl"
    trimesh.util.concatenate(parts).export(str(out_p))
    tiled.append(str(out_p))
print(json.dumps({"tiledStls": tiled, "cols": cols, "rows": rows}))
`;
      const tileRes = await execFileAsync(pythonBin, ["-c", tileScript, String(parsedCopies), workDir, ...inputStls], {
        timeout: 60000,
      });
      if (!tileRes.ok) {
        const msg = (tileRes.stderr || tileRes.stdout || "STL tiling failed").trim();
        throw Object.assign(new Error(msg), { statusCode: msg.includes("exceed") ? 400 : 500 });
      }
      const tileInfo = JSON.parse(tileRes.stdout.trim().split(/\r?\n/).pop() || "{}");
      if (!Array.isArray(tileInfo.tiledStls) || tileInfo.tiledStls.length !== inputStls.length) {
        throw Object.assign(new Error("Unexpected STL tiling output"), { statusCode: 500 });
      }
      inputStls = tileInfo.tiledStls;
    }

    const machineCfg = JSON.parse(fs.readFileSync(path.join(PROFILES_DIR, "p1s-machine.json"), "utf8"));
    const processCfg = JSON.parse(fs.readFileSync(path.join(PROFILES_DIR, "p1s-process.json"), "utf8"));
    const filamentCfg = JSON.parse(fs.readFileSync(path.join(PROFILES_DIR, "p1s-pla-filament.json"), "utf8"));

    processCfg.curr_bed_type = bedType;
    processCfg.wall_loops = "3";
    processCfg.sparse_infill_density = String(infill || "20%");
    processCfg.sparse_infill_pattern = "gyroid";
    processCfg.enable_prime_tower = "0";
    machineCfg.enable_prime_tower = "0";
    if (brim) {
      processCfg.brim_type = "outer_only";
      processCfg.brim_width = "6";
    } else {
      processCfg.brim_type = "no_brim";
    }
    if (support) {
      processCfg.enable_support = "1";
      processCfg.support_type = "tree(auto)";
      processCfg.support_on_build_plate_only = "1";
      processCfg.support_threshold_angle = "35";
    } else {
      processCfg.enable_support = "0";
    }

    const outDir = path.join(workDir, "out");
    fs.mkdirSync(outDir, { recursive: true });
    const outName = `${project.id}-p1s.gcode.3mf`;
    const machineFile = path.join(workDir, "machine.json");
    const processFile = path.join(workDir, "process.json");

    const orcaArgs = [
      "-a",
      ORCA_BIN,
      "--debug",
      "2",
      "--no-check",
      "--load-settings",
      `${machineFile};${processFile}`,
    ];

    if (plan.multiColor) {
      const nFil = plan.filaments.length;
      const flushMatrix = [];
      for (let r = 0; r < nFil; r++) {
        for (let c = 0; c < nFil; c++) {
          flushMatrix.push(r === c ? "0" : "450");
        }
      }
      const flushVector = Array(nFil * 2).fill("140");
      machineCfg.flush_volumes_matrix = flushMatrix;
      machineCfg.flush_volumes_vector = flushVector;
      processCfg.flush_volumes_matrix = flushMatrix;
      processCfg.flush_volumes_vector = flushVector;

      const filFiles = plan.filaments.map((f, idx) => {
        const fCfg = {
          ...filamentCfg,
          filament_colour: [f.color],
          filament_multi_colour: [f.color],
        };
        const fp = path.join(workDir, `filament-${idx}.json`);
        fs.writeFileSync(fp, JSON.stringify(fCfg, null, 2));
        return fp;
      });

      orcaArgs.push(
        "--load-filaments",
        filFiles.join(";"),
        "--load-filament-ids",
        plan.filamentIds.join(","),
        "--allow-multicolor-oneplate"
      );
      if (plan.assemble) {
        orcaArgs.push("--assemble");
      }
      orcaArgs.push("--arrange", "1");
      if (!plan.assemble) {
        orcaArgs.push("--allow-rotations");
      }
    } else {
      const singleTrayIdx = plan.amsMapping[0];
      const matchedTray = Array.isArray(amsTrays)
        ? amsTrays.find((t) => t && !t.empty && Number(t.index) === Number(singleTrayIdx))
        : null;
      if (matchedTray && matchedTray.color) {
        const cHex = normalizeHexColor(matchedTray.color, "#00AE42");
        filamentCfg.filament_colour = [cHex];
        filamentCfg.filament_multi_colour = [cHex];
      }
      const filamentFile = path.join(workDir, "filament.json");
      fs.writeFileSync(filamentFile, JSON.stringify(filamentCfg, null, 2));
      orcaArgs.push("--load-filaments", filamentFile, "--arrange", "1", "--allow-rotations");
    }

    fs.writeFileSync(machineFile, JSON.stringify(machineCfg, null, 2));
    fs.writeFileSync(processFile, JSON.stringify(processCfg, null, 2));

    orcaArgs.push("--slice", "0", "--outputdir", outDir, "--export-3mf", outName, ...inputStls);

    const res = await execFileAsync("xvfb-run", orcaArgs, { timeout: 180000, cwd: workDir });
    const out3mf = path.join(outDir, outName);
    if (!fs.existsSync(out3mf)) {
      throw Object.assign(new Error(`OrcaSlicer failed: ${res.stderr || res.stdout}`), { statusCode: 500 });
    }

    // Patch printer_model_id="C12" if empty, extract slice-preview.png & read slice_info.config
    const previewDest = path.join(latestDir, "slice-preview.png");
    const final3mfDest = path.join(latestDir, outName);
    const pyScript = `
import json, re, sys, zipfile, xml.etree.ElementTree as ET
src, dst, preview_out = sys.argv[1], sys.argv[2], sys.argv[3]
meta = {"plates": 1, "predictionSec": None, "weightG": None, "md5": "", "bboxAll": None, "filaments": []}
with zipfile.ZipFile(src, "r") as zin, zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == "Metadata/slice_info.config":
            txt = data.decode("utf-8", "ignore")
            txt = re.sub(r'(<metadata\\s+key="printer_model_id"\\s+value=")(")', r'\\1C12\\2', txt)
            root = ET.fromstring(txt)
            plates = root.findall("plate")
            meta["plates"] = len(plates)
            if plates:
                for m in plates[0].findall("metadata"):
                    k, v = m.attrib.get("key"), m.attrib.get("value")
                    if k == "prediction": meta["predictionSec"] = int(float(v))
                    elif k == "weight": meta["weightG"] = round(float(v), 2)
                for f in plates[0].findall("filament"):
                    meta["filaments"].append({
                        "id": f.attrib.get("id"),
                        "type": f.attrib.get("type"),
                        "color": f.attrib.get("color"),
                        "usedM": float(f.attrib.get("used_m")) if f.attrib.get("used_m") else None,
                        "usedG": float(f.attrib.get("used_g")) if f.attrib.get("used_g") else None,
                    })
            data = txt.encode("utf-8")
        elif item.filename == "Metadata/plate_1.png":
            open(preview_out, "wb").write(data)
        elif item.filename == "Metadata/plate_1.gcode.md5":
            meta["md5"] = data.decode("utf-8", "ignore").strip()
        elif item.filename == "Metadata/plate_1.json":
            try:
                meta["bboxAll"] = json.loads(data.decode("utf-8")).get("bbox_all")
            except Exception:
                pass
        zout.writestr(item, data)
print(json.dumps(meta))
`;
    const pyRes = await execFileAsync(pythonBin, ["-c", pyScript, out3mf, final3mfDest, previewDest], { timeout: 30000 });
    if (!pyRes.ok) {
      throw Object.assign(new Error(`3MF post-process failed: ${pyRes.stderr}`), { statusCode: 500 });
    }
    const meta = JSON.parse(pyRes.stdout.trim().split(/\r?\n/).pop() || "{}");
    const stat = fs.statSync(final3mfDest);
    return {
      ok: true,
      file: outName,
      localPath: final3mfDest,
      sizeBytes: stat.size,
      previewPng: fs.existsSync(previewDest) ? "slice-preview.png" : null,
      inputFiles: inputStls.map((f) => path.basename(f)),
      copies: parsedCopies,
      multiColor: plan.multiColor,
      amsMapping: plan.amsMapping,
      assignments: plan.assignments,
      ...meta,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function uploadToPrinter(printer, localFilePath, remoteFilename, pythonBin) {
  const safeRemote = path.basename(String(remoteFilename || path.basename(localFilePath)));
  const url = `ftps://${printer.ip}:990/${encodeURIComponent(safeRemote)}`;
  const curlAuthCfg = `user = "bblp:${String(printer.accessCode || "").replace(/["\\\r\n]/g, "")}"\n`;
  const curlRes = await execFileAsync(
    "curl",
    ["-sk", "--connect-timeout", "10", "--max-time", "120", "--config", "-", "-T", localFilePath, url],
    { timeout: 125000, stdinInput: curlAuthCfg }
  );

  if (!curlRes.ok) {
    // Fallback to Python FTP_TLS with explicit TLS session reuse on data channel
    const pyFtp = `
import ftplib, ssl, sys
class ReusedFTP_TLS(ftplib.FTP_TLS):
    def ntransfercmd(self, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            conn = self.context.wrap_socket(conn, server_hostname=self.host, session=self.sock.session)
        return conn, size
ip, code, local_p, remote_n = sys.argv[1:5]
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE
ftp = ReusedFTP_TLS(context=ctx)
ftp.connect(ip, 990, timeout=20)
ftp.login("bblp", code)
ftp.prot_p()
with open(local_p, "rb") as f:
    ftp.storbinary(f"STOR " + remote_n, f)
ftp.quit()
`;
    const pyRes = await execFileAsync(pythonBin, ["-c", pyFtp, printer.ip, printer.accessCode, localFilePath, safeRemote], { timeout: 125000 });
    if (!pyRes.ok) {
      throw Object.assign(
        new Error(`FTPS upload failed: curl(${curlRes.stderr.trim()}); python(${pyRes.stderr.trim()})`),
        { statusCode: 502 }
      );
    }
  }

  // Verify file appears in printer SD card root listing
  const listRes = await execFileAsync(
    "curl",
    ["-sk", "--connect-timeout", "8", "--max-time", "15", "--config", "-", `ftps://${printer.ip}:990/`, "--list-only"],
    { timeout: 20000, stdinInput: curlAuthCfg }
  );
  const files = listRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const verified = files.includes(safeRemote);
  return {
    ok: true,
    remoteFilename: safeRemote,
    verifiedOnSdCard: verified,
  };
}

function fetchCameraSnapshotRaw(printer) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    let expected = null;

    const hdr = Buffer.alloc(80, 0);
    hdr.writeUInt32LE(0x40, 0);
    hdr.writeUInt32LE(0x3000, 4);
    hdr.write("bblp", 16, "ascii");
    hdr.write(printer.accessCode, 48, "ascii");

    const sock = tls.connect({ host: printer.ip, port: 6000, rejectUnauthorized: false }, () => {
      sock.write(hdr);
    });

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => finish(Object.assign(new Error("Camera frame timeout"), { statusCode: 504 })), 9000);

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (expected === null && buf.length >= 16) {
        expected = buf.readUInt32LE(0);
        buf = buf.subarray(16);
        if (!expected || expected > 5 * 1024 * 1024) {
          return finish(Object.assign(new Error(`Invalid camera frame size: ${expected}`), { statusCode: 502 }));
        }
      }
      if (expected !== null && buf.length >= expected) {
        const jpg = Buffer.from(buf.subarray(0, expected));
        return finish(null, jpg);
      }
    });

    sock.on("error", (err) => finish(Object.assign(new Error(`Camera error: ${err.message}`), { statusCode: 502 })));
  });
}

function captureCameraSnapshot(printerId = null, { force = false } = {}) {
  const printer = loadPrinterConfig(printerId);
  const key = printer.id;
  const ttlMs = force ? 2000 : 4000;
  const cached = cameraCache.get(key);
  if (cached && Date.now() - cached.at < ttlMs) {
    return Promise.resolve(cached.data);
  }
  if (cameraInflight.has(key)) {
    return cameraInflight.get(key);
  }
  const p = fetchCameraSnapshotRaw(printer)
    .then((jpg) => {
      cameraCache.set(key, { at: Date.now(), data: jpg });
      return jpg;
    })
    .finally(() => cameraInflight.delete(key));
  cameraInflight.set(key, p);
  return p;
}

async function sendProjectFileOnce(printer, { remoteFilename, urlPrefix = "ftp:///", md5 = "", amsTrayIndex = 0, amsMapping = null, useAms = true, bedLeveling = true, timelapse = false }) {
  const seq = String(Date.now() % 1000000);
  const resolvedMapping = Array.isArray(amsMapping) && amsMapping.length
    ? amsMapping.map((n) => Number(n) || 0)
    : [Number(amsTrayIndex) || 0];
  const reply = {
    started: false,
    accepted: false,
    authBlocked: false,
    result: null,
    reason: null,
    errCode: null,
    gcode_state: null,
  };

  await withBambuMqtt(printer, {
    timeoutMs: 8000,
    onConnect({ publish }) {
      publish({
        print: {
          sequence_id: seq,
          command: "project_file",
          param: "Metadata/plate_1.gcode",
          project_id: "0",
          profile_id: "0",
          task_id: "0",
          subtask_id: "0",
          subtask_name: remoteFilename.replace(/\.gcode\.3mf$/i, ""),
          file: "",
          url: `${urlPrefix}${remoteFilename}`,
          md5: md5 || "",
          timelapse: Boolean(timelapse),
          bed_type: "auto",
          bed_levelling: Boolean(bedLeveling),
          flow_cali: false,
          vibration_cali: false,
          layer_inspect: false,
          use_ams: Boolean(useAms),
          ams_mapping: resolvedMapping,
        },
      });
    },
    onMessage(msg, { finish }) {
      const p = msg && msg.print;
      if (!p) return;
      if (p.gcode_state) reply.gcode_state = p.gcode_state;
      if (p.gcode_state === "PREPARE" || p.gcode_state === "RUNNING") {
        reply.started = true;
        reply.accepted = true;
        finish(null, reply);
        return;
      }
      if (p.command === "project_file" || String(p.sequence_id || "") === seq) {
        reply.result = p.result || null;
        reply.reason = p.reason || null;
        reply.errCode = p.err_code !== undefined ? p.err_code : null;
        const txt = `${reply.result || ""} ${reply.reason || ""}`.toLowerCase();
        if (txt.includes("success")) {
          reply.accepted = true;
          reply.started = true;
        } else if (reply.errCode === 84033543) {
          reply.authBlocked = true;
          reply.reason = reply.reason || "MQTT command verification failed (ensure LAN Only Mode + Developer Mode are enabled on P1S)";
        } else if (txt.includes("auth") || txt.includes("verify") || txt.includes("permission") || txt.includes("fail")) {
          reply.authBlocked = txt.includes("auth") || txt.includes("verify") || txt.includes("lan") || txt.includes("developer") || reply.result === "failed";
        }
        finish(null, reply);
      }
    },
  });

  return reply;
}

async function startPrinterJob(printer, opts = {}) {
  const first = await sendProjectFileOnce(printer, { ...opts, urlPrefix: "ftp:///" });
  if (!first.started && !first.authBlocked && first.errCode && first.errCode !== 84033543) {
    return sendProjectFileOnce(printer, { ...opts, urlPrefix: "file:///sdcard/" });
  }
  return first;
}

module.exports = {
  loadPrinterConfig,
  getPrinterStatus,
  captureCameraSnapshot,
  buildMultiColorSlicePlan,
  computeTileLayout,
  sliceProjectForP1S,
  uploadToPrinter,
  startPrinterJob,
  formatRemainingMinutes,
  describeFilamentColor,
};
