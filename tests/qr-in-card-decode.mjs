// plan 017 · 验证「按卡片里的真实尺寸绘制后」二维码仍可被解码。
//
// qr-decode-check.mjs 验的是编码器本身（每模块 10px，理想条件）。
// 但卡片里 qrSize = 112px、含 4 模块静区，v4 的 33×33 码每模块只有
// 112/41 ≈ 2.73px，且绘制用 Math.ceil 让相邻模块重叠一像素。
// 这里复刻 background.js 的绘制数学，验证取整后仍能被真实解码器读出。
//
// 用法: node tests/qr-in-card-decode.mjs
// 前提: python -m pip install zxing-cpp

import { execFileSync } from "node:child_process";
import { encodeQr } from "../qrcode.js";

const PYTHON = process.env.PYTHON || "python";

// 与 background.js 页脚绘制段完全一致的参数
const QR_SIZE = Number(process.argv[2]) || 112;
const QUIET = 4;

// 复刻绘制：浅色底板 + Math.ceil(moduleSize) 的深色模块。
// exportScale 模拟导出倍率（1× / 2×）对最终像素密度的影响。
function renderLikeCard(qr, exportScale) {
  const box = Math.round(QR_SIZE * exportScale);
  const moduleSize = (QR_SIZE * exportScale) / (qr.size + QUIET * 2);
  const pixels = Buffer.alloc(box * box, 255);   // 白色底板
  const cell = Math.ceil(moduleSize);
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (!qr.modules[r * qr.size + c]) continue;
      const x0 = Math.floor((c + QUIET) * moduleSize);
      const y0 = Math.floor((r + QUIET) * moduleSize);
      for (let dy = 0; dy < cell; dy += 1) {
        const y = y0 + dy;
        if (y < 0 || y >= box) continue;
        const start = y * box + x0;
        const end = Math.min(start + cell, y * box + box);
        if (end > start) pixels.fill(0, start, end);
      }
    }
  }
  return { pixels, dim: box, moduleSize };
}

function decode(pixels, dim) {
  const header = Buffer.from(`P5\n${dim} ${dim}\n255\n`, "ascii");

  const out = execFileSync(PYTHON, ["tests/_decode_pgm.py"], {
    input: Buffer.concat([header, pixels]),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024
  });
  return out.startsWith("OK:") ? Buffer.from(out.slice(3), "hex") : null;
}

let failures = 0;
const cases = [
  ["短链接", "https://x.com/a/status/1"],
  ["真实 X 推文链接", "https://x.com/SSSS_CRYPTOMAN/status/2083853836041744655"],
  ["含中文", "https://example.com/文章?id=测试"]
];

for (const exportScale of [1, 2]) {
  console.log(`\n--- 导出倍率 ${exportScale}× （二维码框 ${Math.round(QR_SIZE * exportScale)}px）---`);
  for (const [label, text] of cases) {
    const qr = encodeQr(text);
    const { pixels, dim, moduleSize } = renderLikeCard(qr, exportScale);
    const decoded = decode(pixels, dim);
    const ok = decoded && decoded.toString("hex") === Buffer.from(text, "utf8").toString("hex");
    if (!ok) failures += 1;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${label}（v${qr.version} ${qr.size}×${qr.size}，每模块 ${moduleSize.toFixed(2)}px）`
      + (ok ? "" : `\n        解出: ${decoded ? JSON.stringify(decoded.toString("utf8")) : "<解码失败>"}`)
    );
  }
}

console.log("");
console.log(failures ? `=== ${failures} 项失败 ===` : "=== 全部通过: true ===");
process.exit(failures ? 1 : 0);
