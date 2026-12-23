"""Zeichnet ein Vorschaubild (isometrisch) aus dem G-Code einer geslicten 3MF und legt es als
Metadata/plate_1.png (+ _small) hinein, falls es fehlt. Aufruf: python thumb_gcode.py datei.3mf [#RRGGBB ...]"""
import io, re, sys, zipfile, os, shutil, math
import numpy as np
import xml.etree.ElementTree as ET
from PIL import Image, ImageDraw

NS={"m":"http://schemas.microsoft.com/3dmanufacturing/core/2015/02","p":"http://schemas.microsoft.com/3dmanufacturing/production/2015/06"}
PP="{http://schemas.microsoft.com/3dmanufacturing/production/2015/06}path"

def _tf(s):
    v=[float(x) for x in s.split()] if s else [1,0,0,0,1,0,0,0,1,0,0,0]
    M=np.eye(4); M[:3,:3]=np.array(v[:9]).reshape(3,3); M[3,:3]=v[9:]; return M   # Zeilenvektor-Konvention

def netze(z):
    """Alle gedruckten Dreiecke (Plattenkoordinaten) als Liste von (N,3,3)-Arrays."""
    roots={}
    def datei(pfad):
        pfad=pfad.lstrip("/")
        if pfad not in roots: roots[pfad]=ET.fromstring(z.read(pfad))
        return roots[pfad]
    def obj(pfad,oid,M,out):
        r=datei(pfad)
        o=r.find(f".//m:object[@id='{oid}']",NS)
        mesh=o.find("m:mesh",NS)
        if mesh is not None:
            V=np.array([[float(v.get(k)) for k in "xyz"] for v in mesh.find("m:vertices",NS)])
            T=np.array([[int(t.get(k)) for k in ("v1","v2","v3")] for t in mesh.find("m:triangles",NS)])
            Vh=np.c_[V,np.ones(len(V))]@M; out.append(Vh[:,:3][T])
        for c in o.findall("m:components/m:component",NS):
            obj(c.get(PP) or pfad,c.get("objectid"),_tf(c.get("transform"))@M,out)
    out=[]; r=datei("3D/3dmodel.model")
    for it in r.findall("m:build/m:item",NS):
        obj("3D/3dmodel.model",it.get("objectid"),_tf(it.get("transform")),out)
    return out

def render_mesh(tris, farbe, size):
    az=math.radians(-35); el=math.radians(30)
    R1=np.array([[math.cos(az),-math.sin(az),0],[math.sin(az),math.cos(az),0],[0,0,1]])
    R2=np.array([[1,0,0],[0,math.cos(el),-math.sin(el)],[0,math.sin(el),math.cos(el)]])
    R=R2@R1                                   # Kamera schaut entlang -Y (nach Drehung), Z nach oben
    P=tris@R.T                                # (N,3,3)
    n=np.cross(P[:,1]-P[:,0],P[:,2]-P[:,0]); ln=np.linalg.norm(n,axis=1); keep=ln>1e-12
    P=P[keep]; n=n[keep]/ln[keep,None]
    vis=n[:,1]<0; P=P[vis]; n=n[vis]         # nur zur Kamera zeigende Flaechen
    licht=np.array([-0.4,-0.7,0.6]); licht/=np.linalg.norm(licht)
    hell=0.35+0.65*np.clip(n@licht,0,1)
    u=P[:,:,0]; v=-P[:,:,2]
    sc=0.9*size/max(u.max()-u.min(),v.max()-v.min()); ou=(size-sc*(u.max()+u.min()))/2; ov=(size-sc*(v.max()+v.min()))/2
    S=2; img=Image.new("RGBA",(size*S,size*S),(0,0,0,0)); d=ImageDraw.Draw(img)
    order=np.argsort(-P[:,:,1].mean(axis=1))  # hinten zuerst
    for i in order:
        c=tuple(int(min(255,ch*hell[i]+20*hell[i])) for ch in farbe)+(255,)
        d.polygon([(S*(u[i,k]*sc+ou),S*(v[i,k]*sc+ov)) for k in range(3)],fill=c,outline=c)
    return img.resize((size,size),Image.LANCZOS)

