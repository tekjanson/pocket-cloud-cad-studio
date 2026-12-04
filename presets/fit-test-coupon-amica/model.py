"""Compact, labeled Hardware Fit-Test & Solderless Pogo/Foil Junction Coupon (NodeMCU Amica v2).

Every station tests real bench hardware tolerances + solderless clamping joints with
unified debossed identification matching the main `aa-home-remote-6btn` assembly, AND runs
automated build123d B-Rep DFM checks (flat base, single solid, through-holes, keepouts).
"""

from __future__ import annotations

from build123d import (
    Align,
    BuildPart,
    BuildSketch,
    Circle,
    Color,
    Compound,
    Cone,
    Location,
    Locations,
    Mode,
    Plane,
    Rectangle,
    RectangleRounded,
    extrude,
)
from cad_labels import engrave_flipped_labels, engrave_top_labels
from dfm_audit import (
    summarize_dfm,
    verify_flat_base,
    verify_keepout_clear,
    verify_single_solid,
    verify_through_holes,
)

BOARD_W = 102.0
BOARD_L = 80.0
BOARD_R = 4.5

# Station MCU: NodeMCU Amica v2 (30-pin ESP8266, 22.86 mm = 0.9" row spacing, 15 pins/side)
MCU_CX = -22.5
MCU_CY = 24.5
MCU_ROW_HALF = 11.43  # 22.86 mm total spacing

# Station KY40: KY-040 Right-Angle Rotary Encoder + horizontal 5-pin bay + +3.5mm shaft offset
KY_PCB_CX = 31.5
KY_PCB_CY = 25.0
KY_SHAFT_X = KY_PCB_CX + 3.5
KY_SHAFT_Y = KY_PCB_CY

# Station SW1: Single Captive Tactile 6x6x6mm Switch + Bezel M3 Posts
SW1_POS = (-31.0, -4.5, 6.6, 1.7)
BTN_TEST_POSTS = [(-44.5, -4.5), (-17.5, -4.5)]

# Mid Gauges: 5mm LED, 7x7 PWR switch, 4x Pogo gauge, KY40 threaded collar, M3 gauge, 22 AWG grooves
LED_POCKET_POS = (-4.5, 5.5)
LED_BARREL_POS = (4.0, 5.5, 5.5)
LATCH_POS = (16.5, 5.5)
POGO_GAUGE_Y = 5.5
POGO_GAUGE_SPECS = [(26.5, 1.5), (32.5, 1.7), (38.5, 1.9), (44.5, 2.1)]
M3_GAUGE_SPECS = [(-6.0, -4.2, 2.8), (0.0, -4.2, 3.0), (6.0, -4.2, 3.3)]
DIAL_COLLAR_POS = (-2.0, -13.5)
CH_GAUGE_SPECS = [(35.5, 0.8, 1.4), (35.5, -1.5, 1.6)]

# Station AA: Single Horizontal AA Battery Bay (15.4 x 54.0 mm clear horizontal cavity)
AA_CX = -20.5
AA_CY = -29.5
AA_CLEAR_L = 54.0
AA_CLEAR_W = 15.4
AA_WALL = 1.8
AA_WALL_H = 16.5

# Station JUNC: Compact Solderless Pogo-Pin & Foil-Clamp Junction Zone (38 x 30 mm, center (+29.5, -22.5))
JUNC_CX = 29.5
JUNC_CY = -22.5
M3_CLAMP_POSTS = [(JUNC_CX - 15.0, JUNC_CY), (JUNC_CX + 15.0, JUNC_CY)]
POGO_BRIDGE_HOLES = [(23.5, -16.5), (35.5, -16.5)]
POGO_PROBE_PADS = [(23.5, -4.5), (35.5, -4.5)]
BUTT_WELL_XY = (22.5, -29.0)
TJUNC_WELL_XY = (36.5, -29.0)


