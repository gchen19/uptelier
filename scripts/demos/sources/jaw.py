"""A gripper jaw: a plate with four M4 screws, an arm, and a soft pad on its tip.

    QT_QPA_PLATFORM=offscreen freecad jaw.py

writes jaw.step next to this file (or to $OUT), without opening a window. It is
not run with freecadcmd because that one can't write colours.
"""
import os, re, sys, traceback
import FreeCAD as App
import ImportGui
import Part
from FreeCAD import Vector as V

REACH = 26  # mm, from the front of the arm's foot to its tip

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('OUT') or os.path.join(HERE, 'jaw.step')
WIDTH, TIP = 18, 10 + REACH


def rod(d, h, x, y, z, along=V(0, 0, 1)):
    return Part.makeCylinder(d / 2, h, V(x, y, z), along)


def upright(shape):
    """The vertical edges of a block."""
    return [e for e in shape.Edges if abs(e.tangentAt(e.FirstParameter).z) > .999]


def make():
    # The plate: M4 socket heads sit flush in it.
    plate = Part.makeBox(40, 36, 8, V(-20, -18, 0))
    plate = plate.makeFillet(5, upright(plate))
    plate = plate.makeChamfer(.6, [e for e in plate.Edges if e.BoundBox.ZMin > 7.99])
    for x in (-14, 14):
        for y in (-13, 13):
            plate = plate.cut(rod(4.5, 8, x, y, 0)).cut(rod(8, 4.4, x, y, 3.6))

    # The arm: one outline, as wide as WIDTH, lighter by a hole through the side.
    line = [(-10, 8), (10, 8), (10, 27), (TIP, 40), (TIP, 52), (-3, 52), (-10, 45)]
    arm = Part.Face(Part.makePolygon([V(x, -WIDTH / 2, z) for x, z in line + line[:1]])).extrude(V(0, WIDTH, 0))
    inner = [e for e in arm.Edges if abs(e.BoundBox.XMin - 10) < .01 and abs(e.BoundBox.ZMin - 27) < .01 and e.BoundBox.ZLength < .01]
    arm = arm.makeFillet(6, inner)
    arm = arm.makeChamfer(1, [e for e in arm.Edges if abs(e.BoundBox.XMin - TIP) < .01 and abs(e.BoundBox.XMax - TIP) < .01])
    arm = arm.cut(rod(10, WIDTH, 0, -WIDTH / 2, 30, V(0, 1, 0)))

    # The pad: grooves for grip, one countersunk M3 screw into the arm.
    X = TIP - 11
    pad = Part.makeBox(18, 14, 6, V(X - 9, -7, 52))
    pad = pad.makeFillet(2, upright(pad))
    for x in (X - 6.5, X + 6.5):
        pad = pad.cut(Part.makeBox(1.6, 14, 1.4, V(x - .8, -7, 56.6)))
    pad = pad.cut(rod(3.4, 6, X, 0, 52)).cut(Part.makeCone(1.7, 3.2, 1.8, V(X, 0, 56.2)))
    arm = arm.cut(rod(2.5, 8, X, 0, 44))

    # Right before it is written: whole solids that touch and don't overlap.
    parts = {'plate': (plate, (.30, .36, .44)), 'arm': (arm, (.16, .45, .80)), 'pad': (pad, (.93, .52, .13))}
    for name, (s, _) in parts.items():
        assert s.isValid() and len(s.Solids) == 1, name
    assert plate.common(arm).Volume < 1e-6 and arm.common(pad).Volume < 1e-6
    assert abs(arm.BoundBox.XMax - 10 - REACH) < 1e-6

    doc = App.newDocument('jaw')
    top = doc.addObject('App::Part', 'jaw')
    for name, (s, color) in parts.items():
        o = doc.addObject('Part::Feature', name)
        o.Shape = s.Solids[0]
        o.ViewObject.ShapeColor = color
        top.addObject(o)
    doc.recompute()
    ImportGui.export([top], OUT)
    # No date, so that the same part gives the same file, but for the order of the colours.
    text = open(OUT).read()
    open(OUT, 'w').write(re.sub(r"(FILE_NAME\('[^']*',\s*')[^']*'", r"\g<1>2026-01-01T00:00:00'", text, count=1))
    b = Part.makeCompound([s for s, _ in parts.values()]).BoundBox
    print(f'wrote {os.path.basename(OUT)}: reach {REACH} mm, {b.XLength:.0f} x {b.YLength:.0f} x {b.ZLength:.0f} mm', file=sys.__stdout__)


# FreeCAD would stay open, and would not say that something went wrong.
code = 1
try:
    make()
    code = 0
except Exception:
    traceback.print_exc(file=sys.__stderr__)  # sys.stderr is FreeCAD's own report view
sys.__stdout__.flush(); sys.__stderr__.flush()
os._exit(code)
