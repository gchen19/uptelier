#!/usr/bin/env python3
"""Writes the plot viewer's fixtures next to this file.

  python3 plot-fixtures.py        needs numpy, and ngspice on PATH

Touchstone files come from closed-form networks. The ngspice files are real
ngspice output. LTspice itself can't run here, so its files are written to its
format (UTF-16 header, double x and float y, .step restarts, negative
"compressed" times); lib/plot.test.js reads all of them back.
"""
import os, subprocess, tempfile
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
path = lambda n: os.path.join(HERE, n)
s2 = lambda a, b, c, d: np.array([[a, b], [c, d]])


def abcd_to_s(A, z=50.0):
    a, b, c, d = A[..., 0, 0], A[..., 0, 1], A[..., 1, 0], A[..., 1, 1]
    den = a + b / z + c * z + d
    S = np.empty(A.shape, complex)
    S[..., 0, 0] = (a + b / z - c * z - d) / den
    S[..., 0, 1] = 2 * (a * d - b * c) / den
    S[..., 1, 0] = 2 / den
    S[..., 1, 1] = (-a + b / z - c * z + d) / den
    return S


def series(z):
    A = np.zeros(z.shape + (2, 2), complex); A[..., 0, 0] = A[..., 1, 1] = 1; A[..., 0, 1] = z
    return A


def shunt(y):
    A = np.zeros(y.shape + (2, 2), complex); A[..., 0, 0] = A[..., 1, 1] = 1; A[..., 1, 0] = y
    return A


def bandpass(f):
    """Third-order coupled LC band-pass around 2.4 GHz with finite Q."""
    w, w0, bw = 2j * np.pi * f, 2 * np.pi * 2.4e9, 0.14
    q = 180
    def res_series(g):
        L = g * 50 / (bw * w0); C = 1 / (w0 ** 2 * L)
        return series(w * L * (1 + 1 / (1j * q)) + 1 / (w * C))
    def res_shunt(g):
        C = g / (bw * w0 * 50); L = 1 / (w0 ** 2 * C)
        return shunt(w * C * (1 + 1 / (1j * q)) + 1 / (w * L))
    return abcd_to_s(res_shunt(1.0316) @ res_series(1.1474) @ res_shunt(1.0316))


def pairs(v, fmt):
    if fmt == 'RI': return f'{v.real:.6g} {v.imag:.6g}'
    a = np.degrees(np.angle(v))
    m = 20 * np.log10(abs(v)) if fmt == 'DB' else abs(v)
    return f'{m:.6g} {a:.5g}'


def touchstone():
    f = np.linspace(1.5e9, 3.5e9, 161)
    S = bandpass(f)
    with open(path('filter.s2p'), 'w') as o:
        o.write('! Band-pass filter, 2.4 GHz\n! Port[1] = RF_IN\n! Port[2] = RF_OUT\n# GHz S DB R 50\n')
        for i, x in enumerate(f):
            o.write(f'{x/1e9:.5g} ' + ' '.join(pairs(S[i, r, c], 'DB') for r, c in [(0, 0), (1, 0), (0, 1), (1, 1)]) + '\n')
    # Patch antenna: a series RLC seen through a short line, 1 port, MA.
    f = np.linspace(2.2e9, 2.7e9, 101); w = 2 * np.pi * f
    z = 46 + 1j * (w * 9e-9 - 1 / (w * 4.7e-13))
    g = (z - 50) / (z + 50) * np.exp(-2j * w / 3e8 * 0.012)
    with open(path('antenna.s1p'), 'w') as o:
        o.write('# MHz S MA R 50\n')
        for x, v in zip(f, g): o.write(f'{x/1e6:.6g} {pairs(v, "MA")}\n')
    # Wilkinson-like 3 port and a 4 port coupler, RI, wrapped lines.
    f = np.linspace(1e9, 3e9, 21)
    with open(path('splitter.s3p'), 'w') as o:
        o.write('# HZ S RI R 50\n')
        for x in f:
            t = np.exp(-1j * np.pi / 2 * x / 2e9); r = 0.05 * (x / 2e9 - 1)
            M = np.array([[r, t * .7, t * .7], [t * .7, r, .03j], [t * .7, .03j, r]])
            for k in range(3): o.write((f'{x:.0f} ' if k == 0 else '  ') + ' '.join(pairs(v, 'RI') for v in M[k]) + '\n')
    with open(path('coupler.s4p'), 'w') as o:
        o.write('! 4 port\n# GHZ S MA R 50\n')
        for x in f:
            t = .7 * np.exp(-1j * np.pi / 2 * x / 2e9); c = -1j * t; z = 0.01 + 0j
            M = np.array([[z, t, c, .02], [t, z, .02, c], [c, .02, z, t], [.02, c, t, z]])
            for k in range(4): o.write((f'{x/1e9:.4g} ' if k == 0 else '  ') + ' '.join(pairs(v, 'MA') for v in M[k]) + '\n')
    # Version 2: 12_21 order, per-port reference, noise section.
    with open(path('amp-v2.s2p'), 'w') as o:
        o.write('[Version] 2.0\n# GHz S MA R 50\n[Number of Ports] 2\n[Two-Port Data Order] 12_21\n[Number of Frequencies] 3\n'
                '[Number of Noise Frequencies] 2\n[Reference] 50\n 75\n[Matrix Format] Full\n[Network Data]\n'
                '1 0.30 -20 0.05 40 4.0 150 0.40 -30\n2 0.25 -45 0.06 35 3.5 120 0.38 -50\n3 0.22 -80 0.07 30 3.0 95 0.35 -75\n'
                '[Noise Data]\n1 0.6 0.4 60 0.12\n2 0.8 0.35 80 0.13\n[End]\n')


