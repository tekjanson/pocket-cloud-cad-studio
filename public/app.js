import { esc } from "./shared-ui/dom.mjs";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const BASE = window.location.pathname.replace(/\/+$/, "");
const api = (p) => `${BASE}${p}`;

const initialParamProject = new URLSearchParams(window.location.search).get("project");

const state = {
  projects: [],
  folders: [],
  editingLibraryId: null,
  currentId: initialParamProject || "tablet-wall-mount",
  project: null,
  draftParams: {},
  wireframe: false,
  autoSpin: false,
  showEdges: true,
  xray: false,
  showWires: true,
  showElectronics: true,
  explodeAmount: 0.0,
  sectionEnabled: false,
  sectionPct: 100,
  focusedLayer: null,
  soloMode: false,
  highlightedNets: new Set(),
  stepIndex: -1,
  drawerCollapsed: false,
  schematicMode: "logical",
  selectedCircuitItem: null,
  draftCircuit: null,
  modelGroup: null,
  parsedItems: [],
  edgeHelpers: [],
  layerMetaMap: new Map(),
  bedOverlay: null,
  modelCenter: new THREE.Vector3(0, 0, 0),
  modelRadius: 120,
  modelBounds: new THREE.Box3(),
};

// --- Three.js Scene Setup (Z-up matching build123d engineering coords) ---
THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
const host = document.getElementById("canvas-host");
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, host.clientWidth / Math.max(host.clientHeight, 1), 0.5, 4000);
camera.up.set(0, 0, 1);
camera.position.set(180, -230, 160);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(host.clientWidth, host.clientHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.35;
renderer.localClippingEnabled = true;
host.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.touches = {
  ONE: THREE.TOUCH.ROTATE,
  TWO: THREE.TOUCH.DOLLY_PAN,
};

// Bright studio lighting so dark PCB/plastic channels read clearly on tablets & desktops
scene.add(new THREE.HemisphereLight(0xeef6ff, 0x26354f, 1.55));
const keyLight = new THREE.DirectionalLight(0xfffaf0, 1.9);
keyLight.position.set(220, -260, 340);
scene.add(keyLight);
const fillLight = new THREE.DirectionalLight(0x93c5fd, 1.15);
fillLight.position.set(-240, 190, 180);
scene.add(fillLight);
const topLight = new THREE.DirectionalLight(0xffffff, 0.85);
topLight.position.set(0, 0, 380);
scene.add(topLight);
const rimLight = new THREE.DirectionalLight(0xfdba74, 0.75);
rimLight.position.set(0, 260, -120);
scene.add(rimLight);

const grid = new THREE.GridHelper(560, 28, 0x3b4d6b, 0x1e2b42);
grid.rotation.x = Math.PI / 2;
scene.add(grid);

const sectionPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1000);

function updateBedOverlay(sizeMm) {
  if (state.bedOverlay) {
    scene.remove(state.bedOverlay);
    state.bedOverlay = null;
  }
  if (!sizeMm) return;
  const grp = new THREE.Group();
  const geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(sizeMm, sizeMm, 0.4));
  const mat = new THREE.LineBasicMaterial({ color: 0xf97316, transparent: true, opacity: 0.55 });
  const box = new THREE.LineSegments(geo, mat);
  box.position.set(0, 0, -0.2);
  grp.add(box);
  state.bedOverlay = grp;
  scene.add(grp);
}
updateBedOverlay(256);

function resizeViewport() {
  const w = Math.max(host.clientWidth, 1);
  const h = Math.max(host.clientHeight, 1);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
window.addEventListener("resize", resizeViewport);
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => resizeViewport()).observe(host);
}

function animate() {
  requestAnimationFrame(animate);
  controls.autoRotate = state.autoSpin;
  controls.autoRotateSpeed = 1.4;
  controls.update();
  renderer.render(scene, camera);
}
animate();

function computeCurrentBox() {
  if (!state.modelGroup) return new THREE.Box3(new THREE.Vector3(-40, -40, 0), new THREE.Vector3(40, 40, 40));
  state.modelGroup.updateMatrixWorld(true);
  const box = new THREE.Box3();
  for (const item of state.parsedItems) {
    if (!item.mesh.visible) continue;
    if (state.focusedLayer && item.layerKey !== state.focusedLayer && state.soloMode) continue;
    box.expandByObject(item.mesh);
  }
  if (box.isEmpty()) box.setFromObject(state.modelGroup);
  return box;
}

function setCameraPreset(preset = "iso") {
  const box = computeCurrentBox();
  const c = new THREE.Vector3();
  const sz = new THREE.Vector3();
  box.getCenter(c);
  box.getSize(sz);
  const radius = Math.max(sz.length() * 0.5, 45);
  state.modelCenter.copy(c);
  state.modelRadius = radius;

  const d = Math.max(radius * 2.25, 130);
  const dirs = {
    iso: new THREE.Vector3(0.68, -0.82, 0.58),
    front: new THREE.Vector3(0, -1, 0.14),
    back: new THREE.Vector3(0, 1, 0.14),
    left: new THREE.Vector3(-1, 0, 0.16),
    right: new THREE.Vector3(1, 0, 0.16),
    side: new THREE.Vector3(1, -0.15, 0.16),
    top: new THREE.Vector3(0, -0.04, 1),
  };
  const dir = (dirs[preset] || dirs.iso).clone().normalize();
  camera.position.copy(c).addScaledVector(dir, d);
  controls.target.copy(c);
  controls.update();
}

function parseNodeMeta(rawName) {
  const name = String(rawName || "");
  if (name.startsWith("layer__")) {
    const rest = name.slice("layer__".length);
    const layerKey = rest.split("__")[0];
    return { category: "layer", layerKey, netName: null };
  }
  if (name.startsWith("elec__")) {
    const rest = name.slice("elec__".length);
    const layerKey = rest.split("__")[0];
    return { category: "elec", layerKey, netName: null };
  }
  if (name.startsWith("wire__")) {
    const parts = name.slice("wire__".length).split("__");
    return { category: "wire", layerKey: parts[0] || "default", netName: parts[1] || null };
  }
  return { category: "layer", layerKey: "default", netName: null };
}

let parseToken = 0;

function scheduleDeferredEdges(pendingEdgeItems, token) {
  let idx = 0;
  function step() {
    if (token !== parseToken || idx >= pendingEdgeItems.length) return;
    const tStart = performance.now();
    while (idx < pendingEdgeItems.length && performance.now() - tStart < 10) {
      const item = pendingEdgeItems[idx++];
      const obj = item.mesh;
      if (!obj.geometry) continue;
      try {
        const edgeGeo = new THREE.EdgesGeometry(obj.geometry, 35);
        const edgeMat = new THREE.LineBasicMaterial({ color: 0x090d16, transparent: true, opacity: 0.22 });
        const edgeLine = new THREE.LineSegments(edgeGeo, edgeMat);
        edgeLine.visible = obj.visible && state.showEdges && !state.wireframe;
        obj.add(edgeLine);
        item.edgeLine = edgeLine;
        state.edgeHelpers.push(edgeLine);
      } catch {}
    }
    if (idx < pendingEdgeItems.length) {
      setTimeout(step, 0);
    }
  }
  setTimeout(step, 16);
}

function parseModelHierarchy(root) {
  const token = ++parseToken;
  state.parsedItems = [];
  state.edgeHelpers = [];
  const pendingEdgeItems = [];
  root.updateMatrixWorld(true);

  root.traverse((obj) => {
    if (!obj.isMesh) return;

    // Clone materials per mesh so solo/xray/wire highlight never mutates shared material instances
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map((m) => m.clone());
    } else if (obj.material) {
      obj.material = obj.material.clone();
    }

    // Walk up ancestry to prefer the semantic group node name (e.g. "layer__base_battery_tray")
    // because OCCT/GLTFLoader appends "_1", "_2" on split face sub-meshes.
    let named = obj.name || "";
    let cur = obj.parent;
    while (cur && cur !== root) {
      if (cur.name && (cur.name.startsWith("layer__") || cur.name.startsWith("elec__") || cur.name.startsWith("wire__"))) {
        named = cur.name;
        break;
      }
      cur = cur.parent;
    }
    const meta = parseNodeMeta(named);
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const matSnaps = mats.map((m) => ({
      mat: m,
      color: m.color ? m.color.clone() : new THREE.Color(0x94a3b8),
      emissive: m.emissive ? m.emissive.clone() : new THREE.Color(0x000000),
      opacity: typeof m.opacity === "number" ? m.opacity : 1.0,
      transparent: Boolean(m.transparent),
      roughness: typeof m.roughness === "number" ? m.roughness : 0.45,
    }));

    // Compute exact local vector corresponding to +1mm in world Z
    const parent = obj.parent || root;
    const p0 = parent.worldToLocal(new THREE.Vector3(0, 0, 0));
    const p1 = parent.worldToLocal(new THREE.Vector3(0, 0, 1));
    const localZAxis = p1.sub(p0);

    const vertCount = obj.geometry && obj.geometry.attributes && obj.geometry.attributes.position
      ? obj.geometry.attributes.position.count
      : 0;

    obj.userData.layerKey = meta.layerKey;
    obj.userData.category = meta.category;
    obj.userData.netName = meta.netName;

    const item = {
      mesh: obj,
      edgeLine: null,
      baseLocalPos: obj.position.clone(),
      localZAxis,
      matSnaps,
      ...meta,
    };
    state.parsedItems.push(item);

    // Defer crisp edge outlines asynchronously (skip ultra-dense meshes >60k verts to avoid Safari freeze)
    if (meta.category === "layer" && obj.geometry && vertCount >= 24 && vertCount <= 60000) {
      pendingEdgeItems.push(item);
    }
  });

  if (pendingEdgeItems.length) {
    scheduleDeferredEdges(pendingEdgeItems, token);
  }
}

function getGuide() {
  return (state.project && state.project.metrics && state.project.metrics.guide) || null;
}

function updateSelectionBanner() {
  const banner = document.getElementById("selection-banner");
  const titleEl = document.getElementById("sel-title");
  const descEl = document.getElementById("sel-desc");
  const dotEl = document.getElementById("sel-dot");
  const soloBtn = document.getElementById("sel-solo-btn");

  if (!state.focusedLayer && state.highlightedNets.size === 0) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  if (state.focusedLayer) {
    const info = state.layerMetaMap.get(state.focusedLayer);
    titleEl.textContent = info ? info.title : state.focusedLayer;
    descEl.textContent = info ? info.description : "Selected layer";
    dotEl.style.backgroundColor = info ? info.color : "#38bdf8";
    soloBtn.hidden = false;
    soloBtn.classList.toggle("active", state.soloMode);
    soloBtn.textContent = state.soloMode ? "Solo: ON" : "Solo";
  } else {
    const nets = [...state.highlightedNets].join(", ");
    titleEl.textContent = `Tracing Wire Net: ${nets}`;
    descEl.textContent = "Highlighted in 3D with X-ray housing";
    dotEl.style.backgroundColor = "#f97316";
    soloBtn.hidden = true;
  }
}

function syncDockButtons() {
  const guide = getGuide();
  const allowExplode = guide ? guide.allowExplode !== false : false;
  const expPct = Math.round(state.explodeAmount * 100);
  document.getElementById("explode-slider").value = String(expPct);
  document.getElementById("explode-val").textContent = `${expPct}%`;
  document.getElementById("explode-bar").hidden = !allowExplode || state.explodeAmount === 0;
  document.getElementById("slice-bar").hidden = !state.sectionEnabled;
  document.getElementById("dock-sliders").hidden = document.getElementById("explode-bar").hidden && document.getElementById("slice-bar").hidden;
  document.getElementById("slice-slider").value = String(state.sectionPct);
  document.getElementById("slice-val").textContent = `${state.sectionPct}%`;

  const expBtn = document.getElementById("dock-explode-btn");
  expBtn.hidden = !allowExplode;
  expBtn.classList.toggle("active", state.explodeAmount > 0.01);
  document.getElementById("dock-xray-btn").classList.toggle("active", state.xray);
  document.getElementById("dock-edges-btn").classList.toggle("active", state.showEdges);
  document.getElementById("dock-slice-btn").classList.toggle("active", state.sectionEnabled);
  document.getElementById("dock-wires-btn").classList.toggle("active", state.showWires);
  document.getElementById("dock-elec-btn").classList.toggle("active", state.showElectronics);
  document.getElementById("wire-btn").classList.toggle("active", state.wireframe);
  document.getElementById("spin-btn").classList.toggle("active", state.autoSpin);

  const hasWires = state.parsedItems.some((i) => i.category === "wire");
  const hasElec = state.parsedItems.some((i) => i.category === "elec");
  document.getElementById("dock-wires-btn").hidden = !hasWires;
  document.getElementById("dock-elec-btn").hidden = !hasElec;

  // Highlight active layer & wire cards in Guide tab
  document.querySelectorAll(".layer-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.layerKey === state.focusedLayer);
  });
  document.querySelectorAll(".wire-row").forEach((row) => {
    row.classList.toggle("active", state.highlightedNets.has(row.dataset.net));
  });
}

