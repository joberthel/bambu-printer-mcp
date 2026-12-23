"""G-Code-Vorschau einer geslicten 3MF: Schraegansicht, Modell in Filamentfarbe, Stuetzen orange, Brim hellblau.
Aufruf: python gcode_preview.py datei.3mf ausgabe.png [#RRGGBB ...]"""
import re, sys, zipfile, math
import numpy as np
from PIL import Image, ImageDraw

def lesen(g):
    x=y=z=0.0; feat=""; tool=0; S=[]
    for line in g.splitlines():
        if line.startswith("; FEATURE:"): feat=line[10:].strip().lower(); continue
        if line[:1]=="T" and line[1:].strip().isdigit():
            t=int(line[1:]); tool=t if t<64 else tool; continue
        if not line.startswith(("G1 ","G2 ","G3 ")): continue
        c=line.split(";")[0]
        nx=re.search(r"X(-?[\d.]+)",c); ny=re.search(r"Y(-?[\d.]+)",c); nz=re.search(r"Z(-?[\d.]+)",c); e=re.search(r"E(-?[\d.]+)",c)
        px,py=x,y
        if nx: x=float(nx.group(1))
        if ny: y=float(ny.group(1))
        if nz: z=float(nz.group(1))
        if e and float(e.group(1))>0 and (nx or ny) and z>0.05 and feat:
            S.append((px,py,x,y,z,tool,feat))
    return S

def lum(c): return 0.299*c[0]+0.587*c[1]+0.114*c[2]

def hintergrund(farben):
    """Hintergrund so waehlen, dass alle Filamentfarben sichtbar sind (schwarz auf hell, weiss auf dunkel)."""
    dunkel=any(lum(c)<70 for c in farben); hell=any(lum(c)>200 for c in farben)
    if dunkel and hell: return (118,122,132)
    return (226,228,234) if dunkel else (28,30,34)

def zeichnen(S, farben, size=1000, az=-35, el=32):
    a=math.radians(az); b=math.radians(el)
    A=np.array([[s[0],s[1],s[2],s[3],s[4]] for s in S])
    def proj(x,y,z):
        xr=x*math.cos(a)-y*math.sin(a); yr=x*math.sin(a)+y*math.cos(a)
        return xr, -(yr*math.sin(b)+z*math.cos(b)), yr*math.cos(b)-z*math.sin(b)   # u, v, Tiefe
    u0,v0,d0=proj(A[:,0],A[:,1],A[:,4]); u1,v1,d1=proj(A[:,2],A[:,3],A[:,4])
    uu=np.r_[u0,u1]; vv=np.r_[v0,v1]
    sc=0.92*size/max(uu.max()-uu.min(),vv.max()-vv.min()); ou=(size-sc*(uu.max()+uu.min()))/2; ov=(size-sc*(vv.max()+vv.min()))/2
    zmax=A[:,4].max(); w=max(1,int(round(0.45*sc)))
    # Licht je Segment: Richtung der Bahn gegen Lichtrichtung (gibt Wandflaechen Struktur)
    dx=A[:,2]-A[:,0]; dy=A[:,3]-A[:,1]; ang=np.arctan2(dy,dx)
    licht=0.6+0.4*np.abs(np.sin(ang-math.radians(30)))
    img=Image.new("RGB",(size,size),hintergrund(farben))
    # Stuetzen orange, ausser ein Filament ist selbst orange-aehnlich -> dann Magenta
    sup=(240,140,40)
    if any(sum(abs(a-b) for a,b in zip(c,sup))<150 for c in farben): sup=(220,60,200)
    dr=ImageDraw.Draw(img)
    for i in np.argsort(-(d0+d1)):          # hinten zuerst
        f=S[i][6]
        if "support" in f: base=sup
        elif "brim" in f or "skirt" in f: base=(120,170,220)
        else: base=farben[S[i][5]%len(farben)]
        k=licht[i]*(0.75+0.25*A[i,4]/zmax)
        if lum(base)<70: col=tuple(int(min(255,c+(k-0.45)*130)) for c in base)   # dunkel: Licht aufhellen statt multiplizieren
        else: col=tuple(int(min(255,c*k)) for c in base)
        dr.line([(u0[i]*sc+ou,v0[i]*sc+ov),(u1[i]*sc+ou,v1[i]*sc+ov)],fill=col,width=w)
    return img

def main(path,out,farben_hex=None,plate=1):
    with zipfile.ZipFile(path) as z: g=z.read(f"Metadata/plate_{plate}.gcode").decode(errors="replace")
    if not farben_hex:
        m=re.search(r"; filament_colour = (.*)",g); farben_hex=re.findall(r"#[0-9A-Fa-f]{6}",m.group(1)) if m else ["#B0B0B0"]
    farben=[tuple(int(h[i:i+2],16) for i in (1,3,5)) for h in farben_hex]
    # echte Filamentfarben
    S=lesen(g)
    feats={}
    for s in S: feats[s[6]]=feats.get(s[6],0)+1
    zeichnen(S,farben).save(out)
    sup=sum(v for k,v in feats.items() if "support" in k)
    print(f"{out}: {len(S)} Bahnen, davon Stuetzen {sup}")

if __name__=="__main__":
    main(sys.argv[1],sys.argv[2],sys.argv[3:] or None)