def _mcu_pin_groups() -> tuple[list[tuple[float, float, float]], list[tuple[float, float]]]:
    all_pts = []
    with_dias = []
    for i in range(15):
        px = MCU_CX + (i - 7) * 2.54
        dia = 1.35 if i < 5 else (1.55 if i < 10 else 1.85)
        for sgn in (1.0, -1.0):
            py = MCU_CY + sgn * MCU_ROW_HALF
            all_pts.append((px, py))
            with_dias.append((px, py, dia))
    return with_dias, all_pts


def _build_fit_test_board(deck_h: float, wire_w_mid: float, pogo_bridge_dia: float):
    mcu_pins_dias, _ = _mcu_pin_groups()
    underside_depth = 1.0
    pocket_depth = 1.4

    with BuildPart() as p:
        # Full board solid slab (Z = 0 .. deck_h) with all full-depth through-holes subtracted
        with BuildSketch(Plane.XY):
            RectangleRounded(BOARD_W, BOARD_L, BOARD_R)

            # MCU: All 30 NodeMCU Amica v2 (22.86 mm spacing) through-holes
            for px, py, dia in mcu_pins_dias:
                with Locations((px, py)):
                    Circle(dia * 0.5, mode=Mode.SUBTRACT)

            # SW1: 4 tactile switch leg through-holes + 2 M3 captive bezel anchor posts
            sx, sy, _, leg_dia = SW1_POS
            for lx in (-3.25, 3.25):
                for ly in (-2.25, 2.25):
                    with Locations((sx + lx, sy + ly)):
                        Circle(leg_dia * 0.5, mode=Mode.SUBTRACT)
            for mx, my in BTN_TEST_POSTS:
                with Locations((mx, my)):
                    Circle(1.45, mode=Mode.SUBTRACT)

            # KY40: Through-open horizontal 5-pin Dupont clearance bay + true shaft sight hole
            with Locations((10.5, KY_PCB_CY)):
                RectangleRounded(8.0, 12.6, 1.0, mode=Mode.SUBTRACT)
            with Locations((KY_SHAFT_X, KY_SHAFT_Y)):
                Circle(1.5, mode=Mode.SUBTRACT)

            # LED L3 2 leg holes, LED Ø5.5mm barrel gauge, PWR 7x7 switch 6 pin holes
            for dy in (-1.27, 1.27):
                with Locations((LED_POCKET_POS[0], LED_POCKET_POS[1] + dy)):
                    Circle(0.80, mode=Mode.SUBTRACT)
            with Locations((LED_BARREL_POS[0], LED_BARREL_POS[1])):
                Circle(LED_BARREL_POS[2] * 0.5, mode=Mode.SUBTRACT)
            for dx in (-2.0, 0.0, 2.0):
                for dy in (-2.25, 2.25):
                    with Locations((LATCH_POS[0] + dx, LATCH_POS[1] + dy)):
                        Circle(0.75, mode=Mode.SUBTRACT)

            # DIAL threaded collar bore (Ø 7.8 mm), M3 step gauges, Pogo gauge & bridge holes, M3 clamp anchors
            with Locations(DIAL_COLLAR_POS):
                Circle(3.9, mode=Mode.SUBTRACT)
            for gx, gy, gdia in M3_GAUGE_SPECS:
                with Locations((gx, gy)):
                    Circle(gdia * 0.5, mode=Mode.SUBTRACT)
            for px, dia in POGO_GAUGE_SPECS:
                with Locations((px, POGO_GAUGE_Y)):
                    Circle(dia * 0.5, mode=Mode.SUBTRACT)
            for px, py in POGO_BRIDGE_HOLES:
                with Locations((px, py)):
                    Circle(pogo_bridge_dia * 0.5, mode=Mode.SUBTRACT)
            for px, py in POGO_PROBE_PADS:
                with Locations((px, py)):
                    Circle(1.2, mode=Mode.SUBTRACT)
            for mx, my in M3_CLAMP_POSTS:
                with Locations((mx, my)):
                    Circle(1.45, mode=Mode.SUBTRACT)
        extrude(amount=deck_h)

        # Top pockets, wire channels, and foil-clamp junction wells (cut down from top surface)
        with BuildSketch(Plane.XY.offset(deck_h - pocket_depth)):
            with Locations((MCU_CX, MCU_CY)):
                RectangleRounded(49.0, 26.2, 1.2)
            with Locations((-48.5, MCU_CY)):
                Rectangle(7.0, 12.0)

            with Locations((SW1_POS[0], SW1_POS[1])):
                RectangleRounded(SW1_POS[2], SW1_POS[2], 0.5)

            with Locations((KY_PCB_CX, KY_PCB_CY)):
                RectangleRounded(32.0, 20.0, 1.2)
            for k in range(5):
                wy = KY_PCB_CY + (k - 2) * 2.54
                with Locations((4.8, wy)):
                    Rectangle(3.6, wire_w_mid)

            with Locations(LED_POCKET_POS):
                Circle(3.0)
            with Locations(LATCH_POS):
                RectangleRounded(7.5, 7.5, 0.6)

            # Foil-clamp Butt-Splice Well (Ø 6.6 mm) + wire grooves
            with Locations(BUTT_WELL_XY):
                Circle(3.3)
            with Locations((BUTT_WELL_XY[0] - 5.0, BUTT_WELL_XY[1])):
                Rectangle(8.0, wire_w_mid)
            with Locations((BUTT_WELL_XY[0] + 4.5, BUTT_WELL_XY[1])):
                Rectangle(7.0, wire_w_mid)

            # Foil-clamp 3-Way T-Junction Well (Ø 7.4 mm) + wire grooves
            with Locations(TJUNC_WELL_XY):
                Circle(3.7)
            with Locations((TJUNC_WELL_XY[0] - 4.5, TJUNC_WELL_XY[1])):
                Rectangle(7.0, wire_w_mid)
            with Locations((TJUNC_WELL_XY[0] + 5.5, TJUNC_WELL_XY[1])):
                Rectangle(10.0, wire_w_mid)
            with Locations((TJUNC_WELL_XY[0], TJUNC_WELL_XY[1] - 6.0)):
                Rectangle(wire_w_mid, 11.0)

            # Board orientation key notch for P2 CLAMP (+Y edge of clamp zone)
            with Locations((JUNC_CX, JUNC_CY + 13.5)):
                Rectangle(6.4, 1.5)

            # 22 AWG channel width step gauges (1.4 / 1.6 mm)
            for cx, cy, cw in CH_GAUGE_SPECS:
                with Locations((cx, cy)):
                    Rectangle(16.0, cw)
        extrude(amount=pocket_depth + 0.1, mode=Mode.SUBTRACT)

        # Pinch retention nubs inside the 22 AWG channel gauges
        with BuildSketch(Plane.XY.offset(deck_h - pocket_depth)):
            for cx, cy, cw in CH_GAUGE_SPECS:
                for ox, side in ((-4.5, 1.0), (0.0, -1.0), (4.5, 1.0)):
                    with Locations((cx + ox, cy + side * (cw * 0.45))):
                        Circle(0.25)
        extrude(amount=pocket_depth)

        # Underside bare-wire routes connecting bottom of pogo bridge -> multimeter probe holes
        with BuildSketch(Plane.XY):
            for px, py_end in POGO_PROBE_PADS:
                py_start = POGO_BRIDGE_HOLES[0][1]
                with Locations((px, (py_start + py_end) * 0.5)):
                    Rectangle(wire_w_mid, abs(py_end - py_start) + 1.6)
        extrude(amount=underside_depth, mode=Mode.SUBTRACT)

        # Station AA: Single Horizontal AA Battery Bay walls (Z = deck_h .. deck_h + AA_WALL_H)
        outer_aa_l = AA_CLEAR_L + 2.0 * AA_WALL
        outer_aa_w = AA_CLEAR_W + 2.0 * AA_WALL
        with BuildSketch(Plane.XY.offset(deck_h)):
            with Locations((AA_CX, AA_CY)):
                RectangleRounded(outer_aa_l, outer_aa_w, 2.0)
                Rectangle(AA_CLEAR_L, AA_CLEAR_W, mode=Mode.SUBTRACT)
            for sx in (AA_CX - AA_CLEAR_L * 0.5 - AA_WALL * 0.5, AA_CX + AA_CLEAR_L * 0.5 + AA_WALL * 0.5):
                with Locations((sx, AA_CY)):
                    Rectangle(AA_WALL + 1.0, 2.6, mode=Mode.SUBTRACT)
        extrude(amount=AA_WALL_H)

        # Crisp debossed labels on pocket floors & top deck (matching aa-home-remote-6btn taxonomy)
        engrave_top_labels(
            deck_h - pocket_depth,
            [
                (-22.5, 28.5, "JIG MCU", 3.6),
                (-39.0, 24.5, "USB", 3.2),
                (-35.0, 19.5, "1.4", 3.2),
                (-22.5, 19.5, "1.6", 3.2),
                (-10.0, 19.5, "1.8", 3.2),
                (23.5, 25.0, "KY40", 3.4),
            ],
            depth=0.40,
        )
        engrave_top_labels(
            deck_h,
            [
                (-43.5, 4.2, "P1 JIG", 3.0),
                (31.5, 37.6, "KY40", 3.2),
                (10.5, 34.5, "PINS", 3.0),
                (-31.0, 4.2, "SW1", 3.4),
                (-31.0, -13.2, "M3", 3.0),
                (-41.0, -29.5, "-", 5.0),
                (-20.5, -29.5, "AA", 4.8),
                (0.0, -29.5, "+", 5.0),
                (0.0, 0.5, "LED", 3.0),
                (16.5, 11.2, "PWR", 3.0),
                (35.5, 10.2, "PG 1.5-2.1", 3.0),
                (11.5, -4.2, "M3", 2.8),
                (-2.0, -7.8, "DIAL", 2.8),
                (29.5, -4.5, "PG", 2.4),
                (21.0, 0.8, "W14", 2.5),
                (21.0, -1.5, "W16", 2.5),
                (29.5, -12.0, "KEY", 2.8),
                (22.5, -35.2, "J-B", 2.8),
                (43.5, -34.8, "J-T", 2.8),
            ],
            depth=0.45,
        )

    return p.part