function applyViewportState() {
  const guide = getGuide();
  const maxStep = (guide && Number(guide.maxExplodeStepMm)) || 24;
  const allowExplode = guide ? guide.allowExplode !== false : false;
  const expFactor = allowExplode ? state.explodeAmount : 0;
  const tracingNet = state.highlightedNets.size > 0;

  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const item of state.parsedItems) {
    const lInfo = state.layerMetaMap.get(item.layerKey);
    const expIdx = lInfo ? Number(lInfo.explodeIndex || 0) : 0;
    const dz = expIdx * maxStep * expFactor;
    item.mesh.position.copy(item.baseLocalPos).addScaledVector(item.localZAxis, dz);

    // Visibility rules
    let vis = true;
    if (item.category === "elec" && !state.showElectronics) vis = false;
    if (item.category === "wire" && !state.showWires && !tracingNet) vis = false;
    if (state.focusedLayer && state.soloMode && item.layerKey !== state.focusedLayer) {
      if (!(tracingNet && item.category === "wire" && state.highlightedNets.has(item.netName))) {
        vis = false;
      }
    }
    item.mesh.visible = vis;
    if (item.edgeLine) item.edgeLine.visible = vis && state.showEdges && !state.wireframe;

    // Opacity, highlight & X-ray material styling
    const isFocusedLayer = !state.focusedLayer || item.layerKey === state.focusedLayer;
    const isHighlightedWire = item.category === "wire" && item.netName && state.highlightedNets.has(item.netName);

    for (const snap of item.matSnaps) {
      const m = snap.mat;
      m.wireframe = state.wireframe;
      m.clippingPlanes = state.sectionEnabled ? [sectionPlane] : [];
      m.clipShadows = true;
      m.emissive.copy(snap.emissive);
      m.emissiveIntensity = 0;

      if (isHighlightedWire) {
        m.opacity = 1.0;
        m.transparent = false;
        m.depthWrite = true;
        m.emissive.copy(snap.color);
        m.emissiveIntensity = 0.65;
      } else if (tracingNet && item.category === "wire") {
        m.opacity = 0.16;
        m.transparent = true;
        m.depthWrite = false;
      } else if (tracingNet && item.category === "layer") {
        m.opacity = isFocusedLayer ? 0.28 : 0.12;
        m.transparent = true;
        m.depthWrite = false;
      } else if (state.focusedLayer && !isFocusedLayer) {
        m.opacity = 0.12;
        m.transparent = true;
        m.depthWrite = false;
      } else if (state.xray && item.category === "layer") {
        m.opacity = 0.34;
        m.transparent = true;
        m.depthWrite = false;
      } else {
        m.opacity = snap.opacity;
        m.transparent = snap.transparent || snap.opacity < 0.99;
        m.depthWrite = !m.transparent;
      }
      m.needsUpdate = true;
    }

    if (vis) {
      item.mesh.updateMatrixWorld(true);
      const b = new THREE.Box3().setFromObject(item.mesh);
      if (!b.isEmpty()) {
        minZ = Math.min(minZ, b.min.z);
        maxZ = Math.max(maxZ, b.max.z);
      }
    }
  }

  if (state.sectionEnabled && Number.isFinite(minZ) && Number.isFinite(maxZ)) {
    const cutZ = minZ + ((maxZ - minZ) * state.sectionPct) / 100.0 + 0.5;
    sectionPlane.constant = cutZ;
  }

  updateSelectionBanner();
  syncDockButtons();
}

const gltfLoader = new GLTFLoader();
const stlLoader = new STLLoader();

async function loadModelIntoViewport(project) {
  if (!project || !project.hasBuild) return;
  if (state.modelGroup) {
    scene.remove(state.modelGroup);
    state.modelGroup = null;
  }
  const ver = encodeURIComponent(
    (project.metrics && project.metrics.builtAt) || project.updatedAt || String(Date.now())
  );
  const glbUrl = api(`/api/projects/${encodeURIComponent(project.id)}/files/model.glb?v=${ver}`);
  const stlUrl = api(`/api/projects/${encodeURIComponent(project.id)}/files/model.stl?v=${ver}`);

  let root = null;
  try {
    const gltf = await new Promise((resolve, reject) => gltfLoader.load(glbUrl, resolve, undefined, reject));
    root = gltf.scene;
    root.updateMatrixWorld(true);
    const boxCheck = new THREE.Box3().setFromObject(root);
    const sz = new THREE.Vector3();
    boxCheck.getSize(sz);
    const mBbox = project.metrics && project.metrics.bbox;

    // build123d export_gltf writes 1 unit = 1 meter (0.001x mm); scale back to mm for CAD Studio grid
    const maxGltfDim = Math.max(sz.x, sz.y, sz.z);
    const maxBboxDim = mBbox ? Math.max(mBbox.x, mBbox.y, mBbox.z) : 0;
    if (maxBboxDim > 10 && maxGltfDim > 0 && maxGltfDim < 3.0) {
      root.scale.multiplyScalar(1000);
      root.updateMatrixWorld(true);
      new THREE.Box3().setFromObject(root).getSize(sz);
    }

    // GLTF spec is Y-up (OCP adds -90deg X rotation on root child); rotate +90deg X back to Z-up
    const childRotX = root.children[0] ? Math.abs(root.children[0].rotation.x) : 0;
    const looksYup =
      childRotX > 1.2 ||
      (mBbox && Math.abs(sz.z - mBbox.y) < 5.0 && Math.abs(sz.x - mBbox.x) < 5.0 && Math.abs(sz.z - sz.y) > 5.0);
    if (looksYup) {
      root.rotation.x = Math.PI / 2;
    }
  } catch {
    const geom = await new Promise((resolve, reject) => stlLoader.load(stlUrl, resolve, undefined, reject));
    geom.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.42, metalness: 0.15 });
    root = new THREE.Mesh(geom, mat);
  }

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const center = new THREE.Vector3();
  box.getCenter(center);
  root.position.x -= center.x;
  root.position.y -= center.y;
  root.position.z -= box.min.z;

  scene.add(root);
  state.modelGroup = root;
  parseModelHierarchy(root);

  const guide = getGuide();
  state.explodeAmount = guide && guide.allowExplode ? Number(guide.defaultExplode || 0) : 0;
  applyViewportState();
  setCameraPreset("iso");
}

// --- Tap-to-Inspect Raycasting (distinguishes tap from orbit drag) ---
let downPt = null;
renderer.domElement.addEventListener("pointerdown", (ev) => {
  downPt = { x: ev.clientX, y: ev.clientY, t: performance.now() };
});
renderer.domElement.addEventListener("pointerup", (ev) => {
  if (!downPt || !state.modelGroup) return;
  const dist = Math.hypot(ev.clientX - downPt.x, ev.clientY - downPt.y);
  const dt = performance.now() - downPt.t;
  downPt = null;
  if (dist > 8 || dt > 360) return;

  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((ev.clientX - rect.left) / rect.width) * 2 - 1,
    -((ev.clientY - rect.top) / rect.height) * 2 + 1
  );
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  const targets = state.parsedItems.filter((i) => i.mesh.visible).map((i) => i.mesh);
  const hits = ray.intersectObjects(targets, false);
  if (!hits.length) {
    if (state.focusedLayer || state.highlightedNets.size) {
      state.focusedLayer = null;
      state.soloMode = false;
      state.highlightedNets.clear();
      applyViewportState();
    }
    return;
  }

  const hit = hits[0].object;
  const lKey = hit.userData.layerKey;
  if (lKey && lKey !== "default" && state.layerMetaMap.has(lKey)) {
    state.focusedLayer = state.focusedLayer === lKey ? null : lKey;
    if (!state.focusedLayer) state.soloMode = false;
    state.highlightedNets.clear();
    applyViewportState();
  }
});

// --- Guide, Walkthrough, Layer Stack & Wiring Renderers ---
function applyWalkthroughStep(idx) {
  const guide = getGuide();
  const steps = (guide && guide.steps) || [];
  if (!steps.length) return;
  const clamped = Math.max(0, Math.min(steps.length - 1, idx));
  state.stepIndex = clamped;
  const st = steps[clamped];

  state.focusedLayer = st.focusLayer || null;
  state.soloMode = false;
  state.explodeAmount = typeof st.explode === "number" ? st.explode : state.explodeAmount;
  if (typeof st.showElectronics === "boolean") state.showElectronics = st.showElectronics;
  if (typeof st.showWires === "boolean") state.showWires = st.showWires;
  state.highlightedNets = new Set(Array.isArray(st.highlightNets) ? st.highlightNets : []);

  renderWalkthroughCard();
  applyViewportState();
  if (st.camera) setCameraPreset(st.camera);
}

function renderWalkthroughCard() {
  const guide = getGuide();
  const card = document.getElementById("walkthrough-card");
  const steps = (guide && guide.steps) || [];
  if (!steps.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const activeIdx = state.stepIndex >= 0 ? state.stepIndex : 0;
  const st = steps[activeIdx];

  document.getElementById("wt-badge").textContent =
    state.stepIndex >= 0 ? `Step ${activeIdx + 1} of ${steps.length}` : `${steps.length}-Step Assembly Guide`;
  document.getElementById("wt-title").textContent = st.title;
  document.getElementById("wt-desc").textContent = st.description;

  const dotsWrap = document.getElementById("wt-dots");
  dotsWrap.innerHTML = "";
  steps.forEach((s, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `wt-dot${i === state.stepIndex ? " active" : ""}`;
    b.setAttribute("aria-label", `Step ${i + 1}: ${s.title}`);
    b.addEventListener("click", () => applyWalkthroughStep(i));
    dotsWrap.appendChild(b);
  });

  document.getElementById("wt-prev-btn").disabled = state.stepIndex <= 0;
  document.getElementById("wt-next-btn").textContent =
    state.stepIndex < 0 ? "Start Guide →" : state.stepIndex >= steps.length - 1 ? "Done ✓" : "Next Step →";
}

function renderGuideTab(project) {
  const guide = getGuide();
  state.layerMetaMap.clear();

  document.getElementById("guide-summary").textContent =
    (guide && guide.summary) || project.description || "Parametric 3D CAD assembly.";
  const wmLink = document.getElementById("waymark-guide-link");
  const wmUrl = (guide && guide.waymarkUrl) || (project.circuit && project.circuit.waymarkUrl) || "";
  if (wmUrl) {
    wmLink.href = wmUrl;
    wmLink.hidden = false;
  } else {
    wmLink.href = "#";
    wmLink.hidden = true;
  }

  const layersSec = document.getElementById("layers-section");
  const stackEl = document.getElementById("layer-stack");
  stackEl.innerHTML = "";

  if (guide && Array.isArray(guide.layers) && guide.layers.length) {
    layersSec.hidden = false;
    for (const layer of guide.layers) {
      state.layerMetaMap.set(layer.key, layer);
      const card = document.createElement("button");
      card.type = "button";
      card.className = "layer-card";
      card.dataset.layerKey = layer.key;

      const partsHtml = (layer.partsUsed || [])
        .map((p) => `<span class="part-tag">${esc(p)}</span>`)
        .join("");
      card.innerHTML = `
        <div class="layer-card-top">
          <span class="layer-id"><span class="layer-swatch"></span>${esc(layer.title)}</span>
          <span class="layer-badge">${esc(layer.badge || "")} · ${esc(String(layer.thicknessMm || ""))}mm</span>
        </div>
        <div class="layer-desc">${esc(layer.description || "")}</div>
        <div class="layer-parts">${partsHtml}</div>
      `;
      const sw = card.querySelector(".layer-swatch");
      if (sw) sw.style.backgroundColor = layer.color || "#38bdf8";

      card.addEventListener("click", () => {
        state.stepIndex = -1;
        state.highlightedNets.clear();
        if (state.focusedLayer === layer.key) {
          state.focusedLayer = null;
          state.soloMode = false;
        } else {
          state.focusedLayer = layer.key;
        }
        renderWalkthroughCard();
        applyViewportState();
      });
      stackEl.appendChild(card);
    }
  } else {
    layersSec.hidden = true;
  }

  const wiringSec = document.getElementById("wiring-section");
  const wiringEl = document.getElementById("wiring-list");
  wiringEl.innerHTML = "";
  if (guide && Array.isArray(guide.wiring) && guide.wiring.length) {
    wiringSec.hidden = false;
    for (const w of guide.wiring) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "wire-row";
      row.dataset.net = w.net;
      row.innerHTML = `
        <span class="wire-swatch"></span>
        <span class="wire-net">${esc(w.net)}</span>
        <span class="wire-path">${esc(w.from)} → ${esc(w.to)}</span>
        <span class="wire-pin">${esc(w.pin)}</span>
      `;
      const sw = row.querySelector(".wire-swatch");
      if (sw) sw.style.backgroundColor = w.color || "#38bdf8";

      row.addEventListener("click", () => {
        state.stepIndex = -1;
        state.showWires = true;
        if (state.highlightedNets.has(w.net)) {
          state.highlightedNets.delete(w.net);
        } else {
          state.highlightedNets.clear();
          state.highlightedNets.add(w.net);
          state.focusedLayer =
            w.layerKey && state.layerMetaMap.has(w.layerKey)
              ? w.layerKey
              : w.layer === "Layer 1" && state.layerMetaMap.has("routing_layer_1_power")
                ? "routing_layer_1_power"
                : state.layerMetaMap.has("routing_layer_2_signals")
                  ? "routing_layer_2_signals"
                  : null;
          state.soloMode = false;
        }
        renderWalkthroughCard();
        applyViewportState();
      });
      wiringEl.appendChild(row);
    }
  } else {
    wiringSec.hidden = true;
  }

  renderWalkthroughCard();
  renderSchematicAll();
  if (p1sState.lastProjectId !== state.currentId) {
    renderP1sColorUI({ resetMode: true });
  } else {
    renderP1sColorUI({ resetMode: false });
  }
}

// --- Interactive Logical Schematic & Physical Multi-Layer Board Blueprints ---
function getSchematicContext() {
  const guide = getGuide();
  const schematic = (guide && guide.schematic) || null;
  const circuit = state.draftCircuit || (state.project && state.project.circuit) || null;
  if (!schematic && !circuit) return null;
  return { schematic, circuit };
}

