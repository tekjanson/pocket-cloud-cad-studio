"""Parametric Easy-Access Tablet Charging Wall Mount (build123d).

Default dimensions fit a standard 12-inch landscape tablet:
- Width: 290.85 mm | Height: 202.04 mm | Thickness: 7.0 mm
- Dual USB-C cutouts on lower left & right edges (~28 mm from bottom edge)
- Open-top cradle leaves upper edges clear for buttons and 1-handed lift-out
"""

from build123d import (
    Align,
    Axis,
    Box,
    BuildPart,
    BuildSketch,
    Color,
    Compound,
    Cone,
    Cylinder,
    Locations,
    Mode,
    Plane,
    Polygon,
    Rectangle,
    RectangleRounded,
    SlotOverall,
    extrude,
    fillet,
)


def _dovetail_tab(back_t: float, z0: float, z1: float, expand: float = 0.0):
    """Trapezoidal dovetail tongue along Y in [0, back_t] centered at X=0."""
    neck_half = 5.5 + expand
    tip_half = 8.5 + expand
    tab_x = 9.0 + expand
    pts = [
        (-0.5, -neck_half),
        (tab_x, -tip_half),
        (tab_x, tip_half),
        (-0.5, neck_half),
    ]
    with BuildPart() as p:
        with BuildSketch(Plane.XY.offset(z0)):
            # Map sketch X -> X, sketch Y -> Z? Wait: Plane.XZ maps X->X, Y->Z, normal=-Y
            pass
    # Build directly on Plane.XZ? Easier: sketch on Plane.XY then extrude Z, wait:
    # We want the dovetail neck along X and thickness along Y (or width along Z, depth along X)!
    # A tongue extending +X across X=0 with wider head in Z (Z-dovetail locked against pull in X):
    with BuildPart() as tab:
        with BuildSketch(Plane.XZ.offset(0)):
            Polygon(*pts, align=None)
        extrude(amount=-back_t)  # Plane.XZ normal is -Y; negative extrude goes +Y [0 .. back_t]
    # Now Polygon was in X-Z where X=tab_x, Z=tip_half! Shift Z to center of [z0, z1]
    z_mid = (z0 + z1) * 0.5
    # Wait: scale height to match z1 - z0 cleanly by constructing exact Z coords
    pts_xz = [
        (-0.5, z0 + 2.5 - expand),
        (tab_x, z0 - expand),
        (tab_x, z1 + expand),
        (-0.5, z1 - 2.5 + expand),
    ]
    with BuildPart() as exact_tab:
        with BuildSketch(Plane.XZ):
            Polygon(*pts_xz, align=None)
        extrude(amount=-back_t)
    return exact_tab.part


