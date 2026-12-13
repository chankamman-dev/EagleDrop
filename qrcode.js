// 最小可用 QR 编码器（plan 017）。自研，无第三方依赖——项目禁止引入依赖。
//
// 范围裁剪（有意为之，不要扩大）：
//   编码模式：仅 Byte（UTF-8）        —— URL 场景足够，其它模式只是把码变小
//   纠错级别：仅 M（15%）             —— 屏幕显示的通用推荐值
//   版本：1–10（21×21 – 57×57）      —— v10-M 容量 213 字节，远超任何社交平台 URL
//   掩码：全部 8 种 + 完整罚分选择    —— 不可裁剪，固定掩码会显著降低扫描成功率
//
// 导出 encodeQr(text) → { size, version, mask, modules }
// modules 为 size*size 的 Uint8Array，1 = 深色模块。不含静区，由调用方留边距。

// ---------- GF(256) 运算表，本原多项式 0x11D ----------
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

// 生成多项式 g(x) = ∏(x - α^i)，次数 = EC 码字数
function generatorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function reedSolomon(data, ecCount) {
  const gen = generatorPoly(ecCount);
  const remainder = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ remainder[0];
    remainder.copyWithin(0, 1);
    remainder[ecCount - 1] = 0;
    for (let i = 0; i < ecCount; i += 1) {
      remainder[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return remainder;
}

// ---------- 版本表（仅 EC 级别 M，版本 1–10）----------
// [总码字数, EC 码字/块, 组1块数, 组1数据码字/块, 组2块数, 组2数据码字/块]
const VERSION_M = {
  1: [26, 10, 1, 16, 0, 0],
  2: [44, 16, 1, 28, 0, 0],
  3: [70, 26, 1, 44, 0, 0],
  4: [100, 18, 2, 32, 0, 0],
  5: [134, 24, 2, 43, 0, 0],
  6: [172, 16, 4, 27, 0, 0],
  7: [196, 18, 4, 31, 0, 0],
  8: [242, 22, 2, 38, 2, 39],
  9: [292, 22, 3, 36, 2, 37],
  10: [346, 26, 4, 43, 1, 44]
};

// 校正图形中心坐标（版本 2–10）
const ALIGN_CENTERS = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
};

function dataCapacityBytes(version) {
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_M[version];
  return g1Blocks * g1Data + g2Blocks * g2Data;
}

function pickVersion(byteLength) {
  for (let version = 1; version <= 10; version += 1) {
    // 模式指示符 4 bit + 字符计数（v1–9 为 8 bit，v10 为 16 bit）+ 数据
    const countBits = version >= 10 ? 16 : 8;
    const needed = Math.ceil((4 + countBits) / 8) + byteLength;
    if (needed <= dataCapacityBytes(version)) return version;
  }
  throw new Error("内容过长，超出本编码器支持的 QR 版本上限（v10-M，约 213 字节）。");
}

// ---------- 1. 数据编码 ----------
class BitBuffer {
  constructor() { this.bits = []; }
  push(value, length) {
    for (let i = length - 1; i >= 0; i -= 1) this.bits.push((value >>> i) & 1);
  }
  get length() { return this.bits.length; }
  toBytes() {
    const bytes = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, index) => {
      if (bit) bytes[index >> 3] |= 0x80 >> (index & 7);
    });
    return bytes;
  }
}

function encodeData(text, version) {
  const bytes = new TextEncoder().encode(text);
  const capacity = dataCapacityBytes(version);
  const countBits = version >= 10 ? 16 : 8;
  const buffer = new BitBuffer();
  buffer.push(0b0100, 4);              // Byte 模式指示符
  buffer.push(bytes.length, countBits);
  for (const byte of bytes) buffer.push(byte, 8);

  const capacityBits = capacity * 8;
  // 终止符最多 4 bit
  const terminator = Math.min(4, capacityBits - buffer.length);
  if (terminator > 0) buffer.push(0, terminator);
  // 补到字节边界
  while (buffer.length % 8 !== 0) buffer.bits.push(0);

  const result = Array.from(buffer.toBytes());
  // 交替填充 0xEC / 0x11
  const padBytes = [0xec, 0x11];
  let padIndex = 0;
  while (result.length < capacity) {
    result.push(padBytes[padIndex % 2]);
    padIndex += 1;
  }
  return Uint8Array.from(result);
}