function renderLogicalSchematicSvg(schematic, circuit, { compact = false } = {}) {
  const traces = (schematic && schematic.traces) || (circuit && circuit.nets) || [];
  const comps = (circuit && circuit.components) || (schematic && schematic.components) || [];
  const compById = new Map(comps.map((c) => [String(c.id).toUpperCase(), c]));
  const traceByNet = new Map(traces.map((t) => [String(t.net).toUpperCase(), t]));
  const sel = state.selectedCircuitItem;

  const isSelNet = (n) => sel && sel.kind === "net" && sel.id === n;
  const isSelComp = (c) => sel && sel.kind === "comp" && sel.id === c;

  const wireSvg = (netId, d, labelX, labelY, labelTxt = "") => {
    const t = traceByNet.get(netId);
    if (!t || t.enabled === false) return "";
    const col = esc(t.color || "#38bdf8");
    const active = isSelNet(netId);
    const sw = active ? 5 : 3;
    const hitCls = compact ? "" : "schem-tap";
    const glow = active ? `<path d="${d}" fill="none" stroke="#ffffff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round" opacity="0.35" />` : "";
    const lbl = labelTxt && !compact
      ? `<g><rect x="${labelX - 38}" y="${labelY - 11}" width="76" height="19" rx="5" fill="#0b1326" stroke="${col}" stroke-width="1.2" /><text x="${labelX}" y="${labelY + 2}" text-anchor="middle" fill="#f1f5ff" font-size="10.5" font-weight="700" font-family="ui-monospace, monospace">${esc(labelTxt)}</text></g>`
      : "";
    return `<g class="${hitCls}" data-net="${esc(netId)}">${glow}<path d="${d}" fill="none" stroke="${col}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" /><path d="${d}" fill="none" stroke="transparent" stroke-width="18" stroke-linecap="round" stroke-linejoin="round" />${lbl}</g>`;
  };

  const compBox = (id, x, y, w, h, title, sub, accent = "#38bdf8") => {
    const c = compById.get(id);
    if (c && c.enabled === false) {
      return `<g class="${compact ? "" : "schem-tap"}" data-comp="${esc(id)}" opacity="0.38"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#0d1528" stroke="#475569" stroke-dasharray="5 4" stroke-width="1.5" /><text x="${x + w / 2}" y="${y + h / 2 + 4}" text-anchor="middle" fill="#94a3b8" font-size="12" font-weight="700">${esc(title)} (OFF)</text></g>`;
    }
    const active = isSelComp(id);
    const stroke = active ? "#f97316" : accent;
    const sw = active ? 3 : 1.8;
    const lbl = (c && c.label) || title;
    const val = (c && c.value) || sub;
    return `<g class="${compact ? "" : "schem-tap"}" data-comp="${esc(id)}">
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#101c36" stroke="${stroke}" stroke-width="${sw}" />
      <text x="${x + w / 2}" y="${y + h / 2 - 4}" text-anchor="middle" fill="#f8fafc" font-size="13" font-weight="800">${esc(lbl)}</text>
      <text x="${x + w / 2}" y="${y + h / 2 + 14}" text-anchor="middle" fill="#93c5fd" font-size="11" font-family="ui-monospace, monospace">${esc(val)}</text>
    </g>`;
  };

  // Dynamic ESP32 pin map rows on left & right of center MCU block
  const leftNets = ["GND", "LED", "ENC_SW", "ENC_DT", "ENC_CLK"];
  const rightNets = ["VIN", "VBAT_ADC", "3V3", "BTN1", "BTN2", "BTN3", "BTN4", "BTN5", "BTN6"];

  const mcuX = 415;
  const mcuY = 60;
  const mcuW = 270;
  const mcuH = 560;

  let mcuPinsSvg = "";
  const leftSlots = new Map();
  leftNets.forEach((n, idx) => {
    const t = traceByNet.get(n);
    const py = 125 + idx * 82;
    leftSlots.set(n, py);
    const pinLbl = (t && (t.pin || t.espPin)) || n;
    const col = (t && t.color) || "#64748b";
    mcuPinsSvg += `<circle cx="${mcuX}" cy="${py}" r="6" fill="${esc(col)}" stroke="#0f172a" stroke-width="2" />`;
    mcuPinsSvg += `<text x="${mcuX + 14}" y="${py + 4}" fill="#e2e8f0" font-size="12" font-weight="700" font-family="ui-monospace, monospace">${esc(pinLbl)}</text>`;
  });

  const rightSlots = new Map();
  rightNets.forEach((n, idx) => {
    const t = traceByNet.get(n);
    const py = 105 + idx * 54;
    rightSlots.set(n, py);
    const pinLbl = (t && (t.pin || t.espPin)) || n;
    const col = (t && t.color) || "#38bdf8";
    mcuPinsSvg += `<circle cx="${mcuX + mcuW}" cy="${py}" r="6" fill="${esc(col)}" stroke="#0f172a" stroke-width="2" />`;
    mcuPinsSvg += `<text x="${mcuX + mcuW - 14}" y="${py + 4}" text-anchor="end" fill="#e2e8f0" font-size="12" font-weight="700" font-family="ui-monospace, monospace">${esc(pinLbl)}</text>`;
  });

  // Left-side Power, Divider & LED schematic wires
  const gndY = leftSlots.get("GND");
  const ledY = leftSlots.get("LED");
  const vinY = rightSlots.get("VIN");
  const adcY = rightSlots.get("VBAT_ADC");
  const v33Y = rightSlots.get("3V3");

  const leftWires = [
    wireSvg("VIN", `M 140 92 L 185 92 M 295 92 L 365 92 L 365 44 L 722 44 L 722 ${vinY} L ${mcuX + mcuW} ${vinY}`, 640, 44, "VIN 6V"),
    wireSvg("VBAT_ADC", `M 315 287 L 350 287 L 350 22 L 738 22 L 738 ${adcY} L ${mcuX + mcuW} ${adcY}`, 370, 22, "VBAT/2"),
    wireSvg("GND", `M 88 130 L 88 374 L 378 374 L 378 ${gndY} L ${mcuX} ${gndY}`, 235, 374, "GND BUS"),
    wireSvg("LED", `M ${mcuX} ${ledY} L 295 ${ledY} M 185 ${ledY} L 145 ${ledY}`, 345, ledY - 12, "LED"),
  ].join("");

  // Right-side KY-040 & 6 Buttons schematic wires
  const kyY = 120;
  const encWires = [
    wireSvg("3V3", `M ${mcuX + mcuW} ${v33Y} L 752 ${v33Y} L 752 136 L 795 136`, 742, v33Y - 10, "3.3V"),
    wireSvg("ENC_CLK", `M ${mcuX} ${leftSlots.get("ENC_CLK")} L 392 ${leftSlots.get("ENC_CLK")} L 392 646 L 770 646 L 770 176 L 795 176`, 665, 646, "ENC_CLK"),
    wireSvg("ENC_DT", `M ${mcuX} ${leftSlots.get("ENC_DT")} L 376 ${leftSlots.get("ENC_DT")} L 376 628 L 756 628 L 756 156 L 795 156`, 560, 628, "ENC_DT"),
    wireSvg("ENC_SW", `M ${mcuX} ${leftSlots.get("ENC_SW")} L 360 ${leftSlots.get("ENC_SW")} L 360 610 L 742 610 L 742 196 L 795 196`, 455, 610, "ENC_SW"),
  ].join("");

  let btnBlockSvg = "";
  let btnWires = "";
  const btnIds = ["BTN1", "BTN2", "BTN3", "BTN4", "BTN5", "BTN6"];
  btnIds.forEach((bId, idx) => {
    const by = 258 + idx * 60;
    const c = compById.get(bId);
    const lbl = (c && c.label) || bId;
    const enabled = !c || c.enabled !== false;
    const py = rightSlots.get(bId);
    const laneX = 720 + idx * 11;
    btnWires += wireSvg(bId, `M ${mcuX + mcuW} ${py} L ${laneX} ${py} L ${laneX} ${by + 20} L 815 ${by + 20}`, 766, by + 11, bId);

    btnBlockSvg += `<g class="${compact ? "" : "schem-tap"}" data-comp="${esc(bId)}" opacity="${enabled ? "1" : "0.35"}">
      <rect x="815" y="${by}" width="210" height="44" rx="9" fill="#101c36" stroke="${isSelComp(bId) ? "#f97316" : "#14b8a6"}" stroke-width="${isSelComp(bId) ? 3 : 1.6}" />
      <circle cx="835" cy="${by + 22}" r="4" fill="#38bdf8" />
      <line x1="835" y1="${by + 22}" x2="854" y2="${by + 12}" stroke="#e2e8f0" stroke-width="2.2" stroke-linecap="round" />
      <circle cx="858" cy="${by + 22}" r="4" fill="#64748b" />
      <text x="875" y="${by + 19}" fill="#f8fafc" font-size="12.5" font-weight="800">${esc(bId)} · ${esc(lbl)}</text>
      <text x="875" y="${by + 35}" fill="#93c5fd" font-size="10.5" font-family="ui-monospace, monospace">6x6 Tactile → GND</text>
    </g>`;
  });

  // Shared right-hand GND rail for buttons + KY-040
  const gndRailRight = `<path d="M 1025 118 L 1055 118 L 1055 580 L 1025 580 M 1025 280 L 1055 280 M 1025 340 L 1055 340 M 1025 400 L 1055 400 M 1025 460 L 1055 460 M 1025 520 L 1055 520" fill="none" stroke="#64748b" stroke-width="2.5" />
    <text x="1055" y="106" text-anchor="middle" fill="#94a3b8" font-size="11" font-weight="700">GND</text>`;

  const r1 = compById.get("R1") || { value: "100kΩ", label: "R1" };
  const r2 = compById.get("R2") || { value: "100kΩ", label: "R2" };
  const r3 = compById.get("R3") || { value: "330Ω", label: "R3" };

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 660" role="img" aria-label="Logical Circuit Schematic">
    <rect x="0" y="0" width="1100" height="660" rx="14" fill="#070d1b" />
    <text x="24" y="30" fill="#93c5fd" font-size="13" font-weight="800" letter-spacing="1">POWER &amp; TELEMETRY (LAYER 1)</text>
    <text x="550" y="54" text-anchor="middle" fill="#cbd5e1" font-size="12" font-weight="800" letter-spacing="1">CONTROLLER</text>
    <text x="915" y="30" text-anchor="middle" fill="#5eead4" font-size="13" font-weight="800" letter-spacing="1">USER INPUTS (LAYER 2)</text>

    ${leftWires}
    ${encWires}
    ${btnWires}
    ${gndRailRight}

    ${compBox("BATT", 30, 56, 115, 74, "4x AA Pack", "6.0V / 4.8V", "#ef4444")}
    ${compBox("SW_PWR", 185, 56, 115, 74, "Power Cutoff", "7x7 Latching", "#ef4444")}
    ${compBox("R1", 215, 232, 100, 44, "R1 Divider", r1.value, "#eab308")}
    ${compBox("R2", 215, 298, 100, 44, "R2 Divider", r2.value, "#eab308")}
    <line x1="265" y1="130" x2="265" y2="232" stroke="#ef4444" stroke-width="3" />
    <line x1="265" y1="276" x2="265" y2="298" stroke="#eab308" stroke-width="3" />
    <line x1="265" y1="342" x2="265" y2="374" stroke="#64748b" stroke-width="3" />
    <circle cx="265" cy="287" r="5" fill="#eab308" />

    ${compBox("R3", 185, ledY - 24, 110, 48, "R3 Limit", r3.value, "#22c55e")}
    ${compBox("LED1", 30, ledY - 24, 115, 48, "Status LED", "5mm Green", "#22c55e")}
    <line x1="88" y1="${ledY + 24}" x2="88" y2="374" stroke="#64748b" stroke-width="2.5" />

    <!-- Center ESP32 IC Block -->
    <g class="${compact ? "" : "schem-tap"}" data-comp="ESP32">
      <rect x="${mcuX}" y="${mcuY}" width="${mcuW}" height="${mcuH}" rx="14" fill="#0f1b33" stroke="${isSelComp("ESP32") ? "#f97316" : "#3b82f6"}" stroke-width="${isSelComp("ESP32") ? 3 : 2.2}" />
      <rect x="${mcuX + 68}" y="${mcuY + 14}" width="134" height="58" rx="6" fill="#1e293b" stroke="#64748b" stroke-width="1.5" />
      <text x="${mcuX + mcuW / 2}" y="${mcuY + 48}" text-anchor="middle" fill="#cbd5e1" font-size="12" font-weight="800">ESP-WROOM-32</text>
      <text x="${mcuX + mcuW / 2}" y="${mcuY + 300}" text-anchor="middle" fill="#93c5fd" font-size="15" font-weight="800">ESP32 DevKit</text>
      <text x="${mcuX + mcuW / 2}" y="${mcuY + 322}" text-anchor="middle" fill="#64748b" font-size="11.5">38-Pin · 25.4mm Pitch</text>
      <rect x="${mcuX + 95}" y="${mcuY + mcuH - 34}" width="80" height="24" rx="5" fill="#334155" stroke="#94a3b8" stroke-width="1.2" />
      <text x="${mcuX + mcuW / 2}" y="${mcuY + mcuH - 18}" text-anchor="middle" fill="#f8fafc" font-size="10.5" font-weight="700">USB TOP</text>
      ${mcuPinsSvg}
    </g>

    ${compBox("KY040", 795, kyY - 28, 230, 128, "Dimmer Dial", "KY-040 Encoder", "#f59e0b")}
    ${btnBlockSvg}
  </svg>`;
}

function renderPhysicalBoardSvg(schematic, circuit, mode) {
  const board = (schematic && schematic.board) || { widthMm: 76, lengthMm: 138, esp32Pins: [], m3Posts: [] };
  const traces = (schematic && schematic.traces) || [];
  const comps = (circuit && circuit.components) || [];
  const sel = state.selectedCircuitItem;

  // Map CAD (X: -38..+38, Y: -69..+69) -> SVG left panel centered at (240, 330), scale 4.2 px/mm
  const scale = 4.2;
  const ox = 240;
  const oy = 330;
  const sx = (x) => (ox + x * scale).toFixed(1);
  const sy = (y) => (oy - y * scale).toFixed(1);

  const showL1 = mode === "layer1" || mode === "both";
  const showL2 = mode === "layer2" || mode === "both";

  const boardW = (board.widthMm || 76) * scale;
  const boardH = (board.lengthMm || 138) * scale;
  const boardX = ox - boardW / 2;
  const boardY = oy - boardH / 2;

  // ESP32 outline + 38 pin header dots
  const espX = ox - 14 * scale;
  const espY = oy - (30.5 + 27.5) * scale;
  const espW = 28 * scale;
  const espH = 55 * scale;

  let pinsSvg = "";
  for (const p of board.esp32Pins || []) {
    pinsSvg += `<circle cx="${sx(p.x)}" cy="${sy(p.y)}" r="2.8" fill="#fbbf24" opacity="0.85" />`;
  }

  let m3Svg = "";
  for (const [mx, my] of board.m3Posts || []) {
    m3Svg += `<circle cx="${sx(mx)}" cy="${sy(my)}" r="${1.7 * scale}" fill="#050811" stroke="#94a3b8" stroke-width="1.5" />`;
  }

  // Component footprints on active layer(s)
  let compsSvg = "";
  for (const c of comps) {
    if (c.enabled === false) continue;
    const isActive = sel && sel.kind === "comp" && sel.id === c.id;
    const stroke = isActive ? "#f97316" : "#64748b";
    if (c.kind === "button" && showL2) {
      const sz = 6.4 * scale;
      compsSvg += `<g class="schem-tap" data-comp="${esc(c.id)}">
        <rect x="${(ox + c.x * scale - sz / 2).toFixed(1)}" y="${(oy - c.y * scale - sz / 2).toFixed(1)}" width="${sz.toFixed(1)}" height="${sz.toFixed(1)}" rx="4" fill="#172544" stroke="${isActive ? "#f97316" : "#14b8a6"}" stroke-width="${isActive ? 2.5 : 1.5}" />
        <text x="${sx(c.x)}" y="${(oy - c.y * scale + 24).toFixed(1)}" text-anchor="middle" fill="#cbd5e1" font-size="10" font-weight="700">${esc(c.id)}: ${esc(c.label)}</text>
      </g>`;
    } else if (c.kind === "encoder" && showL2) {
      const kw = 31.4 * scale;
      const kh = 19.4 * scale;
      compsSvg += `<g class="schem-tap" data-comp="${esc(c.id)}">
        <rect x="${(ox + c.x * scale - kw / 2).toFixed(1)}" y="${(oy - c.y * scale - kh / 2).toFixed(1)}" width="${kw.toFixed(1)}" height="${kh.toFixed(1)}" rx="5" fill="#132242" stroke="${isActive ? "#f97316" : "#f59e0b"}" stroke-width="1.8" />
        <text x="${sx(c.x)}" y="${sy(c.y)}" text-anchor="middle" fill="#fde68a" font-size="11" font-weight="800">KY-040 Dial</text>
      </g>`;
    } else if (c.kind === "resistor" && showL1) {
      compsSvg += `<g class="schem-tap" data-comp="${esc(c.id)}">
        <rect x="${(ox + c.x * scale - 12).toFixed(1)}" y="${(oy - c.y * scale - 10).toFixed(1)}" width="24" height="20" rx="4" fill="#422006" stroke="${isActive ? "#f97316" : "#eab308"}" stroke-width="1.5" />
        <text x="${sx(c.x)}" y="${(oy - c.y * scale + 3).toFixed(1)}" text-anchor="middle" fill="#fef08a" font-size="8.5" font-weight="800">${esc(c.id)}</text>
      </g>`;
    } else if (c.kind === "led" && showL2) {
      compsSvg += `<g class="schem-tap" data-comp="${esc(c.id)}"><circle cx="${sx(c.x)}" cy="${sy(c.y)}" r="10" fill="#14532d" stroke="${stroke}" stroke-width="1.6" /><text x="${sx(c.x)}" y="${(oy - c.y * scale - 14).toFixed(1)}" text-anchor="middle" fill="#86efac" font-size="9.5" font-weight="700">LED</text></g>`;
    }
  }

  // Routed wire paths + cut-length checklist rows
  let wiresSvg = "";
  let legendRows = "";
  const visibleTraces = traces.filter((t) => (showL1 && t.layer === "Layer 1") || (showL2 && t.layer === "Layer 2"));

  visibleTraces.forEach((t, idx) => {
    const isL1 = t.layer === "Layer 1";
    const active = sel && sel.kind === "net" && sel.id === t.net;
    const dash = mode === "both" && isL1 ? 'stroke-dasharray="7 5"' : "";
    const sw = active ? 5.5 : 3.2;
    let pathsHtml = "";
    for (const poly of t.paths || []) {
      if (!poly || poly.length < 2) continue;
      const ptsAttr = poly.map(([px, py]) => `${sx(px)},${sy(py)}`).join(" ");
      pathsHtml += `<polyline points="${ptsAttr}" fill="none" stroke="${esc(t.color)}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" ${dash} />`;
      pathsHtml += `<polyline points="${ptsAttr}" fill="none" stroke="transparent" stroke-width="14" stroke-linecap="round" stroke-linejoin="round" />`;
      // Via ring at ESP32 drop-in end for Layer 2
      if (!isL1) {
        const last = poly[poly.length - 1];
        pathsHtml += `<circle cx="${sx(last[0])}" cy="${sy(last[1])}" r="5.2" fill="none" stroke="${esc(t.color)}" stroke-width="1.6" />`;
      }
    }
    wiresSvg += `<g class="schem-tap" data-net="${esc(t.net)}">${pathsHtml}</g>`;

    const ry = 88 + idx * 38;
    if (ry < 635) {
      legendRows += `<g class="schem-tap" data-net="${esc(t.net)}">
        <rect x="480" y="${ry}" width="470" height="32" rx="7" fill="${active ? "#1e293b" : "#0e172c"}" stroke="${active ? "#f97316" : "#1e293b"}" stroke-width="1.5" />
        <circle cx="498" cy="${ry + 16}" r="5.5" fill="${esc(t.color)}" />
        <text x="514" y="${ry + 20}" fill="#f8fafc" font-size="11.5" font-weight="800" font-family="ui-monospace, monospace">${esc(t.net)}</text>
        <text x="592" y="${ry + 20}" fill="#93c5fd" font-size="11" font-family="ui-monospace, monospace">${esc(t.pin || "")}</text>
        <text x="662" y="${ry + 20}" fill="#cbd5e1" font-size="10.5">${esc((t.from || "").slice(0, 26))}</text>
        <text x="886" y="${ry + 20}" fill="#5eead4" font-size="11" font-weight="700" font-family="ui-monospace, monospace">${esc(t.layer === "Layer 1" ? "L1" : "L2")} · ~${esc(String(t.cutLengthMm || 35))}mm</text>
      </g>`;
    }
  });

  const modeLabel = mode === "layer1" ? "LAYER 1 — POWER, GND & RESISTORS" : mode === "layer2" ? "LAYER 2 — SWITCHES, DIAL & SIGNALS" : "COMBINED — L1 (DASHED) + L2 (SOLID)";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 980 660" role="img" aria-label="Physical Multi-Layer Jumper Board Blueprint">
    <rect x="0" y="0" width="980" height="660" rx="14" fill="#070d1b" />
    <text x="240" y="26" text-anchor="middle" fill="#93c5fd" font-size="12.5" font-weight="800" letter-spacing="0.8">${esc(modeLabel)}</text>
    <rect x="${boardX.toFixed(1)}" y="${boardY.toFixed(1)}" width="${boardW.toFixed(1)}" height="${boardH.toFixed(1)}" rx="${(8 * scale).toFixed(1)}" fill="#0c1528" stroke="#334155" stroke-width="2" />
    <rect x="${espX.toFixed(1)}" y="${espY.toFixed(1)}" width="${espW.toFixed(1)}" height="${espH.toFixed(1)}" rx="5" fill="none" stroke="#3b82f6" stroke-dasharray="4 4" stroke-width="1.3" />
    <text x="${ox}" y="${(espY + 14).toFixed(1)}" text-anchor="middle" fill="#64748b" font-size="9.5" font-weight="700">ESP32-WROOM-32 (38-PIN)</text>
    ${m3Svg}
    ${pinsSvg}
    ${compsSvg}
    ${wiresSvg}
    <text x="480" y="42" fill="#f8fafc" font-size="15" font-weight="800">Wire Cut List &amp; Jumper Routes (Tap to Edit)</text>
    <text x="480" y="62" fill="#94a3b8" font-size="11.5">22 AWG solid-core lengths include +14 mm vertical pin-drop tails</text>
    ${legendRows}
  </svg>`;
}

