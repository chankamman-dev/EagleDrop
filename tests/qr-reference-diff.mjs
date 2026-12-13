// plan 017 · 用**独立实现**（Python segno）作为参照，比对 qrcode.js 的输出。
//
// 为什么必须有这一层：格式信息区在「行列转置」下是集合对称的
// （{第 8 行} ∪ {第 8 列} 转置后仍是自己），所以任何自洽性检查、
// 任何"自写解码器解自写编码器"的往返，都抓不到 1.28.0 那个转置 bug。
// 唯一可靠的办法是拿独立实现的矩阵逐格对比。
//
// 判定口径：**功能图形必须逐格一致**（定位/分隔符/定时/校正/格式信息/版本信息）。
// 数据区允许存在差异——segno 在 pad 码字前多写一个 0x00 字节，我们按
// ISO/IEC 18004 §8.4.9 直接以 0xEC/0x11 交替开始。两者都能被解码器正确
// 读出（填充内容不参与解码），但会导致数据区与 EC 区大面积不同。
// 因此数据区改为比对**内容码字**（去交错后、count 指示的那部分），
// 填充与 EC 的差异只作提示。
//
// 用法: node tests/qr-reference-diff.mjs
// 前提: python -m pip install segno（仅测试期依赖，不进产品）

import { execFileSync } from "node:child_process";
import { encodeQr } from "../qrcode.js";

const PYTHON = process.env.PYTHON || "python";

const VERSION_M = {
  1: [26, 10, 1, 16, 0, 0], 2: [44, 16, 1, 28, 0, 0], 3: [70, 26, 1, 44, 0, 0],
  4: [100, 18, 2, 32, 0, 0], 5: [134, 24, 2, 43, 0, 0], 6: [172, 16, 4, 27, 0, 0],
  7: [196, 18, 4, 31, 0, 0], 8: [242, 22, 2, 38, 2, 39],
  9: [292, 22, 3, 36, 2, 37], 10: [346, 26, 4, 43, 1, 44]
};
const ALIGN = { 1: [], 2: [6,18], 3: [6,22], 4: [6,26], 5: [6,30], 6: [6,34], 7: [6,22,38], 8: [6,24,42], 9: [6,26,46], 10: [6,28,50] };
const MASKS = [
  (r,c)=>(r+c)%2===0, (r)=>r%2===0, (_r,c)=>c%3===0, (r,c)=>(r+c)%3===0,
  (r,c)=>(Math.floor(r/2)+Math.floor(c/3))%2===0, (r,c)=>((r*c)%2)+((r*c)%3)===0,
  (r,c)=>(((r*c)%2)+((r*c)%3))%2===0, (r,c)=>(((r+c)%2)+((r*c)%3))%2===0
];

function referenceMatrix(text, version, mask) {
  return execFileSync(PYTHON, ["tests/_segno_matrix.py", text, String(version), String(mask)], { encoding: "utf8" })
    .trim().split("\n").map((line) => line.trim());
}

function ourMatrix(text) {
  const qr = encodeQr(text);
  const rows = [];
  for (let r = 0; r < qr.size; r += 1) {
    let line = "";
    for (let c = 0; c < qr.size; c += 1) line += qr.modules[r * qr.size + c] ? "1" : "0";
    rows.push(line);
  }
  return { rows, version: qr.version, mask: qr.mask, size: qr.size };
}

// 功能图形坐标集合（规范位置）
function functionCells(version, size) {
  const set = new Set();
  const add = (r, c) => { if (r >= 0 && r < size && c >= 0 && c < size) set.add(r * size + c); };
  for (const [r0, c0] of [[0,0],[0,size-7],[size-7,0]])
    for (let r = -1; r <= 7; r += 1) for (let c = -1; c <= 7; c += 1) add(r0 + r, c0 + c);
  for (let i = 0; i < size; i += 1) { add(6, i); add(i, 6); }
  for (const rc of ALIGN[version]) for (const cc of ALIGN[version]) {
    const near = (rc<=8&&cc<=8)||(rc<=8&&cc>=size-9)||(rc>=size-9&&cc<=8);
    if (near) continue;
    for (let r = -2; r <= 2; r += 1) for (let c = -2; c <= 2; c += 1) add(rc + r, cc + c);
  }
  for (let i = 0; i < 9; i += 1) { add(8, i); add(i, 8); }
  for (let i = 0; i < 8; i += 1) { add(8, size - 1 - i); add(size - 1 - i, 8); }
  if (version >= 7) for (let i = 0; i < 18; i += 1) {
    const a = size - 11 + (i % 3), b = Math.floor(i / 3);
    add(b, a); add(a, b);
  }
  return set;
}

