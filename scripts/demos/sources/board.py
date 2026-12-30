#!/usr/bin/env python3
"""Writes the KiCad project of the 'board-review' demo: a small sensor node.

    KICAD_SHARE=/usr/share/kicad python3 board.py <folder>

sensor.kicad_sch  sensor.kicad_pcb  sensor-moved.kicad_pcb

The two boards differ in one thing: where C3, the decoupling capacitor of the
microcontroller, sits. Symbols and footprints come from KiCad's own libraries;
the copper is routed here, and kicad-cli fills the ground areas and checks the
result (no DRC or ERC errors, or this stops).
"""
import glob, heapq, json, math, multiprocessing, os, re, subprocess, sys, uuid

OUT = sys.argv[1] if len(sys.argv) > 1 else '.'
SHARE = os.environ.get('KICAD_SHARE', '/usr/share/kicad')
CLI = os.environ.get('KICAD_CLI', 'kicad-cli')
uid = lambda *k: str(uuid.uuid5(uuid.NAMESPACE_URL, 'uptelier-demo/' + '/'.join(map(str, k))))


# ---- s-expressions ---------------------------------------------------------------

class Q(str):
    """A quoted string."""


def parse(text):
    stack = [[]]
    for m in re.finditer(r'"((?:\\.|[^"\\])*)"|([()])|([^\s()"]+)', text):
        if m.group(2) == '(':
            stack.append([])
        elif m.group(2) == ')':
            x = stack.pop()
            stack[-1].append(x)
        elif m.group(3) is not None:
            stack[-1].append(m.group(3))
        else:
            stack[-1].append(Q(m.group(1)))
    return stack[0][0]


def dump(x, ind=0):
    if isinstance(x, Q):
        return f'"{x}"'
    if not isinstance(x, list):
        return f'{x:.4f}'.rstrip('0').rstrip('.') if isinstance(x, float) else str(x)
    flat = '(' + ' '.join(dump(y) for y in x) + ')'
    if len(flat) < 110:
        return flat
    return '(' + ' '.join(dump(y) for y in x if not isinstance(y, list)) + ''.join('\n' + '\t' * (ind + 1) + dump(y, ind + 1) for y in x if isinstance(y, list)) + '\n' + '\t' * ind + ')'


kids = lambda x, k: [y for y in x if isinstance(y, list) and y and y[0] == k]
kid = lambda x, k: next(iter(kids(x, k)), None)


# ---- the design ------------------------------------------------------------------

