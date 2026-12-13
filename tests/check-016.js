// plan 016 机械校验：visibleMetrics 收口、cardY 唯一定义、Eagle 注释边界
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const bg = fs.readFileSync(path.join(root, "background.js"), "utf8");
const ui = fs.readFileSync(path.join(root, "tweet-share-ui.js"), "utf8");

let pass = true;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) pass = false;
};

// 1. metricItems 全文件仅 2 处（构造 + visibleMetrics 赋值）
const metricItemsCount = (bg.match(/metricItems/g) || []).length;
check("metricItems 仅 2 处", metricItemsCount === 2, `实际 ${metricItemsCount}`);

// 2. const cardY 仅 1 处
const cardYDefs = (bg.match(/const cardY/g) || []).length;
check("const cardY 仅 1 处", cardYDefs === 1, `实际 ${cardYDefs}`);

// 3. visibleMetrics 引用数（赋值 1 + 高度 2 + 绘制段 3 = 6）
const visibleCount = (bg.match(/visibleMetrics/g) || []).length;
check("visibleMetrics 引用 6 处", visibleCount === 6, `实际 ${visibleCount}`);

// 4. 开关读取符合 !== false 约定
check("showShareMetrics 用 !== false", /showShareMetrics !== false/.test(bg));
check("showShareTranslationLabel 用 === false 置空", /showShareTranslationLabel === false/.test(bg));

// 5. 画幅预设：aspectFallback 定义并进入返回值
check("aspectFallback 已定义", /const aspectFallback = Boolean\(targetHeight\) && !aspectApplied/.test(bg));
check("返回值含 aspectFallback", /return \{[\s\S]*?aspectFallback,[\s\S]*?mimeType/.test(bg));

// 6. 边界：Eagle 注释仍从 card.metrics 构建（不受视觉开关影响）
check("shareCardAnnotation 仍读 card.metrics", /function shareCardAnnotation\(card\)[\s\S]*?card\.metrics/.test(ui));
check("注释仍写入「推文数据：」行", /推文数据：/.test(ui));

// 7. UI 状态文案按 aspectFallback 降级提示
check("状态文案含降级提示", /aspectFallback[\s\S]{0,120}内容超出所选画幅，已按实际高度输出/.test(ui));

console.log(pass ? "ALL PASS" : "SOME FAIL");
process.exit(pass ? 0 : 1);
