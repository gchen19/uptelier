#!/usr/bin/env python3
"""Writes the document fixtures with the usual tools' own libraries:
python-pptx, python-docx, openpyxl, nbformat, reportlab, matplotlib and Pillow.

    pip install python-pptx python-docx openpyxl nbformat reportlab matplotlib
    python3 doc-fixtures.py [folder]

review.pptx  report.docx  rails.xlsx  scope.csv  cycling.ipynb  notes.md
datasheet.pdf  phase.png  hostile.svg

Several carry an attack each (a script, an event handler, a javascript: link)
that sets window.PWNED: the viewers must show the file and never run it.
"""
import base64, datetime, io, math, os, re, sys, zipfile

out = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__))
P = lambda n: os.path.join(out, n)


def repack(src, name, drop=None):
    """Smaller and byte-for-byte repeatable."""
    a = zipfile.ZipFile(io.BytesIO(src))
    with zipfile.ZipFile(P(name), 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for i in a.infolist():
            if drop and drop(i.filename):
                continue
            d = a.read(i.filename)
            if drop and i.filename.endswith(('.rels', '[Content_Types].xml')):
                d = re.sub(rb'<(Relationship|Override)\b[^>]*(thumbnail\.jpeg|printerSettings)[^>]*/>', b'', d)
            z.writestr(zipfile.ZipInfo(i.filename, (2026, 1, 1, 0, 0, 0)), d, zipfile.ZIP_DEFLATED)


def picture():
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    f = plt.figure(figsize=(3.2, 1.8))
    plt.plot([i / 10 for i in range(100)], [20 * math.sin(i / 8) for i in range(100)], linewidth=1)
    plt.ylabel('A')
    plt.tight_layout()
    b = io.BytesIO()
    f.savefig(b, format='png', dpi=70, metadata={'Software': None})
    from PIL import Image
    q = io.BytesIO()
    Image.open(b).convert('P', palette=Image.ADAPTIVE, colors=16).save(q, 'PNG', optimize=True)
    return q.getvalue()


def pptx():
    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.dml.color import RGBColor
    from pptx.enum.chart import XL_CHART_TYPE
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.util import Inches, Pt
    p = Presentation()
    keep = {0, 1, 5}
    ids = p.slide_master.part._element.sldLayoutIdLst if hasattr(p.slide_master.part._element, 'sldLayoutIdLst') else p.slide_master._element.sldLayoutIdLst
    lay = list(p.slide_layouts)
    for i in reversed(range(len(lay))):
        if i not in keep:
            p.slide_layouts.remove(lay[i])
    title, content, only = list(p.slide_layouts)
    s = p.slides.add_slide(title)
    s.shapes.title.text = 'Motor controller rev C'
    s.placeholders[1].text = 'Design review'
    s.notes_slide.notes_text_frame.text = 'Start with the thermal result.'
    s = p.slides.add_slide(content)
    s.shapes.title.text = 'What changed'
    tf = s.placeholders[1].text_frame
    tf.text = 'Wider copper on VBUS'
    a = tf.add_paragraph(); a.text = '4 layers to 6'; a.level = 1
    r = tf.add_paragraph().add_run(); r.text = 'datasheet'; r.hyperlink.address = 'https://example.com/ds'
    r = tf.add_paragraph().add_run(); r.text = 'bad link'; r.hyperlink.address = 'javascript:window.PWNED=1'
    s = p.slides.add_slide(only)
    s.shapes.title.text = 'Efficiency'
    d = CategoryChartData(); d.categories = ['5 A', '10 A', '20 A']; d.add_series('Rev B', (91.2, 93.1, 90.4)); d.add_series('Rev C', (93.0, 95.2, 94.1))
    s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(.5), Inches(1.6), Inches(5), Inches(4), d)
    t = s.shapes.add_table(3, 2, Inches(6), Inches(1.8), Inches(3.4), Inches(1.4)).table
    for r, row in enumerate((('Rail', 'Pass'), ('3V3', 'yes'), ('1V8', 'yes'))):
        for c, x in enumerate(row):
            t.cell(r, c).text = x
    b = s.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Inches(6), Inches(4), Inches(3), Inches(1))
    b.fill.solid(); b.fill.fore_color.rgb = RGBColor(0x1F, 0x4E, 0x79); b.text_frame.text = 'Ready'; b.rotation = 10
    f = io.BytesIO(); p.save(f)
    repack(f.getvalue(), 'review.pptx', lambda n: 'thumbnail' in n or 'printerSettings' in n)


