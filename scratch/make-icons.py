# 由桌面壳图标源缩出扩展四尺寸图标(16/32/48/128)
from PIL import Image
import os

SRC = r"E:\workspace\Project\blocknotes\desktop\icons\128x128@2x.png"
OUT = r"E:\workspace\Project\blocknotes\web-clipper\icons"

im = Image.open(SRC).convert("RGBA")
assert im.size == (256, 256), im.size
for size in (16, 32, 48, 128):
    resized = im.resize((size, size), Image.LANCZOS)
    resized.save(os.path.join(OUT, f"{size}.png"), optimize=True)
    print(size, "ok")