def _build_clamp_cap_anvil():
    """Part 2: Compact M3-bolted clamp cap with +1.0mm foil-compression anvils & pogo bridge."""
    cap_w = 38.0
    cap_l = 30.0
    cap_h = 3.4
    boss_h = 1.0

    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(cap_w, cap_l, 3.5)
            for mx in (-15.0, 15.0):
                with Locations((mx, 0.0)):
                    Circle(1.70, mode=Mode.SUBTRACT)
        extrude(amount=cap_h)

        # Raised anvil bosses (align onto Butt/T-junction & key notch after 180° X-roll onto JUNC)
        with BuildSketch(Plane.XY.offset(cap_h)):
            with Locations((-7.0, 6.5)):
                Circle(2.8)
            with Locations((7.0, 6.5)):
                Circle(3.2)
            with Locations((0.0, -13.5)):
                Rectangle(5.8, 1.1)
        extrude(amount=boss_h)

        # Shallow foil/wire bridge groove across pogo tip line
        with BuildSketch(Plane.XY.offset(cap_h - 0.6)):
            with Locations((0.0, -6.0)):
                Rectangle(16.0, 2.8)
        extrude(amount=0.7, mode=Mode.SUBTRACT)

        engrave_flipped_labels(
            0.0,
            [
                (0.0, 10.2, "KEY^", 3.0),
                (0.0, 1.5, "P2 CLAMP", 3.4),
                (-7.0, -8.5, "J-B", 3.2),
                (7.0, -8.5, "J-T", 3.2),
            ],
            depth=0.45,
        )

    return p.part