RC = """* two pole filter
Vin in 0 dc 1 ac 1 pulse(0 1 10u 1u 1u 200u 400u)
R1 in mid 1k
C1 mid 0 10n
R2 mid out 4.7k
C2 out 0 2.2n
.end
"""


def ngspice():
    with tempfile.TemporaryDirectory() as d:
        def run(cmds, *extra):
            open(os.path.join(d, 'a.cir'), 'w').write(RC.replace('.end', '.control\n' + cmds + '\nquit\n.endc\n.end'))
            subprocess.run(['ngspice', '-b', 'a.cir'], cwd=d, check=True, capture_output=True)
        out = path('')
        run('op\nac dec 12 10 1meg\ntran 4u 400u\n' f'write {d}/all.raw op1.all ac1.all tran1.all\n')
        os.replace(f'{d}/all.raw', out + 'rc-ngspice.raw')
        run('set filetype=ascii\nac dec 5 10 1meg\n' f'write {d}/ascii.raw v(in) v(out)\n')
        os.replace(f'{d}/ascii.raw', out + 'rc-ngspice-ascii.raw')


def ltspice_header(title, plot, flags, names, n, tail='Binary'):
    h = (f'Title: * C:\\work\\{title}.asc\nDate: Tue Dec 22 09:00:00 2026\nPlotname: {plot}\nFlags: {flags}\n'
         f'No. Variables: {len(names)}\nNo. Points: {n:>12}\nOffset:   0.0000000000000000e+000\n'
         'Command: Linear Technology Corporation LTspice XVII\nVariables:\n')
    h += ''.join(f'\t{i}\t{a}\t{t}\n' for i, (a, t) in enumerate(names))
    return h + f'{tail}:\n'


def ltspice():
    # An RC step response for three resistors: one file, three runs.
    names = [('time', 'time'), ('V(in)', 'voltage'), ('V(out)', 'voltage'), ('I(R1)', 'device_current')]
    rows, rs = [], [1e3, 2.2e3, 4.7e3]
    for r in rs:
        t = np.concatenate([[0], np.geomspace(1e-7, 1e-3, 60)])
        out = 5 * (1 - np.exp(-t / (r * 47e-9)))
        for i, x in enumerate(t): rows.append((-x if i % 7 == 3 else x, 5.0, out[i], (5 - out[i]) / r))
    dt = np.dtype([('x', '<f8'), ('y', '<f4', 3)])
    a = np.array([(r[0], r[1:]) for r in rows], dt)
    with open(path('step-ltspice.raw'), 'wb') as o:
        o.write(ltspice_header('step', 'Transient Analysis', 'real forward stepped', names, len(rows)).encode('utf-16-le') + a.tobytes())
    with open(path('step-ltspice.log'), 'wb') as o:
        o.write(('Circuit: * C:\\work\\step.asc\n\n' + ''.join(f'.step r={r:g}\n' for r in rs) + '\nDate: Tue Dec 22\n').encode('utf-16-le'))
    # AC in LTspice's ASCII form.
    f = np.geomspace(10, 1e6, 26)
    h = 1 / (1 + 2j * np.pi * f * 1e3 * 47e-9)
    num = lambda v: f'{v:.16e}'
    with open(path('ac-ltspice-ascii.raw'), 'wb') as o:
        t = ltspice_header('ac', 'AC Analysis', 'complex forward log', [('frequency', 'frequency'), ('V(in)', 'voltage'), ('V(out)', 'voltage')], len(f), 'Values')
        for i, x in enumerate(f): t += f'{i}\t\t{num(x)},{num(0)}\n\t{num(1)},{num(0)}\n\t{num(h[i].real)},{num(h[i].imag)}\n'
        o.write(t.encode('utf-16-le'))


if __name__ == '__main__':
    touchstone(); ngspice(); ltspice()
