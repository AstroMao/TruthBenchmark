"""Draw the Truth Benchmark Windows icon without third-party packages."""
from pathlib import Path
import math
import struct
import zlib

ROOT = Path(__file__).resolve().parents[1]

def icon(root: Path = ROOT):
    # Native icon for the three bars of the benchmark mark.
    def chunk(tag,data):
        return struct.pack('>I',len(data))+tag+data+struct.pack('>I',zlib.crc32(tag+data))
    def inside(x,y,x0,y0,w,h,r):
        return math.hypot(max(x0+r-x,x-x0-w+r,0),max(y0+r-y,y-y0-h+r,0))<=r
    def pixel(x,y):
        for j,top in enumerate((53,37,21)):
            if inside(x,y,23+j*30,top,21,100-top,5):
                return [(72,206,255,255),(51,224,179,255),(183,233,117,255)][j]
        return (20,26,32,255) if inside(x,y,0,0,128,128,29) else (0,0,0,0)
    images=[]
    for n in (16,24,32,48,64,128,256):
        row=bytearray()
        for j in range(n):
            row.append(0)
            for i in range(n):
                row.extend(pixel((i+.5)*128/n,(j+.5)*128/n))
        images.append((n,b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',n,n,8,6,0,0,0))+chunk(b'IDAT',zlib.compress(bytes(row)))+chunk(b'IEND',b'')))
    header=struct.pack('<HHH',0,1,len(images));offset=6+16*len(images)
    for n,data in images:
        header+=struct.pack('<BBBBHHII',n%256,n%256,0,0,1,32,len(data),offset);offset+=len(data)
    dest=root/'src-tauri/icons/icon.ico';dest.parent.mkdir(parents=True,exist_ok=True)
    dest.write_bytes(header+b''.join(d for _,d in images))

if __name__ == "__main__":
    icon()