function buildCurrentSchematicSvg({ compact = false } = {}) {
  const ctx = getSchematicContext();
  if (!ctx) return "";
  if (compact || state.schematicMode === "logical") {
    return renderLogicalSchematicSvg(ctx.schematic, ctx.circuit, { compact });
  }
  return renderPhysicalBoardSvg(ctx.schematic, ctx.circuit, state.schematicMode);
}

function populateCircuitEditTray() {
  const tray = document.getElementById("circuit-edit-tray");
  const sel = state.selectedCircuitItem;
  const ctx = getSchematicContext();
  if (!sel || !ctx || !ctx.circuit) {
    tray.hidden = true;
    return;
  }

  tray.hidden = false;
  const circuit = ctx.circuit;
  const netFields = document.getElementById("ce-net-fields");
  const compFields = document.getElementById("ce-comp-fields");
  const dot = document.getElementById("ce-dot");
  const titleEl = document.getElementById("ce-title");
  const badgeEl = document.getElementById("ce-badge");
  const warnEl = document.getElementById("ce-pin-warn");
  document.getElementById("ce-status").textContent = "";

  if (sel.kind === "net") {
    const netObj = (circuit.nets || []).find((n) => String(n.net).toUpperCase() === sel.id);
    if (!netObj) {
      tray.hidden = true;
      return;
    }
    netFields.hidden = false;
    compFields.hidden = true;
    dot.style.backgroundColor = netObj.color || "#38bdf8";
    titleEl.textContent = `${netObj.net} (${netObj.from || "Signal"})`;
    badgeEl.textContent = netObj.layer || "Layer 2";

    const pinSel = document.getElementById("ce-pin-select");
    const safePins = (ctx.schematic && ctx.schematic.availablePins) || [
      "GPIO32", "GPIO33", "GPIO25", "GPIO26", "GPIO27", "GPIO14", "GPIO13", "GPIO12",
      "GPIO23", "GPIO22", "GPIO21", "GPIO19", "GPIO18", "GPIO5", "GPIO17", "GPIO16",
      "GPIO4", "GPIO15", "GPIO34", "GPIO35", "GPIO36", "GPIO39", "GND", "VIN", "3V3",
    ];
    const allOpts = [...new Set([netObj.espPin, ...safePins, "GND", "VIN", "3V3"].filter(Boolean))];
    pinSel.innerHTML = "";
    for (const pName of allOpts) {
      const o = document.createElement("option");
      o.value = pName;
      o.textContent = pName;
      if (String(netObj.espPin) === String(pName)) o.selected = true;
      pinSel.appendChild(o);
    }

    const checkConflict = () => {
      const chosen = pinSel.value;
      const clash = (circuit.nets || []).find(
        (other) => other !== netObj && other.enabled !== false && String(other.espPin) === chosen && !["GND", "VIN", "3V3"].includes(chosen)
      );
      if (clash) {
        warnEl.hidden = false;
        warnEl.textContent = `Heads up: ${chosen} is also assigned to ${clash.net}.`;
      } else {
        warnEl.hidden = true;
      }
    };
    pinSel.onchange = checkConflict;
    checkConflict();

    document.getElementById("ce-layer-select").value = netObj.layer === "Layer 1" ? "Layer 1" : "Layer 2";
    document.getElementById("ce-net-note").value = netObj.note || "";
    document.getElementById("ce-net-enabled").checked = netObj.enabled !== false;
  } else {
    const compObj = (circuit.components || []).find((c) => String(c.id).toUpperCase() === sel.id);
    if (!compObj) {
      tray.hidden = true;
      return;
    }
    netFields.hidden = true;
    compFields.hidden = false;
    dot.style.backgroundColor = "#f97316";
    titleEl.textContent = `${compObj.id} · ${compObj.kind || "part"}`;
    badgeEl.textContent = compObj.layer || "board";
    document.getElementById("ce-comp-label").value = compObj.label || "";
    document.getElementById("ce-comp-value").value = compObj.value || "";
    document.getElementById("ce-comp-note").value = compObj.note || "";
    document.getElementById("ce-comp-enabled").checked = compObj.enabled !== false;
  }
}

function bindSchematicTapHandlers(svgRoot) {
  svgRoot.querySelectorAll("[data-net]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const netId = el.dataset.net;
      state.selectedCircuitItem = { kind: "net", id: netId };
      state.highlightedNets = new Set([netId]);
      state.showWires = true;
      applyViewportState();
      renderSchematicModal();
    });
  });
  svgRoot.querySelectorAll("[data-comp]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.selectedCircuitItem = { kind: "comp", id: el.dataset.comp };
      renderSchematicModal();
    });
  });
}

function renderSchematicModal() {
  const modal = document.getElementById("schematic-modal");
  const svgHost = document.getElementById("schematic-svg-host");
  const svgHtml = buildCurrentSchematicSvg({ compact: false });
  svgHost.innerHTML = svgHtml || '<div class="muted-copy">No schematic available for this project.</div>';
  bindSchematicTapHandlers(svgHost);

  modal.querySelectorAll("[data-schem-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.schemMode === state.schematicMode);
  });
  populateCircuitEditTray();
}

function renderSchematicAll() {
  const ctx = getSchematicContext();
  const hasSchem = Boolean(ctx);
  document.getElementById("open-schematic-btn").hidden = !hasSchem;
  const miniCard = document.getElementById("mini-schematic-card");
  const miniHost = document.getElementById("mini-schematic-host");
  if (hasSchem) {
    miniCard.hidden = false;
    miniHost.innerHTML = buildCurrentSchematicSvg({ compact: true });
  } else {
    miniCard.hidden = true;
    miniHost.innerHTML = "";
  }
  if (document.getElementById("schematic-modal").classList.contains("open")) {
    renderSchematicModal();
  }
}

