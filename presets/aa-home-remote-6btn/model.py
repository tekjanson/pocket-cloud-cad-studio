"""AA 6-Button + Rotary Dial Smart Home Remote — 2-Layer Jumper Rapid-Prototyping Board (build123d).

Driven directly by sibling `circuit.json` (single source of truth for pins, components,
labels, colors, enabled flags, and custom jumper nets). Updating a GPIO pin or component
in `circuit.json` automatically moves the carved 3D wire trenches, via holes, 3D GLB wires,
and schematic / assembly guide metadata in lockstep.
"""

import json
import math
from pathlib import Path
from build123d import (
    Align,
    Box,
    BuildPart,
    BuildSketch,
    Circle,
    Color,
    Compound,
    Cone,
    Cylinder,
    Ellipse,
    Location,
    Locations,
    Mode,
    Plane,
    Polygon,
    Rectangle,
    RectangleRounded,
    extrude,
)
from cad_labels import engrave_flipped_labels, engrave_top_labels

# --- Master Mechanical Constants (mm) ---
OUTER_W = 76.0
OUTER_L = 138.0
OUTER_R = 8.0

INNER_W = 71.0
INNER_L = 133.0
INNER_R = 5.8

M3_POSTS = [(-31.5, 62.5), (31.5, 62.5), (-31.5, -62.5), (31.5, -62.5)]

Z_TRAY_H = 17.5
Z_L1_H = 3.2
Z_L1_FLOOR = 1.2
Z_L2_H = 3.8
Z_L2_FLOOR = 1.6
Z_FACE_CAVITY_H = 4.9
Z_FACE_ROOF_H = 1.4
Z_FACE_H = Z_FACE_CAVITY_H + Z_FACE_ROOF_H

BTN_POSITIONS = [
    (-17.0, 8.0),   # BTN1: Top-Left
    (17.0, 8.0),    # BTN2: Top-Right
    (-17.0, -14.0), # BTN3: Mid-Left
    (17.0, -14.0),  # BTN4: Mid-Right
    (-17.0, -36.0), # BTN5: Bot-Left
    (17.0, -36.0),  # BTN6: Bot-Right
]

ESP_CX = 0.0
ESP_CY = 30.5
ESP_ROW_X = 12.7  # +/- 12.7 mm (25.4 mm row spacing)


def esp_pin_y(index: int) -> float:
    """Pin Y coordinate for index 0 (+Y USB end) .. 18 (-Y antenna end)."""
    return 53.36 - index * 2.54


# Complete 38-pin ESP32-WROOM-32 DevKit header map (USB at +Y, antenna toward -Y)
LEFT_HEADER_PINS = [
    "GND", "GPIO23", "GPIO22", "TX0", "RX0", "GPIO21", "GND2", "GPIO19", "GPIO18",
    "GPIO5", "GPIO17", "GPIO16", "GPIO4", "GPIO0", "GPIO2", "GPIO15", "D1", "D0", "CLK",
]
RIGHT_HEADER_PINS = [
    "VIN", "CMD", "D3", "D2", "GPIO13", "GND3", "GPIO12", "GPIO14", "GPIO27",
    "GPIO26", "GPIO25", "GPIO33", "GPIO32", "GPIO35", "GPIO34", "GPIO39", "GPIO36", "EN", "3V3",
]

ESP32_PIN_COORDS: dict[str, tuple[float, float]] = {}
for _i, _name in enumerate(LEFT_HEADER_PINS):
    ESP32_PIN_COORDS[_name] = (-ESP_ROW_X, esp_pin_y(_i))
for _i, _name in enumerate(RIGHT_HEADER_PINS):
    ESP32_PIN_COORDS[_name] = (ESP_ROW_X, esp_pin_y(_i))
# Friendly aliases
ESP32_PIN_COORDS["VP"] = ESP32_PIN_COORDS["GPIO36"]
ESP32_PIN_COORDS["VN"] = ESP32_PIN_COORDS["GPIO39"]
ESP32_PIN_COORDS["5V"] = ESP32_PIN_COORDS["VIN"]

SAFE_SELECTABLE_GPIOS = [
    "GPIO32", "GPIO33", "GPIO25", "GPIO26", "GPIO27", "GPIO14", "GPIO13", "GPIO12",
    "GPIO23", "GPIO22", "GPIO21", "GPIO19", "GPIO18", "GPIO5", "GPIO17", "GPIO16",
    "GPIO4", "GPIO15", "GPIO34", "GPIO35", "GPIO36", "GPIO39",
]

KY040_CENTER = (0.0, 42.0)
LED_CENTER = (-24.5, 42.0)
PWR_SW_CENTER = (31.0, 20.0)
BAT_X = [-23.1, -7.7, 7.7, 23.1]

DEFAULT_NET_PINS = {
    "GND": "GND",
    "VIN": "VIN",
    "3V3": "3V3",
    "VBAT_ADC": "GPIO34",
    "LED": "GPIO21",
    "BTN1": "GPIO32",
    "BTN2": "GPIO33",
    "BTN3": "GPIO25",
    "BTN4": "GPIO26",
    "BTN5": "GPIO27",
    "BTN6": "GPIO14",
    "ENC_CLK": "GPIO18",
    "ENC_DT": "GPIO19",
    "ENC_SW": "GPIO23",
}


