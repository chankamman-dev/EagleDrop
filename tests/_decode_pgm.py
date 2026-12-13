# 解码 stdin 的 PGM。主判定用 ZXing（手机扫码普遍采用的实现），
# OpenCV 仅作参考——实测 OpenCV 对 v7+ 较挑剔，连 segno 的 v9 也解不出。
import sys, numpy as np, zxingcpp
raw = sys.stdin.buffer.read()
idx = 0
def tok():
    global idx
    while raw[idx:idx+1].isspace(): idx += 1
    s = idx
    while not raw[idx:idx+1].isspace(): idx += 1
    return raw[s:idx]
assert tok() == b"P5"
w = int(tok()); h = int(tok()); int(tok()); idx += 1
img = np.frombuffer(raw[idx:idx+w*h], dtype=np.uint8).reshape(h, w)
res = zxingcpp.read_barcode(img)
text = res.text if res else ""
sys.stdout.write(("OK:" + text.encode("utf-8").hex()) if text else "FAIL:")
