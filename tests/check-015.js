// plan 015 机械校验：渲染函数体零字面色值 + 两主题键一致
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const src = fs.readFileSync(path.join(root, "background.js"), "utf8");
const lines = src.split("\n");

// 1. 定位 renderTweetShareCard 函数体（起点到下一个顶级 async function）
const startIdx = lines.findIndex((l) => l.startsWith("async function renderTweetShareCard"));
let endIdx = lines.length;
for (let i = startIdx + 1; i < lines.length; i += 1) {
  if (/^(async )?function \w/.test(lines[i])) { endIdx = i; break; }
}
const rawBody = lines.slice(startIdx, endIdx).join("\n");

// 豁免：二维码绘制块（plan 017）**有意不跟随主题**——扫描器对反色码支持
// 参差不齐，必须始终浅底深模块。这两个色值不该被 token 化，否则深色主题下
// 二维码会反色而扫不出来。豁免范围严格限定在 `if (showQr) {` 到其 catch 结束。
const qrStart = rawBody.indexOf("  if (showQr) {");
const qrEnd = qrStart >= 0 ? rawBody.indexOf("\n  }", rawBody.indexOf("} catch (_error) {", qrStart)) : -1;
const body = qrStart >= 0 && qrEnd > qrStart
  ? rawBody.slice(0, qrStart) + rawBody.slice(qrEnd)
  : rawBody;
if (qrStart >= 0) console.log("已豁免二维码绘制块（有意不跟随主题，见 plan 017）");

const hexHits = body.match(/#[0-9a-fA-F]{6}/g) || [];
const rgbaHits = body.match(/rgba?\([^)]*\)/g) || [];
console.log("函数体行范围:", startIdx + 1, "-", endIdx);
console.log("函数体内 hex 字面色值数（不含二维码豁免）:", hexHits.length, hexHits);
console.log("函数体内 rgba 字面色值数:", rgbaHits.length, rgbaHits);

// 2. SHARE_THEMES 两主题键一致（字符串切片，避开嵌套 freeze 干扰正则）
const themeStart = src.indexOf("const SHARE_THEMES");
const lightStart = src.indexOf("light: Object.freeze({", themeStart);
const darkStart = src.indexOf("dark: Object.freeze({", lightStart);
const themeEnd = src.indexOf("\n});", darkStart);
const grab = (s) => {
  const keys = [];
  for (const m of s.matchAll(/^ {4}(\w+):/gm)) keys.push(m[1]);
  return keys.sort().join(",");
};
const lightKeys = grab(src.slice(lightStart, darkStart));
const darkKeys = grab(src.slice(darkStart, themeEnd));
console.log("light 键:", lightKeys);
console.log("dark  键:", darkKeys);
console.log("两主题键一致:", lightKeys === darkKeys);

// 3. wantsAlpha 接入两处 getContext
const alphaUses = (src.match(/alpha: wantsAlpha/g) || []).length;
console.log("alpha: wantsAlpha 出现次数:", alphaUses);

// 4. theme.* 引用计数（accent 例外：它是 drawShareVerifiedBadge 默认兜底色，在函数体外引用）
const themeKeys = lightKeys.split(",");
const missing = themeKeys.filter((k) => !new RegExp("theme\\." + k + "\\b").test(body));
const accentUsedAtBadge = /drawShareVerifiedBadge[\s\S]*?SHARE_THEMES\.light\.accent/.test(src);
console.log("函数体内未引用的 token 键:", missing.filter((k) => k !== "accent"), "| accent 用于徽章兜底:", accentUsedAtBadge);

const pass = hexHits.length === 0 && rgbaHits.length === 0
  && lightKeys === darkKeys && alphaUses === 2
  && missing.every((k) => k === "accent") && accentUsedAtBadge;
console.log(pass ? "PASS" : "FAIL");
process.exit(pass ? 0 : 1);