def _load_circuit_spec() -> dict:
    cpath = Path(__file__).with_name("circuit.json")
    if cpath.exists():
        try:
            data = json.loads(cpath.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {"components": [], "nets": []}


def _hex_to_rgba(hex_str: str, fallback=(0.55, 0.72, 0.92, 1.0)) -> tuple[float, float, float, float]:
    s = str(hex_str or "").strip().lstrip("#")
    if len(s) == 6:
        try:
            r = int(s[0:2], 16) / 255.0
            g = int(s[2:4], 16) / 255.0
            b = int(s[4:6], 16) / 255.0
            return (r, g, b, 1.0)
        except Exception:
            pass
    return fallback


def _resolve_pin_xy(pin_name: str, fallback_pin: str = "GPIO32") -> tuple[float, float]:
    key = str(pin_name or fallback_pin).strip().upper()
    if key in ESP32_PIN_COORDS:
        return ESP32_PIN_COORDS[key]
    if key.isdigit():
        g = f"GPIO{key}"
        if g in ESP32_PIN_COORDS:
            return ESP32_PIN_COORDS[g]
    return ESP32_PIN_COORDS.get(fallback_pin, (ESP_ROW_X, esp_pin_y(12)))


def _component_map(circuit: dict) -> dict[str, dict]:
    out = {}
    for c in circuit.get("components") or []:
        if isinstance(c, dict) and c.get("id"):
            out[str(c["id"]).upper()] = c
    return out


def _net_map(circuit: dict) -> dict[str, dict]:
    out = {}
    for n in circuit.get("nets") or []:
        if isinstance(n, dict) and n.get("net"):
            out[str(n["net"]).upper()] = n
    return out


def _poly_length_mm(pts: list[tuple[float, float]]) -> float:
    total = 0.0
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        total += math.hypot(x1 - x0, y1 - y0)
    return total


def _route_pin_from_rail(start_xy: tuple[float, float], rail_x: float, target_pin: str, cross_y: float) -> list[tuple[float, float]]:
    """Route cleanly from a component pad -> vertical outer rail -> target ESP32 pin without crossing pins."""
    px, py = _resolve_pin_xy(target_pin)
    same_side = (rail_x < 0 and px < 0) or (rail_x > 0 and px > 0)
    if same_side:
        return [start_xy, (rail_x, start_xy[1]), (rail_x, py), (px, py)]
    opp_rail_x = -rail_x * 0.88 if abs(rail_x) > 22 else (-20.0 if px < 0 else 20.0)
    return [
        start_xy,
        (rail_x, start_xy[1]),
        (rail_x, cross_y),
        (opp_rail_x, cross_y),
        (opp_rail_x, py),
        (px, py),
    ]


def _layer1_traces(circuit: dict) -> list[tuple[str, list[tuple[float, float]]]]:
    """Build Layer 1 (Power / GND / Resistor) wire paths dynamically from circuit.json."""
    nets = _net_map(circuit)
    comps = _component_map(circuit)

    def net_enabled(k: str) -> bool:
        n = nets.get(k)
        return True if n is None else bool(n.get("enabled", True))

    out: list[tuple[str, list[tuple[float, float]]]] = []

    if net_enabled("GND"):
        gnd_bus = [(0.0, 48.0), (0.0, -44.0)]
        gnd_branches = [
            [(BAT_X[0], -5.0), (BAT_X[0], -1.0), (0.0, -1.0)],
            [(0.0, 48.0), (-6.0, 53.36), ESP32_PIN_COORDS["GND"]],
            [(0.0, 40.66), ESP32_PIN_COORDS["GND3"]],
            [(0.0, 31.0), (-4.0, 31.0)],
            [(0.0, 45.0), (-18.0, 45.0), (-24.5, 45.0)],
            [(0.0, 8.0), (-13.75, 10.25)],
            [(0.0, 8.0), (13.75, 10.25)],
            [(0.0, -14.0), (-13.75, -11.75)],
            [(0.0, -14.0), (13.75, -11.75)],
            [(0.0, -36.0), (-13.75, -33.75)],
            [(0.0, -36.0), (13.75, -33.75)],
        ]
        out.append(("GND", gnd_bus))
        for tr in gnd_branches:
            out.append(("GND", tr))

    if net_enabled("VIN"):
        vin_xy = _resolve_pin_xy((nets.get("VIN") or {}).get("espPin", "VIN"), "VIN")
        for tr in (
            [(BAT_X[3], -5.0), (BAT_X[3], 8.0), (31.0, 16.0)],
            [(31.0, 24.0), (21.5, 34.0), (21.5, vin_xy[1]), vin_xy],
            [(21.5, 34.0), (21.5, 29.0)],
        ):
            out.append(("VIN", tr))

    if net_enabled("3V3"):
        v33_xy = _resolve_pin_xy((nets.get("3V3") or {}).get("espPin", "3V3"), "3V3")
        out.append(("3V3", [v33_xy, (4.5, v33_xy[1]), (4.5, 29.0), (-1.5, 31.0)]))

    if net_enabled("VBAT_ADC"):
        adc_xy = _resolve_pin_xy((nets.get("VBAT_ADC") or {}).get("espPin", "GPIO34"), "GPIO34")
        out.append(("VBAT_ADC", [(21.5, 19.0), (17.5, adc_xy[1]), adc_xy]))
        out.append(("VBAT_ADC", [(21.5, 9.0), (21.5, 4.0), (0.0, 4.0)]))

    if net_enabled("LED") and bool((comps.get("LED1") or {}).get("enabled", True)):
        led_pin = (nets.get("LED") or {}).get("espPin", "GPIO21")
        lpx, lpy = _resolve_pin_xy(led_pin, "GPIO21")
        if lpx < 0:
            out.append(("LED", [(lpx, lpy), (-18.5, lpy), (-18.5, 40.66)]))
        else:
            out.append(("LED", [(lpx, lpy), (5.5, lpy), (5.5, 55.5), (-18.5, 55.5), (-18.5, 40.66)]))
        out.append(("LED", [(-24.5, 40.66), (-24.5, 42.0)]))

    # Custom Layer 1 nets added by user or AGY
    known = {"GND", "VIN", "3V3", "VBAT_ADC", "LED"}
    for n in circuit.get("nets") or []:
        n_id = str(n.get("net") or "").upper()
        if not n_id or n_id in known or not n.get("enabled", True):
            continue
        if "1" not in str(n.get("layer", "")):
            continue
        pts = n.get("points")
        if isinstance(pts, list) and len(pts) >= 2:
            out.append((n_id, [(float(p[0]), float(p[1])) for p in pts]))
        elif n.get("fromCoord") and n.get("espPin"):
            fc = n["fromCoord"]
            out.append((n_id, _route_pin_from_rail((float(fc[0]), float(fc[1])), -22.5, n["espPin"], 55.0)))

    return out


def _layer2_traces(circuit: dict, include_rotary_encoder: bool) -> list[tuple[str, list[tuple[float, float]]]]:
    """Build Layer 2 (Buttons / KY-040 / Custom Signal) wire paths dynamically from circuit.json."""
    nets = _net_map(circuit)
    comps = _component_map(circuit)

    def net_enabled(k: str) -> bool:
        n = nets.get(k)
        return True if n is None else bool(n.get("enabled", True))

    def net_pin(k: str) -> str:
        n = nets.get(k)
        return str((n or {}).get("espPin") or DEFAULT_NET_PINS[k])

    traces: list[tuple[str, list[tuple[float, float]]]] = []

    btn_configs = [
        ("BTN1", (-20.25, 10.25), -26.5, 4.2),
        ("BTN2", (20.25, 10.25), 26.5, 2.2),
        ("BTN3", (-20.25, -11.75), -28.5, 0.2),
        ("BTN4", (20.25, -11.75), 28.5, -1.8),
        ("BTN5", (-20.25, -33.75), -30.5, -3.5),
        ("BTN6", (20.25, -33.75), 30.5, -5.0),
    ]
    for btn_id, pad_xy, rail_x, cross_y in btn_configs:
        if net_enabled(btn_id) and bool((comps.get(btn_id) or {}).get("enabled", True)):
            traces.append((btn_id, _route_pin_from_rail(pad_xy, rail_x, net_pin(btn_id), cross_y)))

    ky_enabled = include_rotary_encoder and bool((comps.get("KY040") or {}).get("enabled", True))
    if ky_enabled:
        enc_configs = [
            ("ENC_SW", (1.0, 31.0), -18.0, 55.2),
            ("ENC_DT", (3.5, 31.0), -20.0, 56.8),
            ("ENC_CLK", (6.0, 31.0), -22.0, 58.4),
        ]
        for enc_id, pad_xy, rail_x, cross_y in enc_configs:
            if net_enabled(enc_id):
                traces.append((enc_id, _route_pin_from_rail(pad_xy, rail_x, net_pin(enc_id), cross_y)))

    known = set(DEFAULT_NET_PINS.keys())
    for n in circuit.get("nets") or []:
        n_id = str(n.get("net") or "").upper()
        if not n_id or n_id in known or not n.get("enabled", True):
            continue
        if "1" in str(n.get("layer", "")):
            continue
        pts = n.get("points")
        if isinstance(pts, list) and len(pts) >= 2:
            traces.append((n_id, [(float(p[0]), float(p[1])) for p in pts]))
        elif n.get("fromCoord") and n.get("espPin"):
            fc = n["fromCoord"]
            traces.append((n_id, _route_pin_from_rail((float(fc[0]), float(fc[1])), -24.5, n["espPin"], 54.0)))

    return traces


def _add_icon_sketch(icon_name: str, scale: float = 1.0) -> None:
    """Populate the active BuildSketch with a bold geometric icon (no external font deps)."""
    name = (icon_name or "blank").strip().lower()
    s = float(scale)

    def r_rect(w, h, r, x=0.0, y=0.0, mode=Mode.ADD):
        with Locations((x * s, y * s)):
            RectangleRounded(w * s, h * s, r * s, mode=mode)

    def rect(w, h, x=0.0, y=0.0, mode=Mode.ADD):
        with Locations((x * s, y * s)):
            Rectangle(w * s, h * s, mode=mode)

    def circ(rad, x=0.0, y=0.0, mode=Mode.ADD):
        with Locations((x * s, y * s)):
            Circle(rad * s, mode=mode)

    def poly(pts, mode=Mode.ADD):
        Polygon(*[(px * s, py * s) for (px, py) in pts], align=None, mode=mode)

    if name in ("blank", "none", ""):
        return

    if name == "kitchen":
        circ(1.85, 0.0, 1.35)
        circ(1.55, -1.85, 0.75)
        circ(1.55, 1.85, 0.75)
        rect(4.8, 1.6, 0.0, 0.05)
        r_rect(5.4, 1.45, 0.35, 0.0, -2.35)
    elif name == "lamp":
        poly([(-2.85, -0.35), (2.85, -0.35), (1.75, 3.0), (-1.75, 3.0)])
        rect(1.10, 2.55, 0.0, -1.40)
        r_rect(4.3, 1.05, 0.35, 0.0, -2.75)
    elif name == "media":
        r_rect(7.6, 5.4, 0.75, 0.0, 0.65)
        r_rect(5.4, 3.3, 0.35, 0.0, 0.65, mode=Mode.SUBTRACT)
        poly([(-0.90, -0.30), (-0.90, 1.60), (1.20, 0.65)])
        rect(1.20, 1.15, 0.0, -2.30)
        r_rect(3.9, 0.95, 0.35, 0.0, -3.00)
    elif name == "office":
        r_rect(6.2, 4.1, 0.55, 0.0, 1.10)
        r_rect(4.0, 2.0, 0.25, 0.0, 1.10, mode=Mode.SUBTRACT)
        poly([(-3.9, -2.90), (3.9, -2.90), (3.1, -1.45), (-3.1, -1.45)])
    elif name == "foyer":
        poly([(-3.55, 0.40), (0.0, 3.55), (3.55, 0.40), (2.75, 0.40), (2.75, -3.15), (-2.75, -3.15), (-2.75, 0.40)])
        r_rect(1.85, 2.55, 0.30, 0.0, -1.95, mode=Mode.SUBTRACT)
    elif name == "lock":
        r_rect(3.9, 3.9, 1.85, 0.0, 1.40)
        r_rect(1.7, 2.5, 0.80, 0.0, 1.15, mode=Mode.SUBTRACT)
        r_rect(5.3, 4.1, 0.75, 0.0, -1.35)
        circ(0.75, 0.0, -0.95, mode=Mode.SUBTRACT)
        rect(0.75, 1.30, 0.0, -1.75, mode=Mode.SUBTRACT)
    elif name == "bed":
        r_rect(6.8, 1.30, 0.35, 0.0, -0.95)
        r_rect(1.15, 4.80, 0.40, -3.00, -0.10)
        r_rect(1.15, 3.20, 0.40, 3.00, -0.90)
        r_rect(1.85, 1.25, 0.55, -1.45, 0.15)
        r_rect(3.35, 1.15, 0.50, 0.90, 0.08)
    elif name == "lamp":
        with Locations((0.0, 0.85 * s)):
            Ellipse(2.55 * s, 3.15 * s)
            Ellipse(1.40 * s, 2.00 * s, mode=Mode.SUBTRACT)
        rect(1.10, 1.45, 0.0, -2.35)
        r_rect(4.1, 0.95, 0.35, 0.0, -3.15)
    elif name == "moon":
        circ(3.30, -0.30, 0.0)
        circ(2.75, 1.35, 0.65, mode=Mode.SUBTRACT)
    elif name == "bath":
        r_drop = 2.40
        cy = -1.05
        tip_y = 3.40
        sin_a = r_drop / (tip_y - cy)
        cos_a = math.sqrt(max(0.0, 1.0 - sin_a * sin_a))
        tx, ty = r_drop * cos_a, cy + r_drop * sin_a
        circ(r_drop, 0.0, cy)
        poly([(-tx, ty), (tx, ty), (0.0, tip_y)])
    elif name == "stairs":
        poly([(-3.4, -3.0), (3.4, -3.0), (3.4, 2.8), (1.1, 2.8), (1.1, 0.9), (-1.1, 0.9), (-1.1, -1.0), (-3.4, -1.0)])
    elif name == "garage":
        poly([(-3.7, 0.3), (0.0, 3.3), (3.7, 0.3), (3.2, 0.3), (3.2, -3.1), (-3.2, -3.1), (-3.2, 0.3)])
        r_rect(3.6, 2.6, 0.3, 0.0, -1.85, mode=Mode.SUBTRACT)
    elif name == "sun":
        circ(1.65, 0.0, 0.0)
        for k in range(8):
            ang = k * math.pi / 4.0
            ca, sa = math.cos(ang), math.sin(ang)
            nx, ny = -sa * 0.50, ca * 0.50
            r0, r1 = 2.15, 3.55
            poly([(r0 * ca - nx, r0 * sa - ny), (r1 * ca - nx, r1 * sa - ny), (r1 * ca + nx, r1 * sa + ny), (r0 * ca + nx, r0 * sa + ny)])
    else:
        circ(1.50, 0.0, 0.0)


def _sketch_seg(x0: float, y0: float, x1: float, y1: float, width: float, mode=Mode.ADD) -> None:
    """Draw a rounded-cap segment between two points inside an active BuildSketch."""
    dx = x1 - x0
    dy = y1 - y0
    length = math.hypot(dx, dy)
    r = width * 0.5
    if length > 1e-4:
        ang = math.degrees(math.atan2(dy, dx))
        with Locations(Location(((x0 + x1) * 0.5, (y0 + y1) * 0.5), ang)):
            Rectangle(length, width, mode=mode)
    with Locations((x0, y0), (x1, y1)):
        Circle(r, mode=mode)


def _sketch_poly_trace(pts: list[tuple[float, float]], width: float, mode=Mode.SUBTRACT) -> None:
    """Subtract (or add) a multi-segment wire trench inside an active BuildSketch."""
    for a, b in zip(pts, pts[1:]):
        _sketch_seg(a[0], a[1], b[0], b[1], width, mode=mode)


def _retention_nub_points(pts: list[tuple[float, float]], spacing: float = 14.0) -> list[tuple[float, float, float, float]]:
    """Return (x, y, nx, ny) positions along segments for alternating press-fit wire pinch nubs."""
    nubs = []
    side = 1.0
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        dx, dy = x1 - x0, y1 - y0
        seg_len = math.hypot(dx, dy)
        if seg_len < 8.0:
            continue
        ux, uy = dx / seg_len, dy / seg_len
        nx, ny = -uy, ux
        d = 5.5
        while d < seg_len - 4.5:
            nubs.append((x0 + ux * d, y0 + uy * d, nx * side, ny * side))
            side *= -1.0
            d += spacing
    return nubs


def _build_base_battery_tray(include_wall_keyholes: bool):
    """Part 1: Base housing with 4xAA battery bay, 38-pin ESP32 cradle, USB port, 7x7 switch slot."""
    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(OUTER_W, OUTER_L, OUTER_R)
            if include_wall_keyholes:
                for ky in (34.0, -34.0):
                    with Locations((0.0, ky)):
                        Circle(3.8, mode=Mode.SUBTRACT)
                    with Locations((0.0, ky + 4.5)):
                        Rectangle(3.8, 9.0, mode=Mode.SUBTRACT)
                        Circle(1.9, mode=Mode.SUBTRACT)
        extrude(amount=2.2)

        with BuildSketch(Plane.XY.offset(2.2)):
            RectangleRounded(OUTER_W, OUTER_L, OUTER_R)
            RectangleRounded(INNER_W, INNER_L, INNER_R, mode=Mode.SUBTRACT)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(3.2)
                    Circle(1.45, mode=Mode.SUBTRACT)
            with Locations((0.0, OUTER_L * 0.5)):
                Rectangle(14.0, 12.0, mode=Mode.SUBTRACT)
            with Locations((OUTER_W * 0.5, PWR_SW_CENTER[1])):
                Rectangle(10.0, 7.6, mode=Mode.SUBTRACT)
        extrude(amount=Z_TRAY_H - 2.2)

        with BuildSketch(Plane.XY.offset(2.2)):
            for dx in (-30.8, -15.4, 0.0, 15.4, 30.8):
                with Locations((dx, -32.5)):
                    Rectangle(1.0, 54.0)
            with Locations((0.0, -59.8)):
                Rectangle(62.6, 1.4)
            with Locations((0.0, -5.2)):
                Rectangle(62.6, 1.4)
            for bx in BAT_X:
                for by in (-59.8, -5.2):
                    with Locations((bx, by)):
                        Circle(1.4, mode=Mode.SUBTRACT)
            neg_ends = [(BAT_X[0], -7.5, -1.0), (BAT_X[1], -57.5, 1.0), (BAT_X[2], -7.5, -1.0), (BAT_X[3], -57.5, 1.0)]
            for bx, by, sgn in neg_ends:
                with Locations((bx, by + sgn * 1.4)):
                    Rectangle(9.5, 0.9)
        extrude(amount=14.0)

        with BuildSketch(Plane.XY.offset(2.2)):
            for sx in (-15.0, 15.0):
                with Locations((sx, ESP_CY)):
                    Rectangle(2.0, 56.0)
            with Locations((0.0, ESP_CY)):
                Rectangle(18.0, 50.0)
            for px in (-ESP_ROW_X, ESP_ROW_X):
                with Locations((px, ESP_CY)):
                    Rectangle(3.6, 50.0, mode=Mode.SUBTRACT)
            with Locations((PWR_SW_CENTER[0] - 1.5, PWR_SW_CENTER[1])):
                Rectangle(9.6, 10.6)
                Rectangle(7.4, 7.4, mode=Mode.SUBTRACT)
        extrude(amount=7.5)

        engrave_top_labels(
            9.7,
            [(0.0, 52.0, "USB^", 3.0), (0.0, 45.5, "P1 BASE", 3.2), (0.0, 30.5, "MCU", 4.2)],
            depth=0.45,
        )
        aa_floor_labels = [(23.0, PWR_SW_CENTER[1], "PWR", 3.2, 90.0)]
        for idx, (bx, by, sgn) in enumerate(neg_ends, start=1):
            aa_floor_labels.append((bx, -20.5, f"AA{idx}", 3.2))
            aa_floor_labels.append((bx, -13.0, "-" if sgn < 0 else "+", 4.2))
            aa_floor_labels.append((bx, -52.0, "-" if sgn > 0 else "+", 4.2))
        engrave_top_labels(2.2, aa_floor_labels, depth=0.45)

    return p.part


def _build_routing_layer_1_power(wire_w: float, circuit: dict):
    """Part 2: Layer 1 Power / GND / 3.3V / Resistor Backplane (3.2 mm thick)."""
    traces = _layer1_traces(circuit)
    comps = _component_map(circuit)
    l2_traces = _layer2_traces(circuit, True)
    via_pts = {(round(pts[-2][0], 2), round(pts[-2][1], 2)) for _, pts in l2_traces if len(pts) >= 2}

    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(INNER_W, INNER_L, INNER_R)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(1.65, mode=Mode.SUBTRACT)
            for px in (-ESP_ROW_X, ESP_ROW_X):
                for idx in range(19):
                    with Locations((px, esp_pin_y(idx))):
                        Circle(0.95, mode=Mode.SUBTRACT)
            for vx, vy in ((BAT_X[0], -5.0), (BAT_X[3], -5.0)):
                with Locations((vx, vy)):
                    Circle(1.2, mode=Mode.SUBTRACT)
            for wy in (16.0, 24.0):
                with Locations((31.0, wy)):
                    Circle(1.1, mode=Mode.SUBTRACT)
        extrude(amount=Z_L1_FLOOR)

        with BuildSketch(Plane.XY.offset(Z_L1_FLOOR)):
            RectangleRounded(INNER_W, INNER_L, INNER_R)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(1.65, mode=Mode.SUBTRACT)
            for px in (-ESP_ROW_X, ESP_ROW_X):
                for idx in range(19):
                    with Locations((px, esp_pin_y(idx))):
                        Circle(0.95, mode=Mode.SUBTRACT)
            for vx, vy in ((BAT_X[0], -5.0), (BAT_X[3], -5.0), (31.0, 16.0), (31.0, 24.0)):
                with Locations((vx, vy)):
                    Circle(1.15, mode=Mode.SUBTRACT)

            for _, pts in traces:
                _sketch_poly_trace(pts, wire_w, mode=Mode.SUBTRACT)

            res_defs = [
                ("R1", 21.5, 24.0, 3.2, 8.6),
                ("R2", 21.5, 14.0, 3.2, 8.6),
                ("R3", -21.5, 40.66, 7.6, 3.2),
            ]
            for rid, rx, ry, rw, rh in res_defs:
                if bool((comps.get(rid) or {}).get("enabled", True)):
                    with Locations((rx, ry)):
                        RectangleRounded(rw, rh, 0.8, mode=Mode.SUBTRACT)

            for vx, vy in via_pts:
                if abs(vx) > 15.0 and -55.0 < vy < 60.0:
                    with Locations((vx, vy)):
                        Circle(1.05, mode=Mode.SUBTRACT)

            for _, pts in traces:
                for nx, ny, ux, uy in _retention_nub_points(pts, spacing=15.0):
                    with Locations((nx + ux * (wire_w * 0.44), ny + uy * (wire_w * 0.44))):
                        Circle(0.28, mode=Mode.ADD)
        extrude(amount=Z_L1_H - Z_L1_FLOOR)

        engrave_top_labels(
            Z_L1_H,
            [
                (0.0, 61.5, "P2 L1-PWR", 3.6),
                (-6.5, 22.0, "MCU", 3.2),
                (6.5, -24.0, "GND", 3.4),
                (26.5, 24.0, "R1", 3.2),
                (26.5, 14.0, "R2", 3.2),
                (-21.5, 35.0, "R3", 3.2),
                (0.0, -56.0, "AA BOT", 3.6),
            ],
            depth=0.45,
        )

    return p.part


def _build_routing_layer_2_signals(wire_w: float, include_rotary_encoder: bool, circuit: dict):
    """Part 3: Layer 2 Signal Routing + 6x Tactile Switch & KY-040 Pockets (3.8 mm thick)."""
    traces = _layer2_traces(circuit, include_rotary_encoder)
    comps = _component_map(circuit)
    ky_enabled = include_rotary_encoder and bool((comps.get("KY040") or {}).get("enabled", True))
    led_enabled = bool((comps.get("LED1") or {}).get("enabled", True))

    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(INNER_W, INNER_L, INNER_R)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(1.65, mode=Mode.SUBTRACT)
            # Through-vias at the target ESP32 pin coordinates of every active Layer 2 net
            for _, pts in traces:
                px, py = pts[-1]
                with Locations((px, py)):
                    Circle(0.95, mode=Mode.SUBTRACT)
            for idx, (bx, by) in enumerate(BTN_POSITIONS, start=1):
                if bool((comps.get(f"BTN{idx}") or {}).get("enabled", True)):
                    gnd_x = bx + (3.25 if bx < 0 else -3.25)
                    with Locations((gnd_x, by + 2.25)):
                        Circle(0.95, mode=Mode.SUBTRACT)
            if led_enabled:
                with Locations((LED_CENTER[0], LED_CENTER[1] - 1.27), (LED_CENTER[0], LED_CENTER[1] + 1.27)):
                    Circle(0.95, mode=Mode.SUBTRACT)
            if ky_enabled:
                for kx in (-4.0, -1.5, 1.0, 3.5, 6.0):
                    with Locations((kx, 31.0)):
                        Circle(0.95, mode=Mode.SUBTRACT)
        extrude(amount=Z_L2_FLOOR)

        with BuildSketch(Plane.XY.offset(Z_L2_FLOOR)):
            RectangleRounded(INNER_W, INNER_L, INNER_R)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(1.65, mode=Mode.SUBTRACT)

            for idx, (bx, by) in enumerate(BTN_POSITIONS, start=1):
                if bool((comps.get(f"BTN{idx}") or {}).get("enabled", True)):
                    with Locations((bx, by)):
                        RectangleRounded(6.4, 6.4, 0.5, mode=Mode.SUBTRACT)
                    for lx in (-3.25, 3.25):
                        for ly in (-2.25, 2.25):
                            with Locations((bx + lx, by + ly)):
                                Circle(0.95, mode=Mode.SUBTRACT)

            if ky_enabled:
                with Locations(KY040_CENTER):
                    RectangleRounded(31.4, 19.4, 1.2, mode=Mode.SUBTRACT)
                with Locations((0.0, 31.0)):
                    Rectangle(14.5, 3.2, mode=Mode.SUBTRACT)

            if led_enabled:
                with Locations(LED_CENTER):
                    Circle(2.8, mode=Mode.SUBTRACT)

            for _, pts in traces:
                _sketch_poly_trace(pts, wire_w, mode=Mode.SUBTRACT)

            for _, pts in traces:
                for nx, ny, ux, uy in _retention_nub_points(pts, spacing=15.0):
                    with Locations((nx + ux * (wire_w * 0.44), ny + uy * (wire_w * 0.44))):
                        Circle(0.28, mode=Mode.ADD)
        extrude(amount=Z_L2_H - Z_L2_FLOOR)

        l2_top_labels = [
            (0.0, 62.0, "P3 L2-SIG", 3.6),
            (-24.5, 49.5, "LED", 3.2),
            (0.0, -56.0, "BOT", 3.6),
        ]
        for idx, (bx, by) in enumerate(BTN_POSITIONS, start=1):
            l2_top_labels.append((bx, by - 6.5, f"SW{idx}", 3.4))
        engrave_top_labels(Z_L2_H, l2_top_labels, depth=0.45)
        if ky_enabled:
            engrave_top_labels(Z_L2_FLOOR, [(0.0, KY040_CENTER[1], "KY40", 3.8)], depth=0.40)

    return p.part


def _build_button_icon_matrix(icons: list[str]):
    """Part 4: 1-piece central-spine + 12 S-flex-arm 6-button tactile insert with raised icons."""
    btn_d = 15.6
    flange_d = 18.4
    flange_t = 0.90
    barrel_h = 2.40
    top_chamfer = 0.40
    icon_relief = 0.85
    icon_scale = 1.25
    spine_w = 2.8
    arm_w = 1.10
    pin_hole_d = 1.9
    eyelet_od = 3.6
    outer_pin_x = 29.2

    r_btn = btn_d * 0.5
    r_flange = flange_d * 0.5
    cyl_h = barrel_h - top_chamfer
    z_top = flange_t + barrel_h
    padded = (icons + ["blank"] * 6)[:6]

    with BuildPart() as full_part:
        for (bx, by), ic in zip(BTN_POSITIONS, padded):
            with BuildPart() as cap:
                with Locations((bx, by, 0.0)):
                    Cylinder(r_flange, flange_t, align=(Align.CENTER, Align.CENTER, Align.MIN))
                    with Locations((0.0, 0.0, flange_t - 0.1)):
                        Cylinder(r_btn, cyl_h + 0.1, align=(Align.CENTER, Align.CENTER, Align.MIN))
                    with Locations((0.0, 0.0, flange_t + cyl_h)):
                        Cone(r_btn, r_btn - top_chamfer, top_chamfer, align=(Align.CENTER, Align.CENTER, Align.MIN))
                if ic and ic.strip().lower() not in ("blank", "none", ""):
                    with BuildSketch(Plane.XY.offset(z_top - 0.15)):
                        with Locations((bx, by)):
                            _add_icon_sketch(ic, scale=icon_scale)
                    extrude(amount=icon_relief + 0.15)
            full_part.part = cap.part if full_part.part is None else full_part.part.fuse(cap.part)

        with BuildSketch(Plane.XY):
            RectangleRounded(spine_w, 48.0, 1.1)
            pin_centers = [(0.0, 8.0), (0.0, -14.0), (0.0, -36.0)]
            x_leg_abs = spine_w * 0.5 + 1.4
            x_out_abs = 17.0 + r_flange + 1.1

            for (bx, by) in BTN_POSITIONS:
                side = -1.0 if bx < 0.0 else 1.0
                is_bottom = by < -20.0
                inner_dir = 1.0 if is_bottom else -1.0
                outer_dir = -1.0 if is_bottom else 1.0

                x_leg = side * x_leg_abs
                y_tan = by + inner_dir * (r_flange - arm_w * 0.5)
                _sketch_seg(side * 0.6, by, x_leg, by, arm_w)
                _sketch_seg(x_leg, by, x_leg, y_tan, arm_w)
                _sketch_seg(x_leg, y_tan, bx, y_tan, arm_w)

                x_out = side * x_out_abs
                y_out = by + outer_dir * (r_flange - arm_w * 0.5)
                pin_x = side * outer_pin_x
                pin_y = by + (1.0 if is_bottom else -1.0)
                _sketch_seg(bx, y_out, x_out, y_out, arm_w)
                _sketch_seg(x_out, y_out, x_out, pin_y, arm_w)
                _sketch_seg(x_out, pin_y, pin_x, pin_y, arm_w)

                with Locations((pin_x, pin_y)):
                    Circle(eyelet_od * 0.5)
                pin_centers.append((pin_x, pin_y))

            for px_h, py_h in pin_centers:
                with Locations((px_h, py_h)):
                    Circle(pin_hole_d * 0.5, mode=Mode.SUBTRACT)
        extrude(amount=flange_t)

        btn_bottom_labels = [(-17.0, -5.8, "P4", 3.0), (-17.0, -10.2, "SW1", 3.0)]
        for idx, (bx, by) in enumerate(BTN_POSITIONS[1:], start=2):
            btn_bottom_labels.append((bx, -by, f"SW{idx}", 3.6))
        engrave_flipped_labels(0.0, btn_bottom_labels, depth=0.30)

    base_only = full_part.part.cut(
        Box(200.0, 200.0, 20.0, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((0.0, 0.0, z_top)))
    )
    icons_only = full_part.part.cut(
        Box(200.0, 200.0, z_top, align=(Align.CENTER, Align.CENTER, Align.MIN))
    )
    return full_part.part, base_only, icons_only


def _build_top_faceplate(include_rotary_encoder: bool, circuit: dict):
    """Part 5: Protective top bezel with 6 button openings, KY-040 dial ring, LED lens hole."""
    comps = _component_map(circuit)
    ky_enabled = include_rotary_encoder and bool((comps.get("KY040") or {}).get("enabled", True))
    led_enabled = bool((comps.get("LED1") or {}).get("enabled", True))

    with BuildPart() as p:
        with BuildSketch(Plane.XY):
            RectangleRounded(OUTER_W, OUTER_L, OUTER_R)
            RectangleRounded(INNER_W - 0.8, INNER_L - 0.8, INNER_R, mode=Mode.SUBTRACT)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(3.2)
                    Circle(1.65, mode=Mode.SUBTRACT)
        extrude(amount=Z_FACE_CAVITY_H)

        with BuildSketch(Plane.XY.offset(Z_FACE_CAVITY_H)):
            RectangleRounded(OUTER_W, OUTER_L, OUTER_R)
            for bx, by in BTN_POSITIONS:
                with Locations((bx, by)):
                    Circle(16.4 * 0.5, mode=Mode.SUBTRACT)
            if ky_enabled:
                with Locations(KY040_CENTER):
                    Circle(3.9, mode=Mode.SUBTRACT)
            if led_enabled:
                with Locations(LED_CENTER):
                    Circle(1.7, mode=Mode.SUBTRACT)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(1.65, mode=Mode.SUBTRACT)
        extrude(amount=Z_FACE_ROOF_H - 0.40)

        with BuildSketch(Plane.XY.offset(Z_FACE_H - 0.40)):
            RectangleRounded(OUTER_W, OUTER_L, OUTER_R)
            for bx, by in BTN_POSITIONS:
                with Locations((bx, by)):
                    Circle(16.4 * 0.5, mode=Mode.SUBTRACT)
            if ky_enabled:
                with Locations(KY040_CENTER):
                    Circle(3.9, mode=Mode.SUBTRACT)
                for k in range(12):
                    ang = k * math.pi / 6.0
                    rx = KY040_CENTER[0] + 13.5 * math.cos(ang)
                    ry = KY040_CENTER[1] + 13.5 * math.sin(ang)
                    with Locations((rx, ry)):
                        Circle(0.65, mode=Mode.SUBTRACT)
            if led_enabled:
                with Locations(LED_CENTER):
                    Circle(1.7, mode=Mode.SUBTRACT)
            for mx, my in M3_POSTS:
                with Locations((mx, my)):
                    Circle(1.65, mode=Mode.SUBTRACT)
        extrude(amount=0.40)

        pins = [(0.0, 8.0), (0.0, -14.0), (0.0, -36.0)]
        for bx, by in BTN_POSITIONS:
            side = -1.0 if bx < 0.0 else 1.0
            pins.append((side * 29.2, by + (1.0 if by < -20.0 else -1.0)))
        with BuildSketch(Plane.XY.offset(Z_FACE_CAVITY_H - 1.2)):
            for px, py in pins:
                with Locations((px, py)):
                    Circle(0.75)
        extrude(amount=1.25)

        face_inside_labels = [
            (0.0, -61.5, "P5 FACE", 3.6),
            (-17.0, -19.5, "SW1", 3.2),
            (17.0, -19.5, "SW2", 3.2),
            (-4.8, 14.0, "3", 3.4),
            (4.8, 14.0, "4", 3.4),
            (-17.0, 47.5, "SW5", 3.2),
            (17.0, 47.5, "SW6", 3.2),
            (0.0, 56.0, "BOT", 3.4),
        ]
        if ky_enabled:
            face_inside_labels.append((22.0, -42.0, "KY40", 3.4))
        if led_enabled:
            face_inside_labels.append((-24.5, -49.5, "LED", 3.2))
        engrave_flipped_labels(Z_FACE_CAVITY_H, face_inside_labels, depth=0.40)

    return p.part


def _tag(shape, label: str, rgba: tuple[float, float, float, float]):
    shape.label = label
    shape.color = Color(*rgba)
    return shape


def _build_ghost_electronics(include_rotary_encoder: bool, switch_h: float, z_l1: float, z_l2: float, z_face: float, circuit: dict):
    """Non-printable color-coded named preview of the user's bench components."""
    comps = _component_map(circuit)
    ky_enabled = include_rotary_encoder and bool((comps.get("KY040") or {}).get("enabled", True))
    led_enabled = bool((comps.get("LED1") or {}).get("enabled", True))
    items = []

    for idx, bx in enumerate(BAT_X):
        cell = Cylinder(7.0, 49.0).moved(Location((bx, -32.5, 9.5), (90, 0, 0)))
        items.append(_tag(cell, f"elec__base_battery_tray__aa_cell_{idx+1}", (0.14, 0.16, 0.22, 1.0)))
        cap_y = -57.2 if idx % 2 == 0 else -7.8
        cap = Cylinder(2.7, 1.5).moved(Location((bx, cap_y, 9.5), (90, 0, 0)))
        items.append(_tag(cap, f"elec__base_battery_tray__aa_cap_{idx+1}", (0.90, 0.56, 0.18, 1.0)))

    pcb = Box(28.0, 55.0, 1.6).moved(Location((ESP_CX, ESP_CY, 10.5)))
    shield = Box(18.0, 16.0, 3.0).moved(Location((ESP_CX, 14.0, 12.8)))
    usb = Box(7.8, 6.0, 3.0).moved(Location((ESP_CX, 56.5, 12.8)))
    items.append(_tag(pcb, "elec__base_battery_tray__esp32_pcb", (0.12, 0.18, 0.28, 1.0)))
    items.append(_tag(shield, "elec__base_battery_tray__esp32_shield", (0.78, 0.84, 0.90, 1.0)))
    items.append(_tag(usb, "elec__base_battery_tray__esp32_usb", (0.82, 0.86, 0.92, 1.0)))

    pwr_sw = Box(7.0, 7.0, 7.0).moved(Location((PWR_SW_CENTER[0], PWR_SW_CENTER[1], 11.5)))
    items.append(_tag(pwr_sw, "elec__base_battery_tray__pwr_switch_7x7", (0.24, 0.52, 0.95, 1.0)))

    r_z = z_l1 + Z_L1_FLOOR + 1.0
    for rid, rx, ry, rot, rname in (
        ("R1", 21.5, 24.0, 0.0, "resistor_r1"),
        ("R2", 21.5, 14.0, 0.0, "resistor_r2"),
        ("R3", -21.5, 40.66, 90.0, "resistor_r3"),
    ):
        if bool((comps.get(rid) or {}).get("enabled", True)):
            res = Cylinder(1.2, 6.2).moved(Location((rx, ry, r_z), (90, 0, rot)))
            items.append(_tag(res, f"elec__routing_layer_1_power__{rname}", (0.88, 0.72, 0.46, 1.0)))

    sw_z_base = z_l2 + Z_L2_FLOOR
    for idx, (bx, by) in enumerate(BTN_POSITIONS, start=1):
        if bool((comps.get(f"BTN{idx}") or {}).get("enabled", True)):
            body = Box(6.0, 6.0, 3.5, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((bx, by, sw_z_base)))
            stem_h = max(1.0, switch_h - 3.5)
            stem = Cylinder(1.75, stem_h, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((bx, by, sw_z_base + 3.5)))
            items.append(_tag(body, f"elec__routing_layer_2_signals__tact_btn{idx}_body", (0.16, 0.18, 0.24, 1.0)))
            items.append(_tag(stem, f"elec__routing_layer_2_signals__tact_btn{idx}_stem", (0.94, 0.94, 0.98, 1.0)))

    if led_enabled:
        led = Cylinder(2.5, 6.5, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((LED_CENTER[0], LED_CENTER[1], sw_z_base)))
        items.append(_tag(led, "elec__routing_layer_2_signals__status_led", (0.18, 0.96, 0.48, 1.0)))

    if ky_enabled:
        ky_pcb = Box(31.0, 19.0, 1.6, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((KY040_CENTER[0], KY040_CENTER[1], sw_z_base)))
        ky_body = Box(12.2, 12.6, 6.2, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((KY040_CENTER[0], KY040_CENTER[1], sw_z_base + 1.6)))
        knob = Cylinder(9.5, 13.0, align=(Align.CENTER, Align.CENTER, Align.MIN)).moved(Location((KY040_CENTER[0], KY040_CENTER[1], z_face + Z_FACE_H + 0.8)))
        items.append(_tag(ky_pcb, "elec__routing_layer_2_signals__ky040_pcb", (0.12, 0.36, 0.72, 1.0)))
        items.append(_tag(ky_body, "elec__routing_layer_2_signals__ky040_body", (0.76, 0.80, 0.86, 1.0)))
        items.append(_tag(knob, "elec__top_faceplate__ky040_knob", (0.16, 0.19, 0.25, 1.0)))

    return items


def _build_wire_preview(l1_offset_z: float, l2_offset_z: float, include_rotary_encoder: bool, circuit: dict):
    """Build color-coded named 3D jumper wires inside Layer 1 and Layer 2 channels."""
    nets = _net_map(circuit)
    default_rgba = {
        "GND": (0.28, 0.34, 0.44, 1.0),
        "VIN": (0.95, 0.24, 0.24, 1.0),
        "3V3": (0.98, 0.58, 0.14, 1.0),
        "VBAT_ADC": (0.96, 0.82, 0.18, 1.0),
        "LED": (0.18, 0.90, 0.46, 1.0),
        "BTN1": (0.14, 0.80, 0.98, 1.0),
        "BTN2": (0.36, 0.62, 0.98, 1.0),
        "BTN3": (0.72, 0.44, 0.98, 1.0),
        "BTN4": (0.96, 0.40, 0.82, 1.0),
        "BTN5": (0.18, 0.90, 0.78, 1.0),
        "BTN6": (0.62, 0.92, 0.26, 1.0),
        "ENC_SW": (0.98, 0.68, 0.24, 1.0),
        "ENC_DT": (0.98, 0.46, 0.34, 1.0),
        "ENC_CLK": (0.98, 0.86, 0.42, 1.0),
    }
    wires = []
    counters = {}

    def add_trace_list(layer_key: str, traces, z_val: float):
        for net, pts in traces:
            n_spec = nets.get(net.upper()) or {}
            rgba = _hex_to_rgba(n_spec.get("color"), default_rgba.get(net.upper(), (0.78, 0.78, 0.84, 1.0)))
            for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
                dx, dy = x1 - x0, y1 - y0
                dist = math.hypot(dx, dy)
                if dist < 0.2:
                    continue
                ang_z = math.degrees(math.atan2(dy, dx))
                counters[net] = counters.get(net, 0) + 1
                seg = Box(dist, 1.0, 1.0).moved(Location(((x0 + x1) * 0.5, (y0 + y1) * 0.5, z_val), (0, 0, ang_z)))
                wires.append(_tag(seg, f"wire__{layer_key}__{net}__{counters[net]}", rgba))

    add_trace_list("routing_layer_1_power", _layer1_traces(circuit), l1_offset_z + Z_L1_FLOOR + 0.8)
    add_trace_list("routing_layer_2_signals", _layer2_traces(circuit, include_rotary_encoder), l2_offset_z + Z_L2_FLOOR + 0.9)
    return wires


def _parse_icons(raw: str) -> list[str]:
    default_icons = ["kitchen", "lamp", "media", "office", "foyer", "lock"]
    if not raw or not isinstance(raw, str):
        return default_icons
    items = [x.strip().lower() for x in raw.split(",") if x.strip()]
    return (items + default_icons)[:6]


def _build_guide(view_mode: str, icons: list[str], include_rotary: bool, circuit: dict) -> dict:
    """Rich interactive + schematic metadata consumed by CAD Studio's Guide & Schematic UI."""
    comps = _component_map(circuit)
    nets = _net_map(circuit)
    ky_enabled = include_rotary and bool((comps.get("KY040") or {}).get("enabled", True))
    r1_val = (comps.get("R1") or {}).get("value", "100kΩ")
    r2_val = (comps.get("R2") or {}).get("value", "100kΩ")
    r3_val = (comps.get("R3") or {}).get("value", "330Ω")

    l1_paths = _layer1_traces(circuit)
    l2_paths = _layer2_traces(circuit, include_rotary)

    grouped_paths: dict[str, list[list[list[float]]]] = {}
    lengths_mm: dict[str, float] = {}
    for net_id, pts in l1_paths + l2_paths:
        key = net_id.upper()
        grouped_paths.setdefault(key, []).append([[round(p[0], 2), round(p[1], 2)] for p in pts])
        lengths_mm[key] = lengths_mm.get(key, 0.0) + _poly_length_mm(pts)

    wiring = []
    schematic_traces = []
    source_nets = circuit.get("nets") or [
        {"net": k, "layer": "Layer 1" if k in ("GND", "VIN", "3V3", "VBAT_ADC", "LED") else "Layer 2", "espPin": v, "color": "#38bdf8", "from": k, "to": v, "enabled": True}
        for k, v in DEFAULT_NET_PINS.items()
    ]
    for n in source_nets:
        n_id = str(n.get("net") or "").upper()
        if not n_id or not n.get("enabled", True):
            continue
        if n_id.startswith("ENC_") and not ky_enabled:
            continue
        if n_id == "LED" and not bool((comps.get("LED1") or {}).get("enabled", True)):
            continue
        if n_id.startswith("BTN") and not bool((comps.get(n_id) or {}).get("enabled", True)):
            continue
        comp_lbl = (comps.get(n_id) or {}).get("label")
        from_txt = f"SW{n_id[3:]} ({comp_lbl})" if n_id.startswith("BTN") and comp_lbl else str(n.get("from") or n_id)
        cut_mm = round(lengths_mm.get(n_id, 24.0) + 14.0, 0)
        entry = {
            "net": n_id,
            "layer": str(n.get("layer") or "Layer 2"),
            "color": str(n.get("color") or "#38bdf8"),
            "from": from_txt,
            "to": str(n.get("to") or f"ESP32 {n.get('espPin', '')}"),
            "pin": str(n.get("espPin") or DEFAULT_NET_PINS.get(n_id, "")),
            "wireGauge": str(n.get("wireGauge") or "22 AWG"),
            "cutLengthMm": cut_mm,
            "note": str(n.get("note") or ""),
        }
        wiring.append(entry)
        schematic_traces.append({
            **entry,
            "paths": grouped_paths.get(n_id, []),
        })

    esp_pins_meta = []
    for idx, pname in enumerate(LEFT_HEADER_PINS):
        esp_pins_meta.append({"side": "L", "index": idx, "name": pname, "x": round(-ESP_ROW_X, 2), "y": round(esp_pin_y(idx), 2)})
    for idx, pname in enumerate(RIGHT_HEADER_PINS):
        esp_pins_meta.append({"side": "R", "index": idx, "name": pname, "x": round(ESP_ROW_X, 2), "y": round(esp_pin_y(idx), 2)})

    layers = [
        {
            "key": "top_faceplate",
            "title": "Top Faceplate & Dial Bezel",
            "shortTitle": "5. Faceplate",
            "badge": "Top",
            "color": "#e2e8f0",
            "explodeIndex": 4,
            "thicknessMm": round(Z_FACE_H, 2),
            "description": "6 button apertures, 12-tick KY-040 dimmer ring, 5mm status LED lens hole, and internal locating pins.",
            "partsUsed": ["KY-040 Knurled Knob" if ky_enabled else "Sealed Top", "4x M3 Stack Bolts"],
        },
        {
            "key": "button_icon_matrix",
            "title": "6-Button Tactile Icon Matrix",
            "shortTitle": "4. Icon Caps",
            "badge": "Caps",
            "color": "#8b5cf6",
            "explodeIndex": 3,
            "thicknessMm": 4.15,
            "description": f"1-piece spring-flex button matrix with raised tactile icons ({', '.join(icons)}).",
            "partsUsed": ["1-piece S-flex matrix", "9 Locating Eyelets"],
        },
        {
            "key": "routing_layer_2_signals",
            "title": "Layer 2: Signals, Switches & Dial",
            "shortTitle": "3. Layer 2 (Signals)",
            "badge": "PCB L2",
            "color": "#14b8a6",
            "explodeIndex": 2,
            "thicknessMm": Z_L2_H,
            "description": "1.6 mm solid floor isolates signals from power below. Seats 6x 6x6 switches, KY-040, LED & outer signal jumpers.",
            "partsUsed": ["6x TWTADE 6x6 Switches", "KY-040 Encoder" if ky_enabled else "Encoder Disabled", "5mm Status LED", "22 AWG Signal Jumpers"],
        },
        {
            "key": "routing_layer_1_power",
            "title": "Layer 1: Power, GND & Resistors",
            "shortTitle": "2. Layer 1 (Power)",
            "badge": "PCB L1",
            "color": "#3b82f6",
            "explodeIndex": 1,
            "thicknessMm": Z_L1_H,
            "description": f"Central GND bus, 6V VIN & 3.3V rails, 3x ELEGOO 1/4W resistor cradles ({r1_val}+{r2_val} divider + {r3_val} LED) & 38-pin ESP32 pass-throughs.",
            "partsUsed": [f"R1+R2 ({r1_val}/{r2_val})", f"R3 ({r3_val})", "22 AWG Power Jumpers"],
        },
        {
            "key": "base_battery_tray",
            "title": "Base Tray: 4x AA, ESP32 & Power Cutoff",
            "shortTitle": "1. Base Tray",
            "badge": "Base",
            "color": "#475569",
            "explodeIndex": 0,
            "thicknessMm": Z_TRAY_H,
            "description": "4x AA series cells (6.0V), 38-pin ESP32-WROOM-32 bay with top USB programming port, 7x7 latching cutoff switch, wall keyholes.",
            "partsUsed": ["4x AA Batteries", "38-pin ESP32-WROOM-32", "7x7 Latching Switch"],
        },
    ]

    steps = [
        {
            "id": "step-1-base",
            "title": "1. Load Base Tray (4x AA + ESP32 + Cutoff)",
            "description": "Lace bare 22 AWG loops across alternating AA cell ends, snap in the 38-pin ESP32-WROOM-32 (USB facing top), and seat the 7x7 latching switch in the right wall.",
            "focusLayer": "base_battery_tray",
            "explode": 0.45,
            "showElectronics": True,
            "showWires": False,
            "highlightNets": [],
            "camera": "iso",
        },
        {
            "id": "step-2-layer1",
            "title": "2. Snap Layer 1 & Press Power/Resistor Jumpers",
            "description": f"Drop Layer 1 onto the tray. Press in the central Black GND bus, Red VIN (6V) path, Orange 3.3V line, and seat R1 ({r1_val}) + R2 ({r2_val}) + R3 ({r3_val}) ELEGOO resistors.",
            "focusLayer": "routing_layer_1_power",
            "explode": 0.65,
            "showElectronics": True,
            "showWires": True,
            "highlightNets": ["GND", "VIN", "3V3", "VBAT_ADC", "LED"],
            "camera": "top",
        },
        {
            "id": "step-3-layer2",
            "title": "3. Seat Switches, KY-040 & Route Layer 2 Signals",
            "description": "Layer 2's 1.6 mm insulating floor covers Layer 1. Press in 6x TWTADE 6x6 switches, KY-040 dial, 5mm LED, and snap signal jumpers into the outer via chimneys.",
            "focusLayer": "routing_layer_2_signals",
            "explode": 0.65,
            "showElectronics": True,
            "showWires": True,
            "highlightNets": ["BTN1", "BTN2", "BTN3", "BTN4", "BTN5", "BTN6", "ENC_CLK", "ENC_DT", "ENC_SW"],
            "camera": "top",
        },
        {
            "id": "step-4-caps",
            "title": "4. Drop In Raised-Icon Tactile Button Matrix",
            "description": "Place the 1-piece S-flex tactile cap array onto the 6 switch plungers so each room icon sits flush above its switch.",
            "focusLayer": "button_icon_matrix",
            "explode": 0.55,
            "showElectronics": False,
            "showWires": False,
            "highlightNets": [],
            "camera": "iso",
        },
        {
            "id": "step-5-close",
            "title": "5. Close Faceplate & Clamp Stack with 4x M3 Bolts",
            "description": "Align the top bezel pins with the button matrix eyelets, push on the KY-040 knob, and tighten the 4 corner M3 bolts to lock all jumpers cleanly.",
            "focusLayer": None,
            "explode": 0.0,
            "showElectronics": True,
            "showWires": True,
            "highlightNets": [],
            "camera": "iso",
        },
    ]

    return {
        "summary": "A 5-part Snap-Stack 2-layer jumper-wire circuit board & enclosure built around your 4x AA cells, 38-pin ESP32 DevKit, 6x TWTADE tactile switches, KY-040 dimmer dial, 7x7 power switch, and ELEGOO resistors.",
        "waymarkSheetId": circuit.get("waymarkSheetId") or "",
        "waymarkUrl": circuit.get("waymarkUrl") or "",
        "allowExplode": view_mode != "print_bed",
        "defaultExplode": 0.55 if view_mode == "exploded" else 0.0,
        "maxExplodeStepMm": 26.0,
        "layers": layers,
        "steps": steps,
        "wiring": wiring,
        "schematic": {
            "board": {
                "widthMm": OUTER_W,
                "lengthMm": OUTER_L,
                "innerWidthMm": INNER_W,
                "innerLengthMm": INNER_L,
                "mcu": (circuit.get("board") or {}).get("mcu", "ESP32-WROOM-32 (38-pin)"),
                "power": (circuit.get("board") or {}).get("power", "4x AA Series -> VIN"),
                "esp32Center": [ESP_CX, ESP_CY],
                "esp32Pins": esp_pins_meta,
                "m3Posts": [list(p) for p in M3_POSTS],
            },
            "components": circuit.get("components") or [],
            "traces": schematic_traces,
            "availablePins": SAFE_SELECTABLE_GPIOS,
        },
    }


def build(params):
    circuit = _load_circuit_spec()
    view_mode = str(params.get("view_mode", "exploded") or "exploded").strip().lower()
    icons = _parse_icons(params.get("icons", "kitchen,lamp,media,office,foyer,lock"))
    include_rotary = bool(params.get("include_rotary_encoder", True))
    include_keyholes = bool(params.get("include_wall_keyholes", True))
    explode_gap = float(params.get("explode_gap", 16.0))
    wire_w = float(params.get("wire_channel_width", 1.6))
    switch_h = float(params.get("tactile_switch_height", 6.0))
    show_ghost = bool(params.get("show_electronics_ghost", True))
    show_wires = bool(params.get("show_wires_preview", True))

    p_tray = _build_base_battery_tray(include_keyholes)
    p_l1 = _build_routing_layer_1_power(wire_w, circuit)
    p_l2 = _build_routing_layer_2_signals(wire_w, include_rotary, circuit)
    p_btns, p_btns_base, p_btns_icons = _build_button_icon_matrix(icons)
    p_face = _build_top_faceplate(include_rotary, circuit)

    z0_tray = 0.0
    z0_l1 = Z_TRAY_H
    z0_l2 = z0_l1 + Z_L1_H
    z0_btns = z0_l2 + Z_L2_FLOOR + switch_h
    z0_face = z0_l2 + Z_L2_H

    if view_mode == "print_bed":
        loc_tray = Location((-82.0, 42.0, 0.0))
        loc_l1 = Location((0.0, 42.0, 0.0))
        loc_l2 = Location((82.0, 42.0, 0.0))
        loc_face = Location((-42.0, -76.0, Z_FACE_H), (180, 0, 90))
        loc_btns = Location((68.0, -76.0, 0.0))

        part_items = [
            p_tray.moved(loc_tray),
            p_l1.moved(loc_l1),
            p_l2.moved(loc_l2),
            p_face.moved(loc_face),
            p_btns.moved(loc_btns),
        ]
        preview_items = [
            _tag(p_tray.moved(loc_tray), "layer__base_battery_tray", (0.25, 0.31, 0.40, 1.0)),
            _tag(p_l1.moved(loc_l1), "layer__routing_layer_1_power", (0.20, 0.48, 0.88, 1.0)),
            _tag(p_l2.moved(loc_l2), "layer__routing_layer_2_signals", (0.12, 0.68, 0.60, 1.0)),
            _tag(p_face.moved(loc_face), "layer__top_faceplate", (0.86, 0.89, 0.94, 1.0)),
            _tag(p_btns_base.moved(loc_btns), "layer__button_icon_matrix__base", (0.56, 0.32, 0.92, 1.0)),
            _tag(p_btns_icons.moved(loc_btns), "layer__button_icon_matrix__icons", (0.97, 0.97, 0.99, 1.0)),
        ]
    else:
        gap = explode_gap if view_mode == "exploded" else 0.0
        part_items = [
            p_tray.moved(Location((0.0, 0.0, z0_tray))),
            p_l1.moved(Location((0.0, 0.0, z0_l1 + gap * 1.0))),
            p_l2.moved(Location((0.0, 0.0, z0_l2 + gap * 2.0))),
            p_btns.moved(Location((0.0, 0.0, z0_btns + gap * 3.0))),
            p_face.moved(Location((0.0, 0.0, z0_face + gap * 4.0))),
        ]

        preview_items = [
            _tag(p_tray.moved(Location((0.0, 0.0, z0_tray))), "layer__base_battery_tray", (0.25, 0.31, 0.40, 1.0)),
            _tag(p_l1.moved(Location((0.0, 0.0, z0_l1))), "layer__routing_layer_1_power", (0.20, 0.48, 0.88, 1.0)),
            _tag(p_l2.moved(Location((0.0, 0.0, z0_l2))), "layer__routing_layer_2_signals", (0.12, 0.68, 0.60, 1.0)),
            _tag(p_btns_base.moved(Location((0.0, 0.0, z0_btns))), "layer__button_icon_matrix__base", (0.56, 0.32, 0.92, 1.0)),
            _tag(p_btns_icons.moved(Location((0.0, 0.0, z0_btns))), "layer__button_icon_matrix__icons", (0.97, 0.97, 0.99, 1.0)),
            _tag(p_face.moved(Location((0.0, 0.0, z0_face))), "layer__top_faceplate", (0.86, 0.89, 0.94, 1.0)),
        ]

        if show_wires:
            preview_items.extend(_build_wire_preview(z0_l1, z0_l2, include_rotary, circuit))
        if show_ghost:
            preview_items.extend(_build_ghost_electronics(include_rotary, switch_h, z0_l1, z0_l2, z0_face, circuit))

    return {
        "part": Compound(children=part_items),
        "preview": Compound(children=preview_items),
        "parts": {
            "base_battery_tray": p_tray,
            "routing_layer_1_power": p_l1,
            "routing_layer_2_signals": p_l2,
            "button_icon_matrix": p_btns,
            "top_faceplate": p_face.moved(Location((0.0, 0.0, Z_FACE_H), (180, 0, 0))),
        },
        "notes": [
            f"Mode: {view_mode} | 76x138x30.8mm 5-part Snap-Stack 2-Layer Jumper PCB Remote",
            "4x AA -> 7x7 latching switch -> 38-pin ESP32 VIN + 2x100k VBAT divider (GPIO34)",
            "Layer 1: GND/VIN/3.3V buses + 3x ELEGOO 1/4W resistors | Layer 2: 6x 6x6 switches + KY-040 + LED",
            f"Icons: {', '.join(icons)} | Print-ready 5-part kit (faceplate auto-flipped face-down)",
        ],
        "guide": _build_guide(view_mode, icons, include_rotary, circuit),
    }