def docx(png):
    import docx as D
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Inches
    d = D.Document()
    d.sections[0].header.paragraphs[0].text = 'Motor controller\tHB-1042\tRev C'
    d.add_heading('Design review report', 0)
    p = d.add_paragraph('Prepared for the '); p.add_run('hardware team').bold = True; p.add_run('.')
    d.add_heading('Scope', 1)
    d.add_paragraph('The controller drives a 48 V, 20 A motor from a lithium pack. This describes what was reviewed, in enough words to wrap on any screen.')
    for t in ('Schematic', 'Layout'):
        d.add_paragraph(t, style='List Bullet')
    d.add_heading('Results', 1)
    t = d.add_table(rows=1, cols=3); t.style = 'Light Grid Accent 1'
    for c, x in zip(t.rows[0].cells, ('Rail', 'Measured', 'Pass')):
        c.text = x
    for row in (('3V3', '3.31 V', 'yes'), ('1V8', '1.79 V', 'yes')):
        for c, x in zip(t.add_row().cells, row):
            c.text = x
    d.add_picture(io.BytesIO(png), width=Inches(4))

    def link(p, url, text):
        h = OxmlElement('w:hyperlink'); h.set(qn('r:id'), d.part.relate_to(url, RT.HYPERLINK, is_external=True))
        r = OxmlElement('w:r'); q = OxmlElement('w:t'); q.text = text; r.append(q); h.append(r); p._p.append(h)
    p = d.add_paragraph('See '); link(p, 'https://example.com/ds', 'the datasheet'); link(p, 'javascript:window.PWNED=1', ' or a bad link')
    p = d.add_paragraph('Tracked: ')
    for tag, tt, x in (('w:del', 'w:delText', 'old value'), ('w:ins', 'w:t', 'new value')):
        e = OxmlElement(tag); e.set(qn('w:id'), '9'); e.set(qn('w:author'), 'Kim'); e.set(qn('w:date'), '2026-01-02T00:00:00Z')
        r = OxmlElement('w:r'); q = OxmlElement(tt); q.text = x; r.append(q); e.append(r); p._p.append(e)
    r = d.add_paragraph().add_run('The gate resistor is 4.7 ohm.')
    c = d.add_comment(r, text='Is this still right for rev C?', author='Sam', initials='S')
    c._comment_elm.set(qn('w:date'), '2026-01-03T00:00:00Z')
    d.add_page_break(); d.add_heading('Thermal', 1); d.add_paragraph('Everything stays below the limit.')
    f = io.BytesIO(); d.save(f)
    repack(f.getvalue(), 'report.docx', lambda n: 'thumbnail' in n)


def xlsx():
    import openpyxl
    from openpyxl.styles import Font, PatternFill
    b = openpyxl.Workbook(); w = b.active; w.title = 'Rails'
    w['A1'] = 'HB-1042 power rails'; w['A1'].font = Font(bold=True, size=14); w.merge_cells('A1:F1')
    w.append([]); w.append(['Rail', 'Nominal', 'Measured', 'Error', 'Date', 'Status'])
    for c in w[3]:
        c.font = Font(bold=True, color='FFFFFF'); c.fill = PatternFill('solid', fgColor='1F4E79')
    for i, (n, a, m) in enumerate((('3V3', 3.3, 3.31), ('1V8', 1.8, 1.79), ('5V0', 5, 4.93), ('VBUS', 48, 47.92))):
        w.append([n, a, m, m / a - 1, datetime.date(2026, 1, 5 + i * 3), 'check' if i == 2 else 'ok'])
        r = 4 + i
        w.cell(r, 2).number_format = '0.00'; w.cell(r, 3).number_format = '0.000'; w.cell(r, 4).number_format = '0.0%'; w.cell(r, 5).number_format = 'd mmm yyyy'
    w.append(['Sum', '=SUM(B4:B7)', 1234567.891]); w.cell(8, 3).number_format = '#,##0.00'
    w.freeze_panes = 'B4'; w.column_dimensions['A'].width = 12
    s = b.create_sheet('Sweep'); s.append(['Freq (Hz)', 'Gain (dB)'])
    for i in range(60):
        f = 10 ** (1 + i / 10); s.append([round(f, 2), round(-10 * math.log10(1 + (f / 1e5) ** 2), 3)])
    b.create_sheet('Notes').sheet_state = 'hidden'
    f = io.BytesIO(); b.save(f); repack(f.getvalue(), 'rails.xlsx')


def csv():
    rows = ''.join(f'{i * 1e-3:.3f},{3.3 * math.sin(i / 20):.3f},{0.02 * math.cos(i / 15):.5f}\n' for i in range(200))
    open(P('scope.csv'), 'w', newline='').write('Model,DS1104\nSample Interval,1e-3\n\nTime (s),CH1 (V),CH2 (A)\n' + rows)


