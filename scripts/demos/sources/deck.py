#!/usr/bin/env python3
"""Writes the slides of the 'question-a-slide' demo: review.pptx and, with the
answer worked in, review-loss.pptx. Needs python-pptx.

    python3 deck.py <folder>

The numbers belong together: 15 W out at 91.0 % is 1.48 W of loss, and the four
parts of it add up to that.
"""
import os, sys
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_SHAPE
from pptx.util import Inches, Pt

OUT = sys.argv[1] if len(sys.argv) > 1 else '.'
INK, SOFT, BLUE, ORANGE = (RGBColor.from_string(c) for c in ('1B222C', '5F6670', '1D5CC4', 'D9661F'))
LOSS = (('Inductor', 0.62), ('High-side FET', 0.48), ('Low-side FET', 0.25), ('The rest', 0.13))


def text(s, x, y, w, h, words, size, color=INK, bold=False):
    f = s.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)).text_frame
    f.word_wrap = True
    for i, t in enumerate(words if isinstance(words, list) else [words]):
        p = f.paragraphs[0] if i == 0 else f.add_paragraph()
        p.space_after = Pt(size * .5)
        r = p.add_run(); r.text = t
        r.font.size, r.font.bold, r.font.color.rgb, r.font.name = Pt(size), bold, color, 'Arial'


def look(chart, color, size, fmt, least=None, most=None):
    chart.font.size, chart.font.name, chart.font.color.rgb = Pt(size), 'Arial', SOFT
    chart.has_legend, chart.has_title = False, False
    plot = chart.plots[0]
    plot.has_data_labels = True
    plot.data_labels.number_format, plot.data_labels.number_format_is_linked = fmt, False
    plot.data_labels.font.size, plot.data_labels.font.bold, plot.data_labels.font.color.rgb = Pt(size), True, INK
    v = chart.value_axis
    v.visible, v.has_major_gridlines = False, False
    if least is not None:
        v.minimum_scale, v.maximum_scale = least, most
    f = plot.series[0].format.fill
    f.solid(); f.fore_color.rgb = color
    plot.gap_width = 60


def slide(p, head):
    s = p.slides.add_slide(p.slide_layouts[6])
    b = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, Inches(.22), p.slide_height)
    b.fill.solid(); b.fill.fore_color.rgb = BLUE; b.line.fill.background()
    text(s, .7, .45, 11.8, 1.1, head, 38, bold=True)
    return s


def deck(name, loss):
    p = Presentation()
    p.slide_width, p.slide_height = Inches(13.333), Inches(7.5)
    s = p.slides.add_slide(p.slide_layouts[6])
    b = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, p.slide_width, p.slide_height)
    b.fill.solid(); b.fill.fore_color.rgb = BLUE; b.line.fill.background()
    white = RGBColor(255, 255, 255)
    text(s, 1, 2.4, 11, 1.4, '5 V supply, rev C', 60, white, True)
    text(s, 1, 3.9, 11, 1, 'Design review', 32, white)

    s = slide(p, 'What changed since rev B')
    text(s, .7, 2, 11.5, 4, ['12 V in, 5 V out, now 3 A instead of 2 A', 'New inductor: 4.7 \u00b5H in a smaller case', 'Input capacitors moved next to the FETs', 'Same price as rev B'], 30)

    s = slide(p, 'The inductor is 42 % of the loss at 3 A' if loss else 'Efficiency drops at 3 A')
    d = CategoryChartData(); d.categories = ['0.5 A', '1 A', '2 A', '3 A']; d.add_series('Efficiency', (92.4, 94.1, 93.2, 91.0))
    w = 5.7 if loss else 11.6
    text(s, .7, 1.65, w, .6, 'Efficiency, %', 22, SOFT)
    c = s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(.7), Inches(2.2), Inches(w), Inches(4.8), d).chart
    look(c, BLUE, 22, '0.0', 86, 95)
    pt = c.plots[0].series[0].points[3].format.fill
    pt.solid(); pt.fore_color.rgb = ORANGE
    if loss:
        d = CategoryChartData(); d.categories = [n for n, _ in LOSS]; d.add_series('Loss', [v for _, v in LOSS])
        text(s, 6.9, 1.65, 5.8, .6, 'Loss at 3 A, W (1.48 in all)', 22, SOFT)
        c = s.shapes.add_chart(XL_CHART_TYPE.BAR_CLUSTERED, Inches(6.9), Inches(2.2), Inches(5.8), Inches(4.8), d).chart
        look(c, ORANGE, 20, '0.00', 0, .75)
        c.category_axis.reverse_order = True

    s = slide(p, 'Before we order')
    text(s, .7, 2, 11.5, 4, ['Load step from 0 to 3 A', 'Case temperature after an hour', 'Second source for the inductor'], 30)
    p.save(os.path.join(OUT, name))


assert abs(sum(v for _, v in LOSS) - (15 / .91 - 15)) < .005
deck('review.pptx', False)
deck('review-loss.pptx', True)
