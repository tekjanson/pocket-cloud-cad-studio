"use strict";

const { execFile } = require("child_process");
const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { loadShared } = require("./shared-loader");
const { resolveAppDataDir } = loadShared("app-kit");

const RUNNER_PY = path.join(__dirname, "cad-runner.py");
const PRESETS_DIR = path.resolve(__dirname, "..", "presets");

function sanitizeId(raw, label = "projectId") {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) {
    throw Object.assign(new Error(`Invalid ${label}`), { statusCode: 400 });
  }
  return clean;
}

function sanitizeFolder(raw) {
  if (!raw) return "";
  const parts = String(raw)
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const seg of parts) {
    if (seg === "." || seg === ".." || seg === "builds" || seg === "revisions" || seg.startsWith(".")) {
      throw Object.assign(new Error(`Invalid folder segment '${seg}'`), { statusCode: 400 });
    }
    const clean = seg
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (clean) out.push(clean);
  }
  return out.join("/");
}

const KNOWN_GROUP_LABELS = {
  "nodemcu-test-jig": "NodeMCU Test Jig",
  "smart-home": "Smart Home & Electronics",
  "home-and-utility": "Home & Utility",
  "cluster-hardware": "Cluster & Tablet Mounts",
  archive: "Archive",
};

function folderToGroupLabel(folder) {
  const clean = sanitizeFolder(folder);
  if (!clean) return "Uncategorized";
  const top = clean.split("/")[0];
  if (KNOWN_GROUP_LABELS[top]) return KNOWN_GROUP_LABELS[top];
  return (
    top
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ") || "Uncategorized"
  );
}

function isArchivedFolder(folder) {
  return sanitizeFolder(folder).split("/").includes("archive");
}