def ipynb(png):
    import nbformat.v4 as n
    o = n.new_output; c = n.new_code_cell; m = n.new_markdown_cell
    b = n.new_notebook()
    b.cells = [
        m('# Battery cycling\n\nCapacity fade $C(N)=C_0 e^{-kN}$.\n\n<img src=x onerror="window.PWNED=1">'),
        c('for i in range(2):\n    print(i)  # progress', execution_count=1, outputs=[o('stream', name='stdout', text='0\n1\n'), o('stream', name='stderr', text='\x1b[33mWarning:\x1b[0m slow\n  5%|#    |\r100%|#####|\n')]),
        c('df.head()', execution_count=2, outputs=[o('execute_result', execution_count=2, data={'text/html': '<table class="dataframe"><tr><th>cycle</th><th>mAh</th></tr><tr><td>1</td><td>4982.1</td></tr></table><script>window.PWNED=2</script>', 'text/plain': 'x'})]),
        m('## Plot'),
        c('plt.plot(t, y)', execution_count=3, outputs=[o('display_data', data={'image/png': base64.b64encode(png).decode(), 'text/plain': '<Figure>'})]),
        c('fig.show()', execution_count=4, outputs=[o('display_data', data={'application/vnd.plotly.v1+json': {}, 'text/html': '<div><script>window.PWNED=3</script></div>'})]),
        c('1/0', execution_count=5, outputs=[o('error', ename='ZeroDivisionError', evalue='division by zero', traceback=['\x1b[0;31mZeroDivisionError\x1b[0m: division by zero'])]),
    ]
    for i, q in enumerate(b.cells):
        q['id'] = f'c{i}'
    b.metadata = {'kernelspec': {'name': 'python3', 'display_name': 'Python 3', 'language': 'python'}, 'language_info': {'name': 'python'}}
    import nbformat
    nbformat.validate(b); nbformat.write(b, P('cycling.ipynb'))


def pdf():
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(P('datasheet.pdf'), pagesize=(420, 595), invariant=1)
    for i in range(1, 4):
        c.setFont('Helvetica-Bold', 18); c.drawString(40, 540, 'Buck regulator' if i == 1 else f'Section {i}')
        c.bookmarkPage(f'p{i}'); c.addOutlineEntry(f'{i} Section', f'p{i}', 0)
        c.setFont('Helvetica', 11); c.drawString(40, 510, f'Keep the hot loop short. Page {i}.')
        c.line(40, 500, 380, 500)
        # one link out, one inside
        if i == 1:
            c.drawString(40, 480, 'example.com'); c.linkURL('https://example.com/ds', (40, 476, 110, 492)); c.drawString(40, 460, 'Go to section 3'); c.linkAbsolute('', 'p3', (40, 456, 130, 472))
        c.showPage()
    c.save()


MD = '''---
title: Bring-up notes
---
# Motor controller bring-up

See the [datasheet](docs/ds.pdf), the [thermal section](#thermal) or [example.com](https://example.com). Costs went from $5 to $6.

> [!WARNING]
> No reverse protection.

- [x] Shorts on 3V3
- [ ] Load step at 20 A

| Rail | Measured |
|:-----|---------:|
| 3V3  | 3.31 V   |

## Thermal

$T_j = T_a + P \\\\cdot R_{\\\\theta JA}$ and a note[^1].

![Phase current](phase.png)

```verilog
module pwm(input logic clk, output logic q); // free running
endmodule
```

```mermaid
flowchart LR
  Idle -->|enable| Run --> Stop
```

<img src="https://example.com/track.png" alt="tracker"><script>window.PWNED=1</script><img src=x onerror="window.PWNED=2">
<a href="javascript:window.PWNED=3">bad link</a> <style>body{display:none}</style>
<div id="fb-viewer" class="fb-overlay">shadow</div>

[^1]: Measured with a probe.
'''.replace('\\\\', '\\')

SVG = '''<svg viewBox="0 0 120 80" onload="parent.PWNED=1">
<script>parent.PWNED=2</script>
<circle cx="40" cy="40" r="30" fill="#7ec8ff" stroke="#1557b0" stroke-width="3"/>
<text x="75" y="44" font-size="12">R12</text>
<image href="https://example.com/a.png" width="9" height="9"/>
</svg>
'''

if __name__ == '__main__':
    png = picture()
    open(P('phase.png'), 'wb').write(png)
    pptx(); docx(png); xlsx(); csv(); ipynb(png); pdf()
    open(P('notes.md'), 'w').write(MD)
    open(P('hostile.svg'), 'w').write(SVG)