// ---------- 3. 分块与交错 ----------
function buildCodewords(dataBytes, version) {
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_M[version];
  const blocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i += 1) {
    const data = dataBytes.slice(offset, offset + g1Data);
    offset += g1Data;
    blocks.push({ data, ec: reedSolomon(data, ecPerBlock) });
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const data = dataBytes.slice(offset, offset + g2Data);
    offset += g2Data;
    blocks.push({ data, ec: reedSolomon(data, ecPerBlock) });
  }

  const output = [];
  const maxData = Math.max(...blocks.map((block) => block.data.length));
  for (let i = 0; i < maxData; i += 1) {
    for (const block of blocks) {
      if (i < block.data.length) output.push(block.data[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of blocks) output.push(block.ec[i]);
  }
  return Uint8Array.from(output);
}

// ---------- 4. 矩阵构建 ----------
function createMatrix(version) {
  const size = version * 4 + 17;
  const modules = new Int8Array(size * size).fill(-1);   // -1 = 未填充
  const at = (row, col) => row * size + col;

  function placeFinder(row, col) {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = row + r;
        const cc = col + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6))
          || (c >= 0 && c <= 6 && (r === 0 || r === 6));
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        modules[at(rr, cc)] = inRing || inCore ? 1 : 0;
      }
    }
  }
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // 定时图形
  for (let i = 8; i < size - 8; i += 1) {
    const bit = i % 2 === 0 ? 1 : 0;
    modules[at(6, i)] = bit;
    modules[at(i, 6)] = bit;
  }

  // 校正图形（避开三个定位图形所在角）
  const centers = ALIGN_CENTERS[version];
  for (const rowCenter of centers) {
    for (const colCenter of centers) {
      const nearFinder = (rowCenter <= 8 && colCenter <= 8)
        || (rowCenter <= 8 && colCenter >= size - 9)
        || (rowCenter >= size - 9 && colCenter <= 8);
      if (nearFinder) continue;
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) {
          const isDark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
          modules[at(rowCenter + r, colCenter + c)] = isDark ? 1 : 0;
        }
      }
    }
  }

  // 暗模块
  modules[at(size - 8, 8)] = 1;

  // 预留格式信息区（置 0 占位，稍后写入真值）。
  // 第 8 行与第 8 列的两端都要占位：格式信息两份副本分别落在这四段上。
  for (let i = 0; i < 9; i += 1) {
    if (modules[at(8, i)] === -1) modules[at(8, i)] = 0;
    if (modules[at(i, 8)] === -1) modules[at(i, 8)] = 0;
  }
  for (let i = 0; i < 8; i += 1) {
    if (modules[at(8, size - 1 - i)] === -1) modules[at(8, size - 1 - i)] = 0;
    if (modules[at(size - 1 - i, 8)] === -1) modules[at(size - 1 - i, 8)] = 0;
  }

  // 预留版本信息区（v7 起）。漏掉会让数据位写进该区域，扫描器读版本失败。
  if (version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      if (modules[at(b, a)] === -1) modules[at(b, a)] = 0;
      if (modules[at(a, b)] === -1) modules[at(a, b)] = 0;
    }
  }

  return { size, modules };
}

// 记录哪些格子是功能图形（不可被数据/掩码覆盖）
function functionMask(version) {
  const { size, modules } = createMatrix(version);
  const reserved = new Uint8Array(size * size);
  for (let i = 0; i < modules.length; i += 1) reserved[i] = modules[i] === -1 ? 0 : 1;
  return { size, reserved, base: modules };
}

function placeData(base, reserved, size, codewords) {
  const modules = Int8Array.from(base);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;   // 跳过垂直定时图形所在列
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let offset = 0; offset < 2; offset += 1) {
        const col = right - offset;
        if (reserved[row * size + col]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        modules[row * size + col] = bit;
      }
    }
    upward = !upward;
  }
  return modules;
}

// ---------- 5. 掩码与罚分 ----------
const MASK_FUNCTIONS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

function applyMask(modules, reserved, size, maskIndex) {
  const output = Int8Array.from(modules);
  const fn = MASK_FUNCTIONS[maskIndex];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const index = row * size + col;
      if (reserved[index]) continue;
      if (fn(row, col)) output[index] ^= 1;
    }
  }
  return output;
}

// QR 规范的四条罚分规则
function penalty(modules, size) {
  const at = (r, c) => modules[r * size + c];
  let score = 0;

  // 规则 1：同色连续 ≥5
  for (let row = 0; row < size; row += 1) {
    let runColor = -1;
    let runLength = 0;
    for (let col = 0; col < size; col += 1) {
      const value = at(row, col);
      if (value === runColor) runLength += 1;
      else { if (runLength >= 5) score += runLength - 2; runColor = value; runLength = 1; }
    }
    if (runLength >= 5) score += runLength - 2;
  }
  for (let col = 0; col < size; col += 1) {
    let runColor = -1;
    let runLength = 0;
    for (let row = 0; row < size; row += 1) {
      const value = at(row, col);
      if (value === runColor) runLength += 1;
      else { if (runLength >= 5) score += runLength - 2; runColor = value; runLength = 1; }
    }
    if (runLength >= 5) score += runLength - 2;
  }

  // 规则 2：2×2 同色块
  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const value = at(row, col);
      if (value === at(row, col + 1) && value === at(row + 1, col) && value === at(row + 1, col + 1)) {
        score += 3;
      }
    }
  }

  // 规则 3：1:1:3:1:1 图样（两侧任一带 4 个浅色）
  const PATTERN_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const PATTERN_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matches = (get, start, pattern) => pattern.every((bit, i) => get(start + i) === bit);
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col <= size - 11; col += 1) {
      const get = (i) => at(row, i);
      if (matches(get, col, PATTERN_A) || matches(get, col, PATTERN_B)) score += 40;
    }
  }
  for (let col = 0; col < size; col += 1) {
    for (let row = 0; row <= size - 11; row += 1) {
      const get = (i) => at(i, col);
      if (matches(get, row, PATTERN_A) || matches(get, row, PATTERN_B)) score += 40;
    }
  }

  // 规则 4：深色比例偏离 50%
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) if (modules[i] === 1) dark += 1;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return score;
}