def segmente(g):
    x=y=z=0.0; tool=0; segs=[]
    for line in g.splitlines():
        if line.startswith("T") and line[1:].strip().isdigit():
            t=int(line[1:]); tool=t if t<64 else tool; continue
        if not (line.startswith("G1 ") or line.startswith("G0 ") or line.startswith("G2 ") or line.startswith("G3 ")): continue
        c=line.split(";")[0]
        nx=re.search(r"X(-?[\d.]+)",c); ny=re.search(r"Y(-?[\d.]+)",c); nz=re.search(r"Z(-?[\d.]+)",c); e=re.search(r"E(-?[\d.]+)",c)
        px,py=x,y
        if nx: x=float(nx.group(1))
        if ny: y=float(ny.group(1))
        if nz: z=float(nz.group(1))
        if e and float(e.group(1))>0 and (nx or ny) and z>0.05:
            segs.append((px,py,x,y,z,tool))
    return segs

def render(segs, farben, size):
    a=math.radians(45); s=math.sin(math.radians(35))
    def proj(x,y,z):
        u=(x*math.cos(a)-y*math.sin(a)); v=-(x*math.sin(a)+y*math.cos(a))*s - z*math.cos(math.radians(35))
        return u,v
    pts=[proj(p[0],p[1],p[4]) for p in segs]+[proj(p[2],p[3],p[4]) for p in segs]
    us=[p[0] for p in pts]; vs=[p[1] for p in pts]
    sc=0.9*size/max(max(us)-min(us),max(vs)-min(vs),1); ou=(size-sc*(max(us)+min(us)))/2; ov=(size-sc*(max(vs)+min(vs)))/2
    zmax=max(p[4] for p in segs)
    img=Image.new("RGBA",(size*2,size*2),(0,0,0,0)); d=ImageDraw.Draw(img)
    for x0,y0,x1,y1,z,t in segs:
        r,g,b=farben[t % len(farben)]
        f=0.55+0.45*z/zmax
        col=(int(min(255,r*f+40)),int(min(255,g*f+40)),int(min(255,b*f+40)),255)
        u0,v0=proj(x0,y0,z); u1,v1=proj(x1,y1,z)
        d.line([(2*(u0*sc+ou),2*(v0*sc+ov)),(2*(u1*sc+ou),2*(v1*sc+ov))],fill=col,width=3)
    return img.resize((size,size),Image.LANCZOS)

def main(path, farben_hex=None, plate=1):
    with zipfile.ZipFile(path) as z:
        names=z.namelist()
        if f"Metadata/plate_{plate}.png" in names: print("Vorschau vorhanden"); return
        g=z.read(f"Metadata/plate_{plate}.gcode").decode(errors="replace")
    farben_hex=farben_hex or re.findall(r"#[0-9A-Fa-f]{6}", (re.search(r"; filament_colour = (.*)",g) or [None,"#A0A0A0"])[1])
    farben=[tuple(int(h[i:i+2],16) for i in (1,3,5)) for h in farben_hex] or [(160,160,160)]
    # sehr dunkle Farben aufhellen, damit man auf dem Display etwas sieht
    farben=[(95,95,100) if sum(c)<150 else c for c in farben]
    try:
        with zipfile.ZipFile(path) as z: tris=np.concatenate(netze(z))
        rnd=lambda sz: render_mesh(tris,farben[0],sz)
    except Exception as e:
        print("Modell-Render fehlgeschlagen, nehme G-Code:",e); segs=segmente(g); rnd=lambda sz: render(segs,farben,sz)
    bilder={f"Metadata/plate_{plate}.png":rnd(512),f"Metadata/plate_{plate}_small.png":rnd(128)}
    tmp=path+".tmp"
    with zipfile.ZipFile(path) as zi, zipfile.ZipFile(tmp,"w",zipfile.ZIP_DEFLATED) as zo:
        for it in zi.infolist():
            data=zi.read(it.filename)
            if it.filename=="Metadata/model_settings.config" and b"thumbnail_file" not in data:
                data=data.replace(b'<metadata key="plater_id" value="1"/>',b'<metadata key="plater_id" value="1"/>\n    <metadata key="thumbnail_file" value=f"Metadata/plate_{plate}.png"/>',1)
            zo.writestr(it,data)
        for n,im in bilder.items():
            b=io.BytesIO(); im.save(b,"PNG"); zo.writestr(n,b.getvalue())
    shutil.move(tmp,path); print("Vorschau erzeugt")

if __name__=="__main__":
    main(sys.argv[1], sys.argv[2:] or None)
