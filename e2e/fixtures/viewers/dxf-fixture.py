# Regenerates plate.dxf, which holds one of everything dxf-parse.js draws:
#   pip install ezdxf && python dxf-fixture.py
import os
import ezdxf, math
from ezdxf.enums import TextEntityAlignment as TA
from ezdxf import units
doc=ezdxf.new('R2010',setup=['linetypes','dimstyles']); doc.units=units.MM
doc.header['$LTSCALE']=1
L=doc.layers
L.add('OUTLINE',color=7,lineweight=50); L.add('HOLES',color=1); L.add('CENTER',color=5,linetype='CENTER'); L.add('HIDDEN',color=3,linetype='DASHED')
L.add('DIM',color=4); L.add('HATCH',color=8); L.add('NOTES',color=2); L.add('OFFLAYER',color=6).off(); L.add('TITLE',true_color=0x2f9e44)
m=doc.modelspace()
m.add_lwpolyline([(5,0,0),(95,0,math.tan(math.pi/8)),(100,5,0),(100,55,math.tan(math.pi/8)),(95,60,0),(5,60,math.tan(math.pi/8)),(0,55,0),(0,5,math.tan(math.pi/8))],format='xyb',close=True,dxfattribs={'layer':'OUTLINE'})
b=doc.blocks.new('HOLE',base_point=(0,0)); b.add_circle((0,0),4); b.add_line((-6,0),(6,0),dxfattribs={'layer':'CENTER'}); b.add_line((0,-6),(0,6),dxfattribs={'layer':'CENTER'})
b.add_attdef('ID',(5,5),dxfattribs={'height':2.5})
r=m.add_blockref('HOLE',(12,12),dxfattribs={'layer':'HOLES','row_count':2,'column_count':2,'row_spacing':36,'column_spacing':76})
n=doc.blocks.new('NEST'); n.add_blockref('HOLE',(0,0),dxfattribs={'xscale':0.5,'yscale':0.5,'layer':'HOLES'}); n.add_blockref('HOLE',(10,0),dxfattribs={'xscale':0.5,'yscale':0.8,'rotation':30,'layer':'HOLES'})
i=m.add_blockref('NEST',(45,45),dxfattribs={'rotation':0}); 
m.add_circle((50,28),12,dxfattribs={'layer':'OUTLINE'}); m.add_arc((50,28),16,20,160,dxfattribs={'layer':'HIDDEN'})
m.add_ellipse((25,30),(9,3),0.5,dxfattribs={'layer':'OUTLINE'}); m.add_ellipse((25,30),(12,4),0.5,0,math.pi,dxfattribs={'layer':'HIDDEN'})
m.add_spline([(70,15),(76,24),(82,18),(90,28)],dxfattribs={'layer':'NOTES'})
s=m.add_open_spline([(70,35),(75,45),(80,30),(88,42),(92,36)],degree=3,dxfattribs={'layer':'NOTES'})
h=m.add_hatch(color=8,dxfattribs={'layer':'HATCH'}); h.set_pattern_fill('ANSI31',scale=0.5); e=h.paths.add_edge_path(); e.add_arc((50,28),12,0,360); e2=h.paths.add_edge_path(); e2.add_arc((50,28),6,0,360)
m.add_circle((50,28),6,dxfattribs={'layer':'OUTLINE'})
h=m.add_hatch(color=30,dxfattribs={'layer':'HATCH'}); h.paths.add_polyline_path([(66,48),(72,48),(72,54),(66,54)]); 
m.add_text('PLATE 6061-T6  %%c8 THRU',height=3,dxfattribs={'layer':'NOTES'}).set_placement((50,66),align=TA.MIDDLE_CENTER)
m.add_text('rotated',height=2.5,rotation=90,dxfattribs={'layer':'NOTES'}).set_placement((-4,30),align=TA.BOTTOM_CENTER)
m.add_mtext('NOTES:\\P1. BREAK SHARP EDGES {\\H0.7x;0.5} MAX\\P2. TOLERANCE %%p0.1 UNLESS NOTED OTHERWISE ON THE DRAWING \\S1/2;',dxfattribs={'layer':'NOTES','char_height':2.5,'width':50,'insert':(110,60)})
d=m.add_linear_dim(base=(0,-12),p1=(0,0),p2=(100,0),override={'dimtxt':3,'dimasz':3,'dimexe':1.5,'dimgap':1,'dimtsz':0,'dimblk':'','dimlfac':1},dxfattribs={'layer':'DIM'}); d.render()
d=m.add_linear_dim(base=(-12,0),p1=(0,0),p2=(0,60),angle=90,override={'dimtxt':3,'dimasz':3,'dimexe':1.5,'dimgap':1,'dimtsz':0,'dimblk':'','dimlfac':1},dxfattribs={'layer':'DIM'}); d.render()
d=m.add_diameter_dim(center=(50,28),radius=12,angle=45,override={'dimtxt':3,'dimasz':3,'dimexe':1.5,'dimgap':1,'dimtsz':0,'dimblk':'','dimlfac':1},dxfattribs={'layer':'DIM'}); d.render()
m.add_line((0,0),(100,60),dxfattribs={'layer':'OFFLAYER'})
m.add_point((50,28)); m.add_solid([(110,10),(120,10),(110,20),(120,20)],dxfattribs={'layer':'TITLE'})
# mirrored (extrusion -z) arc
m.add_arc((-130,30),5,0,90,dxfattribs={'extrusion':(0,0,-1),'layer':'OUTLINE'})
ml=m.add_multileader_mtext('Standard'); 
from ezdxf.render import mleader; from ezdxf.math import Vec2
ml.set_content('CHAMFER 1x45',char_height=2.5); ml.add_leader_line(mleader.ConnectionSide.left,[Vec2(98,58)]); ml.build(insert=Vec2(110,75))
p=doc.layout('Layout1'); p.page_setup(size=(297,210),margins=(5,5,5,5),units='mm')
p.add_viewport(center=(140,120),size=(220,140),view_center_point=(55,30),view_height=100)
p.add_lwpolyline([(0,0),(287,0),(287,200),(0,200)],close=True); p.add_text('SHEET 1 OF 1',height=5,dxfattribs={'layer':'TITLE'}).set_placement((200,10))
for t in [x.dxf.name for x in doc.linetypes if x.dxf.name.upper() not in('BYLAYER','BYBLOCK','CONTINUOUS','CENTER','DASHED')]: doc.linetypes.remove(t)
for t in [x.dxf.name for x in doc.dimstyles if x.dxf.name not in('Standard','EZDXF')]: doc.dimstyles.remove(t)
for t in [b.name for b in doc.blocks if not b.name.startswith('*') and b.name not in ('HOLE','NEST')]:
  try: doc.blocks.delete_block(t)
  except Exception as e: print(e)
doc.saveas(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'plate.dxf'))