// ---------- 6. 格式信息：BCH(15,5) + 掩码 0x5412 ----------
function formatBits(maskIndex) {
  const ecBits = 0b00;                 // EC 级别 M
  let value = (ecBits << 3) | maskIndex;
  let remainder = value;
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ (((remainder >> 9) & 1) * 0b10100110111);
  }
  return (((value << 10) | remainder) ^ 0b101010000010010) & 0x7fff;
}

// 格式信息的规范落点（坐标为 [行, 列]，与本文件的 at(row, col) 一致）。
// 副本一沿左上角的第 8 列自上而下 + 第 8 行自右向左；
// 副本二 bits 0–7 在第 8 行最右侧，bits 8–14 在第 8 列最下方。
//
// ⚠️ 1.28.0 曾把这里整块写成行列转置（bits 0–5 写到了「第 8 行第 0–5 列」
// 而非「第 0–5 行第 8 列」），导致扫描器按规范位置读到垃圾、完全扫不出来。
// 当时的往返测试用同样转置的坐标去读，所以一致通过——这类几何错误
// **不能**用自写解码器验证，必须对照规范坐标或已知正确的码。
function formatCellsCopy1(size) {
  const cells = [];
  for (let i = 0; i <= 5; i += 1) cells.push([i, 8]);        // bits 0–5
  cells.push([7, 8]);                                        // bit 6
  cells.push([8, 8]);                                        // bit 7
  cells.push([8, 7]);                                        // bit 8
  for (let i = 9; i <= 14; i += 1) cells.push([8, 14 - i]);  // bits 9–14 → 列 5,4,3,2,1,0
  return cells;
}

function formatCellsCopy2(size) {
  const cells = [];
  for (let i = 0; i <= 7; i += 1) cells.push([8, size - 1 - i]);   // bits 0–7
  for (let i = 8; i <= 14; i += 1) cells.push([size - 15 + i, 8]); // bits 8–14
  return cells;
}

function writeFormat(modules, size, maskIndex) {
  const bits = formatBits(maskIndex);
  const bitAt = (i) => (bits >> i) & 1;
  const at = (r, c) => r * size + c;

  formatCellsCopy1(size).forEach(([row, col], i) => { modules[at(row, col)] = bitAt(i); });
  formatCellsCopy2(size).forEach(([row, col], i) => { modules[at(row, col)] = bitAt(i); });

  modules[at(size - 8, 8)] = 1;        // 暗模块必须保持
}

// 版本信息：v7 起规范要求，18 bit = 6 bit 版本号 + BCH(18,6)（生成多项式 0x1F25）。
// 两份副本各 6×3：左下角（行 size-11..size-9，列 0..5）与右上角（行 0..5，列 size-11..size-9）。
function versionBits(version) {
  let remainder = version;
  for (let i = 0; i < 12; i += 1) {
    remainder = (remainder << 1) ^ (((remainder >> 11) & 1) * 0x1f25);
  }
  return ((version << 12) | remainder) & 0x3ffff;
}

function versionCells(size) {
  const cells = [];
  for (let i = 0; i < 18; i += 1) {
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    cells.push([[b, a], [a, b]]);   // 右上副本、左下副本
  }
  return cells;
}

function writeVersion(modules, size, version) {
  if (version < 7) return;
  const bits = versionBits(version);
  const at = (r, c) => r * size + c;
  versionCells(size).forEach(([topRight, bottomLeft], i) => {
    const bit = (bits >> i) & 1;
    modules[at(topRight[0], topRight[1])] = bit;
    modules[at(bottomLeft[0], bottomLeft[1])] = bit;
  });
}

// ---------- 对外接口 ----------
export function encodeQr(text) {
  const content = String(text ?? "");
  if (!content) throw new Error("二维码内容为空。");
  const byteLength = new TextEncoder().encode(content).length;
  const version = pickVersion(byteLength);
  const dataBytes = encodeData(content, version);
  const codewords = buildCodewords(dataBytes, version);
  const { size, reserved, base } = functionMask(version);
  const placed = placeData(base, reserved, size, codewords);

  let best = null;
  for (let maskIndex = 0; maskIndex < 8; maskIndex += 1) {
    const masked = applyMask(placed, reserved, size, maskIndex);
    writeFormat(masked, size, maskIndex);
    writeVersion(masked, size, version);
    const score = penalty(masked, size);
    if (!best || score < best.score) best = { score, maskIndex, modules: masked };
  }

  return {
    size,
    version,
    mask: best.maskIndex,
    modules: Uint8Array.from(best.modules, (value) => (value === 1 ? 1 : 0))
  };
}