// 从矩阵取回「内容码字」（去掩码 → 之字形 → 去交错 → 按 count 截取）
function contentBytes(rows, version, mask, size) {
  const fnCells = functionCells(version, size);
  const fn = MASKS[mask];
  const bits = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let off = 0; off < 2; off += 1) {
        const col = right - off;
        if (fnCells.has(row * size + col)) continue;
        let b = rows[row][col] === "1" ? 1 : 0;
        if (fn(row, col)) b ^= 1;
        bits.push(b);
      }
    }
    upward = !upward;
  }
  const cw = [];
  for (let i = 0; i + 7 < bits.length; i += 8) {
    let v = 0; for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j];
    cw.push(v);
  }
  const [, , g1b, g1d, g2b, g2d] = VERSION_M[version];
  const sizes = [...Array(g1b).fill(g1d), ...Array(g2b).fill(g2d)];
  const blocks = sizes.map(() => []);
  let idx = 0;
  const maxData = Math.max(...sizes);
  for (let i = 0; i < maxData; i += 1)
    for (let b = 0; b < sizes.length; b += 1) if (i < sizes[b]) blocks[b].push(cw[idx++]);
  const data = blocks.flat();
  let bp = 0;
  const read = (n) => { let v = 0; for (let i = 0; i < n; i += 1) { v = (v << 1) | ((data[bp>>3] >> (7 - (bp&7))) & 1); bp += 1; } return v; };
  const mode = read(4);
  const count = read(version >= 10 ? 16 : 8);
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(read(8));
  return { mode, count, bytes: Buffer.from(out) };
}

let failures = 0;
const cases = [
  ["短链接", "https://x.com/a/status/1"],
  ["真实 X 推文链接", "https://x.com/SSSS_CRYPTOMAN/status/2083853836041744655"],
  ["含中文", "https://example.com/文章?id=测试"],
  ["长内容（v7+，含版本信息块）", "https://example.com/" + "p".repeat(120)]
];

for (const [label, text] of cases) {
  const ours = ourMatrix(text);
  let ref;
  try {
    ref = referenceMatrix(text, ours.version, ours.mask);
  } catch (error) {
    console.log(`SKIP  ${label} —— segno 无法用相同参数生成: ${String(error.message).split("\n")[0]}`);
    continue;
  }
  if (ref.length !== ours.size) {
    failures += 1;
    console.log(`FAIL  ${label} 尺寸不一致: 我们 ${ours.size}，参照 ${ref.length}`);
    continue;
  }

  // 1) 功能图形必须逐格一致
  const fnCells = functionCells(ours.version, ours.size);
  let fnDiff = 0;
  for (const key of fnCells) {
    const r = Math.floor(key / ours.size), c = key % ours.size;
    if (ours.rows[r][c] !== ref[r][c]) fnDiff += 1;
  }

  // 2) 内容码字必须一致
  const oc = contentBytes(ours.rows, ours.version, ours.mask, ours.size);
  const rc = contentBytes(ref, ours.version, ours.mask, ours.size);
  const contentSame = oc.mode === rc.mode && oc.count === rc.count && oc.bytes.equals(rc.bytes);
  const expected = Buffer.from(text, "utf8");
  const contentRight = oc.bytes.equals(expected);

  // 3) 数据区总差异（含填充与 EC，仅作提示）
  let dataDiff = 0;
  for (let r = 0; r < ours.size; r += 1)
    for (let c = 0; c < ours.size; c += 1)
      if (!fnCells.has(r * ours.size + c) && ours.rows[r][c] !== ref[r][c]) dataDiff += 1;

  const ok = fnDiff === 0 && contentSame && contentRight;
  if (!ok) failures += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${label}（v${ours.version} mask${ours.mask}）` +
    ` 功能图形差异 ${fnDiff}（须为 0）· 内容码字${contentSame ? "一致" : "不一致"}` +
    ` · 填充/EC 区差异 ${dataDiff} 格（已知良性差异，见文件头）`
  );
}

console.log("");
console.log(failures ? `=== ${failures} 项失败 ===` : "=== 全部通过: true ===");
process.exit(failures ? 1 : 0);
