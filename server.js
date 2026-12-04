"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const COMPRESSIBLE_EXTS = new Set([".glb", ".stl", ".step", ".stp", ".json", ".svg", ".txt", ".py"]);

const { loadShared } = require("./lib/shared-loader");
const { createProjectStore } = require("./lib/project-store");
const { createAgyBridge } = require("./lib/agy-bridge");
const bambu = require("./lib/bambu-printer");

const eventBus = loadShared("event-bus");
const appKit = loadShared("app-kit");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const normalizeBasePath = appKit.normalizeBasePath;
const stripBasePath = appKit.stripBasePath;
const MIME_TYPES = appKit.MIME_TYPES;
const sendJson = (res, statusCode, payload) => appKit.sendJson(res, statusCode, payload);

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const sfs = String((req.headers && req.headers["sec-fetch-site"]) || "").trim().toLowerCase();
    if (sfs === "cross-site") {
      return reject(Object.assign(new Error("Cross-site request blocked"), { statusCode: 403 }));
    }
    const ct = String((req.headers && req.headers["content-type"]) || "").toLowerCase();
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (!raw.length) return resolve({});
      if (ct && !ct.includes("application/json")) {
        return reject(Object.assign(new Error("Expected Content-Type: application/json"), { statusCode: 415 }));
      }
      if (!ct) {
        return reject(Object.assign(new Error("Missing Content-Type: application/json"), { statusCode: 415 }));
      }
      try {
        resolve(JSON.parse(raw.toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function createCadStudioApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "3500", 10) || 3500;
  const basePath = normalizeBasePath(opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/cad-studio");
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const clusterAgentUrl = opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080";

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "cad-studio",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["parametric-cad", "build123d", "stl-step-export", "agentic-3d"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl,
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const store = createProjectStore({
    dataDir: opts.dataDir,
    pythonBin: opts.pythonBin,
  });
  const agy = createAgyBridge({
    clusterAgentUrl,
    localPort: port,
    basePath,
  });

  const sseClients = new Set();
  function broadcastSse(event, payload) {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(line);
      } catch {}
    }
  }
  store.emitter.on("build", (evt) => broadcastSse("build", evt));
  store.emitter.on("project", (evt) => broadcastSse("project", evt));

  function serveStatic(relPath, req, res) {
    if (String(relPath || "").startsWith("/shared-ui/")) {
      return appKit.serveSharedUiAsset(__dirname, relPath.slice("/shared-ui/".length), res, req);
    }
    const isVendor = String(relPath || "").startsWith("/vendor/");
    return appKit.serveStaticFile(PUBLIC_DIR, relPath === "/" || !relPath ? "index.html" : relPath, res, {
      req,
      cacheControl: isVendor ? "public, max-age=31536000, immutable" : "no-cache",
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const py = await store.checkPythonEnv();
        const projects = store.listProjects();
        return sendJson(res, 200, {
          ok: true,
          app: "cad-studio",
          version: PKG_VERSION,
          nodeId,
          pythonOk: py.ok,
          build123dVersion: py.build123dVersion || null,
          pythonError: py.error || null,
          projectsCount: projects.length,
          mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
        });
      }

      if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`event: open\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        const hb = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {}
        }, 20000);
        req.on("close", () => {
          clearInterval(hb);
          sseClients.delete(res);
        });
        return;
      }

      if (p === "/api/projects" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, projects: store.listProjects(), folders: store.listFolders() });
      }

      if (p === "/api/projects" && req.method === "POST") {
        const body = await readJsonBody(req);
        const project = store.createProject(body);
        return sendJson(res, 201, { ok: true, project });
      }

      if (p === "/api/printer/status" && req.method === "GET") {
        const printerId = urlObj.searchParams.get("printer") || null;
        const force = urlObj.searchParams.get("refresh") === "1";
        const status = await bambu.getPrinterStatus(printerId, { force });
        return sendJson(res, 200, status);
      }

      if (p === "/api/printer/camera.jpg" && (req.method === "GET" || req.method === "HEAD")) {
        const printerId = urlObj.searchParams.get("printer") || null;
        const force = urlObj.searchParams.get("refresh") === "1";
        const jpg = await bambu.captureCameraSnapshot(printerId, { force });
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": String(jpg.length),
          "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") return res.end();
        return res.end(jpg);
      }

      const printMatch = p.match(/^\/api\/projects\/([^/]+)\/print$/);
      if (printMatch && req.method === "POST") {
        const projectId = decodeURIComponent(printMatch[1]);
        const body = await readJsonBody(req);
        const project = store.getProject(projectId);
        const printer = bambu.loadPrinterConfig(body.printerId || null);
        const default3mf = `${project.id}-p1s.gcode.3mf`;
        const existing3mf = path.join(project.latestBuildDir, default3mf);

        const colorMode = body.colorMode === "multi" ? "multi" : "single";
        const partColors = Array.isArray(body.partColors) ? body.partColors : null;
        const amsTray = body.amsTray !== undefined ? Number(body.amsTray) : 0;
        const copies = body.copies !== undefined ? Math.max(1, Math.min(9, parseInt(body.copies, 10) || 1)) : 1;

        let sliceRes = null;
        let remoteFilename = default3mf;
        let md5 = String(body.md5 || "");
        if (body.startOnly && fs.existsSync(existing3mf)) {
          const stat = fs.statSync(existing3mf);
          sliceRes = {
            ok: true,
            reusedExisting: true,
            file: default3mf,
            localPath: existing3mf,
            sizeBytes: stat.size,
            previewPng: fs.existsSync(path.join(project.latestBuildDir, "slice-preview.png")) ? "slice-preview.png" : null,
          };
        } else {
          let amsTrays = [];
          if (!body.startOnly) {
            const pStatus = await bambu.getPrinterStatus(body.printerId || null, { force: false }).catch(() => null);
            if (pStatus && Array.isArray(pStatus.amsTrays)) amsTrays = pStatus.amsTrays;
          }
          sliceRes = await bambu.sliceProjectForP1S({
            project,
            pythonBin: store.pythonBin,
            bedType: body.bedType || printer.bedType || "Textured PEI Plate",
            support: body.support !== false,
            brim: body.brim !== false,
            infill: body.infill || "20%",
            selectedParts: Array.isArray(body.parts) ? body.parts : null,
            colorMode,
            partColors,
            amsTray,
            amsTrays,
            copies,
          });
          remoteFilename = sliceRes.file;
          md5 = sliceRes.md5 || "";
        }

        let uploadRes = null;
        if (!body.sliceOnly && !body.startOnly) {
          uploadRes = await bambu.uploadToPrinter(printer, sliceRes.localPath, remoteFilename, store.pythonBin);
        }

        let startRes = null;
        if (!body.sliceOnly && !body.uploadOnly && body.startPrint !== false) {
          const resolvedAmsMapping =
            (sliceRes && Array.isArray(sliceRes.amsMapping) && sliceRes.amsMapping.length ? sliceRes.amsMapping : null) ||
            (Array.isArray(body.amsMapping) && body.amsMapping.length ? body.amsMapping : null);
          startRes = await bambu.startPrinterJob(printer, {
            remoteFilename,
            md5,
            amsTrayIndex: amsTray,
            amsMapping: resolvedAmsMapping,
            useAms: body.useAms !== false,
            bedLeveling: body.bedLeveling !== false,
            timelapse: Boolean(body.timelapse),
          });
        }

        return sendJson(res, 200, {
          ok: true,
          projectId,
          printer: { id: printer.id, name: printer.name, ip: printer.ip, serial: printer.serial },
          slice: sliceRes,
          upload: uploadRes,
          start: startRes,
        });
      }

      const agyStreamMatch = p.match(/^\/api\/agy\/stream\/([^/]+)$/);
      if (agyStreamMatch && req.method === "GET") {
        return agy.proxyAgyRunStream(decodeURIComponent(agyStreamMatch[1]), req, res);
      }

      const fileMatch = p.match(/^\/api\/projects\/([^/]+)\/files\/([^/]+)$/);
      if (fileMatch && (req.method === "GET" || req.method === "HEAD")) {
        const projectId = decodeURIComponent(fileMatch[1]);
        const filename = decodeURIComponent(fileMatch[2]);
        const abs = store.resolveBuildFile(projectId, filename);
        const ext = path.extname(abs).toLowerCase();
        const stat = fs.statSync(abs);
        const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag });
          return res.end();
        }
        const versioned = urlObj.searchParams.has("v") && urlObj.searchParams.get("download") !== "1";
        const useGzip =
          req.method === "GET" &&
          COMPRESSIBLE_EXTS.has(ext) &&
          stat.size > 1024 &&
          /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
        const headers = {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          ETag: etag,
          "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "no-cache",
          Vary: "Accept-Encoding",
        };
        if (useGzip) {
          headers["Content-Encoding"] = "gzip";
        } else {
          headers["Content-Length"] = String(stat.size);
        }
        if (urlObj.searchParams.get("download") === "1") {
          headers["Content-Disposition"] = `attachment; filename="${projectId}-${path.basename(abs)}"`;
        }
        res.writeHead(200, headers);
        if (req.method === "HEAD") return res.end();
        const stream = fs.createReadStream(abs);
        if (useGzip) {
          return stream.pipe(zlib.createGzip({ level: 4 })).pipe(res);
        }
        return stream.pipe(res);
      }

      const revMatch = p.match(/^\/api\/projects\/([^/]+)\/revisions\/([^/]+)\/restore$/);
      if (revMatch && req.method === "POST") {
        const out = await store.restoreRevision(decodeURIComponent(revMatch[1]), decodeURIComponent(revMatch[2]));
        return sendJson(res, 200, out);
      }

      const buildMatch = p.match(/^\/api\/projects\/([^/]+)\/build$/);
      if (buildMatch && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await store.buildProject(decodeURIComponent(buildMatch[1]), body);
        return sendJson(res, 200, out);
      }

      const circuitMatch = p.match(/^\/api\/projects\/([^/]+)\/circuit$/);
      if (circuitMatch) {
        const projectId = decodeURIComponent(circuitMatch[1]);
        if (req.method === "GET") {
          const project = store.getProject(projectId);
          return sendJson(res, 200, { ok: true, projectId, hasCircuit: project.hasCircuit, circuit: project.circuit });
        }
        if (req.method === "PUT") {
          const body = await readJsonBody(req);
          const nextCircuit = body && body.circuit && typeof body.circuit === "object" ? body.circuit : body;
          const updated = store.updateCircuit(projectId, nextCircuit);
          if (body && body.rebuild) {
            const built = await store.buildProject(projectId, { note: body.note || "Circuit update" });
            return sendJson(res, 200, built);
          }
          return sendJson(res, 200, { ok: true, project: updated });
        }
      }

      const agyMatch = p.match(/^\/api\/projects\/([^/]+)\/agy$/);
      if (agyMatch && req.method === "POST") {
        const body = await readJsonBody(req);
        const project = store.getProject(decodeURIComponent(agyMatch[1]));
        const out = await agy.startAgentEdit({
          project,
          instruction: body.prompt || body.instruction || "",
          model: body.model || null,
        });
        return sendJson(res, 200, out);
      }

      const projMatch = p.match(/^\/api\/projects\/([^/]+)$/);
      if (projMatch) {
        const projectId = decodeURIComponent(projMatch[1]);
        if (req.method === "GET") {
          return sendJson(res, 200, { ok: true, project: store.getProject(projectId) });
        }
        if (req.method === "PUT") {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { ok: true, project: store.updateProject(projectId, body) });
        }
        if (req.method === "DELETE") {
          return sendJson(res, 200, store.deleteProject(projectId));
        }
      }

      if ((req.method === "GET" || req.method === "HEAD") && !p.startsWith("/api/")) {
        return serveStatic(p, req, res);
      }

      return sendJson(res, 404, { error: `Not found: ${req.method} ${p}` });
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, status, { error: err.message || "Internal server error" });
    }
  });

  let printerPollTimer = null;

  const listenHost = String(opts.host || process.env.HOST || "0.0.0.0").trim() || "0.0.0.0";

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, listenHost, resolve);
    });
    const addr = server.address();
    console.log(`[cad-studio] listening on http://${listenHost}:${addr.port}${basePath || "/"} (node=${nodeId})`);

    // Warm Python/build123d check in background so first /api/health never blocks UI startup
    store.checkPythonEnv().catch(() => {});

    if (!opts.disablePrinterPoller && process.env.NODE_ENV !== "test") {
      printerPollTimer = setInterval(async () => {
        if (sseClients.size === 0) return;
        try {
          const st = await bambu.getPrinterStatus(null, { force: false });
          broadcastSse("printer", st);
        } catch {}
      }, 15000);
      if (printerPollTimer.unref) printerPollTimer.unref();
    }

    if (opts.autoBuildPreset !== false) {
      setImmediate(async () => {
        try {
          const preset = store.getProject("tablet-wall-mount");
          if (preset && !preset.hasBuild) {
            console.log("[cad-studio] triggering initial build of tablet-wall-mount...");
            await store.buildProject("tablet-wall-mount", { note: "Initial preset build" });
            console.log("[cad-studio] initial build of tablet-wall-mount complete");
          }
        } catch (err) {
          console.error("[cad-studio] initial preset build failed:", err.message);
        }
      });
    }
    return addr;
  }

  async function stop() {
    if (printerPollTimer) {
      clearInterval(printerPollTimer);
      printerPollTimer = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
    if (bus && typeof bus.close === "function") {
      try {
        await bus.close();
      } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop, store };
}

if (require.main === module) {
  const app = createCadStudioApp();
  app.start().catch((err) => {
    console.error("[cad-studio] fatal:", err);
    process.exit(1);
  });
}

module.exports = {
  createCadStudioApp,
};