def build(params):
    tablet_w = float(params.get("tablet_width", 290.85))
    tablet_h = float(params.get("tablet_height", 202.04))
    tablet_t = float(params.get("tablet_thickness", 7.0))
    clearance = float(params.get("clearance", 1.2))
    cradle_h = float(params.get("cradle_height", 128.0))
    back_t = float(params.get("back_thickness", 5.0))
    side_wall = float(params.get("side_wall", 5.5))
    bottom_t = float(params.get("bottom_thickness", 6.0))
    front_lip = float(params.get("front_lip", 11.0))
    flare = float(params.get("lead_in_flare", 6.0))
    usb_side = str(params.get("usb_side", "right")).lower().strip()
    screw_d = float(params.get("screw_diameter", 4.5))
    split_for_bed = bool(params.get("split_for_bed", False))
    show_tablet = bool(params.get("show_tablet_preview", True))

    inner_w = tablet_w + 2.0 * clearance
    outer_w = inner_w + 2.0 * side_wall
    slot_d = tablet_t + 2.0 * clearance
    front_t = 4.0
    total_d = back_t + slot_d + front_t

    # Clamp safe geometry bounds
    cradle_h = max(80.0, min(cradle_h, tablet_h - 32.0))
    front_lip = max(5.0, min(front_lip, 24.0))

    with BuildPart() as mount:
        # 1. Rounded Backplate (Y: 0 .. back_t)
        with BuildSketch(Plane.XZ):
            with Locations((0, cradle_h * 0.5)):
                RectangleRounded(outer_w, cradle_h, radius=8.0)
        extrude(amount=-back_t)  # extrudes +Y from 0 to back_t

        # 2. Bottom Shelf (Y: 0 .. total_d, Z: 0 .. bottom_t)
        with Locations((0, total_d * 0.5, bottom_t * 0.5)):
            Box(outer_w, total_d, bottom_t)

        # 3. Left & Right Side Rails (Y: back_t .. total_d, Z: 0 .. cradle_h)
        rail_x = inner_w * 0.5 + side_wall * 0.5
        rail_y = back_t + (slot_d + front_t) * 0.5
        with Locations((-rail_x, rail_y, cradle_h * 0.5), (rail_x, rail_y, cradle_h * 0.5)):
            Box(side_wall, slot_d + front_t, cradle_h)

        # 4. Left & Right Front Retaining Lips (Y: back_t + slot_d .. total_d)
        lip_y = back_t + slot_d + front_t * 0.5
        lip_lx = -inner_w * 0.5 + front_lip * 0.5
        lip_rx = inner_w * 0.5 - front_lip * 0.5
        with Locations((lip_lx, lip_y, cradle_h * 0.5), (lip_rx, lip_y, cradle_h * 0.5)):
            Box(front_lip, front_t, cradle_h)

        # 5. Bottom Front Retention Lip with Wide Ergonomic Thumb-Lift Scoop
        bottom_lip_h = bottom_t + 16.0
        with Locations((0, lip_y, bottom_lip_h * 0.5)):
            Box(inner_w, front_t, bottom_lip_h)

        # Wide rounded thumb scoop in bottom front lip (center X=0, leaves 5mm lower lip + 16mm wings)
        with BuildSketch(Plane.XZ.offset(-(back_t + slot_d - 1.0))):
            with Locations((0, bottom_t + 19.0)):
                RectangleRounded(128.0, 28.0, radius=12.0)
        extrude(amount=-(front_t + 4.0), mode=Mode.SUBTRACT)

        # 6. Top 45-degree Drop-In Funnel Lead-In Guides (left & right top entry)
        wing_h = flare + 8.0
        for sign in (-1.0, 1.0):
            # Add gentle outer flare shoulder at top of rails, then bevel inner lead-in
            pts_wing = [
                (sign * (inner_w * 0.5), cradle_h - 6.0),
                (sign * (outer_w * 0.5), cradle_h - 6.0),
                (sign * (outer_w * 0.5 + flare), cradle_h + wing_h - 6.0),
                (sign * (inner_w * 0.5 + flare), cradle_h + wing_h - 6.0),
            ]
            with BuildSketch(Plane.XZ.offset(-back_t)):
                Polygon(*pts_wing, align=None)
            extrude(amount=-(slot_d + front_t))

            # Bevel inner rail corner at top entry so tablet glides straight in
            bevel_pts = [
                (sign * (inner_w * 0.5 - 0.5), cradle_h - flare),
                (sign * (inner_w * 0.5 + flare + 1.0), cradle_h + 1.0),
                (sign * (inner_w * 0.5 - 0.5), cradle_h + 1.0),
            ]
            with BuildSketch(Plane.XZ.offset(-(back_t - 0.5))):
                Polygon(*bevel_pts, align=None)
            extrude(amount=-(slot_d + front_t + 1.5), mode=Mode.SUBTRACT)

        # 7. Side USB-C Charging Cutout Window(s)
        # Tablet USB-C port sits ~32 mm above bottom edge of frame
        usb_z_center = bottom_t + 32.0
        usb_win_h = 44.0
        sides = ["left", "right"] if usb_side == "both" else ([usb_side] if usb_side in ("left", "right") else ["right"])
        for s in sides:
            sx = (inner_w * 0.5 + side_wall * 0.5) if s == "right" else -(inner_w * 0.5 + side_wall * 0.5)
            with Locations((sx, back_t + (slot_d + front_t) * 0.5, usb_z_center)):
                Box(side_wall + 6.0, slot_d + front_t + 3.0, usb_win_h, mode=Mode.SUBTRACT)
            # Also relieve front lip right around USB-C port for angled/wide plugs
            lip_cut_x = (inner_w * 0.5 - front_lip * 0.5) if s == "right" else -(inner_w * 0.5 - front_lip * 0.5)
            with Locations((lip_cut_x, lip_y, usb_z_center)):
                Box(front_lip + 2.0, front_t + 2.0, usb_win_h, mode=Mode.SUBTRACT)

        # 8. Recessed Rear Cable Routing Channel (sits flush against wall!)
        chan_w = 6.5
        chan_d = min(3.2, max(1.5, back_t - 1.6))
        for s in sides:
            sign = 1.0 if s == "right" else -1.0
            drop_x = sign * 96.0
            # Horizontal run from USB-C edge inward to drop_x
            h_len = abs(outer_w * 0.5 - abs(drop_x)) + chan_w
            h_cx = sign * ((outer_w * 0.5 + abs(drop_x)) * 0.5)
            with Locations((h_cx, chan_d * 0.5 - 0.1, usb_z_center - 8.0)):
                Box(h_len, chan_d + 0.2, chan_w, mode=Mode.SUBTRACT)
            # Vertical drop from horizontal run down to bottom exit (Z=0)
            drop_h = usb_z_center - 8.0 + chan_w * 0.5 + 1.0
            with Locations((drop_x, chan_d * 0.5 - 0.1, drop_h * 0.5 - 0.5)):
                Box(chan_w, chan_d + 0.2, drop_h, mode=Mode.SUBTRACT)

        # 9. Four Countersunk Wall-Mount Screw Holes (away from cable channel & vents)
        screw_locs = [
            (-118.0, 32.0),
            (118.0, 32.0),
            (-118.0, cradle_h - 24.0),
            (118.0, cradle_h - 24.0),
        ]
        csink_r = min(screw_d * 1.05, 5.2)
        csink_depth = min(2.6, back_t * 0.55)
        for sx, sz in screw_locs:
            # Through hole along Y
            with Locations((sx, back_t * 0.5, sz)):
                Cylinder(
                    screw_d * 0.5,
                    back_t + 2.0,
                    rotation=(90, 0, 0),
                    mode=Mode.SUBTRACT,
                )
            # Countersink on +Y face (tablet-facing side) so screw heads stay flush
            with Locations((sx, back_t - csink_depth * 0.5 + 0.05, sz)):
                Cone(
                    bottom_radius=screw_d * 0.5,
                    top_radius=csink_r,
                    height=csink_depth + 0.2,
                    rotation=(-90, 0, 0),
                    mode=Mode.SUBTRACT,
                )

        # 10. Cooling & Filament-Saving Backplate Slots (preserving X=0 center spine)
        vent_xs = [-68.0, -32.0, 32.0, 68.0]
        vent_z = bottom_t + (cradle_h - bottom_t) * 0.52
        vent_len = max(36.0, cradle_h - bottom_t - 42.0)
        with BuildSketch(Plane.XZ.offset(0.5)):
            for vx in vent_xs:
                with Locations((vx, vent_z)):
                    SlotOverall(vent_len, 16.0, rotation=90)
        extrude(amount=-(back_t + 2.0), mode=Mode.SUBTRACT)

    printable_part = mount.part
    printable_part.color = Color(0.18, 0.58, 0.88, 1.0)

    extra_parts = {}
    notes = [
        f"Tablet Mount {tablet_w:.1f}×{tablet_h:.1f}×{tablet_t:.1f}mm",
        f"Open-top cradle {cradle_h:.0f}mm (power & volume clear)",
        f"USB-C access: {usb_side}",
    ]

    if split_for_bed:
        # Interlocking 2-piece dovetail split along X=0 with 0.25 mm tolerance
        tol = 0.25
        tab_male = _dovetail_tab(back_t, 24.0, 52.0, expand=0.0) + _dovetail_tab(back_t, 76.0, 104.0, expand=0.0)
        tab_female = _dovetail_tab(back_t + 0.4, 24.0, 52.0, expand=tol) + _dovetail_tab(back_t + 0.4, 76.0, 104.0, expand=tol)

        with BuildPart() as left_cut:
            with Locations((-outer_w * 0.5 - 20.0, -10.0, -10.0)):
                Box(outer_w * 0.5 + 20.0, total_d + 30.0, cradle_h + 40.0, align=(Align.MIN, Align.MIN, Align.MIN))
        left_half = (printable_part & left_cut.part) + tab_male

        with BuildPart() as right_cut:
            with Locations((0.0, -10.0, -10.0)):
                Box(outer_w * 0.5 + 25.0, total_d + 30.0, cradle_h + 40.0, align=(Align.MIN, Align.MIN, Align.MIN))
        right_half = (printable_part & right_cut.part) - tab_female

        left_half.color = Color(0.18, 0.58, 0.88, 1.0)
        right_half.color = Color(0.14, 0.72, 0.65, 1.0)
        extra_parts = {"left": left_half, "right": right_half}

        # Arrange both halves spaced slightly in Y for single-bed STL, or side-by-side
        left_shifted = left_half.translate((0, 0, 0))
        right_shifted = right_half.translate((-outer_w * 0.5 - 10.0, total_d + 14.0, 0))
        printable_part = Compound(children=[left_shifted, right_shifted])
        notes.append("Split into 2 dovetail halves (fits 220/256mm bed)")

        preview_children = [
            left_half.translate((-6.0, 0, 0)),
            right_half.translate((6.0, 0, 0)),
        ]
        preview_shape = Compound(children=preview_children)
    else:
        preview_children = [printable_part]
        if show_tablet:
            with BuildPart() as ghost:
                with BuildSketch(Plane.XZ.offset(-(back_t + clearance))):
                    with Locations((0, bottom_t + tablet_h * 0.5)):
                        RectangleRounded(tablet_w, tablet_h, radius=8.0)
                extrude(amount=-tablet_t)
            ghost_part = ghost.part
            ghost_part.color = Color(0.32, 0.62, 0.98, 0.32)
            preview_children.append(ghost_part)

            # USB-C plug indicator on active side(s)
            for s in sides:
                px = (inner_w * 0.5 + 10.0) if s == "right" else -(inner_w * 0.5 + 10.0)
                with BuildPart() as plug:
                    with Locations((px, back_t + clearance + tablet_t * 0.5, bottom_t + 32.0)):
                        Box(18.0, 12.0, 6.5)
                plug_part = plug.part
                plug_part.color = Color(0.98, 0.52, 0.12, 0.85)
                preview_children.append(plug_part)

        preview_shape = Compound(children=preview_children)

    return {
        "part": printable_part,
        "preview": preview_shape,
        "parts": extra_parts,
        "notes": notes,
    }
