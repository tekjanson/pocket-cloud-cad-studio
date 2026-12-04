"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createCadStudioApp } = require("../server");
const { describeFilamentColor, buildMultiColorSlicePlan, computeTileLayout } = require("../lib/bambu-printer");

test("cad-studio builds tablet-wall-mount and supports split_for_bed", async (t) => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cad-studio-test-"));
  const app = createCadStudioApp({
    port: 0,
    basePath: "/cad-studio",
    dataDir: tmpData,
    disableMqtt: true,
    autoBuildPreset: false,
  });

  const addr = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${addr.port}/cad-studio`;

  // 1. Health check
  const hRes = await fetch(`${base}/api/health`);
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.equal(hJson.ok, true);
  assert.equal(hJson.app, "cad-studio");

  // 2. List projects includes tablet-wall-mount
  const listRes = await fetch(`${base}/api/projects`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(listJson.projects.some((p) => p.id === "tablet-wall-mount"));

  if (!hJson.pythonOk) {
    t.skip("build123d Python venv not installed; skipping CAD geometry build assertions");
    return;
  }
  assert.ok(hJson.build123dVersion);

  // 3. Build default tablet-wall-mount
  const buildRes = await fetch(`${base}/api/projects/tablet-wall-mount/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note: "test build" }),
  });
  assert.equal(buildRes.status, 200);
  const buildJson = await buildRes.json();
  assert.equal(buildJson.ok, true);
  assert.equal(buildJson.metrics.watertight, true);
  assert.ok(buildJson.metrics.bbox.x >= 295, `expected bbox.x >= 295, got ${buildJson.metrics.bbox.x}`);

  for (const fname of ["model.glb", "model.stl", "model.step", "preview.png"]) {
    const fRes = await fetch(`${base}/api/projects/tablet-wall-mount/files/${fname}`);
    assert.equal(fRes.status, 200, `${fname} should return 200`);
    const buf = Buffer.from(await fRes.arrayBuffer());
    assert.ok(buf.length > 500, `${fname} should be non-empty`);
  }

  // 4. Rebuild with split_for_bed=true produces part-left.stl and part-right.stl
  const splitRes = await fetch(`${base}/api/projects/tablet-wall-mount/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ params: { split_for_bed: true }, note: "split test" }),
  });
  assert.equal(splitRes.status, 200);
  const splitJson = await splitRes.json();
  assert.equal(splitJson.metrics.files.extraParts.length, 2);

  for (const partFile of ["part-left.stl", "part-right.stl"]) {
    const pRes = await fetch(`${base}/api/projects/tablet-wall-mount/files/${partFile}`);
    assert.equal(pRes.status, 200, `${partFile} should return 200`);
    const buf = Buffer.from(await pRes.arrayBuffer());
    assert.ok(buf.length > 500, `${partFile} should be non-empty`);
  }
});

test("cad-studio aa-home-remote-6btn supports circuit.json GET/PUT + dynamic GPIO routing", async (t) => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cad-studio-circuit-test-"));
  const app = createCadStudioApp({
    port: 0,
    basePath: "/cad-studio",
    dataDir: tmpData,
    disableMqtt: true,
    autoBuildPreset: false,
  });

  const addr = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${addr.port}/cad-studio`;

  const cRes = await fetch(`${base}/api/projects/aa-home-remote-6btn/circuit`);
  assert.equal(cRes.status, 200);
  const cJson = await cRes.json();
  assert.equal(cJson.ok, true);
  assert.equal(cJson.hasCircuit, true);
  assert.equal(cJson.circuit.components.length, 14);
  assert.equal(cJson.circuit.nets.length, 14);

  const nextCircuit = JSON.parse(JSON.stringify(cJson.circuit));
  const btn1Net = nextCircuit.nets.find((n) => n.net === "BTN1");
  assert.ok(btn1Net);
  btn1Net.espPin = "GPIO4";

  const pyEnv = await app.store.checkPythonEnv();
  if (!pyEnv.ok) {
    t.skip("build123d Python venv not installed; skipping aa-home-remote-6btn geometry rebuild assertions");
    return;
  }

  const putRes = await fetch(`${base}/api/projects/aa-home-remote-6btn/circuit`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ circuit: nextCircuit, rebuild: true, note: "Test GPIO4 move" }),
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.equal(putJson.ok, true);
  assert.equal(putJson.metrics.watertight, true);

  const guide = putJson.metrics.guide;
  assert.ok(guide && guide.schematic);
  const wiredBtn1 = guide.wiring.find((w) => w.net === "BTN1");
  const traceBtn1 = guide.schematic.traces.find((tr) => tr.net === "BTN1");
  assert.equal(wiredBtn1.pin, "GPIO4");
  assert.equal(traceBtn1.pin, "GPIO4");
  assert.ok(traceBtn1.cutLengthMm > 20);
  assert.ok(Array.isArray(traceBtn1.paths) && traceBtn1.paths.length > 0);
});

