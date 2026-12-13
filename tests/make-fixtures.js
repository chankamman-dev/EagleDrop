// 生成 tests/fixtures/ 下的纯色测试位图。
// 为什么要落成文件而不是 data URL：分享卡的取图走 loadShareCardBitmap →
// fetchImageBlob，只认 http(s) 地址；headless 又拉不到 pbs.twimg.com。
// 于是用 python -m http.server 顺手把这几张本地图片当"素材"喂进去。
//
// 用法（改了尺寸或配色才需要重跑，产物已入库）:
//   node tests/make-fixtures.js
//
// 只用 node 内置的 zlib，不引依赖（仓库无构建、无包管理）。
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const FIXTURES = [
  { name: "portrait-9x16.png", width: 540, height: 960, rgb: [0x3f, 0x6d, 0xf4] },
  // 第二张竖图换个色：卡片的取图管线按 URL 去重，两个槽喂同一个地址会被合成一张。
  { name: "portrait-9x16-b.png", width: 540, height: 960, rgb: [0x0e, 0x9f, 0xc7] },
  { name: "landscape-16x9.png", width: 960, height: 540, rgb: [0xe8, 0x6a, 0x33] },
  { name: "square.png", width: 800, height: 800, rgb: [0x2f, 0xa3, 0x6b] },
  { name: "wide-21x9.png", width: 1050, height: 450, rgb: [0x76, 0x47, 0xeb] }
];

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function solidPng(width, height, [r, g, b]) {
  // 每条扫描线前面要有一个 filter 字节（0 = None）。
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const at = rowStart + 1 + x * 3;
      raw[at] = r;
      raw[at + 1] = g;
      raw[at + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // 位深
  ihdr[9] = 2;   // 颜色类型 2 = 真彩色
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

const outDir = path.join(__dirname, "fixtures");
fs.mkdirSync(outDir, { recursive: true });
for (const fixture of FIXTURES) {
  const file = path.join(outDir, fixture.name);
  fs.writeFileSync(file, solidPng(fixture.width, fixture.height, fixture.rgb));
  console.log(`已写出 ${file}（${fixture.width}×${fixture.height}）`);
}
