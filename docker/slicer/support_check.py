#!/usr/bin/env python3
"""Findet Stellen, an denen Modell-Extrusion ohne Unterlage (Modell/Stuetze der Schicht darunter) gedruckt wird.
Bruecken (FEATURE Bridge) zaehlen nicht. Aufruf: support_check.py <sliced.3mf> [--png out.png]"""
import re, sys, zipfile, math
from collections import defaultdict
R=0.5          # Rastergroesse mm
TOL=2          # Toleranz in Zellen (1 mm seitlicher Ueberhang erlaubt)
MINAREA=8.0    # mm^2 ab dem gewarnt wird
def cells(x0,y0,x1,y1):
    n=max(1,int(math.hypot(x1-x0,y1-y0)/R*2))
    return {(int((x0+(x1-x0)*i/n)/R),int((y0+(y1-y0)*i/n)/R)) for i in range(n+1)}
def analyse(path, plate=1):
    z=0;feat='';x=y=0
    lay=defaultdict(set); model=defaultdict(set)
    with zipfile.ZipFile(path) as zf:
        name=f'Metadata/plate_{plate}.gcode'
        for l in zf.read(name).decode().splitlines():
            if l.startswith('; Z_HEIGHT:'): z=round(float(l.split(':')[1]),2)
            elif l.startswith('; FEATURE:'): feat=l[10:].strip()
            elif l[:3] in ('G1 ','G2 ','G3 '):
                m=dict(re.findall(r'([XYE])([-\d.]+)',l)); nx=float(m.get('X',x)); ny=float(m.get('Y',y))
                if 'E' in m and float(m['E'])>0 and z>0:
                    c=cells(x,y,nx,ny); lay[z]|=c
                    if 'upport' not in feat and 'Bridge' not in feat and 'Prime' not in feat and 'tower' not in feat.lower(): model[z]|=c
                x,y=nx,ny
    zs=sorted(lay); bad=[]
    for i in range(1,len(zs)):
        if not model[zs[i]]: continue
        # Inseln: zusammenhaengende Modellbereiche ganz ohne Unterlage (z. B. runde Unterseite, die langsam waechst)
        below0=set().union(*[lay[q] for q in zs[max(0,i-6):i] if zs[i]-q<=0.3+1e-6])
        todo=set(model[zs[i]])
        while todo:
            comp={todo.pop()}; st=list(comp)
            while st:
                a,b=st.pop()
                for n in ((a+1,b),(a-1,b),(a,b+1),(a,b-1),(a+1,b+1),(a-1,b-1),(a+1,b-1),(a-1,b+1)):
                    if n in todo: todo.discard(n); comp.add(n); st.append(n)
            if len(comp)>=2 and not any((a+dx,b+dy) in below0 for a,b in comp for dx in (-1,0,1) for dy in (-1,0,1)):
                xs=[a*R for a,b in comp]; ys=[b*R for a,b in comp]
                bad.append((zs[i],len(comp)*R*R,(min(xs),min(ys),max(xs),max(ys))))
        # Unterlage = alles bis 0,3 mm darunter (Stuetzen haben teils eigene Zwischenhoehen)
        below=set().union(*[lay[q] for q in zs[max(0,i-6):i] if zs[i]-q<=0.3+1e-6])
        grown={(a+dx,b+dy) for a,b in below for dx in range(-TOL,TOL+1) for dy in range(-TOL,TOL+1)}
        miss=model[zs[i]]-grown
        if len(miss)*R*R>=MINAREA:
            xs=[a*R for a,b in miss]; ys=[b*R for a,b in miss]
            bad.append((zs[i],len(miss)*R*R,(min(xs),min(ys),max(xs),max(ys))))
    return bad

def render(path, bad, out, plate=1):
    """Schichtansicht von oben: je Fund die Schicht darunter (grau) und die Schicht selbst (schwarz=Modell, orange=Stuetze), Fund rot umrandet."""
    from PIL import Image, ImageDraw
    z=0;feat='';x=y=0;seg=defaultdict(list)
    with zipfile.ZipFile(path) as zf:
        name=f'Metadata/plate_{plate}.gcode'
        for l in zf.read(name).decode().splitlines():
            if l.startswith('; Z_HEIGHT:'): z=round(float(l.split(':')[1]),2)
            elif l.startswith('; FEATURE:'): feat=l[10:].strip()
            elif l[:3] in ('G1 ','G2 ','G3 '):
                m=dict(re.findall(r'([XYE])([-\d.]+)',l)); nx=float(m.get('X',x)); ny=float(m.get('Y',y))
                if 'E' in m and float(m['E'])>0: seg[z].append((x,y,nx,ny,'upport' in feat))
                x,y=nx,ny
    zs=sorted(seg); W=360; items=bad[:8]
    img=Image.new('RGB',(W*min(4,len(items)),W*((len(items)+3)//4)),'white'); d=ImageDraw.Draw(img)
    for i,(zz,a,bb) in enumerate(items):
        ox=(i%4)*W; oy=(i//4)*W; cx=(bb[0]+bb[2])/2; cy=(bb[1]+bb[3])/2; S=W/60
        P=lambda u,v:(ox+W/2+(u-cx)*S, oy+W/2-(v-cy)*S)
        k=zs.index(zz)
        for s in [s for q in zs[max(0,k-6):k] if zz-q<=0.3+1e-6 for s in seg[q]]: d.line([P(s[0],s[1]),P(s[2],s[3])],fill=(190,190,190),width=2)
        for s in sorted(seg[zz],key=lambda t:t[4]): d.line([P(s[0],s[1]),P(s[2],s[3])],fill=(255,140,0) if s[4] else (0,0,0),width=1)
        d.rectangle([P(bb[0]-1,bb[3]+1),P(bb[2]+1,bb[1]-1)],outline='red',width=2)
        d.rectangle([ox,oy,ox+W-1,oy+W-1],outline='gray'); d.text((ox+5,oy+5),f'z={zz} ({a:.0f} mm2)',fill='red')
    img.save(out)

if __name__=='__main__':
    bad=analyse(sys.argv[1])
    for z,a,bb in bad: print(f'FREI: z={z} mm  {a:.0f} mm2  x {bb[0]:.0f}-{bb[2]:.0f}  y {bb[1]:.0f}-{bb[3]:.0f}')
    if bad and '--png' in sys.argv:
        out=sys.argv[sys.argv.index('--png')+1]; render(sys.argv[1],bad,out); print('Bild:',out)
    print('Stuetzpruefung: OK' if not bad else f'Stuetzpruefung: WARNUNG, {len(bad)} Schichten mit frei haengender Extrusion. Bild ansehen!')
    sys.exit(1 if bad else 0)
