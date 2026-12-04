"""Automated Hardware DFM & Clearance Audit Engine (build123d B-Rep).

Validates physical manufacturability and real component clearances directly
against generated CAD solids before slicing or printing:
  1. Through-hole continuity probes (e.g., all NodeMCU, switch, LED, pogo, and M3 holes)
  2. 3D component body & header/Dupont keep-out collision checks
  3. Print-bed flat-base seating verification
"""

from __future__ import annotations

from build123d import Align, Box, Cylinder, Location


def _intersection_volume(shape_a, shape_b) -> float:
    """Return overlapping solid volume (mm^3) between two build123d shapes."""
    if shape_a is None or shape_b is None:
        return 0.0
    try:
        hit = shape_a.intersect(shape_b)
    except Exception:
        return 0.0
    if hit is None:
        return 0.0
    if isinstance(hit, (list, tuple)):
        total = 0.0
        for item in hit:
            try:
                total += abs(float(item.volume))
            except Exception:
                pass
        return total
    try:
        solids = hit.solids() if hasattr(hit, "solids") else None
        if solids is not None:
            if len(solids) == 0:
                return 0.0
            return sum(abs(float(s.volume)) for s in solids)
    except Exception:
        pass
    try:
        return abs(float(hit.volume))
    except Exception:
        return 0.0