def _add_capsule_segment(x0: float, y0: float, x1: float, y1: float, width: float):
    """Draw a rounded axis-aligned beam segment inside the active 2D BuildSketch."""
    cx = (x0 + x1) * 0.5
    cy = (y0 + y1) * 0.5
    w = abs(x1 - x0) + width
    h = abs(y1 - y0) + width
    with Locations((cx, cy)):
        RectangleRounded(w, h, width * 0.45)


def _build_button_flex_test():
    """Part 3: Single Captive-Frame Tactile Button Matrix (P4 BTN) for SW1."""
    flex_w = 31.6
    flex_l = 24.8
    frame_h = 1.2
    arm_w = 1.65

    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(flex_w, flex_l, 2.2)
            RectangleRounded(18.8, 21.2, 1.2, mode=Mode.SUBTRACT)
            for nx in (-13.4, 13.4):
                with Locations((nx, 0.0)):
                    Rectangle(5.6, 9.0, mode=Mode.SUBTRACT)

            Circle(8.2)  # Ø 16.4 mm captive anti-pop flange
            for sgn in (1.0, -1.0):
                _add_capsule_segment(-4.0 * sgn, 6.2 * sgn, -7.2 * sgn, 6.2 * sgn, arm_w)
                _add_capsule_segment(-7.2 * sgn, 6.2 * sgn, -7.2 * sgn, 8.9 * sgn, arm_w)
                _add_capsule_segment(-7.2 * sgn, 8.9 * sgn, -3.6 * sgn, 8.9 * sgn, arm_w)
                _add_capsule_segment(-3.6 * sgn, 8.9 * sgn, -3.6 * sgn, 11.4 * sgn, arm_w)
        extrude(amount=frame_h)

        # Ø 14.0 mm barrel (Z = 1.2..3.2) + 0.4 mm top chamfer crown (Z = 3.2..3.6) + raised '+' (3.6..4.4)
        with BuildSketch(Plane.XY.offset(frame_h)):
            Circle(7.0)
        extrude(amount=2.0)

        with Locations((0.0, 0.0, 3.2)):
            Cone(bottom_radius=7.0, top_radius=6.6, height=0.4, align=(Align.CENTER, Align.CENTER, Align.MIN))

        with BuildSketch(Plane.XY.offset(3.6)):
            Rectangle(6.0, 1.5)
            Rectangle(1.5, 6.0)
        extrude(amount=0.8)

        engrave_flipped_labels(
            0.0,
            [(0.0, 2.3, "P4", 3.4), (0.0, -2.3, "SW1", 3.4)],
            depth=0.35,
        )

    return p.part


