#!/usr/bin/env python3
"""Headless build123d runner for Pocket Cloud CAD Studio.

Executes a parametric model.py script, exports strictly printable STL/STEP
artifacts plus an optional colored/ghosted GLB preview and a 2x2 shaded
orthographic/isometric inspection sheet (preview.png), and prints one JSON
summary line on stdout.
"""

from __future__ import annotations

import argparse
import importlib.util
import inspect
import json
import math
import sys
import time
import traceback
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from mpl_toolkits.mplot3d.art3d import Poly3DCollection
import trimesh

import build123d as bd


def _ensure_dfm_audit_module(lib_dir: Path) -> None:
    for mod_name, filename in (("dfm_audit", "dfm-audit.py"), ("cad_labels", "cad-labels.py")):
        if mod_name in sys.modules:
            continue
        mod_path = lib_dir / filename
        if not mod_path.exists():
            continue
        spec = importlib.util.spec_from_file_location(mod_name, mod_path)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = mod
            spec.loader.exec_module(mod)


def _load_namespace(script_path: Path) -> dict:
    lib_dir = Path(__file__).resolve().parent
    runner_dir = str(lib_dir)
    if runner_dir not in sys.path:
        sys.path.insert(0, runner_dir)
    _ensure_dfm_audit_module(lib_dir)
    source = script_path.read_text(encoding="utf-8")
    ns: dict = {
        "__file__": str(script_path),
        "__name__": "cad_model",
    }
    exec(compile(source, str(script_path), "exec"), ns, ns)
    return ns


def _to_shape(obj):
    if obj is None:
        return None
    if hasattr(obj, "part"):
        return obj.part
    if hasattr(obj, "wrapped"):
        return obj
    if isinstance(obj, (list, tuple)) and obj:
        shapes = [_to_shape(x) for x in obj if x is not None]
        shapes = [s for s in shapes if s is not None]
        if len(shapes) == 1:
            return shapes[0]
        if shapes:
            return bd.Compound(children=shapes)
    return obj


def _export_stl(shape, out_path: Path) -> None:
    sig = inspect.signature(bd.export_stl)
    kwargs = {}
    if "tolerance" in sig.parameters:
        kwargs["tolerance"] = 0.05
    if "angular_tolerance" in sig.parameters:
        kwargs["angular_tolerance"] = 0.1
    bd.export_stl(shape, str(out_path), **kwargs)


def _export_step(shape, out_path: Path) -> None:
    try:
        bd.export_step(shape, str(out_path))
    except Exception:
        bd.export_step(bd.Compound([shape]), str(out_path))


def _export_glb(preview_shape, stl_fallback_path: Path, out_path: Path) -> None:
    try:
        sig = inspect.signature(bd.export_gltf)
        kwargs = {}
        if "binary" in sig.parameters:
            kwargs["binary"] = True
        if "linear_deflection" in sig.parameters:
            kwargs["linear_deflection"] = 0.18
        if "angular_deflection" in sig.parameters:
            kwargs["angular_deflection"] = 0.35
        bd.export_gltf(preview_shape, str(out_path), **kwargs)
        if out_path.exists() and out_path.stat().st_size > 128:
            return
    except Exception:
        pass
    mesh = trimesh.load_mesh(str(stl_fallback_path), force="mesh")
    mesh.export(str(out_path))