function updateAgyPromptChips(project) {
  const wrap = document.getElementById("agy-chips");
  if (!wrap) return;
  const chips = project && project.hasCircuit
    ? [
        { label: "Move BTN1 → GPIO4", prompt: "Reassign BTN1 from GPIO32 to GPIO4 in circuit.json and rebuild." },
        { label: "R3 LED → 220Ω", prompt: "Update R3 status LED resistor value to 220Ω in circuit.json and rebuild." },
        { label: "Disable KY-040 Dial", prompt: "Disable the KY040 rotary encoder in circuit.json so the board builds without the dial." },
        { label: "Swap BTN5 & BTN6", prompt: "Swap the ESP32 GPIO pins between BTN5 and BTN6 in circuit.json and rebuild." },
      ]
    : [
        { label: "+ Stylus Loop", prompt: "Add a magnetic stylus holder loop along the left rail of the mount." },
        { label: "Tighter Wire Clips", prompt: "Increase the jumper wire channel retention pinch nubs by 0.08mm for tighter 22 AWG snap fit." },
        { label: "+ Side Grip Ridges", prompt: "Add side finger-grip ridges along the left and right outer walls." },
        { label: "Wider USB Cutout", prompt: "Widen the USB cutout at the top edge by 2mm for thicker USB-C plugs." },
      ];
  wrap.innerHTML = "";
  for (const c of chips) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip";
    btn.textContent = c.label;
    btn.addEventListener("click", () => {
      document.getElementById("agy-prompt").value = c.prompt;
    });
    wrap.appendChild(btn);
  }
}