test("cad-studio nested folder organization, move/archive, and preset de-duplication", async (t) => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cad-studio-folders-test-"));
  const app = createCadStudioApp({
    port: 0,
    basePath: "/cad-studio",
    dataDir: tmpData,
    disableMqtt: true,
    autoBuildPreset: false,
  });

  const addr = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${addr.port}/cad-studio`;

  // Presets seed into their configured category folders
  const listRes = await fetch(`${base}/api/projects`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(Array.isArray(listJson.folders) && listJson.folders.length >= 3);
  const tabletMount = listJson.projects.find((p) => p.id === "tablet-wall-mount");
  assert.equal(tabletMount.folder, "cluster-hardware");
  assert.equal(tabletMount.group, "Cluster & Tablet Mounts");
  assert.equal(tabletMount.status, "active");
  assert.ok(fs.existsSync(path.join(tmpData, "cluster-hardware", "tablet-wall-mount", "meta.json")));

  // Create project in nested folder
  const createRes = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Custom Mold Plate",
      folder: "nodemcu-test-jig",
      status: "tooling",
      parentProject: "fit-test-coupon-amica",
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.project.folder, "nodemcu-test-jig");
  assert.equal(created.project.status, "tooling");
  assert.ok(fs.existsSync(path.join(tmpData, "nodemcu-test-jig", "custom-mold-plate", "meta.json")));

  // Move & archive project + verify preset doesn't duplicate on re-list
  const moveRes = await fetch(`${base}/api/projects/custom-mold-plate`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: "nodemcu-test-jig/archive", status: "archived" }),
  });
  assert.equal(moveRes.status, 200);
  const moved = await moveRes.json();
  assert.equal(moved.project.folder, "nodemcu-test-jig/archive");
  assert.equal(moved.project.status, "archived");
  assert.ok(!fs.existsSync(path.join(tmpData, "nodemcu-test-jig", "custom-mold-plate")));
  assert.ok(fs.existsSync(path.join(tmpData, "nodemcu-test-jig", "archive", "custom-mold-plate", "meta.json")));

  // Move seeded preset and verify listProjects() does NOT re-seed a duplicate
  const movePresetRes = await fetch(`${base}/api/projects/aa-home-remote-6btn`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: "home-and-utility/archive", status: "archived" }),
  });
  assert.equal(movePresetRes.status, 200);
  const afterList = await (await fetch(`${base}/api/projects`)).json();
  const matches = afterList.projects.filter((p) => p.id === "aa-home-remote-6btn");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].folder, "home-and-utility/archive");
});

test("bambu-printer describeFilamentColor maps Bambu hex + HSL fallback names", () => {
  assert.equal(describeFilamentColor("#8E9089FF"), "Gray");
  assert.equal(describeFilamentColor("FFFFFFFF"), "White");
  assert.equal(describeFilamentColor("#161616FF"), "Black");
  assert.equal(describeFilamentColor("A03CF7FF"), "Purple");
  assert.equal(describeFilamentColor("#D92626"), "Red");
  assert.equal(describeFilamentColor("#2563EB"), "Blue");
  assert.equal(describeFilamentColor("#16A34A"), "Green");
  assert.equal(describeFilamentColor("#F59E0B"), "Orange");
  assert.equal(describeFilamentColor("#FACC15"), "Yellow");
  assert.equal(describeFilamentColor(""), "Unknown");
});

test("buildMultiColorSlicePlan supports single default, assembled colorParts, same-tray collapse, extraParts, and rejects unknown STLs", () => {
  const mockProject = {
    id: "demo-multitone",
    metrics: {
      files: {
        colorParts: [
          { key: "color1_body", label: "Body", color: "#A03CF7", stl: "color-color1_body.stl" },
          { key: "color2_caps", label: "Caps", color: "#F8FAFC", stl: "color-color2_caps.stl" },
        ],
        extraParts: [
          { name: "left", stl: "part-left.stl" },
          { name: "right", stl: "part-right.stl" },
        ],
      },
    },
  };
  const amsTrays = [
    { index: 0, shortCode: "A1", empty: false, type: "PLA", color: "#8E9089", colorName: "Gray" },
    { index: 1, shortCode: "A2", empty: false, type: "PLA", color: "#FFFFFF", colorName: "White" },
    { index: 2, shortCode: "A3", empty: false, type: "PLA", color: "#161616", colorName: "Black" },
    { index: 3, shortCode: "A4", empty: false, type: "PLA", color: "#A03CF7", colorName: "Purple" },
  ];

  // 1. Default single color
  const single = buildMultiColorSlicePlan({ project: mockProject, colorMode: "single", amsTray: 2, amsTrays });
  assert.equal(single.multiColor, false);
  assert.deepEqual(single.amsMapping, [2]);

  // 2. Assembled 2-color colorParts (Purple A4 + White A2)
  const multi = buildMultiColorSlicePlan({
    project: mockProject,
    colorMode: "multi",
    amsTrays,
    partColors: [
      { key: "color1_body", stl: "color-color1_body.stl", amsTray: 3 },
      { key: "color2_caps", stl: "color-color2_caps.stl", amsTray: 1 },
    ],
  });
  assert.equal(multi.multiColor, true);
  assert.equal(multi.assemble, true);
  assert.deepEqual(multi.inputStls, ["color-color1_body.stl", "color-color2_caps.stl"]);
  assert.deepEqual(multi.filamentIds, [1, 2]);
  assert.deepEqual(multi.amsMapping, [3, 1]);
  assert.equal(multi.filaments[0].color, "#A03CF7");
  assert.equal(multi.filaments[1].color, "#FFFFFF");

  // 3. Same tray selected for both assembled zones collapses cleanly to single color
  const collapsed = buildMultiColorSlicePlan({
    project: mockProject,
    colorMode: "multi",
    amsTrays,
    partColors: [
      { key: "color1_body", stl: "color-color1_body.stl", amsTray: 3 },
      { key: "color2_caps", stl: "color-color2_caps.stl", amsTray: 3 },
    ],
  });
  assert.equal(collapsed.multiColor, false);
  assert.equal(collapsed.inputStls, null);
  assert.deepEqual(collapsed.amsMapping, [3]);

  // 4. Separate extraParts use multiColor without --assemble
  const splitParts = buildMultiColorSlicePlan({
    project: mockProject,
    colorMode: "multi",
    amsTrays,
    partColors: [
      { key: "left", stl: "part-left.stl", amsTray: 0 },
      { key: "right", stl: "part-right.stl", amsTray: 2 },
    ],
  });
  assert.equal(splitParts.multiColor, true);
  assert.equal(splitParts.assemble, false);
  assert.deepEqual(splitParts.amsMapping, [0, 2]);

  // 5. Rejects unknown/traversal STLs
  assert.throws(
    () =>
      buildMultiColorSlicePlan({
        project: mockProject,
        colorMode: "multi",
        amsTrays,
        partColors: [
          { key: "a", stl: "../evil.stl", amsTray: 0 },
          { key: "b", stl: "color-color2_caps.stl", amsTray: 1 },
        ],
      }),
    /Invalid part STL name/
  );
});

test("computeTileLayout arranges 1..9 copies and rejects oversize grids", () => {
  const one = computeTileLayout(48.8, 47.6, 1);
  assert.equal(one.cols, 1);
  assert.equal(one.rows, 1);
  assert.deepEqual(one.offsets, [{ dx: 0, dy: 0 }]);

  const three = computeTileLayout(48.8, 47.6, 3);
  assert.equal(three.cols, 3);
  assert.equal(three.rows, 1);
  assert.equal(three.offsets.length, 3);
  assert.ok(Math.abs(three.offsets[0].dx + 56.8) < 0.1);
  assert.equal(three.offsets[1].dx, 0);
  assert.ok(Math.abs(three.offsets[2].dx - 56.8) < 0.1);

  assert.throws(() => computeTileLayout(120, 120, 4), /exceed 242mm/);
  assert.throws(() => computeTileLayout(40, 40, 10), /between 1 and 9/);
});

test("cad-runner exports colorParts STL/STEP artifacts when model.py returns colorParts", async (t) => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "cad-studio-colorparts-test-"));
  const app = createCadStudioApp({
    port: 0,
    basePath: "/cad-studio",
    dataDir: tmpData,
    disableMqtt: true,
    autoBuildPreset: false,
  });

  const addr = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  const pyEnv = await app.store.checkPythonEnv();
  if (!pyEnv.ok) {
    t.skip("build123d Python venv not installed; skipping colorParts geometry build assertions");
    return;
  }

  const base = `http://127.0.0.1:${addr.port}/cad-studio`;
  const createRes = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Two Tone Cap Test", folder: "smart-home" }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const pid = created.project.id;

  const customModel = `
from build123d import Align, Box, Color, Compound, Location
def build(params):
    b = Box(12, 12, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
    c = Box(6, 6, 1, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((0, 0, 2)))
    full = b.fuse(c)
    b.label = "layer__base"
    b.color = Color(0.6, 0.2, 0.9, 1.0)
    c.label = "layer__cap"
    c.color = Color(0.95, 0.95, 0.95, 1.0)
    return {
        "part": full,
        "preview": Compound(children=[b, c]),
        "colorParts": [
            {"key": "base", "label": "Base Body", "color": "#A03CF7", "shape": b},
            {"key": "cap", "label": "Top Cap", "color": "#F8FAFC", "shape": c},
        ],
    }
`;
  const putRes = await fetch(`${base}/api/projects/${pid}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: customModel }),
  });
  assert.equal(putRes.status, 200);

  const buildRes = await fetch(`${base}/api/projects/${pid}/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note: "colorParts test" }),
  });
  assert.equal(buildRes.status, 200);
  const built = await buildRes.json();
  assert.equal(built.ok, true);
  assert.equal(built.metrics.watertight, true);
  assert.equal(built.metrics.files.colorParts.length, 2);
  assert.equal(built.metrics.files.colorParts[0].stl, "color-base.stl");
  assert.equal(built.metrics.files.colorParts[1].stl, "color-cap.stl");

  for (const cp of built.metrics.files.colorParts) {
    const fRes = await fetch(`${base}/api/projects/${pid}/files/${cp.stl}`);
    assert.equal(fRes.status, 200);
    const buf = Buffer.from(await fRes.arrayBuffer());
    assert.ok(buf.length > 200);
  }
});