def _render_preview_png(stl_path: Path, png_path: Path, bbox: dict, notes: list[str]) -> None:
    mesh = trimesh.load_mesh(str(stl_path), force="mesh")
    if isinstance(mesh, trimesh.Scene):
        geoms = [g for g in mesh.geometry.values() if hasattr(g, "faces") and len(g.faces) > 0]
        mesh = trimesh.util.concatenate(geoms) if geoms else trimesh.creation.box((10, 10, 10))

    verts = np.asarray(mesh.vertices, dtype=float)
    faces = np.asarray(mesh.faces, dtype=int)
    if len(faces) == 0:
        raise ValueError("Generated STL mesh has 0 triangles")

    max_faces = 18000
    if len(faces) > max_faces:
        idx = np.linspace(0, len(faces) - 1, max_faces, dtype=int)
        render_faces = faces[idx]
    else:
        render_faces = faces

    tris = verts[render_faces]
    v0 = tris[:, 0]
    v1 = tris[:, 1]
    v2 = tris[:, 2]
    normals = np.cross(v1 - v0, v2 - v0)
    norms = np.linalg.norm(normals, axis=1, keepdims=True)
    normals = np.divide(normals, np.maximum(norms, 1e-12))

    light_dir = np.array([0.45, -0.62, 0.64], dtype=float)
    light_dir /= np.linalg.norm(light_dir)
    intensity = np.clip(0.32 + 0.68 * np.abs(normals @ light_dir), 0.22, 1.0)

    base_rgb = np.array([0.24, 0.72, 0.96])
    face_rgb = np.clip(base_rgb[None, :] * intensity[:, None], 0.08, 0.98)
    face_rgba = np.column_stack([face_rgb, np.ones(len(face_rgb))])

    vmin = verts.min(axis=0)
    vmax = verts.max(axis=0)
    center = (vmin + vmax) * 0.5
    span = float(max((vmax - vmin).max(), 1.0)) * 0.58

    views = [
        ("Isometric (3/4)", 26, -52),
        ("Front (+Y Screen Side)", 8, -90),
        ("Side (+X USB-C Access)", 12, 0),
        ("Top (+Z Drop-In Entry)", 84, -90),
    ]

    fig = plt.figure(figsize=(12, 9), dpi=130, facecolor="#0f172a")
    fig.suptitle(
        f"Pocket Cloud CAD Studio — {bbox['x']:.1f} × {bbox['y']:.1f} × {bbox['z']:.1f} mm",
        color="#e2e8f0",
        fontsize=13,
        fontweight="bold",
        y=0.97,
    )

    for idx, (title, elev, azim) in enumerate(views, start=1):
        ax = fig.add_subplot(2, 2, idx, projection="3d", facecolor="#0f172a")
        poly = Poly3DCollection(tris, facecolors=face_rgba, edgecolors="none", antialiased=False)
        ax.add_collection3d(poly)
        ax.set_xlim(center[0] - span, center[0] + span)
        ax.set_ylim(center[1] - span, center[1] + span)
        ax.set_zlim(center[2] - span, center[2] + span)
        try:
            ax.set_box_aspect((1, 1, 1))
        except Exception:
            pass
        ax.view_init(elev=elev, azim=azim)
        ax.set_title(title, color="#93c5fd", fontsize=10.5, pad=6)
        ax.set_xlabel("X mm", color="#64748b", fontsize=8, labelpad=2)
        ax.set_ylabel("Y mm", color="#64748b", fontsize=8, labelpad=2)
        ax.set_zlabel("Z mm", color="#64748b", fontsize=8, labelpad=2)
        ax.tick_params(colors="#64748b", labelsize=7)
        for axis in (ax.xaxis, ax.yaxis, ax.zaxis):
            axis.pane.fill = True
            axis.pane.set_facecolor((0.08, 0.12, 0.22, 0.65))
            axis.pane.set_edgecolor((0.20, 0.28, 0.42, 0.35))
            axis._axinfo["grid"]["color"] = (0.25, 0.34, 0.50, 0.25)

    if notes:
        fig.text(
            0.5,
            0.015,
            " | ".join(str(n) for n in notes[:4]),
            ha="center",
            color="#94a3b8",
            fontsize=8.5,
        )

    plt.tight_layout(rect=[0.0, 0.035, 1.0, 0.94])
    fig.savefig(str(png_path), dpi=130, facecolor="#0f172a")
    plt.close(fig)


