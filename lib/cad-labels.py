"""Shared debossed part & station labeling helper for CAD Studio build123d models."""

from __future__ import annotations

from build123d import (
    BuildSketch,
    FontStyle,
    Location,
    Locations,
    Mode,
    Plane,
    Text,
    extrude,
)

PART_LABELS = {
    "base": "P1 BASE",
    "l1": "P2 L1-PWR",
    "clamp": "P2 CLAMP",
    "l2": "P3 L2-SIG",
    "btns": "P4 BTNS",
    "btn_test": "P4 BTN",
    "face": "P5 FACE",
}


def engrave_labels(
    plane: Plane,
    labels: list[tuple],
    depth: float = 0.45,
    font: str = "DejaVu Sans",
) -> None:
    """Deboss bold label text onto an active BuildPart along the given BuildSketch plane."""
    if not labels:
        return
    with BuildSketch(plane) as sk:
        for entry in labels:
            x, y, text, font_size = entry[0], entry[1], entry[2], entry[3]
            rot_deg = entry[4] if len(entry) > 4 else 0.0
            with Locations(Location((float(x), float(y)), float(rot_deg))):
                Text(
                    str(text),
                    font_size=float(font_size),
                    font=font,
                    font_style=FontStyle.BOLD,
                )
    if sk.sketch.faces():
        extrude(to_extrude=sk.sketch, amount=-abs(float(depth)), mode=Mode.SUBTRACT)


def engrave_top_labels(
    z_top: float,
    labels: list[tuple],
    depth: float = 0.45,
    font: str = "DejaVu Sans",
) -> None:
    """Deboss upward-facing labels onto XY plane at z_top (cuts downward into part)."""
    engrave_labels(Plane.XY.offset(float(z_top)), labels, depth=depth, font=font)


def engrave_flipped_labels(
    z_bottom: float,
    labels: list[tuple],
    depth: float = 0.45,
    font: str = "DejaVu Sans",
) -> None:
    """Deboss underside labels oriented upright once the part is flipped 180 deg around X."""
    plane = Plane.XY.offset(float(z_bottom)).rotated((180.0, 0.0, 0.0))
    engrave_labels(plane, labels, depth=depth, font=font)
