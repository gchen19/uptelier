# Regenerate: python3 pcb-fixtures.py . (standard library only). The netlist
# next to it is blinker.v (as counter.v) through Yosys: read_verilog; hierarchy
# -auto-top; proc; opt; write_json blinker.yosys
# Writes a small two-layer board the way KiCad 7/8 exports it (X2, 4.6 mm).
import sys,os,zipfile
D=sys.argv[1]
c=lambda v:str(int(round(v*1e6)))
def gbr(name,fn,body,pol='Positive'):
    t=f"%TF.GenerationSoftware,KiCad,Pcbnew,8.0.4*%\n%TF.SameCoordinates,Original*%\n%TF.FileFunction,{fn}*%\n%TF.FilePolarity,{pol}*%\n%FSLAX46Y46*%\nG04 Gerber Fmt 4.6, Leading zero omitted, Abs format (unit mm)*\n%MOMM*%\n%LPD*%\nG01*\nG04 APERTURE LIST*\n"+body+"M02*\n"
    open(f'{D}/fab/{name}','w').write(t)
RR="""%AMRoundRect*
0 Rectangle with rounded corners*
0 $1 Rounding radius*
0 $2 $3 $4 $5 $6 $7 $8 $9 X,Y pos of 4 corners*
4,1,4,$2,$3,$4,$5,$6,$7,$8,$9,$2,$3,0*
1,1,$1+$1,$2,$3*
1,1,$1+$1,$4,$5*
1,1,$1+$1,$6,$7*
1,1,$1+$1,$8,$9*
20,1,$1+$1,$2,$3,$4,$5,0*
20,1,$1+$1,$4,$5,$6,$7,0*
20,1,$1+$1,$6,$7,$8,$9,0*
20,1,$1+$1,$8,$9,$2,$3,0*%
"""
rr=lambda d,w,h,r:f"%ADD{d}RoundRect,{r}X{-(w/2-r):.4f}X{h/2-r:.4f}X{-(w/2-r):.4f}X{-(h/2-r):.4f}X{w/2-r:.4f}X{-(h/2-r):.4f}X{w/2-r:.4f}X{h/2-r:.4f}X0*%\n"
fl=lambda x,y:f"X{c(x)}Y{c(y)}D03*\n"
mv=lambda x,y:f"X{c(x)}Y{c(y)}D02*\n"
ln=lambda x,y:f"X{c(x)}Y{c(y)}D01*\n"
P=lambda r,p,n:f"%TO.P,{r},{p}*%\n%TO.N,{n}*%\n"
Y=-100 # KiCad's y axis is negative on the plot
smd=[('R1',1,'VCC',12,8),('R1',2,'LED_A',14,8),('D1',1,'GND',22,8),('D1',2,'LED_A',20,8),('C1',1,'VCC',12,14),('C1',2,'GND',14,14)]
tht=[('J1',1,'VCC',5,6),('J1',2,'GND',5,8.54),('J1',3,'SIG',5,11.08)]
vias=[('GND',24,11),('SIG',18,16)]
cu=RR+"%TA.AperFunction,SMDPad,CuDef*%\n"+rr(10,1.0,1.3,0.25)+"%TD*%\n%TA.AperFunction,ComponentPad*%\n%ADD11R,1.700000X1.700000*%\n%ADD12O,1.700000X1.700000*%\n%TD*%\n%TA.AperFunction,ViaPad*%\n%ADD13C,0.800000*%\n%TD*%\n%TA.AperFunction,Conductor*%\n%ADD14C,0.300000*%\n%TD*%\n%TA.AperFunction,ComponentPad*%\n%ADD15O,2.000000X1.200000*%\n%TD*%\nG04 APERTURE END LIST*\n"
top=cu
for r,p,n,x,y in smd: top+=P(r,p,n)+"D10*\n"+fl(x,Y+y)
for r,p,n,x,y in tht: top+=P(r,p,n)+("D11*\n" if p==1 else "D12*\n")+fl(x,Y+y)
top+=P('J2','S1','GND')+"D15*\n"+fl(27,Y+14)+"%TD.P*%\n"
top+="D13*\n"+"".join(f"%TO.N,{n}*%\n"+fl(x,Y+y) for n,x,y in vias)
top+="D14*\n%TO.N,VCC*%\n"+mv(5,Y+6)+ln(10,Y+6)+ln(12,Y+8)+ln(12,Y+14)+"%TO.N,LED_A*%\n"+mv(14,Y+8)+ln(20,Y+8)+"%TO.N,GND*%\n"+mv(22,Y+8)+ln(24,Y+10)+ln(24,Y+11)+mv(14,Y+14)+"G75*\nG02*\n"+f"X{c(17)}Y{c(Y+11)}I0J{c(-3)}D01*\nG01*\n"+ln(24,Y+11)+"%TO.N,SIG*%\n"+mv(5,Y+11.08)+ln(5,Y+16)+ln(18,Y+16)+"%TD*%\n"
gbr('blinky-F_Cu.gbr','Copper,L1,Top',top)
bot=cu
for r,p,n,x,y in tht: bot+=P(r,p,n)+("D11*\n" if p==1 else "D12*\n")+fl(x,Y+y)
bot+="%TD.P*%\nD13*\n"+"".join(f"%TO.N,{n}*%\n"+fl(x,Y+y) for n,x,y in vias)
bot+="%TA.AperFunction,Conductor*%\n%TO.N,GND*%\nG36*\n"+mv(1,Y+1)+ln(29,Y+1)+ln(29,Y+19)+ln(1,Y+19)+ln(1,Y+1)+"G37*\n%LPC*%\n%TD*%\n%ADD20C,2.200000*%\n%ADD21C,1.300000*%\nD20*\n"+fl(5,Y+6)+fl(5,Y+11.08)+"D21*\n"+fl(18,Y+16)+"%LPD*%\n%TO.N,SIG*%\nD13*\n"+fl(18,Y+16)+"D11*\n%TO.N,VCC*%\n"+fl(5,Y+6)+"%TO.N,SIG*%\nD12*\n"+fl(5,Y+11.08)+"%TD*%\n"
gbr('blinky-B_Cu.gbr','Copper,L2,Bot',bot)
m=RR+rr(10,1.1,1.4,0.25)+"%ADD11R,1.800000X1.800000*%\n%ADD12O,1.800000X1.800000*%\n%ADD15O,2.100000X1.300000*%\n%ADD16C,3.200000*%\nG04 APERTURE END LIST*\n"
hol="".join(("D11*\n" if p==1 else "D12*\n")+fl(x,Y+y) for r,p,n,x,y in tht)+"D16*\n"+fl(27,Y+3)
gbr('blinky-F_Mask.gbr','Soldermask,Top',m+"D10*\n"+"".join(fl(x,Y+y) for *_,x,y in smd)+"D15*\n"+fl(27,Y+14)+hol,'Negative')
gbr('blinky-B_Mask.gbr','Soldermask,Bot',m+hol,'Negative')
s="%ADD10C,0.150000*%\nG04 APERTURE END LIST*\nD10*\n"
box=lambda x0,y0,x1,y1:mv(x0,Y+y0)+ln(x1,Y+y0)+ln(x1,Y+y1)+ln(x0,Y+y1)+ln(x0,Y+y0)
s+=box(3.7,4.7,6.3,12.4)+box(11.2,7,14.8,9)+box(19.2,7,22.8,9)+box(11.2,13,14.8,15)+mv(20.6,Y+7.4)+ln(21.4,Y+8)+ln(20.6,Y+8.6)+ln(20.6,Y+7.4)
gbr('blinky-F_Silkscreen.gbr','Legend,Top',s)
r=1.5
e="%TA.AperFunction,Profile*%\n%ADD10C,0.100000*%\n%TD*%\nG04 APERTURE END LIST*\nG75*\nD10*\n"+mv(r,Y)+ln(30-r,Y)+"G03*\n"+f"X{c(30)}Y{c(Y+r)}I0J{c(r)}D01*\nG01*\n"+mv(30,Y+r)+ln(30,Y+20-r)+mv(r,Y+20)+ln(30-r,Y+20)+"G02*\n"+f"X{c(30)}Y{c(Y+20-r)}I0J{c(-r)}D01*\n"+mv(0,Y+20-r)+f"X{c(r)}Y{c(Y+20)}I{c(r)}J0D01*\nG01*\n"+mv(0,Y+r)+ln(0,Y+20-r)+mv(r,Y)+"G02*\n"+f"X{c(0)}Y{c(Y+r)}I0J{c(r)}D01*\n"
gbr('blinky-Edge_Cuts.gbr','Profile,NP',e)
h=lambda f:f"M48\n; DRILL file {{KiCad 8.0.4}} date 2024-08-01T12:00:00+0000\n; FORMAT={{-:-/ absolute / metric / decimal}}\n; #@! TF.GenerationSoftware,Kicad,Pcbnew,8.0.4\n; #@! TF.FileFunction,{f}\nFMAT,2\nMETRIC\n"
open(f'{D}/fab/blinky-PTH.drl','w').write(h('Plated,1,2,PTH')+"; #@! TA.AperFunction,Plated,PTH,ViaDrill\nT1C0.400\n; #@! TA.AperFunction,Plated,PTH,ComponentDrill\nT2C0.600\n; #@! TA.AperFunction,Plated,PTH,ComponentDrill\nT3C1.000\n%\nG90\nG05\nT1\nX18.0Y-84.0\nX24.0Y-89.0\nT2\nX26.6Y-86.0G85X27.4Y-86.0\nG05\nT3\nX5.0Y-94.0\nX5.0Y-91.46\nX5.0Y-88.92\nM30\n")
open(f'{D}/fab/blinky-NPTH.drl','w').write(h('NonPlated,1,2,NPTH')+"; #@! TA.AperFunction,NonPlated,NPTH,ComponentDrill\nT1C3.200\n%\nG90\nG05\nT1\nX27.0Y-97.0\nM30\n")
z=zipfile.ZipFile(f'{D}/blinky-fab.zip','w',zipfile.ZIP_DEFLATED)
for f in sorted(os.listdir(f'{D}/fab')): 
    i=zipfile.ZipInfo(f,(2024,8,1,12,0,0));i.compress_type=zipfile.ZIP_DEFLATED;z.writestr(i,open(f'{D}/fab/{f}').read())
z.close()