# ref: symbol, value, footprint, {pin: net}
PARTS = {
    'J1': ('Connector_Generic:Conn_01x02', '5V in', 'Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical', {1: '+5V', 2: 'GND'}),
    'C1': ('Device:C', '1u', 'Capacitor_SMD:C_0603_1608Metric', {1: '+5V', 2: 'GND'}),
    'U1': ('Regulator_Linear:AP2112K-3.3', 'AP2112K-3.3', 'Package_TO_SOT_SMD:SOT-23-5', {1: '+5V', 2: 'GND', 3: '+5V', 4: None, 5: '+3V3'}),
    'C2': ('Device:C', '1u', 'Capacitor_SMD:C_0603_1608Metric', {1: '+3V3', 2: 'GND'}),
    'C3': ('Device:C', '100n', 'Capacitor_SMD:C_0603_1608Metric', {1: '+3V3', 2: 'GND'}),
    'U2': ('MCU_Microchip_ATtiny:ATtiny85-20S', 'ATtiny85', 'Package_SO:SOIC-8_5.3x5.3mm_P1.27mm', {1: 'RESET', 2: None, 3: None, 4: 'GND', 5: 'SDA', 6: 'LED', 7: 'SCL', 8: '+3V3'}),
    'R1': ('Device:R', '4k7', 'Resistor_SMD:R_0603_1608Metric', {1: '+3V3', 2: 'SDA'}),
    'R2': ('Device:R', '4k7', 'Resistor_SMD:R_0603_1608Metric', {1: '+3V3', 2: 'SCL'}),
    'R3': ('Device:R', '1k', 'Resistor_SMD:R_0603_1608Metric', {1: 'LED', 2: 'LED_A'}),
    'R4': ('Device:R', '10k', 'Resistor_SMD:R_0603_1608Metric', {1: '+3V3', 2: 'RESET'}),
    'D1': ('Device:LED', 'green', 'LED_SMD:LED_0603_1608Metric', {1: 'GND', 2: 'LED_A'}),
    'J2': ('Connector_Generic:Conn_01x04', 'Sensor', 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical', {1: '+3V3', 2: 'GND', 3: 'SDA', 4: 'SCL'}),
}


# ---- the schematic ---------------------------------------------------------------

def symbol(name):
    lib, part = name.split(':')
    s = parse(open(f'{SHARE}/symbols/{lib}.kicad_symdir/{part}.kicad_sym').read())
    s = kid(s, 'symbol')
    base = kid(s, 'extends')
    if base:
        b = symbol(f'{lib}:{base[1]}')
        own = {p[1]: p for p in kids(s, 'property')}
        old = str(b[1]).split(':')[1]
        b = [x for x in b if not (isinstance(x, list) and x[0] == 'property')]
        at = next(i for i, x in enumerate(b) if isinstance(x, list) and x[0] == 'symbol')
        b[at:at] = own.values()
        for x in kids(b, 'symbol'):
            x[1] = Q(x[1].replace(old, part, 1))
        s = b
    s[1] = Q(name)
    return s


def pins(sym):
    out = {}
    for unit in kids(sym, 'symbol'):
        for p in kids(unit, 'pin'):
            out[kid(p, 'number')[1]] = tuple(float(v) for v in kid(p, 'at')[1:3])
    return out


ROOT = uid('root')
G = 1.27


class Sheet:
    def __init__(self):
        self.lib, self.items, self.n = {}, [], 0

    def add(self, ref, lib, value, x, y, rot=0, mirror=False, fp='', texts=None):
        """At x, y (in steps of 1.27 mm). Returns where each pin is."""
        if lib not in self.lib:
            self.lib[lib] = symbol(lib)
        s, power = self.lib[lib], lib.startswith('power:')
        X, Y = x * G, y * G
        hide = [['hide', 'yes']]
        def prop(k, v, at, hidden, just=None):
            e = ['effects', ['font', ['size', 1.27, 1.27]]] + ([['justify', just]] if just else []) + (hide if hidden else [])
            return ['property', Q(k), Q(v), ['at', X + at[0], Y + at[1], rot if rot in (90, 270) and not power else 0], e]
        side = 'right' if rot == 90 else 'left'
        r, v = texts or ((2.54, -1.27), (2.54, 1.27))
        inst = ['symbol', ['lib_id', Q(lib)], ['at', X, Y, rot]] + ([['mirror', 'y']] if mirror else []) + [
            ['unit', 1], ['exclude_from_sim', 'no'], ['in_bom', 'yes'], ['on_board', 'yes'], ['dnp', 'no'], ['uuid', Q(uid('sym', ref))],
            prop('Reference', ref, r, power, side), prop('Value', value, v, lib.endswith('PWR_FLAG'), None if power else side), prop('Footprint', fp, (0, 0), True)]
        inst += [['pin', Q(n), ['uuid', Q(uid('pin', ref, n))]] for n in pins(s)]
        inst.append(['instances', ['project', Q('sensor'), ['path', Q('/' + ROOT), ['reference', Q(ref)], ['unit', 1]]]])
        self.items.append(inst)
        a, m = math.radians(rot), -1 if mirror else 1
        at = {}
        for n, (px, py) in pins(s).items():
            qx, qy = px * math.cos(a) - py * math.sin(a), px * math.sin(a) + py * math.cos(a)
            at[int(n)] = (round((X + m * qx) / G, 3), round((Y - qy) / G, 3))
        return at

    def power(self, net, x, y, rot=0):
        self.n += 1
        up = net != 'GND'
        self.add(f'#PWR{self.n:02}', f'power:{net}', net, x, y, rot, texts=((0, 0), (0, -3.6 if up else 3.8)))

    def flag(self, x, y):
        self.n += 1
        self.add(f'#FLG{self.n:02}', 'power:PWR_FLAG', 'PWR_FLAG', x, y)

    def wire(self, *pts):
        for a, b in zip(pts, pts[1:]):
            self.items.append(['wire', ['pts', ['xy', a[0] * G, a[1] * G], ['xy', b[0] * G, b[1] * G]], ['stroke', ['width', 0], ['type', 'default']], ['uuid', Q(uid('wire', a, b))]])

    def dot(self, *pts):
        for x, y in pts:
            self.items.append(['junction', ['at', x * G, y * G], ['diameter', 0], ['color', 0, 0, 0, 0], ['uuid', Q(uid('dot', x, y))]])

    def label(self, text, x, y, right=False):
        self.items.append(['label', Q(text), ['at', x * G, y * G, 180 if right else 0], ['effects', ['font', ['size', 1.27, 1.27]], ['justify', 'right' if right else 'left', 'bottom']], ['uuid', Q(uid('label', text, x, y))]])

    def nc(self, x, y):
        self.items.append(['no_connect', ['at', x * G, y * G], ['uuid', Q(uid('nc', x, y))]])

    def note(self, text, x, y, size=2.0):
        self.items.append(['text', Q(text), ['exclude_from_sim', 'no'], ['at', x * G, y * G, 0], ['effects', ['font', ['size', size, size], ['bold', 'yes']], ['justify', 'left', 'bottom']], ['uuid', Q(uid('text', text))]])

    def text(self):
        return dump(['kicad_sch', ['version', 20231120], ['generator', Q('eeschema')], ['generator_version', Q('8.0')], ['uuid', Q(ROOT)], ['paper', Q('A5')],
                     ['title_block', ['title', Q('Sensor node')], ['date', Q('2026-12-30')], ['rev', Q('A')]],
                     ['lib_symbols', *self.lib.values()], *self.items, ['sheet_instances', ['path', Q('/'), ['page', Q('1')]]]]) + '\n'


def schematic():
    s = Sheet()
    def part(ref, x, y, **k):
        lib, value, fp, _ = PARTS[ref]
        return s.add(ref, lib, value, x, y, fp=fp, **k)
    side = ((2.2, -1.0), (2.2, 1.5))

    s.note('3.3 V supply', 14, 18)
    top, low = 28, 42
    j = part('J1', 16, top, mirror=True, texts=((-2.5, -4.2), (-2.5, 6.4)))
    c1 = part('C1', 34, top + 3, texts=side)
    u = part('U1', 50, top + 2, texts=((-5, -6.6), (0, -6.6)))
    c2 = part('C2', 66, top + 3, texts=side)
    s.wire(j[1], (34, top), (u[1][0] - 2, top), u[1])
    s.wire((u[1][0] - 2, top), (u[1][0] - 2, u[3][1]), u[3])
    s.wire(j[2], (j[2][0] + 4, j[2][1]), (j[2][0] + 4, low), (34, low), (50, low), (66, low))
    s.wire(c1[2], (34, low)); s.wire(u[2], (50, low)); s.wire(c2[2], (66, low))
    s.wire(u[5], (66, top), (74, top))
    s.power('+5V', 28, top); s.flag(24, top); s.power('GND', 50, low); s.flag(26, low); s.power('+3V3', 74, top)
    s.dot((34, top), (28, top), (24, top), (u[1][0] - 2, top), (34, low), (50, low), (26, low), (66, top))
    s.nc(*u[4])

    s.note('Controller', 14, 56)
    m = part('U2', 44, 72, texts=((-11.2, -1.2), (-11.2, 1.4)))
    vcc, gnd = m[8], m[4]
    c3 = part('C3', 20, 72, texts=side)
    s.wire(vcc, (vcc[0], 58)); s.wire(gnd, (gnd[0], 86))
    s.wire(c3[1], (20, 60), (vcc[0], 60)); s.wire(c3[2], (20, 84), (gnd[0], 84))
    s.dot((vcc[0], 60), (gnd[0], 84))
    s.power('+3V3', vcc[0], 58); s.power('GND', gnd[0], 86)
    for n in (2, 3):
        s.nc(*m[n])
    for n, name in ((5, 'SDA'), (6, 'LED'), (7, 'SCL'), (1, 'RESET')):
        s.wire(m[n], (m[n][0] + 8, m[n][1])); s.label(name, m[n][0] + 2, m[n][1])

    s.note('Sensor and status', 88, 18)
    y = 38
    k = part('J2', 126, y, texts=((-1.5, -4.8), (-1.5, 9.4)))
    r1 = part('R1', 100, 31, texts=side); r2 = part('R2', 110, 31, texts=side)
    s.power('+3V3', 100, 25); s.wire((100, 25), r1[1]); s.wire((100, 25), (110, 25), r2[1]); s.dot((100, 25))
    s.wire(r1[2], (100, k[3][1]), k[3]); s.wire(r2[2], (110, k[4][1]), k[4])
    s.wire((92, k[3][1]), (100, k[3][1])); s.wire((92, k[4][1]), (110, k[4][1]))
    s.dot((100, k[3][1]), (110, k[4][1]))
    s.label('SDA', 92, k[3][1]); s.label('SCL', 92, k[4][1])
    s.wire((110, 25), (120, 25), (120, k[1][1]), k[1]); s.dot((110, 25))
    s.wire(k[2], (118, k[2][1]), (118, 48)); s.power('GND', 118, 48)

    r3 = part('R3', 94, 62, texts=side); d = part('D1', 94, 74, rot=90, texts=((3.2, -1.0), (3.2, 1.5)))
    s.wire((94, 56), r3[1]); s.label('LED', 94, 56); s.wire(r3[2], d[2]); s.wire(d[1], (94, 82)); s.power('GND', 94, 82)
    r4 = part('R4', 112, 62, texts=side)
    s.power('+3V3', 112, 56); s.wire((112, 56), r4[1]); s.wire(r4[2], (112, 72), (118, 72)); s.label('RESET', 112, 72)
    return s.text()


# ---- the board -------------------------------------------------------------------

# Upright, as the phone is.
W, H = 26.0, 36.0
OX, OY = 60.0, 30.0
# ref: x, y, turn, and where its name goes
PLACE = {
    'J1': (3.4, 8.6, 0, (0, 5.0)), 'C1': (8.2, 9.6, 90, (0, -2.6)), 'U1': (13.0, 9.6, 0, (0, -2.6)), 'C2': (17.8, 9.6, 90, (0, -2.6)),
    'J2': (22.8, 14.4, 0, (0, -2.6)),
    'R1': (15.2, 14.2, 90, (-1.9, 0)), 'R2': (18.6, 14.2, 90, (1.9, 0)),
    'U2': (12.6, 23.0, 0, (0, 0)), 'R4': (5.0, 21.0, 90, (0, -2.6)),
    'C3': (5.0, 31.6, 0, (2.8, 0)),
    'R3': (13.4, 31.6, 0, (0, -1.7)), 'D1': (19.6, 31.6, 180, (0, -1.7)),
}
MOVED = {'C3': (14.6, 18.2, 180, (-2.7, 0))}
WIDTH = {'+5V': 0.5, '+3V3': 0.4}
CLEAR, STEP = 0.2, 0.2
VIA, DRILL = 0.7, 0.35


def turn(x, y, a):
    r = math.radians(a)
    return x * math.cos(r) + y * math.sin(r), -x * math.sin(r) + y * math.cos(r)


def board(place):
    nets = [''] + sorted({n for p in PARTS.values() for n in p[3].values() if n})
    number = lambda net: nets.index(net or '')
    out, pads = [], []
    for ref, (lib, value, fpname, conn) in PARTS.items():
        x, y, rot, name = place[ref]
        d, f = fpname.split(':')
        fp = parse(open(f'{SHARE}/footprints/{d}.pretty/{f}.kicad_mod').read())
        body = []
        for it in fp[2:]:
            if not isinstance(it, list) or it[0] in ('version', 'generator', 'generator_version', 'layer', 'uuid', 'tstamp', 'embedded_fonts', 'model', 'property', 'duplicate_pad_numbers_are_jumpers', 'units'):
                continue
            if it[0] == 'fp_text':
                continue
            it = [z for z in it if not (isinstance(z, list) and z[0] in ('uuid', 'tstamp'))]
            if it[0] == 'pad':
                n = it[1]
                at = kid(it, 'at')
                px, py = float(at[1]), float(at[2])
                own = float(at[3]) if len(at) > 3 else 0
                it[it.index(at)] = ['at', px, py, (own + rot) % 360]
                net = conn.get(int(n)) if n else None
                if net:
                    it.append(['net', number(net), Q(net)])
                sx, sy = (float(v) for v in kid(it, 'size')[1:3])
                if (own + rot) % 180:
                    sx, sy = sy, sx
                tx, ty = turn(px, py, rot)
                pads.append({'ref': ref, 'n': n, 'net': net, 'x': x + tx, 'y': y + ty, 'w': sx, 'h': sy, 'thru': it[2] == 'thru_hole'})
            body.append(it)
        prop = lambda k, v, layer, at, hide: ['property', Q(k), Q(v), ['at', *at, 0], ['layer', Q(layer)]] + ([['hide', 'yes']] if hide else []) + [['uuid', Q(uid(k, ref))], ['effects', ['font', ['size', 1, 1], ['thickness', 0.15]]]]
        nx, ny = turn(*name, -rot)
        out.append(['footprint', Q(fpname), ['layer', Q('F.Cu')], ['uuid', Q(uid('fp', ref))], ['at', OX + x, OY + y, rot],
                    prop('Reference', ref, 'F.SilkS', (nx, ny), False), prop('Value', value, 'F.Fab', (0, 0), True), ['path', Q('/' + uid('sym', ref))], *body])

    tracks, vias = route(pads, place)
    for net, layer, pts in tracks:
        for a, b in zip(pts, pts[1:]):
            out.append(['segment', ['start', OX + a[0], OY + a[1]], ['end', OX + b[0], OY + b[1]], ['width', WIDTH.get(net, 0.25)], ['layer', Q(layer)], ['net', number(net)], ['uuid', Q(uid('t', net, layer, a, b))]])
    for net, x, y in vias:
        out.append(['via', ['at', OX + x, OY + y], ['size', VIA], ['drill', DRILL], ['layers', Q('F.Cu'), Q('B.Cu')], ['net', number(net)], ['uuid', Q(uid('v', net, x, y))]])
    r = 2.0
    line = lambda a, b: ['gr_line', ['start', OX + a[0], OY + a[1]], ['end', OX + b[0], OY + b[1]], ['stroke', ['width', 0.1], ['type', 'default']], ['layer', Q('Edge.Cuts')], ['uuid', Q(uid('e', a, b))]]
    k = r * (1 - math.sqrt(.5))
    arc = lambda a, m, b: ['gr_arc', ['start', OX + a[0], OY + a[1]], ['mid', OX + m[0], OY + m[1]], ['end', OX + b[0], OY + b[1]], ['stroke', ['width', 0.1], ['type', 'default']], ['layer', Q('Edge.Cuts')], ['uuid', Q(uid('a', a, b))]]
    out += [line((r, 0), (W - r, 0)), arc((W - r, 0), (W - k, k), (W, r)), line((W, r), (W, H - r)), arc((W, H - r), (W - k, H - k), (W - r, H)),
            line((W - r, H), (r, H)), arc((r, H), (k, H - k), (0, H - r)), line((0, H - r), (0, r)), arc((0, r), (k, k), (r, 0))]
    out.append(['gr_text', Q('SENSOR NODE  rev A'), ['at', OX + W / 2, OY + 3.2, 0], ['layer', Q('F.SilkS')], ['uuid', Q(uid('title'))], ['effects', ['font', ['size', 1.2, 1.2], ['thickness', 0.2]]]])
    # Ground on the back only: a filled front would cover the part names in the viewer.
    for layer in ('B.Cu',):
        m = 0.4
        out.append(['zone', ['net', number('GND')], ['net_name', Q('GND')], ['layer', Q(layer)], ['uuid', Q(uid('z', layer))], ['hatch', 'edge', 0.5], ['connect_pads', ['clearance', 0.25]], ['min_thickness', 0.25], ['filled_areas_thickness', 'no'],
                    ['fill', 'yes', ['thermal_gap', 0.3], ['thermal_bridge_width', 0.4]], ['polygon', ['pts', *[['xy', OX + a, OY + b] for a, b in ((m, m), (W - m, m), (W - m, H - m), (m, H - m))]]]])
    layers = [(0, 'F.Cu', 'signal'), (31, 'B.Cu', 'signal'), (34, 'B.Paste', 'user'), (35, 'F.Paste', 'user'), (36, 'B.SilkS', 'user'), (37, 'F.SilkS', 'user'), (38, 'B.Mask', 'user'), (39, 'F.Mask', 'user'),
              (44, 'Edge.Cuts', 'user'), (45, 'Margin', 'user'), (46, 'B.CrtYd', 'user'), (47, 'F.CrtYd', 'user'), (48, 'B.Fab', 'user'), (49, 'F.Fab', 'user')]
    return dump(['kicad_pcb', ['version', 20240108], ['generator', Q('pcbnew')], ['generator_version', Q('8.0')], ['general', ['thickness', 1.6]], ['paper', Q('A5')],
                 ['layers', *[[n, Q(a), t] for n, a, t in layers]], ['setup', ['pad_to_mask_clearance', 0]], *[['net', i, Q(n)] for i, n in enumerate(nets)], *out]) + '\n'


def route(pads, place):
    """A small two-layer maze router: 0.2 mm steps, eight directions."""
    nx, ny = int(W / STEP) + 1, int(H / STEP) + 1
    tracks, vias, laid = [], [], []  # laid: (net, layer or None, x0, y0, x1, y1, half width)

    def gap(x, y, box):
        return math.hypot(max(box['x'] - box['w'] / 2 - x, 0, x - box['x'] - box['w'] / 2), max(box['y'] - box['h'] / 2 - y, 0, y - box['y'] - box['h'] / 2))

    def seg(x, y, s):
        _, _, x0, y0, x1, y1, _ = s
        L = (x1 - x0) ** 2 + (y1 - y0) ** 2
        t = max(0, min(1, ((x - x0) * (x1 - x0) + (y - y0) * (y1 - y0)) / L)) if L else 0
        return math.hypot(x - x0 - t * (x1 - x0), y - y0 - t * (y1 - y0))

    def grid(net, half):
        free = [bytearray(nx * ny), bytearray(nx * ny)]
        for j in range(ny):
            for i in range(nx):
                x, y = i * STEP, j * STEP
                edge = min(x, y, W - x, H - y) >= 0.5 + half
                for l in (0, 1):
                    ok = edge and all(p['net'] == net or not (l == 0 or p['thru']) or gap(x, y, p) >= half + CLEAR for p in pads)
                    ok = ok and all(s[0] == net or (s[1] is not None and s[1] != l) or seg(x, y, s) >= half + s[6] + CLEAR for s in laid)
                    free[l][j * nx + i] = ok
        return free

    def search(free, wide, src, dst):
        """src and dst: sets of (layer, i, j)."""
        dist = {s: 0 for s in src}
        prev = {}
        heap = [(0, s) for s in src]
        heapq.heapify(heap)
        while heap:
            d, s = heapq.heappop(heap)
            if d > dist[s]:
                continue
            if s in dst:
                path = [s]
                while s in prev:
                    s = prev[s]
                    path.append(s)
                return path[::-1]
            l, i, j = s
            was = prev.get(s)
            for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                a, b = i + di, j + dj
                if not (0 <= a < nx and 0 <= b < ny) or not free[l][b * nx + a]:
                    continue
                bend = 0 if not was or was[0] != l or (i - was[1], j - was[2]) == (di, dj) else 1.5
                nd, t = d + math.hypot(di, dj) * (1.0 if l == 0 else 1.15) + bend, (l, a, b)
                if nd < dist.get(t, 1e9):
                    dist[t] = nd; prev[t] = s
                    heapq.heappush(heap, (nd, t))
            t = (1 - l, i, j)
            if wide[0][j * nx + i] and wide[1][j * nx + i] and d + 14 < dist.get(t, 1e9):
                dist[t] = d + 14; prev[t] = s
                heapq.heappush(heap, (d + 14, t))
        return None

    def lay(net, path):
        half = WIDTH.get(net, 0.25) / 2
        run = [path[0]]
        def flush():
            pts = [(round(p[1] * STEP, 3), round(p[2] * STEP, 3)) for p in run]
            keep = [pts[0]] + [b for a, b, c in zip(pts, pts[1:], pts[2:]) if (round(b[0] - a[0], 3), round(b[1] - a[1], 3)) != (round(c[0] - b[0], 3), round(c[1] - b[1], 3))] + [pts[-1]]
            if len(pts) > 1:
                tracks.append((net, ('F.Cu', 'B.Cu')[run[0][0]], keep))
                laid.extend((net, run[0][0], *a, *b, half) for a, b in zip(keep, keep[1:]))
        for a, b in zip(path, path[1:]):
            if a[0] != b[0]:
                flush(); run = [b]
                x, y = round(b[1] * STEP, 3), round(b[2] * STEP, 3)
                vias.append((net, x, y)); laid.append((net, None, x, y, x, y, VIA / 2))
            else:
                run.append(b)
        flush()

    def inside(p):
        c = [(l, i, j) for l in ((0, 1) if p['thru'] else (0,)) for i in range(nx) for j in range(ny)
             if abs(i * STEP - p['x']) <= min(p['w'] / 2, 0.21) and abs(j * STEP - p['y']) <= min(p['h'] / 2, 0.21)]
        return set(c)

    # Ground needs a way down beside every surface pad; the rest is copper area.
    ground = [p for p in pads if p['net'] == 'GND' and not p['thru']]
    order = [('gnd', p) for p in ground] + [('net', n) for n in ('+5V', '+3V3', 'SDA', 'SCL', 'LED', 'LED_A', 'RESET')]
    for kind, what in order:
        net = 'GND' if kind == 'gnd' else what
        half = WIDTH.get(net, 0.25) / 2
        free, wide = grid(net, half), grid(net, VIA / 2)
        if kind == 'gnd':
            # The nearest free place for a via that isn't in a pad.
            best = None
            for j in range(ny):
                for i in range(nx):
                    x, y = i * STEP, j * STEP
                    g = gap(x, y, what)
                    if wide[0][j * nx + i] and wide[1][j * nx + i] and all(gap(x, y, p) >= VIA / 2 + 0.15 for p in pads) and (best is None or math.hypot(x - what['x'], y - what['y']) < best[0]):
                        best = (math.hypot(x - what['x'], y - what['y']), i, j)
            path = search(free, [bytearray(nx * ny)] * 2, inside(what), {(0, best[1], best[2])})
            lay(net, path)
            x, y = round(best[1] * STEP, 3), round(best[2] * STEP, 3)
            vias.append((net, x, y)); laid.append((net, None, x, y, x, y, VIA / 2))
            continue
        todo = [inside(p) for p in pads if p['net'] == net]
        have = todo.pop(0)
        while todo:
            path = search(free, wide, have, set().union(*todo))
            if not path:
                raise SystemExit(f'could not route {net}')
            lay(net, path)
            hit = next(t for t in todo if path[-1] in t)
            todo.remove(hit)
            have = have | hit | set(path)
    return tracks, vias


# ---- write, fill, check ----------------------------------------------------------

def cli(*a):
    r = subprocess.run([CLI, *a], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f'{" ".join(a)}: {r.stdout}{r.stderr}')


def problems(kind, path):
    rep = path + '.json'
    cli(*kind, '--format', 'json', '--severity-error', '-o', rep, path)
    d = json.load(open(rep)); os.remove(rep)
    return [v for k in ('violations', 'unconnected_items') for v in d.get(k, [])] + [v for s in d.get('sheets', []) for v in s['violations']]


if __name__ == '__main__':
    at = lambda n: os.path.join(OUT, n)
    os.makedirs(OUT, exist_ok=True)
    open(at('sensor.kicad_sch'), 'w').write(schematic())
    bad = problems(('sch', 'erc'), at('sensor.kicad_sch'))

    global build
    def build(job):
        name, place = job
        text = board(place)
        # KiCad fills the ground areas and saves in its newest format; the areas
        # are put into the KiCad 8 file, which older versions open too.
        full, report = at(f'filled-{name}'), at(f'{name}.txt')
        open(full, 'w').write(text)
        cli('pcb', 'drc', '--refill-zones', '--save-board', '-o', report, full)
        areas = [kids(z, 'filled_polygon') for z in kids(parse(open(full).read()), 'zone')]
        tree = parse(text)
        for z, a in zip(kids(tree, 'zone'), areas):
            z.extend(a)
        open(at(name), 'w').write(dump(tree) + '\n')
        found = problems(('pcb', 'drc'), at(name))
        for f in glob.glob(at(f'filled-{name[:-10]}.*')) + [report, at(name)[:-4] + '_prl']:
            if os.path.exists(f):
                os.remove(f)
        return found
    with multiprocessing.Pool(2) as pool:
        for found in pool.map(build, [('sensor.kicad_pcb', PLACE), ('sensor-moved.kicad_pcb', {**PLACE, **MOVED})]):
            bad += found
    for b in bad:
        print(b['type'], b['description'], [i['description'] + str(i.get('pos')) for i in b['items']])
    sys.exit(1 if bad else 0)
