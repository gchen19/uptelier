# Regenerates the CAD fixtures: pip install cadquery ezdxf, then
#   python cad-fixtures.py
# bracket.step (named, coloured assembly), bracket.FCStd (a minimal FreeCAD
# project, written by hand around OpenCascade shapes).
import os, zipfile, tempfile
import cadquery as cq
here=os.path.dirname(os.path.abspath(__file__))
plate=cq.Workplane('XY').box(40,20,4,centered=(True,True,False)).faces('>Z').workplane().hole(8)
pin=cq.Workplane('XY').circle(4).extrude(12)
a=cq.Assembly(name='bracket')
a.add(plate,name='plate',color=cq.Color(0.2,0.45,0.8))
a.add(pin,name='pin',color=cq.Color(0.9,0.5,0.1))
a.add(pin,name='spare pin',loc=cq.Location(cq.Vector(14,0,4)),color=cq.Color(0.9,0.5,0.1))
a.export(os.path.join(here,'bracket.step'))
def brep(s):
  with tempfile.TemporaryDirectory() as d:
    p=os.path.join(d,'s.brp'); s.val().exportBrep(p); return open(p,'rb').read()
OBJ='''<Object name="%s"><Properties Count="3"><Property name="Label" type="App::PropertyString"><String value="%s"/></Property>
<Property name="Placement" type="App::PropertyPlacement"><PropertyPlacement Px="%g" Py="0" Pz="%g" Q0="0" Q1="0" Q2="0" Q3="1"/></Property>
<Property name="Shape" type="Part::PropertyPartShape"><Part file="%s"/></Property></Properties></Object>'''
VP='''<ViewProvider name="%s"><Properties Count="2"><Property name="ShapeColor" type="App::PropertyColor"><PropertyColor value="%d"/></Property>
<Property name="Visibility" type="App::PropertyBool"><Bool value="%s"/></Property></Properties></ViewProvider>'''
box=cq.Workplane('XY').box(40,20,4,centered=(True,True,False)); peg=cq.Workplane('XY').circle(4).extrude(12)
objs=[('Box','Base plate',0,0,box,0x3373ccff,'true'),('Cylinder','Peg',0,4,peg.translate((0,0,4)),0xe68019ff,'true'),('Cylinder001','Hidden peg',10,0,peg.translate((10,0,0)),0xff,'false')]
with zipfile.ZipFile(os.path.join(here,'bracket.FCStd'),'w',zipfile.ZIP_DEFLATED) as z:
  z.writestr('Document.xml','<?xml version="1.0" encoding="utf-8"?>\n<Document SchemaVersion="4" ProgramVersion="0.21"><Objects Count="3">'+''.join('<Object type="Part::Feature" name="%s"/>'%o[0] for o in objs)+'</Objects><ObjectData Count="3">'+''.join(OBJ%(o[0],o[1],o[2],o[3],o[0]+'.brp') for o in objs)+'</ObjectData></Document>')
  z.writestr('GuiDocument.xml','<?xml version="1.0" encoding="utf-8"?>\n<Document SchemaVersion="1"><ViewProviderData Count="3">'+''.join(VP%(o[0],o[5],o[6]) for o in objs)+'</ViewProviderData></Document>')
  for o in objs: z.writestr(o[0]+'.brp',brep(o[4]))