def _build_button_bezel_test():
    """Part 4: Mating Captive Faceplate Bezel (P5 FACE, Ø 14.8mm bore, 4.6mm standoff skirt)."""
    bezel_w = 35.2
    bezel_l = 28.4
    face_h = 1.6
    pocket_h = 1.2
    standoff_h = 4.6

    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(bezel_w, bezel_l, 3.0)
            Circle(7.4, mode=Mode.SUBTRACT)
            for mx in (-13.5, 13.5):
                with Locations((mx, 0.0)):
                    Circle(1.60, mode=Mode.SUBTRACT)
        extrude(amount=face_h)

        with BuildSketch(Plane.XY.offset(face_h)):
            RectangleRounded(bezel_w, bezel_l, 3.0)
            RectangleRounded(32.0, 25.2, 2.0, mode=Mode.SUBTRACT)
            for mx in (-14.25, 14.25):
                with Locations((mx, 0.0)):
                    Rectangle(6.7, 8.4)
            for mx in (-13.5, 13.5):
                with Locations((mx, 0.0)):
                    Circle(1.60, mode=Mode.SUBTRACT)
        extrude(amount=pocket_h)

        with BuildSketch(Plane.XY.offset(face_h + pocket_h)):
            RectangleRounded(bezel_w, bezel_l, 3.0)
            RectangleRounded(30.4, 23.6, 1.6, mode=Mode.SUBTRACT)
            for mx in (-14.25, 14.25):
                with Locations((mx, 0.0)):
                    Rectangle(6.7, 8.4)
            for mx in (-13.5, 13.5):
                with Locations((mx, 0.0)):
                    Circle(1.60, mode=Mode.SUBTRACT)
        extrude(amount=standoff_h)

        engrave_flipped_labels(
            0.0,
            [(0.0, 10.8, "P5 FACE", 3.4), (0.0, -10.8, "SW1", 3.4)],
            depth=0.45,
        )

    return p.part