function deriveStatus(meta, folder) {
  const s = String((meta && meta.status) || "").trim().toLowerCase();
  if (["active", "tooling", "calibration", "archived"].includes(s)) return s;
  return isArchivedFolder(folder) ? "archived" : "active";
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function defaultStarterModel() {
  return `"""Starter parametric build123d model."""
from build123d import Align, Box, BuildPart, Color, Cylinder, Locations, Mode


def build(params):
    width = float(params.get("width", 80.0))
    depth = float(params.get("depth", 50.0))
    height = float(params.get("height", 28.0))
    wall = float(params.get("wall", 4.0))
    hole_d = float(params.get("hole_diameter", 4.5))

    with BuildPart() as p:
        Box(width, depth, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
        with Locations((0, 0, wall)):
            Box(
                max(4.0, width - 2 * wall),
                max(4.0, depth - 2 * wall),
                height,
                align=(Align.CENTER, Align.CENTER, Align.MIN),
                mode=Mode.SUBTRACT,
            )
        with Locations((-width * 0.3, 0, 0), (width * 0.3, 0, 0)):
            Cylinder(hole_d / 2.0, wall + 2.0, align=(Align.CENTER, Align.CENTER, Align.MIN), mode=Mode.SUBTRACT)

    part = p.part
    part.color = Color(0.22, 0.68, 0.94, 1.0)
    return {
        "part": part,
        "preview": part,
        "notes": [f"Parametric box {width:.1f}x{depth:.1f}x{height:.1f} mm"],
    }
`;
}

function createProjectStore(opts = {}) {
  const cadBaseDir = resolveAppDataDir("cad-studio");
  const dataDir =
    opts.dataDir ||
    process.env.CAD_DATA_DIR ||
    path.join(cadBaseDir, "projects");
  const pythonBin =
    opts.pythonBin ||
    process.env.CAD_PYTHON_BIN ||
    path.join(os.homedir(), ".cluster", "cad-venv", "bin", "python");
  const emitter = new EventEmitter();
  const buildLocks = new Map();
  let pythonEnvCache = null;
  let pythonEnvCheckedAt = 0;
  let pythonEnvPending = null;

  fs.mkdirSync(dataDir, { recursive: true });

  function scanProjectIndex() {
    const index = new Map();
    if (!fs.existsSync(dataDir)) return index;
    function walk(absDir, relParts) {
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith(".") || ent.name === "builds" || ent.name === "revisions") continue;
        const childAbs = path.join(absDir, ent.name);
        if (fs.existsSync(path.join(childAbs, "meta.json"))) {
          const cleanId = sanitizeId(ent.name, "projectId");
          const folder = relParts.join("/");
          if (!index.has(cleanId)) {
            index.set(cleanId, { id: cleanId, dir: childAbs, folder });
          }
          continue;
        }
        walk(childAbs, [...relParts, ent.name]);
      }
    }
    walk(dataDir, []);
    return index;
  }

  function pruneEmptyDirs(startDir) {
    let cur = path.resolve(startDir);
    const rootAbs = path.resolve(dataDir);
    while (cur.startsWith(rootAbs + path.sep) && cur !== rootAbs) {
      try {
        if (fs.readdirSync(cur).length > 0) break;
        fs.rmdirSync(cur);
      } catch {
        break;
      }
      cur = path.dirname(cur);
    }
  }

  function targetProjectPath(id, folder = "") {
    const clean = sanitizeId(id);
    const cleanFolder = sanitizeFolder(folder);
    return cleanFolder ? path.join(dataDir, ...cleanFolder.split("/"), clean) : path.join(dataDir, clean);
  }

  function seedPresetsFromDir(presetDir) {
    if (!presetDir || !fs.existsSync(presetDir)) return;
    const existing = scanProjectIndex();
    for (const entry of fs.readdirSync(presetDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pid = sanitizeId(entry.name, "preset");
      if (existing.has(pid)) continue;
      const srcDir = path.join(presetDir, entry.name);
      const presetMeta = readJsonSafe(path.join(srcDir, "meta.json"), {});
      const folder = sanitizeFolder(presetMeta.folder || "");
      const dstDir = targetProjectPath(pid, folder);
      if (fs.existsSync(path.join(dstDir, "meta.json"))) continue;
      fs.mkdirSync(dstDir, { recursive: true });
      for (const fname of ["meta.json", "model.py", "circuit.json"]) {
        const srcFile = path.join(srcDir, fname);
        if (fs.existsSync(srcFile)) {
          fs.copyFileSync(srcFile, path.join(dstDir, fname));
        }
      }
      existing.set(pid, { id: pid, dir: dstDir, folder });
    }
  }

  function seedPresets() {
    seedPresetsFromDir(PRESETS_DIR);
    const extraPresetsDir =
      opts.extraPresetsDir ||
      process.env.CAD_EXTRA_PRESETS_DIR ||
      path.join(os.homedir(), ".cluster", "cad-studio", "presets");
    if (extraPresetsDir !== PRESETS_DIR) {
      seedPresetsFromDir(extraPresetsDir);
    }
  }

  seedPresets();

  function resolveProjectEntry(id) {
    const clean = sanitizeId(id);
    return scanProjectIndex().get(clean) || null;
  }

  function ensureProjectExists(id) {
    const entry = resolveProjectEntry(id);
    if (!entry || !fs.existsSync(path.join(entry.dir, "meta.json"))) {
      throw Object.assign(new Error(`Project '${id}' not found`), { statusCode: 404 });
    }
    return entry;
  }

  function listRevisions(dir) {
    const revRoot = path.join(dir, "revisions");
    if (!fs.existsSync(revRoot)) return [];
    const list = [];
    for (const ent of fs.readdirSync(revRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const rDir = path.join(revRoot, ent.name);
      const metrics = readJsonSafe(path.join(rDir, "metrics.json"), {});
      const info = readJsonSafe(path.join(rDir, "info.json"), {});
      list.push({
        id: ent.name,
        createdAt: info.createdAt || null,
        note: info.note || "",
        bbox: metrics && metrics.bbox ? metrics.bbox : null,
        buildMs: metrics && metrics.buildMs ? metrics.buildMs : null,
      });
    }
    return list.sort((a, b) => String(b.id).localeCompare(String(a.id))).slice(0, 25);
  }

  function getProject(id) {
    const clean = sanitizeId(id);
    const { dir, folder } = ensureProjectExists(clean);
    const meta = readJsonSafe(path.join(dir, "meta.json"), {});
    const code = fs.existsSync(path.join(dir, "model.py"))
      ? fs.readFileSync(path.join(dir, "model.py"), "utf8")
      : "";
    const circuitPath = path.join(dir, "circuit.json");
    const circuit = readJsonSafe(circuitPath, null);
    const latestDir = path.join(dir, "builds", "latest");
    const metrics = readJsonSafe(path.join(latestDir, "metrics.json"), null);
    const revisions = listRevisions(dir);
    return {
      ...meta,
      id: clean,
      folder,
      group: meta.group || folderToGroupLabel(folder),
      status: deriveStatus(meta, folder),
      parentProject: meta.parentProject || null,
      supersededBy: meta.supersededBy || null,
      dir,
      modelPath: path.join(dir, "model.py"),
      metaPath: path.join(dir, "meta.json"),
      circuitPath,
      hasCircuit: Boolean(circuit && typeof circuit === "object"),
      circuit,
      latestBuildDir: latestDir,
      hasBuild: Boolean(metrics && metrics.ok && fs.existsSync(path.join(latestDir, "model.glb"))),
      building: buildLocks.has(clean),
      code,
      metrics,
      revisions,
      revisionsCount: revisions.length,
    };
  }

  const STATUS_RANK = { active: 0, tooling: 1, calibration: 2, archived: 3 };

  function listProjects() {
    seedPresets();
    const index = scanProjectIndex();
    const out = [];
    for (const { id: pid, dir, folder } of index.values()) {
      const meta = readJsonSafe(path.join(dir, "meta.json"), {});
      const latestDir = path.join(dir, "builds", "latest");
      const metrics = readJsonSafe(path.join(latestDir, "metrics.json"), null);
      const revRoot = path.join(dir, "revisions");
      let revisionsCount = 0;
      if (fs.existsSync(revRoot)) {
        revisionsCount = fs.readdirSync(revRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
      }
      out.push({
        id: pid,
        title: meta.title || pid,
        description: meta.description || "",
        folder,
        group: meta.group || folderToGroupLabel(folder),
        status: deriveStatus(meta, folder),
        parentProject: meta.parentProject || null,
        supersededBy: meta.supersededBy || null,
        updatedAt: meta.updatedAt || meta.createdAt || null,
        hasBuild: Boolean(metrics && metrics.ok && fs.existsSync(path.join(latestDir, "model.glb"))),
        building: buildLocks.has(pid),
        bbox: metrics ? metrics.bbox : null,
        watertight: metrics ? metrics.watertight : null,
        revisionsCount,
      });
    }
    return out.sort((a, b) => {
      const archA = a.status === "archived" ? 1 : 0;
      const archB = b.status === "archived" ? 1 : 0;
      if (archA !== archB) return archA - archB;
      const grpCmp = String(a.group || "").localeCompare(String(b.group || ""));
      if (grpCmp !== 0) return grpCmp;
      const rankA = STATUS_RANK[a.status] ?? 9;
      const rankB = STATUS_RANK[b.status] ?? 9;
      if (rankA !== rankB) return rankA - rankB;
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });
  }

  function listFolders() {
    const projects = listProjects();
    const byFolder = new Map();
    for (const p of projects) {
      const key = p.folder || "";
      if (!byFolder.has(key)) {
        byFolder.set(key, { folder: key, group: p.group || folderToGroupLabel(key), count: 0, archivedCount: 0 });
      }
      const bucket = byFolder.get(key);
      bucket.count += 1;
      if (p.status === "archived") bucket.archivedCount += 1;
    }
    return Array.from(byFolder.values()).sort((a, b) => a.folder.localeCompare(b.folder));
  }

  function createProject({
    id,
    title,
    description = "",
    folder = "",
    group,
    status = "active",
    parentProject = null,
    params = {},
    parameterSchema = [],
    code = null,
  } = {}) {
    const clean = sanitizeId(id || title || `part-${Date.now()}`);
    if (resolveProjectEntry(clean)) {
      throw Object.assign(new Error(`Project '${clean}' already exists`), { statusCode: 409 });
    }
    const cleanFolder = sanitizeFolder(folder);
    const dir = targetProjectPath(clean, cleanFolder);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    const defaultSchema = parameterSchema.length
      ? parameterSchema
      : [
          { key: "width", label: "Width", type: "number", min: 20, max: 350, step: 1, unit: "mm" },
          { key: "depth", label: "Depth", type: "number", min: 15, max: 250, step: 1, unit: "mm" },
          { key: "height", label: "Height", type: "number", min: 10, max: 220, step: 1, unit: "mm" },
          { key: "wall", label: "Wall Thickness", type: "number", min: 1.5, max: 12, step: 0.5, unit: "mm" },
          { key: "hole_diameter", label: "Screw Hole", type: "number", min: 2.5, max: 8, step: 0.2, unit: "mm" },
        ];
    const defaultParams = Object.keys(params || {}).length
      ? params
      : { width: 80, depth: 50, height: 28, wall: 4, hole_diameter: 4.5 };

    const meta = {
      id: clean,
      title: String(title || clean),
      description: String(description || ""),
      folder: cleanFolder,
      group: group ? String(group) : folderToGroupLabel(cleanFolder),
      status: deriveStatus({ status }, cleanFolder),
      ...(parentProject ? { parentProject: sanitizeId(parentProject, "parentProject") } : {}),
      createdAt: now,
      updatedAt: now,
      params: defaultParams,
      parameterSchema: defaultSchema,
    };
    writeJsonAtomic(path.join(dir, "meta.json"), meta);
    fs.writeFileSync(path.join(dir, "model.py"), code || defaultStarterModel(), "utf8");
    emitter.emit("project", { type: "created", projectId: clean, folder: cleanFolder });
    return getProject(clean);
  }

  function updateProject(
    id,
    { title, description, folder, group, status, parentProject, supersededBy, params, parameterSchema, code } = {}
  ) {
    const clean = sanitizeId(id);
    let { dir, folder: curFolder } = ensureProjectExists(clean);
    let metaPath = path.join(dir, "meta.json");
    const meta = readJsonSafe(metaPath, {});

    if (folder !== undefined) {
      const nextFolder = sanitizeFolder(folder);
      const nextDir = targetProjectPath(clean, nextFolder);
      if (path.resolve(nextDir) !== path.resolve(dir)) {
        if (fs.existsSync(nextDir)) {
          throw Object.assign(new Error(`Target path '${nextFolder}/${clean}' already exists`), { statusCode: 409 });
        }
        fs.mkdirSync(path.dirname(nextDir), { recursive: true });
        fs.renameSync(dir, nextDir);
        pruneEmptyDirs(path.dirname(dir));
        dir = nextDir;
        metaPath = path.join(dir, "meta.json");
      }
      meta.folder = nextFolder;
      if (group === undefined) {
        meta.group = folderToGroupLabel(nextFolder);
      }
      if (status === undefined) {
        if (isArchivedFolder(nextFolder)) meta.status = "archived";
        else if (meta.status === "archived") meta.status = "active";
      }
      curFolder = nextFolder;
    }

    if (title !== undefined) meta.title = String(title);
    if (description !== undefined) meta.description = String(description);
    if (group !== undefined) meta.group = String(group);
    if (status !== undefined) meta.status = deriveStatus({ status }, curFolder);
    if (parentProject !== undefined) meta.parentProject = parentProject ? sanitizeId(parentProject, "parentProject") : null;
    if (supersededBy !== undefined) meta.supersededBy = supersededBy ? sanitizeId(supersededBy, "supersededBy") : null;
    if (params && typeof params === "object") {
      meta.params = { ...(meta.params || {}), ...params };
    }
    if (Array.isArray(parameterSchema)) {
      meta.parameterSchema = parameterSchema;
    }
    meta.updatedAt = new Date().toISOString();
    writeJsonAtomic(metaPath, meta);
    if (typeof code === "string") {
      fs.writeFileSync(path.join(dir, "model.py"), code, "utf8");
    }
    emitter.emit("project", { type: "updated", projectId: clean, folder: curFolder });
    return getProject(clean);
  }

  function updateCircuit(id, circuitData) {
    const clean = sanitizeId(id);
    const { dir } = ensureProjectExists(clean);
    if (!circuitData || typeof circuitData !== "object" || Array.isArray(circuitData)) {
      throw Object.assign(new Error("Invalid circuit payload"), { statusCode: 400 });
    }
    const circuitPath = path.join(dir, "circuit.json");
    writeJsonAtomic(circuitPath, circuitData);
    const metaPath = path.join(dir, "meta.json");
    const meta = readJsonSafe(metaPath, {});
    meta.updatedAt = new Date().toISOString();
    writeJsonAtomic(metaPath, meta);
    emitter.emit("project", { type: "circuit_updated", projectId: clean });
    return getProject(clean);
  }

  function deleteProject(id) {
    const clean = sanitizeId(id);
    const { dir } = ensureProjectExists(clean);
    fs.rmSync(dir, { recursive: true, force: true });
    pruneEmptyDirs(path.dirname(dir));
    emitter.emit("project", { type: "deleted", projectId: clean });
    return { ok: true, deleted: clean };
  }

  function checkPythonEnv({ force = false } = {}) {
    const ttlMs = pythonEnvCache && pythonEnvCache.ok ? 5 * 60 * 1000 : 15 * 1000;
    if (!force && pythonEnvCache && Date.now() - pythonEnvCheckedAt < ttlMs) {
      return Promise.resolve(pythonEnvCache);
    }
    if (!force && pythonEnvPending) {
      return pythonEnvPending;
    }
    pythonEnvPending = new Promise((resolve) => {
      if (!fs.existsSync(pythonBin)) {
        const res = { ok: false, pythonBin, error: "cad-venv python missing" };
        pythonEnvCache = res;
        pythonEnvCheckedAt = Date.now();
        return resolve(res);
      }
      execFile(
        pythonBin,
        ["-c", "import build123d, trimesh, matplotlib; print(build123d.__version__)"],
        { timeout: 10000 },
        (err, stdout, stderr) => {
          const res = err
            ? { ok: false, pythonBin, error: (stderr || err.message).trim() }
            : { ok: true, pythonBin, build123dVersion: String(stdout || "").trim() };
          pythonEnvCache = res;
          pythonEnvCheckedAt = Date.now();
          resolve(res);
        }
      );
    }).finally(() => {
      pythonEnvPending = null;
    });
    return pythonEnvPending;
  }

  async function buildProject(id, { params, code, note = "" } = {}) {
    const clean = sanitizeId(id);
    if (buildLocks.has(clean)) {
      return buildLocks.get(clean);
    }
    const runPromise = (async () => {
      const { dir } = ensureProjectExists(clean);
      if (params || typeof code === "string") {
        updateProject(clean, { params, code });
      }
      const meta = readJsonSafe(path.join(dir, "meta.json"), {});
      const scriptPath = path.join(dir, "model.py");
      const latestDir = path.join(dir, "builds", "latest");
      const stagingDir = path.join(dir, "builds", `.staging-${Date.now()}`);
      fs.mkdirSync(stagingDir, { recursive: true });
      const paramsPath = path.join(stagingDir, "params.json");
      writeJsonAtomic(paramsPath, meta.params || {});

      emitter.emit("build", { type: "build_started", projectId: clean });

      const execRes = await new Promise((resolve) => {
        execFile(
          pythonBin,
          [RUNNER_PY, "--script", scriptPath, "--params", paramsPath, "--out-dir", stagingDir],
          { timeout: 120000, maxBuffer: 4 * 1024 * 1024, cwd: dir },
          (err, stdout, stderr) => {
            resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") });
          }
        );
      });

      if (execRes.err) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        let detail = execRes.stderr.trim() || execRes.err.message;
        try {
          const parsedErr = JSON.parse(detail.split(/\r?\n/).filter(Boolean).pop());
          if (parsedErr && parsedErr.error) detail = `${parsedErr.error}\n${parsedErr.traceback || ""}`;
        } catch {}
        emitter.emit("build", { type: "build_failed", projectId: clean, error: detail });
        throw Object.assign(new Error(`CAD build failed: ${detail}`), { statusCode: 400 });
      }

      const lastLine = execRes.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "{}";
      const metrics = JSON.parse(lastLine);
      metrics.builtAt = new Date().toISOString();
      metrics.params = meta.params || {};
      writeJsonAtomic(path.join(stagingDir, "metrics.json"), metrics);

      fs.mkdirSync(path.dirname(latestDir), { recursive: true });
      fs.rmSync(latestDir, { recursive: true, force: true });
      fs.renameSync(stagingDir, latestDir);

      const revId = new Date().toISOString().replace(/[:.]/g, "-");
      const revDir = path.join(dir, "revisions", revId);
      fs.mkdirSync(revDir, { recursive: true });
      fs.copyFileSync(scriptPath, path.join(revDir, "model.py"));
      const circuitPath = path.join(dir, "circuit.json");
      if (fs.existsSync(circuitPath)) {
        fs.copyFileSync(circuitPath, path.join(revDir, "circuit.json"));
      }
      writeJsonAtomic(path.join(revDir, "params.json"), meta.params || {});
      writeJsonAtomic(path.join(revDir, "metrics.json"), metrics);
      writeJsonAtomic(path.join(revDir, "info.json"), {
        id: revId,
        createdAt: metrics.builtAt,
        note: String(note || "Build"),
      });

      const project = getProject(clean);
      emitter.emit("build", { type: "build_completed", projectId: clean, metrics, revisionId: revId });
      return { ok: true, project, metrics, revisionId: revId };
    })().finally(() => {
      buildLocks.delete(clean);
    });

    buildLocks.set(clean, runPromise);
    return runPromise;
  }

  async function restoreRevision(id, revId) {
    const clean = sanitizeId(id);
    const cleanRev = String(revId || "").replace(/[^a-zA-Z0-9._-]/g, "");
    const { dir } = ensureProjectExists(clean);
    const revDir = path.join(dir, "revisions", cleanRev);
    if (!cleanRev || !fs.existsSync(revDir)) {
      throw Object.assign(new Error(`Revision '${revId}' not found`), { statusCode: 404 });
    }
    const code = fs.readFileSync(path.join(revDir, "model.py"), "utf8");
    const params = readJsonSafe(path.join(revDir, "params.json"), {});
    const revCircuit = path.join(revDir, "circuit.json");
    if (fs.existsSync(revCircuit)) {
      fs.copyFileSync(revCircuit, path.join(dir, "circuit.json"));
    }
    return buildProject(clean, { code, params, note: `Restore ${cleanRev}` });
  }

  function resolveBuildFile(id, filename) {
    const clean = sanitizeId(id);
    const { dir } = ensureProjectExists(clean);
    const safeName = path.basename(String(filename || ""));
    if (!safeName || safeName !== filename) {
      throw Object.assign(new Error("Invalid filename"), { statusCode: 400 });
    }
    const latestDir = path.join(dir, "builds", "latest");
    const abs = path.resolve(latestDir, safeName);
    if (!abs.startsWith(latestDir + path.sep) || !fs.existsSync(abs)) {
      throw Object.assign(new Error(`Artifact '${safeName}' not found (build project first)`), { statusCode: 404 });
    }
    return abs;
  }

  return {
    dataDir,
    pythonBin,
    emitter,
    listProjects,
    listFolders,
    getProject,
    createProject,
    updateProject,
    updateCircuit,
    deleteProject,
    buildProject,
    restoreRevision,
    resolveBuildFile,
    checkPythonEnv,
  };
}

module.exports = {
  createProjectStore,
  sanitizeId,
  sanitizeFolder,
};
