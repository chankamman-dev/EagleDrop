// 通用 headless 测试驱动：Edge headless + CDP（Node 22 内置 WebSocket，无第三方依赖）。
// 用法: node tests/run-headless.js [httpPort] [页面路径]
//   node tests/run-headless.js 8877 tests/share-card-theme.html
// 前提: 仓库根目录已起 HTTP 服务（python -m http.server <port>）。
// 页面约定: 结果写入 #log 文本节点，结束时置 window.__done = true；
// 驱动在 #log 文本包含 "全部通过: true" 时以退出码 0 结束，否则 1。
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const HTTP_PORT = Number(process.argv[2]) || 8877;
const PAGE_PATH = process.argv[3] || "tests/share-card-theme.html";
const CDP_PORT = 9223;
const PAGE_URL = `http://127.0.0.1:${HTTP_PORT}/${PAGE_PATH}`;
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
  const profile = path.join(os.tmpdir(), `eagledrop-theme-test-${Date.now()}`);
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
    // 关掉 HTTP 缓存再导航。给测试页 URL 加查询串只能绕开**页面自己**的缓存，
    // `<link>` 引的 CSS 与 `<script src>` 引的 JS 仍会命中缓存——plan 026 就栽在这里：
    // 源码里明明有新规则，页面里的 content-motion.css 却少两条，
    // `document.styleSheets` 读到的是上一版。而页内 fetch 与外部 curl 取到的都是新内容，
    // 症状表现为"断言说没生效、手动一看又是好的"，极难定位。
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Page.navigate", { url: PAGE_URL });

    let logText = null;
    for (let i = 0; i < 150; i += 1) { // 最多 75 秒
      await new Promise((r) => setTimeout(r, 500));
      const res = await send("Runtime.evaluate", {
        expression: "window.__done ? document.querySelector('#log').textContent : ''",
        returnByValue: true
      });
      if (res.result?.value) { logText = res.result.value; break; }
    }

    if (logText) {
      console.log(logText);
      exitCode = /全部通过: true/.test(logText) ? 0 : 1;
    } else {
      // 光说"超时"分不清是页面卡住、还是这页压根不满足契约（见 tests/README.md）。
      // 把三个关键状态探回来：缺 #log 还是缺 __done，一眼可辨。
      let probe = "{}";
      try {
        const res = await send("Runtime.evaluate", {
          expression: "JSON.stringify({ done: !!window.__done, hasLog: !!document.querySelector('#log'),"
            + " logLen: (document.querySelector('#log')?.textContent || '').length, title: document.title })",
          returnByValue: true
        });
        probe = res.result?.value || "{}";
      } catch (_e) { /* 页面可能已崩溃 */ }
      console.error("TIMEOUT: 测试页 75 秒内未完成", probe);
      console.error("  契约见 tests/README.md：结果写 #log、结束置 window.__done、输出「全部通过: true」");
    }
    ws.close();
  } finally {
    browser.kill();
    // kill 是异步的：立刻删目录必然撞上"浏览器仍占用"，于是每跑一次泄漏一个
    // profile 目录。实测累积到近 300 个之后新的 Edge 起不来（CDP 端口一直不就绪）。
    // 等进程真的退出再删，并重试几次。
    await new Promise((resolve) => {
      if (browser.exitCode !== null) return resolve();
      browser.once("exit", resolve);
      setTimeout(resolve, 3000);
    });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
        break;
      } catch (_e) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    if (fs.existsSync(profile)) {
      console.error(`注意：临时 profile 未能删除，请手动清理 ${profile}`);
    }
  }
  process.exit(exitCode);
})().catch((error) => {
  console.error("驱动异常:", error?.message || error);
  process.exit(1);
});