function renderProjectUI(project) {
  state.project = project;
  state.draftParams = { ...(project.params || {}) };
  state.draftCircuit = project.circuit ? JSON.parse(JSON.stringify(project.circuit)) : null;
  state.focusedLayer = null;
  state.soloMode = false;
  state.highlightedNets.clear();
  state.stepIndex = -1;
  updateAgyPromptChips(project);

  document.getElementById("part-desc").textContent = project.description || "";
  document.getElementById("code-editor").value = project.code || "";
  document.getElementById("hud-title").textContent = project.title || project.id;

  const dlStl = document.getElementById("dl-stl");
  const dlStep = document.getElementById("dl-step");
  const dlGlb = document.getElementById("dl-glb");
  dlStl.href = api(`/api/projects/${encodeURIComponent(project.id)}/files/model.stl?download=1`);
  dlStep.href = api(`/api/projects/${encodeURIComponent(project.id)}/files/model.step?download=1`);
  dlGlb.href = api(`/api/projects/${encodeURIComponent(project.id)}/files/model.glb?download=1`);

  const extraWrap = document.getElementById("export-extra");
  extraWrap.innerHTML = "";
  const extraParts = (project.metrics && project.metrics.files && project.metrics.files.extraParts) || [];
  for (const ep of extraParts) {
    const a = document.createElement("a");
    a.className = "btn btn-touch-sm";
    a.textContent = `↓ ${ep.name}.stl`;
    a.href = api(`/api/projects/${encodeURIComponent(project.id)}/files/${encodeURIComponent(ep.stl)}?download=1`);
    a.setAttribute("download", "");
    extraWrap.appendChild(a);
  }

  const m = project.metrics;
  if (m && m.ok) {
    const dimTxt = `${m.bbox.x} × ${m.bbox.y} × ${m.bbox.z} mm`;
    document.getElementById("hud-bbox").textContent = dimTxt;
    document.getElementById("hud-bbox-mini").textContent = dimTxt;
    document.getElementById("hud-vol").textContent = `${m.volumeCm3} cm³`;
    document.getElementById("hud-weight").textContent = `~${m.estWeightG} g`;
    document.getElementById("hud-weight-mini").textContent = `~${m.estWeightG}g PLA`;
    document.getElementById("hud-mesh").textContent = `${m.watertight ? "Watertight ✓" : "Open ⚠"} (${m.triangles.toLocaleString()} tris)`;
    const fitLabel = m.bedFit?.bed256 ? "Fits 256mm bed ✓" : m.bedFit?.bed350 ? "Needs 350mm bed (or Print Bed mode)" : "Multi-part bed";
    document.getElementById("hud-notes").textContent = [fitLabel, ...(m.notes || [])].join(" · ");
    document.getElementById("preview-img").src = api(`/api/projects/${encodeURIComponent(project.id)}/files/preview.png?t=${Date.now()}`);
  } else {
    document.getElementById("hud-bbox").textContent = "Not built yet";
    document.getElementById("hud-bbox-mini").textContent = "Unbuilt";
    document.getElementById("hud-weight-mini").textContent = "—";
    document.getElementById("hud-notes").textContent = "Tap Rebuild 3D to compile geometry.";
  }

  renderGuideTab(project);

  // Touch-first Parameter Controls
  const paramsList = document.getElementById("params-list");
  paramsList.innerHTML = "";
  const schema = Array.isArray(project.parameterSchema) && project.parameterSchema.length
    ? project.parameterSchema
    : Object.keys(state.draftParams).map((k) => ({ key: k, label: k, type: typeof state.draftParams[k] === "boolean" ? "boolean" : "number" }));

  for (const field of schema) {
    const row = document.createElement("div");
    row.className = "param-row";
    const val = state.draftParams[field.key];
    const hd = document.createElement("div");
    hd.className = "param-hd";
    const lbl = document.createElement("span");
    lbl.textContent = field.label || field.key;
    const valEl = document.createElement("span");
    valEl.className = "param-val";
    valEl.textContent = field.unit ? `${val} ${field.unit}` : String(val);
    hd.append(lbl, valEl);
    row.appendChild(hd);

    if (field.type === "boolean") {
      const wrap = document.createElement("label");
      wrap.className = "toggle-row";
      const sub = document.createElement("span");
      sub.className = "muted-copy";
      sub.textContent = Boolean(val) ? "Enabled" : "Disabled";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.className = "toggle-input";
      chk.checked = Boolean(val);
      chk.setAttribute("aria-label", field.label || field.key);
      chk.addEventListener("change", () => {
        state.draftParams[field.key] = chk.checked;
        valEl.textContent = String(chk.checked);
        sub.textContent = chk.checked ? "Enabled" : "Disabled";
      });
      wrap.append(sub, chk);
      row.appendChild(wrap);
    } else if (field.type === "select" && Array.isArray(field.options)) {
      if (field.options.length <= 4 && field.options.every((o) => String(o).length <= 24)) {
        const seg = document.createElement("div");
        seg.className = "seg-group";
        for (const opt of field.options) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `seg-btn${String(val) === String(opt) ? " active" : ""}`;
          btn.textContent = opt;
          btn.addEventListener("click", () => {
            state.draftParams[field.key] = opt;
            valEl.textContent = opt;
            seg.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
          });
          seg.appendChild(btn);
        }
        row.appendChild(seg);
      } else {
        const sel = document.createElement("select");
        sel.setAttribute("aria-label", field.label || field.key);
        for (const opt of field.options) {
          const o = document.createElement("option");
          o.value = opt;
          o.textContent = opt;
          if (String(val) === String(opt)) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener("change", () => {
          state.draftParams[field.key] = sel.value;
          valEl.textContent = sel.value;
        });
        row.appendChild(sel);
      }
    } else {
      const min = field.min ?? 1;
      const max = field.max ?? 300;
      const step = field.step ?? 0.5;
      const stepper = document.createElement("div");
      stepper.className = "stepper-row";

      const minusBtn = document.createElement("button");
      minusBtn.type = "button";
      minusBtn.className = "stepper-btn";
      minusBtn.textContent = "−";
      minusBtn.setAttribute("aria-label", `Decrease ${field.label || field.key}`);

      const rng = document.createElement("input");
      rng.type = "range";
      rng.min = min;
      rng.max = max;
      rng.step = step;
      rng.value = Number(val ?? 0);
      rng.setAttribute("aria-label", field.label || field.key);

      const plusBtn = document.createElement("button");
      plusBtn.type = "button";
      plusBtn.className = "stepper-btn";
      plusBtn.textContent = "+";
      plusBtn.setAttribute("aria-label", `Increase ${field.label || field.key}`);

      const setNum = (n) => {
        const clamped = Math.max(Number(min), Math.min(Number(max), Math.round(n * 1000) / 1000));
        rng.value = String(clamped);
        state.draftParams[field.key] = clamped;
        valEl.textContent = field.unit ? `${clamped} ${field.unit}` : String(clamped);
      };

      rng.addEventListener("input", () => setNum(parseFloat(rng.value)));
      minusBtn.addEventListener("click", () => setNum(parseFloat(rng.value) - Number(step)));
      plusBtn.addEventListener("click", () => setNum(parseFloat(rng.value) + Number(step)));

      stepper.append(minusBtn, rng, plusBtn);
      row.appendChild(stepper);
    }
    paramsList.appendChild(row);
  }

  // Revisions
  const revWrap = document.getElementById("revisions-list");
  revWrap.innerHTML = "";
  for (const r of project.revisions || []) {
    const item = document.createElement("div");
    item.className = "rev-item";
    const txt = document.createElement("span");
    txt.textContent = `${r.note || "Build"} · ${r.bbox ? `${r.bbox.x}×${r.bbox.y}×${r.bbox.z}` : ""}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-touch-sm";
    btn.textContent = "Restore";
    btn.onclick = () => restoreRevision(r.id);
    item.append(txt, btn);
    revWrap.appendChild(item);
  }
}

const STATUS_PREFIX = { active: "", tooling: "🔧 ", calibration: "📏 ", archived: "📦 " };

async function refreshProjects(selectId = null) {
  const res = await fetch(api("/api/projects"));
  const data = await res.json();
  state.projects = data.projects || [];
  state.folders = data.folders || [];
  const sel = document.getElementById("project-select");
  sel.innerHTML = "";

  const groups = new Map();
  for (const p of state.projects) {
    const grpLabel = p.status === "archived" ? "📦 Archive" : p.group || "Uncategorized";
    if (!groups.has(grpLabel)) groups.set(grpLabel, []);
    groups.get(grpLabel).push(p);
  }

  for (const [grpLabel, items] of groups.entries()) {
    const og = document.createElement("optgroup");
    og.label = grpLabel;
    for (const p of items) {
      const o = document.createElement("option");
      o.value = p.id;
      const prefix = STATUS_PREFIX[p.status] || "";
      o.textContent = `${prefix}${p.title || p.id}`;
      og.appendChild(o);
    }
    sel.appendChild(og);
  }

  if (selectId) {
    state.currentId = selectId;
  } else if (!state.projects.some((p) => p.id === state.currentId) && state.projects[0]) {
    state.currentId = state.projects[0].id;
  }
  sel.value = state.currentId;
  renderLibraryModal();
}

function renderLibraryModal() {
  const groupsWrap = document.getElementById("lib-groups");
  if (!groupsWrap) return;
  const query = (document.getElementById("lib-search")?.value || "").trim().toLowerCase();
  const showArchived = Boolean(document.getElementById("lib-show-archived")?.checked);

  const datalist = document.getElementById("lib-folder-datalist");
  if (datalist) {
    datalist.innerHTML = "";
    const suggested = new Set([
      "nodemcu-test-jig",
      "nodemcu-test-jig/archive",
      "smart-home",
      "home-and-family",
      "cluster-hardware",
      ...state.folders.map((f) => f.folder).filter(Boolean),
    ]);
    for (const f of suggested) {
      const opt = document.createElement("option");
      opt.value = f;
      datalist.appendChild(opt);
    }
  }

  const filtered = state.projects.filter((p) => {
    if (!showArchived && p.status === "archived" && !query) return false;
    if (!query) return true;
    const hay = `${p.id} ${p.title} ${p.folder || ""} ${p.group || ""} ${p.status || ""}`.toLowerCase();
    return hay.includes(query);
  });

  const grouped = new Map();
  for (const p of filtered) {
    const key = p.folder || "";
    if (!grouped.has(key)) grouped.set(key, { folder: key, group: p.group || "Uncategorized", items: [] });
    grouped.get(key).items.push(p);
  }

  groupsWrap.innerHTML = "";
  if (grouped.size === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-copy";
    empty.textContent = "No matching projects. Check 'Show Archived' or adjust your filter.";
    groupsWrap.appendChild(empty);
    return;
  }

  for (const { folder, group, items } of grouped.values()) {
    const card = document.createElement("div");
    card.className = "lib-group";

    const hd = document.createElement("div");
    hd.className = "lib-group-hd";
    const hdLeft = document.createElement("span");
    hdLeft.textContent = `${group} (${items.length})`;
    const hdSlug = document.createElement("span");
    hdSlug.className = "lib-group-slug";
    hdSlug.textContent = folder || "(root)";
    hd.append(hdLeft, hdSlug);
    card.appendChild(hd);

    for (const p of items) {
      const row = document.createElement("div");
      row.className = `lib-row${p.id === state.currentId ? " current" : ""}`;

      const info = document.createElement("div");
      info.className = "lib-row-info";
      const top = document.createElement("div");
      top.className = "lib-row-top";
      const titleEl = document.createElement("span");
      titleEl.className = "lib-row-title";
      titleEl.textContent = p.title || p.id;
      const badge = document.createElement("span");
      const st = ["active", "tooling", "calibration", "archived"].includes(p.status) ? p.status : "active";
      badge.className = `lib-status lib-status-${st}`;
      badge.textContent = st;
      top.append(titleEl, badge);

      const metaLine = document.createElement("span");
      metaLine.className = "lib-row-meta";
      const dims = p.bbox ? `${p.bbox.x}×${p.bbox.y}×${p.bbox.z}mm` : "unbuilt";
      metaLine.textContent = `${p.id} · ${dims} · ${p.revisionsCount || 0} revs`;
      info.append(top, metaLine);

      const actions = document.createElement("div");
      actions.className = "lib-row-actions";

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-touch-sm btn-sky";
      openBtn.textContent = p.id === state.currentId ? "Open ✓" : "Open";
      openBtn.addEventListener("click", async () => {
        document.getElementById("library-modal").classList.remove("open");
        document.getElementById("project-select").value = p.id;
        await loadProject(p.id);
      });

      const orgBtn = document.createElement("button");
      orgBtn.type = "button";
      orgBtn.className = "btn btn-touch-sm";
      orgBtn.textContent = "Move";
      orgBtn.addEventListener("click", () => {
        state.editingLibraryId = p.id;
        document.getElementById("lib-move-name").textContent = p.title || p.id;
        document.getElementById("lib-move-folder").value = p.folder || "";
        document.getElementById("lib-move-status").value = st;
        document.getElementById("lib-move-bar").hidden = false;
      });

      const archBtn = document.createElement("button");
      archBtn.type = "button";
      archBtn.className = "btn btn-touch-sm";
      const isArch = st === "archived";
      archBtn.textContent = isArch ? "Restore" : "Archive";
      archBtn.addEventListener("click", async () => {
        const curFolder = p.folder || "";
        const targetFolder = isArch
          ? curFolder.replace(/\/archive$/, "").replace(/^archive$/, "")
          : curFolder
            ? (curFolder.endsWith("/archive") ? curFolder : `${curFolder}/archive`)
            : "archive";
        const r = await fetch(api(`/api/projects/${encodeURIComponent(p.id)}`), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ folder: targetFolder, status: isArch ? "active" : "archived" }),
        });
        if (!r.ok) {
          const e = await r.json().catch(() => ({}));
          return alert(e.error || "Update failed");
        }
        await refreshProjects(state.currentId);
      });

      actions.append(openBtn, orgBtn, archBtn);
      row.append(info, actions);
      card.appendChild(row);
    }

    groupsWrap.appendChild(card);
  }
}

function syncProjectUrl(id) {
  try {
    const u = new URL(window.location.href);
    u.searchParams.set("project", id);
    window.history.replaceState({}, "", u.toString());
  } catch {}
}

async function loadProject(id, { buildIfMissing = true } = {}) {
  state.currentId = id;
  syncProjectUrl(id);
  const res = await fetch(api(`/api/projects/${encodeURIComponent(id)}`));
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Failed to load project");
  renderProjectUI(data.project);
  if (data.project.hasBuild) {
    await loadModelIntoViewport(data.project);
  } else if (buildIfMissing) {
    await triggerBuild();
  }
}

async function triggerBuild(extra = {}) {
  const overlay = document.getElementById("loading-overlay");
  overlay.classList.add("show");
  try {
    const res = await fetch(api(`/api/projects/${encodeURIComponent(state.currentId)}/build`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: state.draftParams, ...extra }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Build failed");
    renderProjectUI(data.project);
    await loadModelIntoViewport(data.project);
  } catch (err) {
    alert(err.message);
  } finally {
    overlay.classList.remove("show");
  }
}

async function restoreRevision(revId) {
  const overlay = document.getElementById("loading-overlay");
  overlay.classList.add("show");
  try {
    const res = await fetch(api(`/api/projects/${encodeURIComponent(state.currentId)}/revisions/${encodeURIComponent(revId)}/restore`), {
      method: "POST",
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Restore failed");
    renderProjectUI(data.project);
    await loadModelIntoViewport(data.project);
  } catch (err) {
    alert(err.message);
  } finally {
    overlay.classList.remove("show");
  }
}

// Tabs
function switchInspectorTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".tab-body").forEach((b) => b.classList.toggle("active", b.id === `tab-${tabName}`));
  if (tabName === "monitor") {
    refreshMonitorCamera(false);
  }
}
for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => switchInspectorTab(btn.dataset.tab));
}

// Drawer collapse toggle (full-screen 3D stage on Tablet)
document.getElementById("toggle-drawer-btn").addEventListener("click", (e) => {
  state.drawerCollapsed = !state.drawerCollapsed;
  document.getElementById("workspace").classList.toggle("drawer-collapsed", state.drawerCollapsed);
  e.currentTarget.textContent = state.drawerCollapsed ? "Inspect" : "Hide Panel";
  e.currentTarget.setAttribute("aria-expanded", String(!state.drawerCollapsed));
  setTimeout(resizeViewport, 220);
});

// Top-left chip jumps to Specs in Guide
document.getElementById("vp-chip").addEventListener("click", () => {
  if (state.drawerCollapsed) {
    document.getElementById("toggle-drawer-btn").click();
  }
  switchInspectorTab("guide");
  const det = document.getElementById("specs-details");
  det.open = true;
  det.scrollIntoView({ behavior: "smooth", block: "nearest" });
});

// Selection banner buttons
document.getElementById("sel-solo-btn").addEventListener("click", () => {
  state.soloMode = !state.soloMode;
  applyViewportState();
  setCameraPreset("iso");
});
document.getElementById("sel-clear-btn").addEventListener("click", () => {
  state.focusedLayer = null;
  state.soloMode = false;
  state.highlightedNets.clear();
  state.stepIndex = -1;
  renderWalkthroughCard();
  applyViewportState();
});

// Floating Touch Dock controls
document.getElementById("dock-explode-btn").addEventListener("click", () => {
  state.explodeAmount = state.explodeAmount > 0.05 ? 0.0 : 0.65;
  applyViewportState();
});
document.getElementById("explode-slider").addEventListener("input", (e) => {
  state.explodeAmount = Math.max(0, Math.min(1, parseFloat(e.target.value) / 100));
  applyViewportState();
});
document.getElementById("dock-xray-btn").addEventListener("click", () => {
  state.xray = !state.xray;
  applyViewportState();
});
document.getElementById("dock-edges-btn").addEventListener("click", () => {
  state.showEdges = !state.showEdges;
  applyViewportState();
});
document.getElementById("dock-slice-btn").addEventListener("click", () => {
  state.sectionEnabled = !state.sectionEnabled;
  if (state.sectionEnabled && state.sectionPct >= 100) state.sectionPct = 65;
  applyViewportState();
});
document.getElementById("slice-slider").addEventListener("input", (e) => {
  state.sectionPct = parseInt(e.target.value, 10) || 100;
  applyViewportState();
});
document.getElementById("dock-wires-btn").addEventListener("click", () => {
  state.showWires = !state.showWires;
  applyViewportState();
});
document.getElementById("dock-elec-btn").addEventListener("click", () => {
  state.showElectronics = !state.showElectronics;
  applyViewportState();
});
document.getElementById("dock-fit-btn").addEventListener("click", () => setCameraPreset("iso"));

// Walkthrough controls
document.getElementById("wt-prev-btn").addEventListener("click", () => applyWalkthroughStep(state.stepIndex - 1));
document.getElementById("wt-next-btn").addEventListener("click", () => {
  const guide = getGuide();
  const steps = (guide && guide.steps) || [];
  if (state.stepIndex < 0) applyWalkthroughStep(0);
  else if (state.stepIndex >= steps.length - 1) {
    state.stepIndex = -1;
    state.focusedLayer = null;
    state.soloMode = false;
    state.highlightedNets.clear();
    renderWalkthroughCard();
    applyViewportState();
  } else {
    applyWalkthroughStep(state.stepIndex + 1);
  }
});
document.getElementById("wt-exit-btn").addEventListener("click", () => {
  state.stepIndex = -1;
  state.focusedLayer = null;
  state.soloMode = false;
  state.highlightedNets.clear();
  const guide = getGuide();
  state.explodeAmount = guide && guide.allowExplode ? Number(guide.defaultExplode || 0) : 0;
  state.showElectronics = true;
  state.showWires = true;
  renderWalkthroughCard();
  applyViewportState();
  setCameraPreset("iso");
});
document.getElementById("layers-all-btn").addEventListener("click", () => {
  state.focusedLayer = null;
  state.soloMode = false;
  state.stepIndex = -1;
  renderWalkthroughCard();
  applyViewportState();
});
document.getElementById("wiring-clear-btn").addEventListener("click", () => {
  state.highlightedNets.clear();
  state.focusedLayer = null;
  state.soloMode = false;
  applyViewportState();
});

// Camera presets, wireframe, spin, bed overlay
document.querySelectorAll("[data-cam]").forEach((b) => {
  b.addEventListener("click", () => setCameraPreset(b.dataset.cam));
});
document.getElementById("wire-btn").addEventListener("click", () => {
  state.wireframe = !state.wireframe;
  applyViewportState();
});
document.getElementById("spin-btn").addEventListener("click", () => {
  state.autoSpin = !state.autoSpin;
  syncDockButtons();
});
document.getElementById("bed-select").addEventListener("change", (e) => {
  updateBedOverlay(parseInt(e.target.value, 10) || 0);
});

document.getElementById("project-select").addEventListener("change", (e) => loadProject(e.target.value));
document.getElementById("rebuild-top-btn").addEventListener("click", () => triggerBuild({ note: "Manual rebuild" }));
document.getElementById("apply-params-btn").addEventListener("click", () => triggerBuild({ note: "Parameter update" }));
document.getElementById("save-code-btn").addEventListener("click", () => {
  const code = document.getElementById("code-editor").value;
  triggerBuild({ code, note: "Code edit" });
});

async function promptCreateNewPart() {
  const title = prompt("New CAD part name (e.g. 'Raspberry Pi Wall Bracket'):");
  if (!title || !title.trim()) return;
  const defaultFolder = (state.project && state.project.folder) || "";
  const folder = prompt("Folder slug (e.g. nodemcu-test-jig, smart-home, home-and-family):", defaultFolder);
  if (folder === null) return;
  const res = await fetch(api("/api/projects"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: title.trim(), folder: folder.trim() }),
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || "Create failed");
  document.getElementById("library-modal").classList.remove("open");
  await refreshProjects(data.project.id);
  await loadProject(data.project.id);
}

document.getElementById("new-part-btn").addEventListener("click", promptCreateNewPart);
document.getElementById("lib-new-btn").addEventListener("click", promptCreateNewPart);

document.getElementById("library-btn").addEventListener("click", () => {
  document.getElementById("lib-move-bar").hidden = true;
  renderLibraryModal();
  document.getElementById("library-modal").classList.add("open");
});
document.getElementById("lib-close-btn").addEventListener("click", () => {
  document.getElementById("library-modal").classList.remove("open");
});
document.getElementById("lib-search").addEventListener("input", renderLibraryModal);
document.getElementById("lib-show-archived").addEventListener("change", renderLibraryModal);
document.getElementById("lib-move-cancel-btn").addEventListener("click", () => {
  state.editingLibraryId = null;
  document.getElementById("lib-move-bar").hidden = true;
});
document.getElementById("lib-move-save-btn").addEventListener("click", async () => {
  if (!state.editingLibraryId) return;
  const folder = document.getElementById("lib-move-folder").value.trim();
  const status = document.getElementById("lib-move-status").value;
  const res = await fetch(api(`/api/projects/${encodeURIComponent(state.editingLibraryId)}`), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder, status }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return alert(data.error || "Move failed");
  state.editingLibraryId = null;
  document.getElementById("lib-move-bar").hidden = true;
  await refreshProjects(state.currentId);
  if (state.project && state.project.id === data.project.id) {
    state.project = data.project;
  }
});

// AGY agent prompt (shared by AI Edit tab & Schematic quick-adjust bar)
async function dispatchAgyEdit(promptText, statusEl, onDone = null) {
  const clean = String(promptText || "").trim();
  if (!clean) return;
  const logEl = document.getElementById("agy-log");
  const mainStatus = document.getElementById("agy-status");
  logEl.textContent = "Dispatching to Pocket Cloud AGY Core…\n";
  mainStatus.textContent = "Running AGY CAD loop…";
  if (statusEl && statusEl !== mainStatus) statusEl.textContent = "AGY editing circuit…";
  try {
    const res = await fetch(api(`/api/projects/${encodeURIComponent(state.currentId)}/agy`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: clean }),
    });
    const data = await res.json();
    if (!res.ok || !data.runId) throw new Error(data.error || "AGY launch failed");

    const es = new EventSource(api(`/api/agy/stream/${encodeURIComponent(data.runId)}`));
    const append = (txt) => {
      logEl.textContent += txt;
      logEl.scrollTop = logEl.scrollHeight;
    };
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.text || msg.delta) append(msg.text || msg.delta);
        else if (msg.tool) append(`\n[tool] ${msg.tool}\n`);
      } catch {
        append(ev.data + "\n");
      }
    };
    es.addEventListener("done", async () => {
      mainStatus.textContent = "AGY finished ✓";
      if (statusEl && statusEl !== mainStatus) statusEl.textContent = "Updated ✓";
      es.close();
      await loadProject(state.currentId, { buildIfMissing: false });
      if (onDone) onDone();
    });
    es.addEventListener("error", () => {
      mainStatus.textContent = "Stream ended";
      if (statusEl && statusEl !== mainStatus) statusEl.textContent = "Done";
      es.close();
    });
  } catch (err) {
    mainStatus.textContent = `Error: ${err.message}`;
    if (statusEl && statusEl !== mainStatus) statusEl.textContent = `Error: ${err.message}`;
  }
}

document.getElementById("agy-send-btn").addEventListener("click", () => {
  dispatchAgyEdit(document.getElementById("agy-prompt").value, document.getElementById("agy-status"));
});

// Schematic Modal, Touch Quick-Edit & Inline AGY Circuit Bar
function openSchematicModal() {
  const modal = document.getElementById("schematic-modal");
  modal.classList.add("open");
  renderSchematicModal();
}

document.getElementById("open-schematic-btn").addEventListener("click", openSchematicModal);
document.getElementById("guide-open-schematic-btn").addEventListener("click", openSchematicModal);
document.getElementById("mini-schematic-host").addEventListener("click", openSchematicModal);
document.getElementById("schem-close-btn").addEventListener("click", () => {
  document.getElementById("schematic-modal").classList.remove("open");
});
document.querySelectorAll("[data-schem-mode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.schematicMode = btn.dataset.schemMode;
    renderSchematicModal();
  });
});
document.getElementById("ce-close-btn").addEventListener("click", () => {
  state.selectedCircuitItem = null;
  renderSchematicModal();
});
document.getElementById("schem-print-btn").addEventListener("click", () => window.print());
document.getElementById("schem-dl-svg").addEventListener("click", () => {
  const svgStr = buildCurrentSchematicSvg({ compact: false });
  if (!svgStr) return;
  const blob = new Blob([svgStr], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${state.currentId}-${state.schematicMode}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

document.getElementById("ce-save-btn").addEventListener("click", async () => {
  if (!state.draftCircuit || !state.selectedCircuitItem) return;
  const sel = state.selectedCircuitItem;
  const circuit = JSON.parse(JSON.stringify(state.draftCircuit));
  if (sel.kind === "net") {
    const netObj = (circuit.nets || []).find((n) => String(n.net).toUpperCase() === sel.id);
    if (netObj) {
      netObj.espPin = document.getElementById("ce-pin-select").value;
      netObj.layer = document.getElementById("ce-layer-select").value;
      netObj.note = document.getElementById("ce-net-note").value;
      netObj.enabled = document.getElementById("ce-net-enabled").checked;
    }
  } else {
    const compObj = (circuit.components || []).find((c) => String(c.id).toUpperCase() === sel.id);
    if (compObj) {
      compObj.label = document.getElementById("ce-comp-label").value;
      compObj.value = document.getElementById("ce-comp-value").value;
      compObj.note = document.getElementById("ce-comp-note").value;
      compObj.enabled = document.getElementById("ce-comp-enabled").checked;
    }
  }

  const stEl = document.getElementById("ce-status");
  const saveBtn = document.getElementById("ce-save-btn");
  saveBtn.disabled = true;
  stEl.textContent = "Saving & rebuilding 3D board…";
  try {
    const res = await fetch(api(`/api/projects/${encodeURIComponent(state.currentId)}/circuit`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ circuit, rebuild: true, note: `Circuit edit (${sel.id})` }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Save failed");
    renderProjectUI(data.project);
    await loadModelIntoViewport(data.project);
    state.selectedCircuitItem = sel;
    renderSchematicModal();
    document.getElementById("ce-status").textContent = "Saved & rebuilt ✓";
  } catch (err) {
    stEl.textContent = `Error: ${err.message}`;
  } finally {
    saveBtn.disabled = false;
  }
});

document.getElementById("schem-agy-btn").addEventListener("click", () => {
  const inp = document.getElementById("schem-agy-input");
  const st = document.getElementById("schem-agy-status");
  dispatchAgyEdit(inp.value, st, () => {
    renderSchematicModal();
  });
});

// Live SSE build, circuit & printer updates
const evtSrc = new EventSource(api("/api/events"));
evtSrc.addEventListener("build", (ev) => {
  try {
    const msg = JSON.parse(ev.data);
    if (msg.projectId === state.currentId && msg.type === "build_completed") {
      loadProject(state.currentId, { buildIfMissing: false });
    }
  } catch {}
});
evtSrc.addEventListener("project", (ev) => {
  try {
    const msg = JSON.parse(ev.data);
    if (msg.projectId === state.currentId && msg.type === "circuit_updated") {
      loadProject(state.currentId, { buildIfMissing: false });
    }
  } catch {}
});
evtSrc.addEventListener("printer", (ev) => {
  try {
    const p = JSON.parse(ev.data);
    if (p && p.ok) applyPrinterTelemetry(p);
  } catch {}
});

// Boot & Live Print Monitor
let autoSwitchedMonitor = false;

function formatEtaClock(etaIso) {
  if (!etaIso) return "—";
  try {
    return new Date(etaIso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "—";
  }
}

function formatTrayColorName(t) {
  if (!t) return "Unknown";
  if (t.colorName) return t.colorName;
  return t.color || "Unknown";
}

function buildAmsSlotContent(t, isActive) {
  const sw = document.createElement("span");
  sw.className = "ams-swatch-lg";
  sw.style.backgroundColor = t.color || "#475569";

  const meta = document.createElement("span");
  meta.className = "ams-slot-meta";

  const head = document.createElement("span");
  head.className = "ams-slot-head";
  const code = document.createElement("span");
  code.className = "ams-slot-code";
  code.textContent = t.shortCode || t.slotLabel || `Slot ${Number(t.index || 0) + 1}`;
  head.appendChild(code);
  if (isActive) {
    const tag = document.createElement("span");
    tag.className = "ams-active-tag";
    tag.textContent = "Active";
    head.appendChild(tag);
  }

  const colorEl = document.createElement("span");
  colorEl.className = "ams-color-name";
  colorEl.textContent = t.empty ? "Empty" : formatTrayColorName(t);

  const sub = document.createElement("span");
  sub.className = "ams-slot-sub";
  if (t.empty) {
    sub.textContent = "No spool loaded";
  } else {
    const parts = [t.type || "Filament"];
    if (t.color) parts.push(t.color);
    if (t.remain !== null && t.remain !== undefined) parts.push(`${t.remain}%`);
    sub.textContent = parts.join(" · ");
  }

  meta.append(head, colorEl, sub);
  return [sw, meta];
}

const p1sState = {
  colorMode: "single",
  amsTrays: [],
  partAssignments: new Map(),
  lastProjectId: null,
};

function hexToRgb(raw) {
  const clean = String(raw || "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function getColorableParts(project) {
  const files = (project && project.metrics && project.metrics.files) || {};
  const colorParts = Array.isArray(files.colorParts) ? files.colorParts : [];
  if (colorParts.length >= 2) {
    return { assembled: true, items: colorParts };
  }
  const extraParts = Array.isArray(files.extraParts) ? files.extraParts : [];
  if (extraParts.length >= 2) {
    return {
      assembled: false,
      items: extraParts.map((ep) => ({
        key: ep.name || ep.stl,
        label: ep.name || ep.stl,
        color: "",
        stl: ep.stl,
      })),
    };
  }
  return { assembled: false, items: [] };
}

function pickClosestAmsTray(hexColor, trays, fallbackPos = 0) {
  const loaded = (trays || []).filter((t) => !t.empty);
  if (!loaded.length) return trays && trays[0] ? Number(trays[0].index) : 0;
  const target = hexToRgb(hexColor);
  if (!target) {
    return Number(loaded[fallbackPos % loaded.length].index);
  }
  let best = loaded[0];
  let bestDist = Infinity;
  for (const t of loaded) {
    const rgb = hexToRgb(t.color);
    if (!rgb) continue;
    const d = (rgb[0] - target[0]) ** 2 + (rgb[1] - target[1]) ** 2 + (rgb[2] - target[2]) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = t;
    }
  }
  return Number(best.index);
}

function formatTrayLabel(t) {
  if (!t) return "Slot ?";
  const code = t.shortCode || `S${Number(t.index || 0) + 1}`;
  if (t.empty) return `${code} Empty`;
  return `${code} ${formatTrayColorName(t)}`;
}

function updateP1sSummary() {
  const modalSummary = document.getElementById("p1s-ams-summary");
  if (!modalSummary) return;
  const trays = p1sState.amsTrays;
  if (!trays.length) {
    modalSummary.textContent = "No AMS data";
    return;
  }
  const { items } = getColorableParts(state.project);
  if (p1sState.colorMode === "multi" && items.length >= 2) {
    const labels = items.map((it) => {
      const tIdx = p1sState.partAssignments.get(it.stl);
      const tObj = trays.find((t) => Number(t.index) === Number(tIdx));
      return tObj ? formatTrayLabel(tObj) : `Slot ${Number(tIdx || 0) + 1}`;
    });
    modalSummary.textContent = `${items.length} parts · ${labels.join(" + ")}`;
    return;
  }
  const traySel = document.getElementById("p1s-tray-select");
  const curIdx = traySel ? String(traySel.value || "0") : "0";
  const trayObj = trays.find((t) => String(t.index) === curIdx);
  if (!trayObj || trayObj.empty) {
    modalSummary.textContent = "No spool loaded";
  } else {
    const code = trayObj.shortCode || trayObj.slotLabel;
    modalSummary.textContent = `${code} · ${formatTrayColorName(trayObj)} ${trayObj.type || ""}`.trim();
  }
}

function renderP1sColorUI({ resetMode = false } = {}) {
  const singleBtn = document.getElementById("p1s-mode-single");
  const multiBtn = document.getElementById("p1s-mode-multi");
  const amsGrid = document.getElementById("p1s-ams-grid");
  const multiWrap = document.getElementById("p1s-multicolor-wrap");
  const multiHint = document.getElementById("p1s-multicolor-hint");
  const multiList = document.getElementById("p1s-multicolor-list");
  if (!singleBtn || !multiBtn || !amsGrid || !multiWrap || !multiList) return;

  if (resetMode || p1sState.lastProjectId !== state.currentId) {
    p1sState.colorMode = "single";
    p1sState.partAssignments.clear();
    p1sState.lastProjectId = state.currentId;
  }

  const { assembled, items } = getColorableParts(state.project);
  const canMulti = items.length >= 2;
  if (!canMulti) {
    p1sState.colorMode = "single";
  }

  const isMulti = p1sState.colorMode === "multi" && canMulti;
  singleBtn.classList.toggle("active", !isMulti);
  singleBtn.setAttribute("aria-pressed", !isMulti ? "true" : "false");
  multiBtn.classList.toggle("active", isMulti);
  multiBtn.setAttribute("aria-pressed", isMulti ? "true" : "false");
  multiBtn.disabled = !canMulti;
  multiBtn.title = canMulti
    ? `Assign AMS colors across ${items.length} ${assembled ? "color zones" : "parts"}`
    : "This part has a single printable body";

  amsGrid.hidden = isMulti;
  multiWrap.hidden = !isMulti;

  if (multiHint) {
    multiHint.textContent = assembled
      ? "Assembled multi-color zones (printed together on one plate):"
      : "Separate plate parts (assign an AMS spool to each part):";
  }

  multiList.innerHTML = "";
  if (isMulti) {
    const trays = p1sState.amsTrays;
    items.forEach((item, idx) => {
      let assignedIdx = p1sState.partAssignments.get(item.stl);
      const assignedValid =
        assignedIdx !== undefined && trays.some((t) => !t.empty && Number(t.index) === Number(assignedIdx));
      if (!assignedValid) {
        assignedIdx = trays.length ? pickClosestAmsTray(item.color, trays, idx) : idx;
        p1sState.partAssignments.set(item.stl, assignedIdx);
      }
      const assignedTray = trays.find((t) => Number(t.index) === Number(assignedIdx));

      const row = document.createElement("div");
      row.className = "p1s-part-row";

      const head = document.createElement("div");
      head.className = "p1s-part-head";
      const titleWrap = document.createElement("span");
      titleWrap.className = "p1s-part-title-wrap";
      const sw = document.createElement("span");
      sw.className = "p1s-part-swatch";
      sw.style.backgroundColor = item.color || (assignedTray && assignedTray.color) || "#38bdf8";
      const nameEl = document.createElement("span");
      nameEl.className = "p1s-part-name";
      nameEl.textContent = item.label || item.key;
      titleWrap.append(sw, nameEl);

      const chosenEl = document.createElement("span");
      chosenEl.className = "p1s-part-chosen";
      chosenEl.textContent = assignedTray ? formatTrayLabel(assignedTray) : `Slot ${Number(assignedIdx) + 1}`;
      head.append(titleWrap, chosenEl);

      const trayGrid = document.createElement("div");
      trayGrid.className = "p1s-part-trays";
      for (const t of trays) {
        const pill = document.createElement("button");
        pill.type = "button";
        const isSel = Number(t.index) === Number(assignedIdx);
        pill.className = `p1s-tray-pill${isSel ? " selected" : ""}`;
        pill.disabled = Boolean(t.empty);
        pill.setAttribute("aria-pressed", isSel ? "true" : "false");

        const dot = document.createElement("span");
        dot.className = "p1s-tray-dot";
        dot.style.backgroundColor = t.color || "#475569";
        const txt = document.createElement("span");
        txt.className = "p1s-tray-pill-txt";
        txt.textContent = formatTrayLabel(t);
        pill.append(dot, txt);

        pill.addEventListener("click", () => {
          if (t.empty) return;
          p1sState.partAssignments.set(item.stl, Number(t.index));
          for (const b of trayGrid.querySelectorAll(".p1s-tray-pill")) {
            const mine = b === pill;
            b.classList.toggle("selected", mine);
            b.setAttribute("aria-pressed", mine ? "true" : "false");
          }
          chosenEl.textContent = formatTrayLabel(t);
          if (!item.color && t.color) sw.style.backgroundColor = t.color;
          updateP1sSummary();
        });
        trayGrid.appendChild(pill);
      }

      row.append(head, trayGrid);
      multiList.appendChild(row);
    });
  }

  updateP1sSummary();
}

function renderAmsSlots(p) {
  const traySel = document.getElementById("p1s-tray-select");
  const modalGrid = document.getElementById("p1s-ams-grid");
  const modalSummary = document.getElementById("p1s-ams-summary");
  const monGrid = document.getElementById("mon-ams-grid");
  const monEnv = document.getElementById("mon-ams-env");

  const trays = Array.isArray(p.amsTrays) ? p.amsTrays : [];
  p1sState.amsTrays = trays;
  if (monEnv) {
    const envBits = [];
    if (p.amsHumidity !== null && p.amsHumidity !== undefined) envBits.push(`${p.amsHumidity}% RH`);
    if (p.amsTemp !== null && p.amsTemp !== undefined) envBits.push(`${p.amsTemp}°C`);
    monEnv.textContent = envBits.join(" · ");
  }

  if (!trays.length) {
    if (modalGrid) modalGrid.textContent = "No AMS slots reported.";
    if (monGrid) monGrid.textContent = "No AMS slots reported.";
    if (modalSummary) modalSummary.textContent = "No AMS data";
    renderP1sColorUI({ resetMode: false });
    return;
  }

  const curVal = String(traySel.value || "");
  const curValid = trays.find((t) => !t.empty && String(t.index) === curVal);
  const activeMatch = p.activeTray ? trays.find((t) => !t.empty && String(t.index) === String(p.activeTray.index)) : null;
  const firstLoaded = trays.find((t) => !t.empty);
  const selectedTray = curValid || activeMatch || firstLoaded || trays[0];
  const selectedIdx = String(selectedTray.index);
  traySel.value = selectedIdx;

  if (modalGrid) {
    modalGrid.innerHTML = "";
    for (const t of trays) {
      const idxStr = String(t.index);
      const isSelected = idxStr === selectedIdx;
      const isActive = p.tray_now !== null && p.tray_now !== undefined && String(p.tray_now) === idxStr && !t.empty;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `ams-slot-card${isSelected ? " selected" : ""}${isActive ? " active-tray" : ""}${t.empty ? " empty" : ""}`;
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", isSelected ? "true" : "false");
      btn.disabled = Boolean(t.empty);
      btn.append(...buildAmsSlotContent(t, isActive));
      btn.addEventListener("click", () => {
        if (t.empty) return;
        traySel.value = idxStr;
        for (const el of modalGrid.querySelectorAll(".ams-slot-card")) {
          const mine = el === btn;
          el.classList.toggle("selected", mine);
          el.setAttribute("aria-checked", mine ? "true" : "false");
        }
        updateP1sSummary();
      });
      modalGrid.appendChild(btn);
    }
  }

  if (monGrid) {
    monGrid.innerHTML = "";
    for (const t of trays) {
      const idxStr = String(t.index);
      const isActive = p.tray_now !== null && p.tray_now !== undefined && String(p.tray_now) === idxStr && !t.empty;
      const card = document.createElement("div");
      card.className = `ams-slot-card${isActive ? " active-tray" : ""}${t.empty ? " empty" : ""}`;
      card.append(...buildAmsSlotContent(t, isActive));
      monGrid.appendChild(card);
    }
  }

  renderP1sColorUI({ resetMode: false });
}

function applyPrinterTelemetry(p) {
  const pill = document.getElementById("printer-pill");
  const tel = document.getElementById("p1s-telemetry");
  const tabBtnMon = document.getElementById("tab-btn-monitor");

  const etaClock = formatEtaClock(p.etaIso);
  if (p.isPrinting) {
    const pct = p.mc_percent ?? 0;
    const remTxt = p.remainingFormatted ? `${p.remainingFormatted} left` : "calculating";
    pill.textContent = `🖨 ${pct}% · ${remTxt}${etaClock !== "—" ? ` · ETA ${etaClock}` : ""}`;
    pill.className = "pill pill-btn sky";
    tabBtnMon.innerHTML = `<span class="dot-pulse"></span>P1S`;
  } else {
    pill.textContent = `P1S: ${p.gcode_state || "IDLE"} · ${p.bed_temper ?? "?"}°C`;
    pill.className = "pill pill-btn live";
    tabBtnMon.textContent = "P1S";
  }

  tel.textContent = `${p.name} (${p.ip}) · FW ${p.firmware || "?"} · State: ${p.gcode_state || "?"} · Nozzle ${p.nozzle_temper ?? "?"}°C / Bed ${p.bed_temper ?? "?"}°C`;
  renderAmsSlots(p);

  document.getElementById("mon-job-name").textContent = p.subtask_name || p.name || "3D Printer";
  const stPill = document.getElementById("mon-state-pill");
  stPill.textContent = p.gcode_state || "UNKNOWN";
  stPill.className = p.isPrinting ? "pill sky" : "pill live";

  const pct = Math.max(0, Math.min(100, Number(p.mc_percent ?? 0)));
  document.getElementById("mon-stage").textContent = p.stageLabel || (p.isPrinting ? "Printing" : "Idle");
  document.getElementById("mon-pct").textContent = `${pct}%`;
  document.getElementById("mon-bar-fill").style.width = `${pct}%`;

  document.getElementById("mon-rem").textContent = p.isPrinting ? (p.remainingFormatted || "—") : (p.gcode_state === "FINISH" ? "Done" : "—");
  document.getElementById("mon-eta").textContent = p.isPrinting && etaClock !== "—" ? etaClock : "—";
  document.getElementById("mon-layers").textContent =
    p.total_layer_num ? `${p.layer_num ?? 0} / ${p.total_layer_num}` : (p.layer_num !== null ? `${p.layer_num}` : "—");

  const trayEl = document.getElementById("mon-tray");
  trayEl.innerHTML = "";
  if (p.activeTray) {
    const sw = document.createElement("span");
    sw.className = "tray-swatch";
    sw.style.backgroundColor = p.activeTray.color || "#888888";
    const slotPrefix = p.activeTray.shortCode || p.activeTray.slotLabel;
    trayEl.append(sw, `${slotPrefix} · ${formatTrayColorName(p.activeTray)} ${p.activeTray.type}`);
  } else {
    trayEl.textContent = p.tray_now && p.tray_now !== "255" ? `Tray ${Number(p.tray_now) + 1}` : "Standby";
  }

  document.getElementById("mon-nozzle").textContent =
    `${p.nozzle_temper ?? "?"}°C${p.nozzle_target_temper ? ` / ${p.nozzle_target_temper}°C` : ""}`;
  document.getElementById("mon-bed").textContent =
    `${p.bed_temper ?? "?"}°C${p.bed_target_temper ? ` / ${p.bed_target_temper}°C` : ""}`;
  document.getElementById("mon-speed").textContent =
    `${p.speedLabel || "Standard"}${p.speedPct ? ` · ${p.speedPct}%` : ""}`;
  document.getElementById("mon-fans").textContent =
    `${p.coolingFanPct ?? 0}% / ${p.auxFanPct ?? 0}% / ${p.chamberFanPct ?? 0}%`;
  document.getElementById("mon-net").textContent =
    `${p.wifi_signal || "—"} · Light ${p.chamberLight || "—"}`;
  const hmsCount = Array.isArray(p.hms) ? p.hms.length : 0;
  const updClock = p.updatedAt ? new Date(p.updatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "";
  document.getElementById("mon-hms").textContent = `${hmsCount ? `${hmsCount} notice` : "OK"} · ${updClock}`;

  if (p.isPrinting && !autoSwitchedMonitor) {
    autoSwitchedMonitor = true;
    switchInspectorTab("monitor");
  }
}

async function refreshPrinterStatus(force = false) {
  const pill = document.getElementById("printer-pill");
  const tel = document.getElementById("p1s-telemetry");
  try {
    const pRes = await fetch(api(`/api/printer/status${force ? "?refresh=1" : ""}`));
    const p = await pRes.json();
    if (!pRes.ok || !p.ok) throw new Error(p.error || "offline");
    applyPrinterTelemetry(p);
  } catch (err) {
    pill.textContent = "P1S: Offline";
    pill.className = "pill pill-btn warn";
    tel.textContent = `Printer unreachable: ${err.message}`;
  }
}

function refreshMonitorCamera(force = false) {
  const img = document.getElementById("mon-cam-img");
  if (!img) return;
  img.src = api(`/api/printer/camera.jpg?t=${Date.now()}${force ? "&refresh=1" : ""}`);
  document.getElementById("mon-cam-ts").textContent = `Captured ${new Date().toLocaleTimeString()}`;
}

setInterval(() => {
  const monTabActive = document.getElementById("tab-monitor").classList.contains("active");
  const autoChk = document.getElementById("mon-cam-auto");
  if (monTabActive && autoChk && autoChk.checked && !document.hidden) {
    refreshMonitorCamera(false);
  }
}, 15000);

document.getElementById("printer-pill").addEventListener("click", () => {
  if (state.drawerCollapsed) document.getElementById("toggle-drawer-btn").click();
  switchInspectorTab("monitor");
});
document.getElementById("mon-refresh-btn").addEventListener("click", () => {
  refreshPrinterStatus(true);
  refreshMonitorCamera(true);
});
document.getElementById("mon-cam-refresh").addEventListener("click", () => refreshMonitorCamera(true));

function refreshPrinterCamera() {
  document.getElementById("p1s-cam-img").src = api(`/api/printer/camera.jpg?t=${Date.now()}`);
}
const p1sModal = document.getElementById("p1s-modal");
function setP1sCopies(nextVal) {
  const n = Math.max(1, Math.min(9, parseInt(nextVal, 10) || 1));
  const inp = document.getElementById("p1s-copies");
  const valEl = document.getElementById("p1s-copies-val");
  const minusBtn = document.getElementById("p1s-copies-minus");
  const plusBtn = document.getElementById("p1s-copies-plus");
  if (inp) inp.value = String(n);
  if (valEl) valEl.textContent = String(n);
  if (minusBtn) minusBtn.disabled = n <= 1;
  if (plusBtn) plusBtn.disabled = n >= 9;
}
document.getElementById("p1s-copies-minus").addEventListener("click", () => {
  setP1sCopies((parseInt(document.getElementById("p1s-copies").value || "1", 10) || 1) - 1);
});
document.getElementById("p1s-copies-plus").addEventListener("click", () => {
  setP1sCopies((parseInt(document.getElementById("p1s-copies").value || "1", 10) || 1) + 1);
});
document.getElementById("print-p1s-btn").addEventListener("click", () => {
  setP1sCopies(1);
  renderP1sColorUI({ resetMode: true });
  p1sModal.classList.add("open");
  refreshPrinterStatus(true);
  refreshPrinterCamera();
});
document.getElementById("p1s-mode-single").addEventListener("click", () => {
  p1sState.colorMode = "single";
  renderP1sColorUI({ resetMode: false });
});
document.getElementById("p1s-mode-multi").addEventListener("click", () => {
  if (getColorableParts(state.project).items.length < 2) return;
  p1sState.colorMode = "multi";
  renderP1sColorUI({ resetMode: false });
});
document.getElementById("p1s-ams-refresh").addEventListener("click", () => refreshPrinterStatus(true));
document.getElementById("p1s-cam-refresh").addEventListener("click", refreshPrinterCamera);
document.getElementById("p1s-close-btn").addEventListener("click", () => {
  p1sModal.classList.remove("open");
});

async function runP1sPrint(sliceOnly) {
  const outEl = document.getElementById("p1s-result");
  const imgEl = document.getElementById("p1s-slice-img");
  const { items } = getColorableParts(state.project);
  const isMulti = p1sState.colorMode === "multi" && items.length >= 2;
  const amsTray = parseInt(document.getElementById("p1s-tray-select").value || "0", 10);
  const copies = Math.max(1, Math.min(9, parseInt(document.getElementById("p1s-copies")?.value || "1", 10) || 1));
  const partColors = isMulti
    ? items.map((it) => ({
        key: it.key,
        label: it.label,
        stl: it.stl,
        color: it.color,
        amsTray: p1sState.partAssignments.get(it.stl) ?? amsTray,
      }))
    : null;

  outEl.textContent = sliceOnly ? "Slicing with OrcaSlicer…" : "Slicing with OrcaSlicer, uploading via FTPS, and starting P1S…";
  try {
    const res = await fetch(api(`/api/projects/${encodeURIComponent(state.currentId)}/print`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sliceOnly,
        colorMode: isMulti ? "multi" : "single",
        copies,
        amsTray,
        partColors,
        bedLeveling: document.getElementById("p1s-bed-lvl").checked,
        support: document.getElementById("p1s-support").checked,
        brim: document.getElementById("p1s-brim").checked,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Print request failed");
    if (data.slice && data.slice.previewPng) {
      imgEl.src = api(`/api/projects/${encodeURIComponent(state.currentId)}/files/${encodeURIComponent(data.slice.previewPng)}?t=${Date.now()}`);
      imgEl.classList.add("show");
    }
    const mins = data.slice && data.slice.predictionSec ? Math.round(data.slice.predictionSec / 60) : "?";
    const copiesTag = data.slice && data.slice.copies > 1 ? ` ×${data.slice.copies}` : "";
    const lines = [
      `Sliced: ${data.slice?.file}${copiesTag} (${data.slice?.weightG ?? "?"}g, ~${mins} min, ${data.slice?.plates ?? 1} plate)`,
    ];
    if (data.slice && data.slice.multiColor && Array.isArray(data.slice.filaments) && data.slice.filaments.length) {
      const mapping = Array.isArray(data.slice.amsMapping) ? data.slice.amsMapping : [];
      const filTxt = data.slice.filaments.map((f, idx) => {
        const trayIdx = mapping[idx];
        const tObj = p1sState.amsTrays.find((t) => Number(t.index) === Number(trayIdx));
        const slotTxt = tObj ? formatTrayLabel(tObj) : `Slot ${Number(trayIdx ?? idx) + 1}`;
        return `${slotTxt}${f.usedG ? ` (${f.usedG}g)` : ""}`;
      });
      lines.push(`AMS Multi-Color: ${filTxt.join(" + ")}`);
    }
    if (data.upload) {
      lines.push(`FTPS Upload: ${data.upload.verifiedOnSdCard ? "Verified on SD Card ✓" : "Uploaded"}`);
    }
    if (data.start) {
      if (data.start.started) {
        lines.push(`P1S Print Started ✓ (state=${data.start.gcode_state || "PREPARE"})`);
      } else {
        lines.push(`P1S Start Reply: ${data.start.result || "No auto-start"} (${data.start.reason || "Check LAN Only + Developer Mode on P1S"})`);
      }
    }
    outEl.textContent = lines.join("\n");
    refreshPrinterStatus();
  } catch (err) {
    outEl.textContent = `Error: ${err.message}`;
  }
}
document.getElementById("p1s-go-btn").addEventListener("click", () => runP1sPrint(false));
document.getElementById("p1s-slice-only-btn").addEventListener("click", () => runP1sPrint(true));

async function refreshEngineBadge() {
  try {
    const hRes = await fetch(api("/api/health"));
    const h = await hRes.json();
    const pill = document.getElementById("engine-pill");
    if (h.pythonOk) {
      pill.textContent = `build123d ${h.build123dVersion || "ready"}`;
      pill.className = "pill live";
    } else {
      pill.textContent = `Engine issue: ${h.pythonError || "offline"}`;
      pill.className = "pill warn";
    }
  } catch {}
}

(async () => {
  refreshEngineBadge();
  refreshPrinterStatus();
  await refreshProjects(initialParamProject || null);
  await loadProject(state.currentId);
})();
