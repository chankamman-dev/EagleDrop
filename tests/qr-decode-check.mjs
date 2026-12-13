// plan 017 · 终极判定：用真实解码器解自己生成的码。
//
// 判定源为 ZXing（手机扫码普遍采用的实现），见 tests/_decode_pgm.py。
// 这是与"用户拿手机扫"最接近的自动化验证。此前 33 项机械校验全绿却扫不出来，
// 根因是矩阵几何用"自写解码器解自写编码器"验证——编解码共用同一套错误
// 假设时往返必然通过。**必须用独立解码器判定。**
//
// 用法: node tests/qr-decode-check.mjs
// 前提: python -m pip install zxing-cpp（仅测试期依赖，不进产品）

import { execFileSync } from "node:child_process";
import { encodeQr } from "../qrcode.js";

const PYTHON = process.env.PYTHON || "python";

// 把模块矩阵渲染成 PGM（纯文本灰度图，无需图像库即可写出），交给解码器。
function decodeReal(qr, scale = 10, quiet = 4) {
  const dim = (qr.size + quiet * 2) * scale;
  const pixels = Buffer.alloc(dim * dim, 255);
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (!qr.modules[r * qr.size + c]) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        const y = (r + quiet) * scale + dy;
        const rowStart = y * dim + (c + quiet) * scale;
        pixels.fill(0, rowStart, rowStart + scale);
      }
    }
  }
  const header = Buffer.from(`P5\n${dim} ${dim}\n255\n`, "ascii");
  const pgm = Buffer.concat([header, pixels]);


  const out = execFileSync(PYTHON, ["tests/_decode_pgm.py"], { input: pgm, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (!out.startsWith("OK:")) return null;
  return Buffer.from(out.slice(3), "hex");
}

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) {
    console.log(`        期望: ${JSON.stringify(expected)}`);
    console.log(`        实际: ${JSON.stringify(actual)}`);
  }
}

const cases = [
  ["短链接 v1-v2", "https://x.com/a/status/1"],
  ["真实 X 推文链接", "https://x.com/SSSS_CRYPTOMAN/status/2083853836041744655"],
  ["含中文（UTF-8 多字节）", "https://example.com/文章?id=测试"],
  ["较长内容（触发 v7+ 版本信息块）", "https://example.com/" + "p".repeat(120)],
  ["接近上限 200 字节", "https://example.com/?q=" + "u".repeat(180)],
  ["最短内容", "A"]
];

for (const [label, text] of cases) {
  const qr = encodeQr(text);
  const expected = Buffer.from(text, "utf8");
  let decodedBytes;
  try {
    decodedBytes = decodeReal(qr);
  } catch (error) {
    decodedBytes = null;
    console.log(`        （解码器异常：${String(error.message).split("\n")[0]}）`);
  }
  // 按**字节**比对：多字节内容在解码器的 str 层面会显示为乱码，
  // 但只要字节序列一致，二维码本身就是正确的。
  const actual = decodedBytes ? decodedBytes.toString("hex") : "<解码失败>";
  check(
    `${label}（v${qr.version} mask${qr.mask} ${qr.size}×${qr.size}）`,
    actual,
    expected.toString("hex")
  );
  if (decodedBytes && actual === expected.toString("hex") && /[^\x00-\x7f]/.test(text)) {
    console.log(`        （字节一致，UTF-8 还原：${decodedBytes.toString("utf8")}）`);
  }
}

console.log("");
console.log(failures ? `=== ${failures} 项失败 ===` : "=== 全部通过: true ===");
process.exit(failures ? 1 : 0);
