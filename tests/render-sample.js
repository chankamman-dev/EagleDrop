// 把分享卡渲染成真实 PNG 文件，用来肉眼比对排版。
// 自动化断言能盯住"有没有对齐、有没有多留白"，但"好不好看"只能看图。
// 用法: node tests/render-sample.js [httpPort] [输出目录] [标签] [导出倍率]
//   node tests/render-sample.js 8899 out 当前
//   node tests/render-sample.js 8899 out 二倍 2
// 导出倍率缺省为 1：样张主要用来 md5 比对排版有没有动，固定 1× 才能和历史样张逐字节对上。
// 前提: 仓库根目录已起 HTTP 服务（python -m http.server <port>）。
//
// 与 run-headless.js 共用同一套 CDP 管线，只是把 dataURL 取回来落盘。
// dataURL 可能有几百 KB，Runtime.evaluate 的 returnByValue 能原样带回来。
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const HTTP_PORT = Number(process.argv[2]) || 8899;
const OUT_DIR = process.argv[3] || "out";
const LABEL = process.argv[4] || "sample";
const EXPORT_SCALE = Number(process.argv[5]) === 2 ? 2 : 1;
const CDP_PORT = 9224;
const PAGE_URL = `http://127.0.0.1:${HTTP_PORT}/tests/render-sample.html`;
const BROWSER = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"
].find((p) => fs.existsSync(p));

if (!BROWSER) {
  console.error("未找到 Edge/Chrome 可执行文件");
  process.exit(1);
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

async function waitForPageTarget() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const targets = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const page = targets.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch (_e) { /* CDP 尚未就绪 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("CDP 端口 15 秒内未就绪");
}

(async () => {
  const profile = path.join(os.tmpdir(), `eagledrop-render-${Date.now()}`);
  const browser = spawn(BROWSER, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--disable-extensions",
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    "about:blank"
  ], { stdio: "ignore" });

  let exitCode = 1;
  try {
    const wsUrl = await waitForPageTarget();
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let nextId = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send("Page.enable");
    // 加时间戳绕开浏览器缓存——改了源码直接重跑有可能仍在渲染上一版。
    await send("Page.navigate", { url: `${PAGE_URL}?scale=${EXPORT_SCALE}&t=${Date.now()}` });

    let payload = null;
    for (let i = 0; i < 120; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const res = await send("Runtime.evaluate", {
        expression: "window.__samples ? JSON.stringify(window.__samples.map((s) => s.name)) : ''",
        returnByValue: true
      });
      if (res.result?.value) { payload = JSON.parse(res.result.value); break; }
    }
    if (!payload) throw new Error("渲染页 60 秒内未产出样张");

    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (let i = 0; i < payload.length; i += 1) {
      const res = await send("Runtime.evaluate", {
        expression: `window.__samples[${i}].dataUrl`,
        returnByValue: true
      });
      const dataUrl = String(res.result?.value || "");
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      const file = path.join(OUT_DIR, `${LABEL}-${payload[i]}.png`);
      fs.writeFileSync(file, Buffer.from(base64, "base64"));
      console.log(`已写出 ${file}（${Math.round(base64.length * 0.75 / 1024)} KB）`);
    }
    exitCode = 0;
    ws.close();
  } finally {
    browser.kill();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_e) { /* 浏览器可能仍占用 */ }
  }
  process.exit(exitCode);
})().catch((error) => {
  console.error("驱动异常:", error?.message || error);
  process.exit(1);
});