def _tag(shape, label: str, rgba: tuple[float, float, float, float]):
    shape.label = label
    shape.color = Color(*rgba)
    return shape


def build(params):
    deck_h = float(params.get("deck_thickness", 2.8))
    wire_w_mid = float(params.get("wire_channel_mid", 1.5))
    pogo_dia = float(params.get("pogo_test_dia", 1.7))

    p_board = _build_fit_test_board(deck_h, wire_w_mid, pogo_dia)
    p_cap = _build_clamp_cap_anvil()
    p_flex = _build_button_flex_test()
    p_bezel = _build_button_bezel_test()

    _, mcu_all_pts = _mcu_pin_groups()
    sw_pts = [(SW1_POS[0] + lx, SW1_POS[1] + ly) for lx in (-3.25, 3.25) for ly in (-2.25, 2.25)]
    latch_pts = [(LATCH_POS[0] + dx, LATCH_POS[1] + dy) for dx in (-2.0, 0.0, 2.0) for dy in (-2.25, 2.25)]
    led_leg_pts = [(LED_POCKET_POS[0], LED_POCKET_POS[1] + dy) for dy in (-1.27, 1.27)]
    pogo_gauge_pts = [(px, POGO_GAUGE_Y) for px, _ in POGO_GAUGE_SPECS]
    btn_local_align = [(-13.5, 0.0), (13.5, 0.0)]

    checks = [
        verify_flat_base(p_board, "fit_test_board flat bottom (Z=0)"),
        verify_flat_base(p_cap, "clamp_cap_anvil flat bottom (Z=0)"),
        verify_flat_base(p_flex, "button_flex_test flat bottom (Z=0)"),
        verify_flat_base(p_bezel, "button_bezel_test flat bottom (Z=0)"),
        verify_single_solid(p_board, "fit_test_board single solid"),
        verify_single_solid(p_cap, "clamp_cap_anvil single solid"),
        verify_single_solid(p_flex, "button_flex_test single solid"),
        verify_single_solid(p_bezel, "button_bezel_test single solid"),
        verify_through_holes(p_board, mcu_all_pts, 1.25, -0.5, deck_h + 1.0, "NodeMCU Amica v2 (30 pins @ 22.86mm)"),
        verify_through_holes(p_board, sw_pts, 1.40, -0.5, deck_h + 1.0, "SW1 Tactile Switch (all 4 legs unobstructed)"),
        verify_through_holes(p_board, latch_pts, 1.40, -0.5, deck_h + 1.0, "PWR 7x7 Switch (all 6 pins unobstructed)"),
        verify_through_holes(p_board, [(LED_BARREL_POS[0], LED_BARREL_POS[1])], 5.2, -0.5, deck_h + 1.0, "5mm LED barrel gauge"),
        verify_through_holes(p_board, led_leg_pts, 1.45, -0.5, deck_h + 1.0, "5mm LED flanged pocket (2 leg holes)"),
        verify_through_holes(p_board, [DIAL_COLLAR_POS], 7.5, -0.5, deck_h + 1.0, "KY-040 threaded collar gauge (Ø 7.8mm)"),
        verify_through_holes(p_board, pogo_gauge_pts, 1.35, -0.5, deck_h + 1.0, "Pogo Pin stepped gauge (4 holes)"),
        verify_through_holes(p_board, POGO_BRIDGE_HOLES, 1.40, -0.5, deck_h + 1.0, "Solderless Pogo Bridge (2 holes)"),
        verify_through_holes(p_board, M3_CLAMP_POSTS, 2.75, -0.5, deck_h + 1.0, "P2 CLAMP M3 Anchor Holes"),
        verify_through_holes(p_board, BTN_TEST_POSTS, 2.75, -0.5, deck_h + 1.0, "SW1 Captive Bezel M3 Posts"),
        verify_through_holes(p_flex, btn_local_align, 4.8, -0.5, 2.0, "P4 BTN M3 boss keyway clearance"),
        verify_through_holes(p_bezel, btn_local_align, 3.0, -0.5, 8.0, "P5 FACE M3 alignment holes"),
        verify_through_holes(p_bezel, [(0.0, 0.0)], 14.4, -0.5, 2.5, "P5 FACE button bore (Ø 14.8mm)"),
        verify_keepout_clear(
            p_board,
            (AA_CX, AA_CY, deck_h + 7.5),
            (52.0, 14.8, 14.5),
            "Single AA cell body envelope (52x14.8x14.5mm)",
        ),
        verify_keepout_clear(
            p_board,
            (10.5, KY_PCB_CY, deck_h * 0.5),
            (6.8, 11.4, deck_h + 1.0),
            "KY-040 horizontal 5-pin + Dupont bay open through",
        ),
        verify_keepout_clear(
            p_board,
            (MCU_CX, MCU_CY, deck_h - 0.5),
            (48.3, 25.4, 0.8),
            "NodeMCU Amica v2 PCB envelope (48.3x25.4mm)",
        ),
    ]
    dfm = summarize_dfm(checks)

    origin_loc = Location((0.0, 0.0, 0.0))
    cap_loc = Location((-32.0, -60.0, 0.0))
    flex_loc = Location((12.0, -60.0, 0.0))
    bezel_loc = Location((52.0, -60.0, 0.0))
    part_compound = Compound(
        children=[
            p_board.moved(origin_loc),
            p_cap.moved(cap_loc),
            p_flex.moved(flex_loc),
            p_bezel.moved(bezel_loc),
        ]
    )
    preview_compound = Compound(
        children=[
            _tag(p_board.moved(origin_loc), "layer__fit_test_board", (0.28, 0.58, 0.88, 1.0)),
            _tag(p_cap.moved(cap_loc), "layer__clamp_cap_anvil", (0.16, 0.78, 0.62, 1.0)),
            _tag(p_flex.moved(flex_loc), "layer__button_flex_test", (0.94, 0.58, 0.16, 1.0)),
            _tag(p_bezel.moved(bezel_loc), "layer__button_bezel_test", (0.82, 0.28, 0.52, 1.0)),
        ]
    )

    return {
        "part": part_compound,
        "preview": preview_compound,
        "parts": {
            "fit_test_board": p_board,
            "clamp_cap_anvil": p_cap,
            "button_flex_test": p_flex,
            "button_bezel_test": p_bezel,
        },
        "dfm": dfm,
        "notes": [
            f"Compact Labeled Fit-Test Kit 102x80mm ({len(dfm['checks'])} DFM checks: {dfm['passed']}/{dfm['total']} PASS)",
            "Labeled P1 JIG / P2 CLAMP / P4 BTN / P5 FACE matching aa-home-remote-6btn assembly labels",
            "Stations: 30-pin Amica MCU, KY40 + PINS, SW1 captive bezel+flex, AA, LED, PWR, DIAL, PG, J-B/J-T",
        ],
    }
