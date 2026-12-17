"""Builds a macOS .icns file from one 1024x1024 PNG (PNG-encoded icon entries). Usage: make-icns.py in.png out.icns"""
import io, struct, sys
from PIL import Image

src = Image.open(sys.argv[1]).convert("RGBA")
entries = [(b"ic11", 32), (b"ic12", 64), (b"ic07", 128), (b"ic13", 256), (b"ic08", 256), (b"ic14", 512), (b"ic09", 512), (b"ic10", 1024)]
chunks = []
for code, size in entries:
    buf = io.BytesIO()
    src.resize((size, size), Image.LANCZOS).save(buf, format="PNG", optimize=True)
    data = buf.getvalue()
    chunks.append(code + struct.pack(">I", len(data) + 8) + data)
body = b"".join(chunks)
with open(sys.argv[2], "wb") as f:
    f.write(b"icns" + struct.pack(">I", len(body) + 8) + body)
