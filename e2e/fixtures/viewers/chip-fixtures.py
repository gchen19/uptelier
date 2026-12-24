#!/usr/bin/env python3
# Not made by this script, but straight from the tools:
#   verilator.vcd/.fst  the same run of a small design with structs, an enum and
#                       a 71-bit register, traced by Verilator 5.020 as VCD and FST
#   icetime.rpt         icetime -d hx1k -c 300 -m -t (nextpnr-ice40 output)
#   nextpnr-old.rpt     parts of a log of a nextpnr without a type column in its paths
"""Regenerates the layout and waveform fixtures.

Needs gdstk and klayout (pip), iverilog, and GTKWave's vcd2fst:
  python3 e2e/fixtures/viewers/chip-fixtures.py
layout-forms.oas is written by hand (one of every OASIS shape and repetition a
writer rarely emits); layout-golden.json is what KLayout reads in these files.
"""
import json, os, subprocess, tempfile
import gdstk
import klayout.db as db

HERE = os.path.dirname(os.path.abspath(__file__))
at = lambda n: os.path.join(HERE, n)


def layout():
    lib = gdstk.Library('CHIP', unit=1e-6, precision=1e-9)
    inv = lib.new_cell('INV')
    inv.add(gdstk.rectangle((0, 0), (1.2, 2.4), layer=1), gdstk.rectangle((0.5, 0.2), (0.7, 2.2), layer=5),
            gdstk.Polygon([(0.1, 0.3), (1.1, 0.3), (1.1, 0.7), (0.4, 0.7), (0.4, 1.9), (0.1, 1.9)], layer=8),
            gdstk.FlexPath([(0, 0), (1.2, 0)], 0.3, layer=8, ends='extended', simple_path=True),
            gdstk.Label('A', (0.6, 1.2), layer=8, texttype=1))
    row = lib.new_cell('ROW')
    row.add(gdstk.Reference(inv, (0, 0), columns=8, rows=1, spacing=(1.2, 0)))
    row.add(gdstk.Reference(inv, (9.6, 4.8), rotation=3.141592653589793, columns=8, rows=1, spacing=(1.2, 0)))
    top = lib.new_cell('TOP')
    for i in range(3):
        top.add(gdstk.Reference(row, (0, i * 4.8)))
    top.add(gdstk.Reference(inv, (12, 1), rotation=1.5707963267948966, x_reflection=True, magnification=2))
    top.add(gdstk.rectangle((-1, -1), (16, 15), layer=63), gdstk.Label('chip', (0, -0.8), layer=63))
    lib.write_gds(at('chip.gds'), timestamp=__import__('datetime').datetime(2024, 1, 1))
    lib.write_oas(at('chip.oas'), compression_level=9, detect_rectangles=True, detect_trapezoids=True)


def golden():
    out = {}
    for name in ('chip.gds', 'chip.oas', 'layout-forms.oas'):
        ly = db.Layout()
        ly.read(at(name))
        top = max(ly.top_cells(), key=lambda c: c.bbox().area())
        lay = {}
        for li in ly.layer_indexes():
            info, n, area, texts = ly.get_info(li), 0, 0, 0
            it = top.begin_shapes_rec(li)
            while not it.at_end():
                s = it.shape()
                if s.is_text():
                    texts += 1
                else:
                    n += 1
                    area += s.polygon.transformed(it.itrans() if not it.trans().is_complex() else it.trans()).area() if s.polygon else 0
                it.next()
            if n or texts:
                lay[f'{info.layer}/{info.datatype}'] = [n, round(area), texts]
        out[name] = {'top': top.name, 'layers': lay}
    with open(at('layout-golden.json'), 'w') as f:
        json.dump(out, f, indent=0, separators=(',', ':'))


TB = r'''`timescale 1ns/1ps
module tx(input clk, input rst_n, input [7:0] data, output reg txd);
  reg [3:0] n; reg [7:0] sh;
  always @(posedge clk or negedge rst_n)
    if (!rst_n) begin txd <= 1; n <= 0; end
    else if (n == 0) begin txd <= 0; sh <= data; n <= 9; end
    else begin txd <= sh[0]; sh <= {1'b1, sh[7:1]}; n <= n - 1; end
endmodule
module tb;
  reg clk = 0, rst_n = 0; reg [7:0] data = "H"; reg [39:0] wide = 1; reg [15:0] cnt = 0; reg oe = 0;
  real vout = 0; wire txd; wire [15:0] bus = oe ? cnt : 16'hzzzz;
  tx dut(.clk(clk), .rst_n(rst_n), .data(data), .txd(txd));
  always #5 clk = ~clk;
  always @(posedge clk) begin cnt <= cnt + 1; oe <= cnt[2]; wide <= wide * 5; vout = 1.8 * (1 - $exp(-$itor(cnt % 16) / 4.0)); if (dut.n == 1) data <= data + 1; end
  initial begin $dumpfile("uart.vcd"); $dumpvars(0, tb); #23 rst_n = 1; #400 $finish; end
endmodule
'''


def waves():
    with tempfile.TemporaryDirectory() as d:
        with open(f'{d}/tb.v', 'w') as f:
            f.write(TB)
        run = lambda *a: subprocess.run(a, cwd=d, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        run('iverilog', '-g2012', '-o', 't', 'tb.v')
        run('vvp', '-n', 't')
        t = open(f'{d}/uart.vcd').read().split('$date', 1)[1].split('$end', 1)[1]
        with open(at('uart.vcd'), 'w') as f:
            f.write('$date\n\tMon Jan  1 00:00:00 2024\n$end' + t)
        for flag, name in (('-4', 'uart-lz4'), ('-F', 'uart-fastlz'), ('-Z', 'uart-zlib'), ('-c', 'uart-gz')):
            run('vcd2fst', flag, at('uart.vcd'), at(f'{name}.fst'))


if __name__ == '__main__':
    layout()
    golden()
    waves()