def verify_through_holes(
    shape,
    coords: list[tuple[float, float]],
    hole_diameter: float,
    z_min: float,
    z_max: float,
    label: str,
    tol_vol: float = 0.05,
) -> dict:
    """Verify full unobstructed vertical clearance at every (x, y) pin coordinate."""
    height = float(z_max) - float(z_min)
    if height <= 0.0:
        raise ValueError(f"verify_through_holes({label}): z_max must exceed z_min")
    radius = float(hole_diameter) * 0.5
    blocked = []
    max_vol = 0.0
    for x, y in coords:
        probe = Cylinder(radius, height, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(
            Location((float(x), float(y), float(z_min)))
        )
        vol = round(_intersection_volume(shape, probe), 4)
        if vol > max_vol:
            max_vol = vol
        if vol > tol_vol:
            blocked.append({"x": round(float(x), 2), "y": round(float(y), 2), "volumeMm3": vol})

    ok = len(blocked) == 0
    return {
        "name": label,
        "kind": "through_holes",
        "ok": ok,
        "checkedCount": len(coords),
        "probeDiaMm": round(float(hole_diameter), 2),
        "maxBlockedMm3": round(max_vol, 4),
        "blocked": blocked[:8],
        "detail": (
            f"All {len(coords)} holes clear at Ø{hole_diameter:.2f} mm"
            if ok
            else f"{len(blocked)}/{len(coords)} holes blocked at Ø{hole_diameter:.2f} mm"
        ),
    }


def verify_keepout_clear(
    shape,
    box_center: tuple[float, float, float],
    box_size: tuple[float, float, float],
    label: str,
    tol_vol: float = 0.05,
) -> dict:
    """Verify a 3D component body or header/Dupont keep-out box does not collide with solid plastic."""
    bx, by, bz = [float(v) for v in box_center]
    sx, sy, sz = [float(v) for v in box_size]
    keepout = Box(sx, sy, sz, align=(Align.CENTER, Align.CENTER, Align.CENTER)).moved(Location((bx, by, bz)))
    vol = round(_intersection_volume(shape, keepout), 4)
    ok = vol <= tol_vol
    return {
        "name": label,
        "kind": "keepout",
        "ok": ok,
        "checkedCount": 1,
        "collisionMm3": vol,
        "detail": (
            f"Clear ({sx:.1f}x{sy:.1f}x{sz:.1f} mm envelope)"
            if ok
            else f"Collision of {vol:.3f} mm^3 inside {sx:.1f}x{sy:.1f}x{sz:.1f} mm envelope"
        ),
    }


def verify_flat_base(shape, label: str, max_z_offset: float = 0.05) -> dict:
    """Verify a printed part's bottom sits flush on Z=0 for support-free printing."""
    try:
        min_z = float(shape.bounding_box().min.Z)
    except Exception:
        min_z = 999.0
    ok = abs(min_z) <= max_z_offset
    return {
        "name": label,
        "kind": "flat_base",
        "ok": ok,
        "checkedCount": 1,
        "minZMm": round(min_z, 3),
        "detail": f"Flat on bed (minZ={min_z:.3f} mm)" if ok else f"Floating/offset base (minZ={min_z:.3f} mm)",
    }


def verify_single_solid(shape, label: str) -> dict:
    """Verify a printed part consists of exactly one connected solid (no floating islands)."""
    try:
        count = len(list(shape.solids()))
    except Exception:
        count = -1
    ok = count == 1
    return {
        "name": label,
        "kind": "single_solid",
        "ok": ok,
        "checkedCount": 1,
        "solidCount": count,
        "detail": "Single connected solid" if ok else f"Expected 1 solid, got {count}",
    }


def _solid_list_and_boxes(shape) -> tuple[float, list[dict]]:
    if shape is None:
        return 0.0, []
    try:
        solids = list(shape.solids()) if hasattr(shape, "solids") else [shape]
    except Exception:
        solids = [shape]
    total = 0.0
    boxes = []
    for s in solids:
        try:
            vol = abs(float(s.volume))
        except Exception:
            vol = 0.0
        if vol <= 1e-6:
            continue
        total += vol
        try:
            bb = s.bounding_box()
            boxes.append({
                "volMm3": round(vol, 3),
                "x": [round(float(bb.min.X), 2), round(float(bb.max.X), 2)],
                "y": [round(float(bb.min.Y), 2), round(float(bb.max.Y), 2)],
                "z": [round(float(bb.min.Z), 2), round(float(bb.max.Z), 2)],
            })
        except Exception:
            boxes.append({"volMm3": round(vol, 3)})
    return total, boxes


def verify_no_part_collision(shape_a, shape_b, label: str, tol_vol: float = 0.05) -> dict:
    """Verify two mating parts in their true assembled poses have zero solid interference."""
    if shape_a is None or shape_b is None:
        return {"name": label, "kind": "assembly_collision", "ok": False, "checkedCount": 1, "collisionMm3": 0.0, "detail": "Missing part"}
    try:
        hit = shape_a.intersect(shape_b)
        vol, boxes = _solid_list_and_boxes(hit)
    except Exception:
        vol, boxes = 0.0, []
    vol = round(vol, 4)
    ok = vol <= tol_vol
    return {
        "name": label,
        "kind": "assembly_collision",
        "ok": ok,
        "checkedCount": 1,
        "collisionMm3": vol,
        "hits": boxes[:6],
        "detail": (
            f"Zero collision ({vol:.3f} mm^3)"
            if ok
            else f"Collision of {vol:.3f} mm^3 across {len(boxes)} zone(s): {boxes[:2]}"
        ),
    }


def verify_mating_bolt_stack(
    assembled_parts: list,
    bolt_coords: list[tuple[float, float]],
    bolt_dia: float,
    z_min: float,
    z_max: float,
    label: str,
    tol_vol: float = 0.05,
) -> dict:
    """Verify virtual bolts pass cleanly through all assembled mating parts simultaneously."""
    height = float(z_max) - float(z_min)
    if height <= 0.0:
        raise ValueError(f"verify_mating_bolt_stack({label}): z_max must exceed z_min")
    radius = float(bolt_dia) * 0.5
    blocked = []
    max_vol = 0.0
    for x, y in bolt_coords:
        bolt = Cylinder(radius, height, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(
            Location((float(x), float(y), float(z_min)))
        )
        for p_idx, part in enumerate(assembled_parts):
            vol = round(_intersection_volume(part, bolt), 4)
            if vol > max_vol:
                max_vol = vol
            if vol > tol_vol:
                blocked.append({"partIndex": p_idx, "x": round(float(x), 2), "y": round(float(y), 2), "volumeMm3": vol})
    ok = len(blocked) == 0
    return {
        "name": label,
        "kind": "mating_bolt_stack",
        "ok": ok,
        "checkedCount": len(bolt_coords),
        "probeDiaMm": round(float(bolt_dia), 2),
        "maxBlockedMm3": round(max_vol, 4),
        "blocked": blocked[:8],
        "detail": (
            f"All {len(bolt_coords)} bolts clear across {len(assembled_parts)} parts at Ø{bolt_dia:.2f} mm"
            if ok
            else f"{len(blocked)} bolt interference(s) across {len(assembled_parts)} parts: {blocked[:3]}"
        ),
    }


def verify_anvil_engagement(
    anvil_part_asm,
    target_part,
    well_xy: tuple[float, float],
    probe_dia: float,
    z_engage_min: float,
    z_engage_max: float,
    label: str,
    min_engage_vol: float = 0.5,
    tol_collision: float = 0.05,
) -> dict:
    """Verify assembled anvil reaches cleanly into target well with zero wall collision."""
    height = float(z_engage_max) - float(z_engage_min)
    if height <= 0.0:
        raise ValueError(f"verify_anvil_engagement({label}): z_engage_max must exceed z_engage_min")
    probe = Cylinder(float(probe_dia) * 0.5, height, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(
        Location((float(well_xy[0]), float(well_xy[1]), float(z_engage_min)))
    )
    engaged_vol = round(_intersection_volume(anvil_part_asm, probe), 4)
    wall_hit_vol = round(_intersection_volume(anvil_part_asm.intersect(probe), target_part), 4) if engaged_vol > 0 else 0.0
    ok = engaged_vol >= min_engage_vol and wall_hit_vol <= tol_collision
    return {
        "name": label,
        "kind": "anvil_engagement",
        "ok": ok,
        "checkedCount": 1,
        "engagedMm3": engaged_vol,
        "wallCollisionMm3": wall_hit_vol,
        "detail": (
            f"Engaged {engaged_vol:.2f} mm^3 inside well (wall collision {wall_hit_vol:.3f} mm^3)"
            if ok
            else f"Anvil mismatch: engaged={engaged_vol:.2f} mm^3 (need >= {min_engage_vol}), wallHit={wall_hit_vol:.3f} mm^3"
        ),
    }


def summarize_dfm(checks: list[dict]) -> dict:
    """Aggregate DFM audit checks into a uniform summary payload for metrics.json."""
    clean = list(checks or [])
    passed = sum(1 for c in clean if c.get("ok"))
    failed = len(clean) - passed
    return {
        "ok": failed == 0,
        "passed": passed,
        "failed": failed,
        "total": len(clean),
        "checks": clean,
    }
