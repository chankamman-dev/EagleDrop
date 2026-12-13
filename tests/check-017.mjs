// plan 017 · QR 编码器的机械校验。
// 用法: node tests/check-017.mjs
//
// 关键：尽量用**独立来源**验证，而不是拿编码器自己的输出对自己。
//  - 格式信息：对照 QR 规范公开的 EC-M 32 项表（此处取 M 级 8 项）
//  - 生成多项式：对照公开的 α 指数序列
//  - 结构：定位/定时/校正/暗模块按规范位置检查
//  - 往返：按扫描器的读法反解出数据码字，与输入比对
import { encodeQr } from "../qrcode.js";

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        期望 ${JSON.stringify(expected)}\n        实际 ${JSON.stringify(actual)}`);
}

// ---------- 1. 格式信息：对照规范公开值（EC 级别 M）----------
// 来源：ISO/IEC 18004 格式信息表，M 级 8 个掩码的 15 bit 串
const OFFICIAL_FORMAT_M = [
  "101010000010010", "101000100100101", "101111001111100", "101101101001011",
  "100010111111001", "100000011001110", "100111110010111", "100101010100000"
];
// 复刻 qrcode.js 的 formatBits 逻辑做对照（模块未导出，此处按同一算法独立实现）
function formatBitsRef(maskIndex) {
  const value = (0b00 << 3) | maskIndex;
  let remainder = value;
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ (((remainder >> 9) & 1) * 0b10100110111);
  }
  return (((value << 10) | remainder) ^ 0b101010000010010) & 0x7fff;
}
const formatComputed = OFFICIAL_FORMAT_M.map((_, i) => formatBitsRef(i).toString(2).padStart(15, "0"));
check("格式信息 8 项与规范表一致", formatComputed, OFFICIAL_FORMAT_M);

// ---------- 2. 生成多项式：对照公开 α 指数序列 ----------
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();
function gfMul(a, b) { return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]; }
function genPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) { next[j] ^= poly[j]; next[j + 1] ^= gfMul(poly[j], EXP[i]); }
    poly = next;
  }
  return poly;
}
// 规范公开：degree 10 的生成多项式 α 指数 [0,251,67,46,61,118,70,64,94,32,45]
const OFFICIAL_G10 = [0, 251, 67, 46, 61, 118, 70, 64, 94, 32, 45];
check("RS 生成多项式 deg10 与规范一致", genPoly(10).map((c) => LOG[c]), OFFICIAL_G10);
// degree 16: [0,120,104,107,109,102,161,76,3,91,191,147,169,182,194,225,120]
const OFFICIAL_G16 = [0, 120, 104, 107, 109, 102, 161, 76, 3, 91, 191, 147, 169, 182, 194, 225, 120];
check("RS 生成多项式 deg16 与规范一致", genPoly(16).map((c) => LOG[c]), OFFICIAL_G16);

// ---------- 3. 版本选择与尺寸 ----------
const shortUrl = "https://x.com/a/status/1";
const realUrl = "https://x.com/SSSS_CRYPTOMAN/status/2083853836041744655";
const qrShort = encodeQr(shortUrl);
const qrReal = encodeQr(realUrl);
check("短 URL 尺寸为 4×version+17", qrShort.size, qrShort.version * 4 + 17);
check("真实 X 链接尺寸自洽", qrReal.size, qrReal.version * 4 + 17);
check("modules 长度 = size²", qrReal.modules.length, qrReal.size * qrReal.size);
check("真实 X 链接（52 字节）落在 v3–v5", qrReal.version >= 3 && qrReal.version <= 5, true);
check("掩码号在 0–7", qrReal.mask >= 0 && qrReal.mask <= 7, true);
check("超长内容抛错而非静默产出坏码", (() => {
  try { encodeQr("x".repeat(400)); return "未抛错"; } catch (_e) { return "抛错"; }
})(), "抛错");

// ---------- 4. 结构检查（按规范位置）----------
function structural(qr, label) {
  const { size, modules } = qr;
  const at = (r, c) => modules[r * size + c];
  // 定位图形：7×7，外环深、内 3×3 深、中间一圈浅
  const finderOk = (r0, c0) => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const ring = r === 0 || r === 6 || c === 0 || c === 6;
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        const expected = ring || core ? 1 : 0;
        if (at(r0 + r, c0 + c) !== expected) return false;
      }
    }
    return true;
  };
  check(`${label} 三个定位图形正确`, [finderOk(0, 0), finderOk(0, size - 7), finderOk(size - 7, 0)], [true, true, true]);

  // 定时图形：第 6 行/列交替
  let timingOk = true;
  for (let i = 8; i < size - 8; i += 1) {
    if (at(6, i) !== (i % 2 === 0 ? 1 : 0)) timingOk = false;
    if (at(i, 6) !== (i % 2 === 0 ? 1 : 0)) timingOk = false;
  }
  check(`${label} 定时图形严格交替`, timingOk, true);
  check(`${label} 暗模块为深色`, at(size - 8, 8), 1);

  // 深色比例应在 40%–60%（罚分规则四的直接后果）
  const dark = modules.reduce((sum, v) => sum + v, 0);
  const percent = (dark * 100) / (size * size);
  check(`${label} 深色比例 ${percent.toFixed(1)}% 在 40–60%`, percent >= 40 && percent <= 60, true);
}
structural(qrShort, "短URL");
structural(qrReal, "真实URL");

// ---------- 5. 往返：按扫描器的读法反解 ----------
// 独立实现"读"的一侧：读格式信息 → 定掩码 → 去掩码 → 按之字形取位 → 去交错 → 比对数据字节
const VERSION_M = {
  1: [26, 10, 1, 16, 0, 0], 2: [44, 16, 1, 28, 0, 0], 3: [70, 26, 1, 44, 0, 0],
  4: [100, 18, 2, 32, 0, 0], 5: [134, 24, 2, 43, 0, 0], 6: [172, 16, 4, 27, 0, 0],
  7: [196, 18, 4, 31, 0, 0], 8: [242, 22, 2, 38, 2, 39], 9: [292, 22, 3, 36, 2, 37],
  10: [346, 26, 4, 43, 1, 44]
};
const ALIGN = { 1: [], 2: [6,18], 3: [6,22], 4: [6,26], 5: [6,30], 6: [6,34], 7: [6,22,38], 8: [6,24,42], 9: [6,26,46], 10: [6,28,50] };
const MASKS = [
  (r,c)=>(r+c)%2===0, (r)=>r%2===0, (_r,c)=>c%3===0, (r,c)=>(r+c)%3===0,
  (r,c)=>(Math.floor(r/2)+Math.floor(c/3))%2===0, (r,c)=>((r*c)%2)+((r*c)%3)===0,
  (r,c)=>(((r*c)%2)+((r*c)%3))%2===0, (r,c)=>(((r+c)%2)+((r*c)%3))%2===0
];

function reservedMap(version) {
  const size = version * 4 + 17;
  const res = new Uint8Array(size * size);
  const mark = (r, c) => { if (r >= 0 && r < size && c >= 0 && c < size) res[r * size + c] = 1; };
  for (const [r0, c0] of [[0,0],[0,size-7],[size-7,0]]) {
    for (let r = -1; r <= 7; r += 1) for (let c = -1; c <= 7; c += 1) mark(r0 + r, c0 + c);
  }
  for (let i = 0; i < size; i += 1) { mark(6, i); mark(i, 6); }
  const centers = ALIGN[version];
  for (const rc of centers) for (const cc of centers) {
    const near = (rc <= 8 && cc <= 8) || (rc <= 8 && cc >= size - 9) || (rc >= size - 9 && cc <= 8);
    if (near) continue;
    for (let r = -2; r <= 2; r += 1) for (let c = -2; c <= 2; c += 1) mark(rc + r, cc + c);
  }
  for (let i = 0; i < 9; i += 1) { mark(8, i); mark(i, 8); }
  for (let i = 0; i < 8; i += 1) { mark(8, size - 1 - i); mark(size - 1 - i, 8); }
  // v7 起有版本信息块，漏掉会让数据位读串
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mark(b, a); mark(a, b);
    }
  }
  return { size, res };
}

function decodeDataBytes(qr) {
  const { size, modules, version } = qr;
  const { res } = reservedMap(version);
  const at = (r, c) => modules[r * size + c];

  // 读格式信息副本一，反掩码得到 EC + mask
  let raw = 0;
  // 规范坐标（[行, 列]）：副本一沿第 8 列自上而下 + 第 8 行自右向左。
  // 1.28.0 曾把这里与编码器一起写成转置，导致往返自洽却扫不出来。
  const seq = [[0,8],[1,8],[2,8],[3,8],[4,8],[5,8],[7,8],[8,8],[8,7],[8,5],[8,4],[8,3],[8,2],[8,1],[8,0]];
  seq.forEach(([r, c], i) => { if (at(r, c)) raw |= 1 << i; });
  const unmasked = raw ^ 0b101010000010010;
  const ecBits = (unmasked >> 13) & 0b11;
  const maskIndex = (unmasked >> 10) & 0b111;

  // 去掩码后按之字形读位
  const maskFn = MASKS[maskIndex];
  const bits = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let off = 0; off < 2; off += 1) {
        const col = right - off;
        if (res[row * size + col]) continue;
        let bit = at(row, col);
        if (maskFn(row, col)) bit ^= 1;
        bits.push(bit);
      }
    }
    upward = !upward;
  }
  const bytes = [];
  for (let i = 0; i + 7 < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j];
    bytes.push(v);
  }

  // 去交错还原各块数据码字
  const [, ecPer, g1b, g1d, g2b, g2d] = VERSION_M[version];
  const blockSizes = [...Array(g1b).fill(g1d), ...Array(g2b).fill(g2d)];
  const blocks = blockSizes.map(() => []);
  let idx = 0;
  const maxData = Math.max(...blockSizes);
  for (let i = 0; i < maxData; i += 1) {
    for (let b = 0; b < blocks.length; b += 1) {
      if (i < blockSizes[b]) blocks[b].push(bytes[idx++]);
    }
  }
  return { data: blocks.flat(), ecBits, maskIndex };
}

function readPayload(dataBytes, version) {
  let bitPos = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      const byte = dataBytes[bitPos >> 3];
      v = (v << 1) | ((byte >> (7 - (bitPos & 7))) & 1);
      bitPos += 1;
    }
    return v;
  };
  const mode = readBits(4);
  const count = readBits(version >= 10 ? 16 : 8);
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(readBits(8));
  return { mode, text: new TextDecoder().decode(Uint8Array.from(out)) };
}

for (const [label, text] of [["短URL", shortUrl], ["真实URL", realUrl], ["中文", "EagleDrop 剪藏 https://x.com/测试"], ["213字节上限", "u".repeat(200)]]) {
  const qr = encodeQr(text);
  const { data, ecBits, maskIndex } = decodeDataBytes(qr);
  check(`${label} 反解掩码号与编码一致`, maskIndex, qr.mask);
  check(`${label} 反解 EC 级别为 M(00)`, ecBits, 0b00);
  const { mode, text: decoded } = readPayload(data, qr.version);
  check(`${label} 反解模式为 Byte(0100)`, mode, 0b0100);
  check(`${label} 反解文本与原文一致`, decoded, text);
}

console.log("");
console.log(failures ? `=== ${failures} 项失败 ===` : "=== 全部通过: true ===");
process.exit(failures ? 1 : 0);