def main() -> int:
    parser = argparse.ArgumentParser(description="Headless build123d CAD runner")
    parser.add_argument("--script", required=True, help="Path to model.py")
    parser.add_argument("--params", required=True, help="Path to params.json")
    parser.add_argument("--out-dir", required=True, help="Output directory")
    args = parser.parse_args()

    t0 = time.monotonic()
    script_path = Path(args.script).resolve()
    params_path = Path(args.params).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    params = json.loads(params_path.read_text(encoding="utf-8")) if params_path.exists() else {}
    ns = _load_namespace(script_path)

    if "build" in ns and callable(ns["build"]):
        raw = ns["build"](params)
    elif "result" in ns:
        raw = ns["result"]
    else:
        raise RuntimeError("model.py must define a build(params) function or top-level 'result'")

    notes: list[str] = []
    extra_parts_dict: dict = {}
    color_parts_raw: list = []
    guide_data: dict | None = None
    dfm_data: dict | None = None
    if isinstance(raw, dict):
        part = _to_shape(raw.get("part"))
        preview = _to_shape(raw.get("preview")) or part
        if isinstance(raw.get("parts"), dict):
            extra_parts_dict = {str(k): _to_shape(v) for k, v in raw["parts"].items() if v is not None}
        if isinstance(raw.get("colorParts"), list):
            color_parts_raw = raw["colorParts"]
        if isinstance(raw.get("notes"), list):
            notes = [str(x) for x in raw["notes"]]
        if isinstance(raw.get("guide"), dict):
            guide_data = raw["guide"]
        if isinstance(raw.get("dfm"), dict):
            dfm_data = raw["dfm"]
    else:
        part = _to_shape(raw)
        preview = part

    if part is None:
        raise RuntimeError("build(params) returned empty 'part'")

    stl_path = out_dir / "model.stl"
    step_path = out_dir / "model.step"
    glb_path = out_dir / "model.glb"
    png_path = out_dir / "preview.png"

    _export_stl(part, stl_path)
    _export_step(part, step_path)
    _export_glb(preview, stl_path, glb_path)

    extra_files: list[dict] = []
    for key, sub_shape in extra_parts_dict.items():
        safe_key = "".join(c if c.isalnum() or c in "-_" else "_" for c in key).strip("_") or "part"
        sub_stl = out_dir / f"part-{safe_key}.stl"
        sub_step = out_dir / f"part-{safe_key}.step"
        _export_stl(sub_shape, sub_stl)
        _export_step(sub_shape, sub_step)
        extra_files.append({"name": key, "stl": sub_stl.name, "step": sub_step.name})

    color_files: list[dict] = []
    for idx, item in enumerate(color_parts_raw):
        if not isinstance(item, dict):
            continue
        sub_shape = _to_shape(item.get("shape"))
        if sub_shape is None:
            continue
        raw_key = str(item.get("key") or f"color_{idx + 1}")
        safe_key = "".join(c if c.isalnum() or c in "-_" else "_" for c in raw_key).strip("_") or f"color_{idx + 1}"
        col_stl = out_dir / f"color-{safe_key}.stl"
        col_step = out_dir / f"color-{safe_key}.step"
        _export_stl(sub_shape, col_stl)
        _export_step(sub_shape, col_step)
        color_files.append(
            {
                "key": safe_key,
                "label": str(item.get("label") or raw_key),
                "color": str(item.get("color") or ""),
                "stl": col_stl.name,
                "step": col_step.name,
            }
        )

    mesh = trimesh.load_mesh(str(stl_path), force="mesh")
    if isinstance(mesh, trimesh.Scene):
        geoms = [g for g in mesh.geometry.values() if hasattr(g, "faces") and len(g.faces) > 0]
        mesh = trimesh.util.concatenate(geoms)

    bounds = mesh.bounds
    dims = bounds[1] - bounds[0]
    bbox = {
        "x": round(float(dims[0]), 2),
        "y": round(float(dims[1]), 2),
        "z": round(float(dims[2]), 2),
        "min": [round(float(v), 2) for v in bounds[0]],
        "max": [round(float(v), 2) for v in bounds[1]],
    }
    try:
        vol_mm3 = abs(float(part.volume)) if hasattr(part, "volume") else abs(float(mesh.volume))
    except Exception:
        vol_mm3 = abs(float(mesh.volume))
    vol_cm3 = round(vol_mm3 / 1000.0, 2)
    est_weight_g = round(vol_cm3 * 1.24 * 0.45, 1)
    watertight = bool(mesh.is_watertight)
    triangles = int(len(mesh.faces))
    faces_count = int(len(part.faces())) if hasattr(part, "faces") else 0

    _render_preview_png(stl_path, png_path, bbox, notes)

    def fits(bed_xy: float) -> bool:
        flat_max = max(bbox["x"], bbox["y"])
        flat_min = min(bbox["x"], bbox["y"])
        diag_fit = flat_max <= bed_xy * 1.15 and (bbox["x"] + bbox["y"]) / math.sqrt(2.0) <= bed_xy
        return (flat_max <= bed_xy and flat_min <= bed_xy) or diag_fit

    summary = {
        "ok": True,
        "bbox": bbox,
        "volumeCm3": vol_cm3,
        "estWeightG": est_weight_g,
        "watertight": watertight,
        "triangles": triangles,
        "faces": faces_count,
        "bedFit": {
            "bed220": fits(220.0),
            "bed256": fits(256.0),
            "bed350": fits(350.0),
        },
        "files": {
            "glb": glb_path.name,
            "stl": stl_path.name,
            "step": step_path.name,
            "previewPng": png_path.name,
            "extraParts": extra_files,
            "colorParts": color_files,
        },
        "notes": notes,
        "guide": guide_data,
        "dfm": dfm_data,
        "buildMs": int((time.monotonic() - t0) * 1000),
    }
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        err_payload = {
            "ok": False,
            "error": str(exc),
            "traceback": traceback.format_exc(),
        }
        print(json.dumps(err_payload), file=sys.stderr)
        raise SystemExit(1)
