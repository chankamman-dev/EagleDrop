import {
  BufferTarget,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  HLS_FORMATS,
  Input,
  Mp4OutputFormat,
  Output,
  UrlSource
} from "./vendor/mediabunny.js";
import "./settings.js";
import * as History from "./history-db.js";
import { encodeQr } from "./qrcode.js";

const settings = globalThis.EagleSettings;
const SUPPORTED_TAB_URLS = [
  "http://*/*",
  "https://*/*"
];
const STORAGE_JOBS_KEY = "queueJobs";
const STORAGE_OBSERVED_KEY = "observedVideoRequests";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const jobs = [];
const pendingJobs = [];
const completionWaiters = new Map();
let queueRunning = false;
let notifyTimer = null;
let keepAliveTimer = null;
const observedVideoRequests = new Map();

function settingValues() {
  return settings.get();
}

function eagleBaseUrls() {
  const port = settingValues().eaglePort;
  return [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
}

function maxImportBytes() {
  return settingValues().maxImportMegabytes * 1024 * 1024;
}

// 请求头补充改为会话规则,并用 initiatorDomains 限定为扩展自身发起的请求,
// 不影响用户在其他网站正常浏览时的图片加载。
const SESSION_HEADER_RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://weibo.com/" }
      ]
    },
    condition: {
      urlFilter: "||sinaimg.cn/",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["image", "xmlhttprequest", "other"]
    }
  },
  {
    id: 2,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://www.hpoi.net/" }
      ]
    },
    condition: {
      urlFilter: "||rfx.hpoi.net/",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["image", "xmlhttprequest", "other"]
    }
  },
  {
    id: 3,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://www.xiaohongshu.com/" }
      ]
    },
    condition: {
      urlFilter: "||xhscdn.com/",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["image", "media", "xmlhttprequest", "other"]
    }
  },
  {
    id: 4,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://www.bilibili.com/" }
      ]
    },
    condition: {
      urlFilter: "||bilivideo.com/",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["media", "xmlhttprequest", "other"]
    }
  },
  {
    id: 5,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://www.bilibili.com/" }
      ]
    },
    condition: {
      urlFilter: "||bilivideo.cn/",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["media", "xmlhttprequest", "other"]
    }
  },
  {
    id: 6,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Referer", operation: "set", value: "https://weibo.com/" }
      ]
    },
    condition: {
      urlFilter: "||weibocdn.com/",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["media", "xmlhttprequest", "other"]
    }
  }
];

chrome.declarativeNetRequest.updateSessionRules({
  removeRuleIds: SESSION_HEADER_RULES.map((rule) => rule.id),
  addRules: SESSION_HEADER_RULES
}).catch(() => {});

// ---------- 状态持久化:service worker 被回收后队列与观察记录可恢复 ----------

let persistJobsTimer = null;
function schedulePersistJobs() {
  if (persistJobsTimer) return;
  persistJobsTimer = setTimeout(() => {
    persistJobsTimer = null;
    const snapshot = jobs.map((job) => ({
      id: job.id,
      payload: job.payload,
      state: job.state,
      stage: job.stage,
      progress: job.progress,
      error: job.error || "",
      resultMessage: job.result?.resultMessage || "",
      eagleItemIds: job.result?.eagleItemIds || [],
      createdAt: job.createdAt,
      updatedAt: job.updatedAt
    }));
    chrome.storage.session.set({ [STORAGE_JOBS_KEY]: snapshot }).catch(() => {});
  }, 250);
}

let persistObservedTimer = null;
function schedulePersistObserved() {
  if (persistObservedTimer) return;
  persistObservedTimer = setTimeout(() => {
    persistObservedTimer = null;
    chrome.storage.session.set({
      [STORAGE_OBSERVED_KEY]: Array.from(observedVideoRequests.entries())
    }).catch(() => {});
  }, 2000);
}

const stateReady = Promise.all([settings.ready, (async () => {
  try {
    const stored = await chrome.storage.session.get([STORAGE_JOBS_KEY, STORAGE_OBSERVED_KEY]);
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [tabId, entries] of stored[STORAGE_OBSERVED_KEY] || []) {
      const fresh = (entries || []).filter((entry) => entry.at >= cutoff);
      if (fresh.length) observedVideoRequests.set(tabId, fresh);
    }

    const savedJobs = stored[STORAGE_JOBS_KEY];
    if (Array.isArray(savedJobs) && jobs.length === 0) {
      let hadInterrupted = false;
      for (const item of savedJobs) {
        if (!item?.id || !item.payload) continue;
        const interrupted = ["queued", "running"].includes(item.state);
        hadInterrupted = hadInterrupted || interrupted;
        jobs.push({
          id: item.id,
          payload: item.payload,
          state: interrupted ? "error" : item.state,
          stage: interrupted ? "任务中断" : item.stage,
          progress: interrupted ? 0 : item.progress,
          createdAt: item.createdAt || Date.now(),
          updatedAt: item.updatedAt || Date.now(),
          cancelRequested: false,
          controller: null,
          activeConversion: null,
          activeDownloadId: null,
          helperTabId: null,
          result: item.resultMessage || item.eagleItemIds?.length
            ? { resultMessage: item.resultMessage || "", eagleItemIds: item.eagleItemIds || [] }
            : null,
          error: interrupted ? "浏览器后台被回收，任务已中断。可点击重试。" : item.error || ""
        });
      }
      if (hadInterrupted) scheduleBroadcast(true);
    }
  } catch (_error) {
    // 无法恢复历史时从空队列开始。
  }
})()]);

// ---------- X 视频请求观察 ----------

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const isTwitterVideo = details.url.includes("video.twimg.com");
    const isXhsVideo = /(?:^|\.)xhscdn\.com\//i.test(details.url)
      && /(?:\.mp4|\.m3u8)(?:\?|$)/i.test(details.url);
    if (!isTwitterVideo && !isXhsVideo) return;
    const entries = observedVideoRequests.get(details.tabId) || [];
    entries.push({ url: details.url, at: Date.now() });
    const cutoff = Date.now() - 10 * 60 * 1000;
    observedVideoRequests.set(
      details.tabId,
      entries.filter((entry) => entry.at >= cutoff).slice(-300)
    );
    schedulePersistObserved();
  },
  { urls: ["https://video.twimg.com/*", "https://*.xhscdn.com/*"] }
);

chrome.tabs.onRemoved.addListener((tabId) => {
  observedVideoRequests.delete(tabId);
  schedulePersistObserved();
});

// ---- 划词引用卡片（plan 019）------------------------------------------------
// 普通网页**没有常驻内容脚本**（只有五个增强站点常驻），为划词功能给全网加常驻
// 脚本会推翻那个设计决策。改用右键菜单：选中文本时才出现，点了才注入。
//
// ⚠️ 这两张表必须与 popup.js 的 sendToContent 兜底路径、以及 manifest 的
// content_scripts 保持同表同序——CSS 顺序即层叠顺序，漏一个就少一截样式。
// tests/css-split.html 会把三处放在一起比对。
const INJECT_CSS_FILES = Object.freeze([
  "icons.css",
  "content.css",
  "content-confirm.css",
  "content-popover.css",
  "content-buttons.css",
  "content-share.css",
  "content-sites.css",
  "content-queue.css",
  "content-collector.css",
  "content-motion.css",
  "picker.css"
]);
const EXCERPT_JS_FILES = Object.freeze([
  "settings.js", "shared.js", "confirm-ui.js", "queue-ui.js", "tweet-share-ui.js", "excerpt-ui.js"
]);

// ⚠️ 整块包在守卫里：测试页的 chrome 桩没有 contextMenus，直接访问
// `chrome.contextMenus.onClicked` 会在模块顶层抛 TypeError，**整个 background.js
// 加载失败**——十几个测试页会一起变成「超时」而不是某条断言 FAIL，极难定位。
// 产品环境里权限已在 manifest 声明，这个分支恒为真。
if (chrome.contextMenus) {
  const registerExcerptMenu = () => {
    // 先清后建：重复 id 会抛错，而 onInstalled 在每次更新时都会再跑一遍。
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: "eagledrop-excerpt",
        title: "生成引用卡片",
        contexts: ["selection"]
      });
    });
  };

  chrome.runtime.onInstalled.addListener(registerExcerptMenu);
  chrome.runtime.onStartup?.addListener?.(registerExcerptMenu);

  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== "eagledrop-excerpt" || !tab?.id) return;
    const text = String(info.selectionText || "").slice(0, 4000);
    if (!text.trim()) return;
    try {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: [...INJECT_CSS_FILES] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [...EXCERPT_JS_FILES] });
      await chrome.tabs.sendMessage(tab.id, { type: "EXPORT_EXCERPT_CARD", text });
    } catch (error) {
      // chrome:// 与扩展商店页不允许注入，这里静默失败即可——没有可用的 UI 通道
      // 能把错误告诉用户，弹一个 notification 反而更吵。
      console.warn("引用卡片注入失败：", error?.message || error);
    }
  });
}

function getObservedVideoRequests(tabId, mediaKey = "") {
  const entries = observedVideoRequests.get(tabId) || [];
  const exact = mediaKey ? entries.filter((entry) => entry.url.includes(mediaKey)) : [];
  const selected = exact.length ? exact : entries.slice(-100);
  return Array.from(new Set(selected.map((entry) => entry.url)));
}

function xVideoDimensions(url) {
  const match = String(url || "").match(/(?:^|\/)(\d{2,5})x(\d{2,5})(?:\/|\?|$)/);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

function xVideoQualityLabel(width, height) {
  const shortEdge = Math.min(width || 0, height || 0);
  return shortEdge ? `${shortEdge}p` : "原始画质";
}

function parseHlsAttributes(line) {
  const values = {};
  for (const match of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    values[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return values;
}

async function getXVideoVariants(tabId, mediaKey = "", suppliedMaster = "") {
  const observed = getObservedVideoRequests(tabId, mediaKey);
  const candidates = [];
  const add = (url, sourceType, width, height, bandwidth = 0) => {
    if (!url || !width || !height || /\/aud\//i.test(url)) return;
    candidates.push({
      url,
      sourceType,
      width,
      height,
      bandwidth: Number(bandwidth) || 0,
      label: xVideoQualityLabel(width, height)
    });
  };

  for (const url of observed) {
    const size = xVideoDimensions(url);
    if (!size) continue;
    if (/\.m3u8(?:\?|$)/i.test(url)) add(url, "hls", size.width, size.height);
    else if (/\.mp4(?:\?|$)/i.test(url)) add(url, "mp4", size.width, size.height);
  }

  const masters = [suppliedMaster, ...observed]
    .filter((url) => /\.m3u8(?:\?|$)/i.test(url || ""))
    .filter((url) => !/\/(?:avc1|mp4a)\//i.test(url));
  const master = masters.find((url) => /\/(?:pu\/)?pl\/[^/]+\.m3u8/i.test(new URL(url).pathname)) || masters[0];
  if (master) {
    try {
      const response = await fetchWithTimeout(master, { credentials: "omit" }, 10000);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const lines = (await response.text()).split(/\r?\n/).map((line) => line.trim());
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].startsWith("#EXT-X-STREAM-INF:")) continue;
        const attributes = parseHlsAttributes(lines[index]);
        const resolution = String(attributes.RESOLUTION || "").match(/(\d+)x(\d+)/i);
        const uri = lines.slice(index + 1).find((line) => line && !line.startsWith("#"));
        if (!resolution || !uri) continue;
        add(new URL(uri, master).href, "hls", Number(resolution[1]), Number(resolution[2]), attributes.BANDWIDTH);
      }
    } catch (_error) {
      // 已观察到的分流地址仍可作为降级结果。
    }
  }

  const unique = new Map();
  for (const item of candidates) {
    const key = `${item.width}x${item.height}`;
    const previous = unique.get(key);
    if (!previous || item.bandwidth > previous.bandwidth || (previous.sourceType === "hls" && item.sourceType === "mp4")) {
      unique.set(key, item);
    }
  }
  return Array.from(unique.values()).sort((a, b) =>
    (b.width * b.height) - (a.width * a.height) || b.bandwidth - a.bandwidth);
}

// ---------- 基础工具 ----------

class QueueCancelledError extends Error {
  constructor() {
    super("保存任务已取消。");
    this.name = "QueueCancelledError";
  }
}

function timeoutSignal(timeoutMs, extraSignal = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let signal = controller.signal;
  if (extraSignal && typeof AbortSignal.any === "function") {
    signal = AbortSignal.any([controller.signal, extraSignal]);
  }
  return { signal, cancel: () => clearTimeout(timer) };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000, extraSignal = null) {
  const { signal, cancel } = timeoutSignal(timeoutMs, extraSignal);
  try {
    return await fetch(url, { ...options, signal });
  } finally {
    cancel();
  }
}

// 采集面板用的媒体体积探测：内容脚本受 CORS 限制读不到响应头，统一放到后台做。
const mediaProbeCache = new Map();
const MEDIA_PROBE_CACHE_LIMIT = 800;

function rememberProbe(url, result) {
  mediaProbeCache.set(url, result);
  while (mediaProbeCache.size > MEDIA_PROBE_CACHE_LIMIT) {
    mediaProbeCache.delete(mediaProbeCache.keys().next().value);
  }
  return result;
}

async function probeMediaSize(url, referer = "") {
  if (mediaProbeCache.has(url)) return mediaProbeCache.get(url);
  if (!/^https?:\/\//i.test(url) || /\.(?:m3u8|mpd)(?:$|[?#])/i.test(url)) return rememberProbe(url, null);
  const baseOptions = { credentials: "omit", redirect: "follow" };
  if (referer) baseOptions.referrer = referer;
  try {
    const head = await fetchWithTimeout(url, { ...baseOptions, method: "HEAD" }, 6000);
    const headLength = Number(head.headers.get("content-length"));
    if (head.ok && Number.isFinite(headLength) && headLength > 0) {
      return rememberProbe(url, { bytes: headLength, type: head.headers.get("content-type") || "" });
    }
  } catch (_error) {
    // 部分 CDN 不接受 HEAD，继续走 Range 兜底。
  }
  try {
    const ranged = await fetchWithTimeout(url, {
      ...baseOptions,
      method: "GET",
      headers: { Range: "bytes=0-0" }
    }, 6000);
    let bytes = 0;
    if (ranged.status === 206) {
      const total = Number((ranged.headers.get("content-range") || "").split("/")[1]);
      if (Number.isFinite(total) && total > 0) bytes = total;
    } else if (ranged.ok) {
      const length = Number(ranged.headers.get("content-length"));
      if (Number.isFinite(length) && length > 0) bytes = length;
    }
    // 服务端忽略 Range 时会开始回传整个文件，这里立刻掐断，避免白下一遍。
    await ranged.body?.cancel().catch(() => {});
    if (bytes > 0) return rememberProbe(url, { bytes, type: ranged.headers.get("content-type") || "" });
  } catch (_error) {
    // 探测失败就当作未知大小，不影响采集本身。
  }
  return rememberProbe(url, null);
}

async function fetchBilibiliInfo(bvid, page = 1, quality = 127) {
  if (!/^BV[A-Za-z0-9]+$/.test(bvid || "")) throw new Error("Bilibili BV 号无效。");
  const commonOptions = {
    credentials: "include",
    referrer: `https://www.bilibili.com/video/${bvid}`
  };
  const viewResponse = await fetchWithTimeout(
    `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    commonOptions,
    12000
  );
  const viewResult = await viewResponse.json().catch(() => null);
  if (!viewResponse.ok || viewResult?.code !== 0) {
    throw new Error(viewResult?.message || `Bilibili 稿件接口返回 HTTP ${viewResponse.status}`);
  }
  const pages = Array.isArray(viewResult.data?.pages) ? viewResult.data.pages : [];
  const selectedPage = pages[Math.max(0, Number(page || 1) - 1)] || pages[0];
  if (!selectedPage?.cid) throw new Error("没有找到 Bilibili 视频分 P 信息。");
  const query = new URLSearchParams({
    bvid,
    cid: String(selectedPage.cid),
    qn: String(quality),
    fnval: "4048",
    fnver: "0",
    fourk: "1"
  });
  const playResponse = await fetchWithTimeout(
    `https://api.bilibili.com/x/player/playurl?${query}`,
    commonOptions,
    15000
  );
  const playResult = await playResponse.json().catch(() => null);
  if (!playResponse.ok || playResult?.code !== 0) {
    throw new Error(playResult?.message || `Bilibili 播放接口返回 HTTP ${playResponse.status}`);
  }
  return {
    view: viewResult.data,
    page: selectedPage,
    play: playResult.data
  };
}

function assertNotCancelled(job) {
  if (job?.cancelRequested) throw new QueueCancelledError();
}

let eagleServerCache = { baseUrl: null, at: 0, info: null };
let cachedEaglePort = settingValues().eaglePort;
settings.subscribe((next) => {
  if (next.eaglePort === cachedEaglePort) return;
  cachedEaglePort = next.eaglePort;
  eagleServerCache = { baseUrl: null, at: 0, info: null };
});

async function findEagleServer() {
  if (eagleServerCache.baseUrl && Date.now() - eagleServerCache.at < 60000) {
    return eagleServerCache.baseUrl;
  }
  for (const baseUrl of eagleBaseUrls()) {
    try {
      const response = await fetchWithTimeout(`${baseUrl}/api/application/info`, {}, 1800);
      if (response.ok) {
        const body = await response.json().catch(() => null);
        eagleServerCache = { baseUrl, at: Date.now(), info: body?.data || null };
        return baseUrl;
      }
    } catch (_error) {
      // 尝试下一个本机地址。
    }
  }
  eagleServerCache = { baseUrl: null, at: 0, info: null };
  throw new Error(`无法连接 Eagle。请先启动 Eagle，并确认本机 API 端口为 ${settingValues().eaglePort}。`);
}

async function openEagleItem(itemId) {
  const id = String(itemId || "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Eagle 素材 ID 无效。");

  const baseUrl = await findEagleServer();
  const infoResponse = await fetchWithTimeout(
    `${baseUrl}/api/item/info?id=${encodeURIComponent(id)}`,
    {},
    4000
  );
  const info = await infoResponse.json().catch(() => null);
  if (!infoResponse.ok || info?.status === "error" || !info?.data?.id) {
    throw new Error(info?.message || `Eagle 中找不到这项素材（HTTP ${infoResponse.status}）。`);
  }

  try {
    const response = await fetchWithTimeout("http://127.0.0.1:41596/api/tools/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool: "item_open",
        params: { id, window: true }
      })
    }, 4500);
    const result = await response.json().catch(() => null);
    if (response.ok && result?.success === true) {
      return { ok: true, method: "mcp", itemId: id };
    }
    throw new Error(result?.error || result?.message || `Eagle MCP 返回 HTTP ${response.status}`);
  } catch (error) {
    return {
      ok: false,
      itemId: id,
      protocolUrl: `eagle://item/${encodeURIComponent(id)}`,
      error: `Eagle MCP 未能定位素材：${error.message || String(error)}`
    };
  }
}

async function getEagleFolders() {
  const baseUrl = await findEagleServer();
  const response = await fetchWithTimeout(`${baseUrl}/api/folder/list`, {}, 5000);
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.status === "error") {
    throw new Error(result?.message || `无法读取 Eagle 文件夹（HTTP ${response.status}）。`);
  }
  return Array.isArray(result?.data) ? result.data : [];
}

function getImageDownloadCandidates(rawUrl) {
  const candidates = [rawUrl];
  try {
    const url = new URL(rawUrl);
    if (!/(^|\.)sinaimg\.cn$/i.test(url.hostname)) {
      return /(^|\.)rfx\.hpoi\.net$/i.test(url.hostname) ? [rawUrl, rawUrl] : candidates;
    }
    const sizes = ["large", "mw2000", "orj1080", "orj720", "orj360", "bmiddle"];
    const originalParts = url.pathname.split("/");
    const hostMatch = url.hostname.match(/^wx([1-4])\.sinaimg\.cn$/i);
    const hosts = hostMatch
      ? [Number(hostMatch[1]), 1, 2, 3, 4].filter((value, index, list) => list.indexOf(value) === index)
      : [null];
    for (const hostIndex of hosts) {
      for (const size of sizes) {
        const variant = new URL(url);
        if (hostIndex) variant.hostname = `wx${hostIndex}.sinaimg.cn`;
        const parts = [...originalParts];
        if (parts.length > 2) parts[1] = size;
        variant.pathname = parts.join("/");
        candidates.push(variant.href);
      }
    }
  } catch (_error) {
    // 保留原地址。
  }
  const unique = Array.from(new Set(candidates));
  if (unique.length > 1) unique.push(rawUrl);
  return unique;
}

async function fetchImageBlob(rawUrl, job) {
  const candidates = getImageDownloadCandidates(rawUrl);
  let lastStatus = 0;
  let lastError = null;

  for (let index = 0; index < candidates.length; index += 1) {
    assertNotCancelled(job);
    const candidate = candidates[index];
    let includeCredentials = false;
    try {
      const candidateHost = new URL(candidate).hostname;
      const pageHost = job?.payload?.website ? new URL(job.payload.website).hostname : "";
      includeCredentials = candidateHost === pageHost
        || /(?:^|\.)(?:sinaimg\.cn|rfx\.hpoi\.net|xhscdn\.com)$/i.test(candidateHost);
    } catch (_error) {
      // 交给 fetch 返回更清晰的地址错误。
    }
    const requestOptions = {
      credentials: includeCredentials ? "include" : "omit",
      cache: index === 0 ? "default" : "force-cache"
    };
    try {
      const response = await fetchWithTimeout(candidate, requestOptions, 30000, job?.controller?.signal || null);
      lastStatus = response.status;
      if (response.ok) {
        const blob = await response.blob();
        if (!blob.type.startsWith("image/")) throw new Error("服务器没有返回图片文件。");
        return blob;
      }
      if (![403, 429].includes(response.status) && response.status < 500) break;
    } catch (error) {
      assertNotCancelled(job);
      lastError = error;
    }
    await sleep(Math.min(250 + index * 120, 900));
  }

  const suffix = lastStatus ? `HTTP ${lastStatus}` : lastError?.message || "网络错误";
  throw new Error(`图片下载失败（${suffix}，已尝试备用地址）`);
}

function normalizedStitchOptions(job) {
  const current = settingValues();
  const source = job?.payload?.stitchOptions || {};
  const number = (value, min, max, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(Math.max(min, Math.min(max, parsed))) : fallback;
  };
  const option = (value, choices, fallback) => choices.includes(value) ? value : fallback;
  return {
    preset: option(source.preset, ["compact", "card", "dark", "custom"], current.stitchPreset),
    width: option(source.width, ["auto", "1080", "1440", "2160", "custom"], current.stitchWidth),
    customWidth: number(source.customWidth, 480, 4096, current.stitchCustomWidth),
    gap: number(source.gap, 0, 64, current.stitchGap),
    padding: number(source.padding, 0, 96, current.stitchPadding),
    background: typeof source.background === "string" ? source.background : current.stitchBackground,
    radius: number(source.radius, 0, 48, current.stitchRadius),
    format: option(source.format, ["auto", "jpeg", "png"], current.stitchFormat),
    overflow: option(source.overflow, ["scale", "split", "error"], current.stitchOverflow),
    splitHeight: number(source.splitHeight, 5000, 30000, current.stitchSplitHeight)
  };
}

function computeStitchParts(sizes, options) {
  const current = settingValues();
  const maxWidth = current.maxCanvasWidth;
  const maxHeight = current.maxCanvasHeight;
  const maxPixels = current.maxCanvasMegapixels * 1_000_000;
  const requestedWidth = options.width === "auto"
    ? Math.max(...sizes.map((size) => size.width))
    : Number(options.width === "custom" ? options.customWidth : options.width);
  let padding = options.padding;
  let gap = options.gap;
  let radius = options.radius;
  let contentWidth = Math.max(1, Math.min(requestedWidth, maxWidth - padding * 2));
  let items = sizes.map((size, index) => ({
    index,
    width: contentWidth,
    height: Math.max(1, Math.round(size.height * contentWidth / size.width))
  }));
  let canvasWidth = Math.max(1, Math.round(contentWidth + padding * 2));
  let totalHeight = padding * 2 + items.reduce((sum, item) => sum + item.height, 0) + gap * (items.length - 1);
  let safeHeight = Math.max(1, Math.floor(Math.min(maxHeight, maxPixels / canvasWidth)));

  if (totalHeight > safeHeight && options.overflow === "error") {
    throw new Error(`长图预计高度 ${Math.round(totalHeight)}px，超过安全上限 ${safeHeight}px。请改用整体缩小或自动分段。`);
  }

  if (totalHeight > safeHeight && options.overflow === "scale") {
    const scale = safeHeight / totalHeight;
    contentWidth = Math.max(1, Math.floor(contentWidth * scale));
    padding = Math.max(0, Math.floor(padding * scale));
    gap = Math.max(0, Math.floor(gap * scale));
    radius = Math.max(0, Math.floor(radius * scale));
    items = sizes.map((size, index) => ({
      index,
      width: contentWidth,
      height: Math.max(1, Math.round(size.height * contentWidth / size.width))
    }));
    canvasWidth = Math.max(1, contentWidth + padding * 2);
    safeHeight = Math.max(1, Math.floor(Math.min(maxHeight, maxPixels / canvasWidth)));
    totalHeight = padding * 2 + items.reduce((sum, item) => sum + item.height, 0) + gap * (items.length - 1);
  }

  if (options.overflow !== "split" || totalHeight <= safeHeight) {
    return {
      canvasWidth,
      padding,
      gap,
      radius,
      parts: [{ items, height: Math.min(safeHeight, Math.max(1, totalHeight)) }]
    };
  }

  const partLimit = Math.max(1, Math.min(options.splitHeight, safeHeight));
  const parts = [];
  let currentItems = [];
  let usedHeight = padding * 2;
  for (const originalItem of items) {
    let item = { ...originalItem };
    const maximumItemHeight = Math.max(1, partLimit - padding * 2);
    if (item.height > maximumItemHeight) {
      const scale = maximumItemHeight / item.height;
      item = {
        ...item,
        width: Math.max(1, Math.floor(item.width * scale)),
        height: maximumItemHeight
      };
    }
    const addition = item.height + (currentItems.length ? gap : 0);
    if (currentItems.length && usedHeight + addition > partLimit) {
      parts.push({ items: currentItems, height: usedHeight });
      currentItems = [];
      usedHeight = padding * 2;
    }
    usedHeight += item.height + (currentItems.length ? gap : 0);
    currentItems.push(item);
  }
  if (currentItems.length) parts.push({ items: currentItems, height: usedHeight });
  return { canvasWidth, padding, gap, radius, parts };
}

function roundedRectPath(context, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

function canvasBackground(value) {
  if (!value || value === "transparent") return "transparent";
  const context = new OffscreenCanvas(1, 1).getContext("2d");
  if (!context) return "#ffffff";
  context.fillStyle = "#010203";
  context.fillStyle = value;
  const first = context.fillStyle;
  context.fillStyle = "#040506";
  context.fillStyle = value;
  return context.fillStyle === first ? value : "#ffffff";
}

// 两段式拼接：先取压缩数据和尺寸，绘制阶段每次只解码一张，
// 峰值内存从"全部位图"降到"一张位图 + 各图压缩数据"。
async function stitchImages(imageUrls, job, onProgress) {
  const blobs = [];
  for (let index = 0; index < imageUrls.length; index += 1) {
    assertNotCancelled(job);
    blobs.push(await fetchImageBlob(imageUrls[index], job));
    onProgress((index + 1) / imageUrls.length);
  }
  return stitchBlobs(blobs, job);
}

// 取图与拼接分开：分享图长图（018）已经拿着 blob，不需要再走一次 fetch。
// 拆分时函数体原样迁出，图片长图那条路径的行为一字未改。
async function stitchBlobs(blobs, job) {
  const sizes = [];
  for (const blob of blobs) {
    assertNotCancelled(job);
    const bitmap = await createImageBitmap(blob);
    sizes.push({ width: bitmap.width, height: bitmap.height });
    bitmap.close();
  }

  const options = normalizedStitchOptions(job);
  const layout = computeStitchParts(sizes, options);
  const allPng = blobs.every((blob) => blob.type === "image/png");
  const format = options.format === "auto" ? (allPng ? "png" : "jpeg") : options.format;
  const background = canvasBackground(options.background);
  const outputs = [];
  for (let partIndex = 0; partIndex < layout.parts.length; partIndex += 1) {
    const part = layout.parts[partIndex];
    const canvas = new OffscreenCanvas(layout.canvasWidth, part.height);
    const context = canvas.getContext("2d", { alpha: format === "png" });
    if (!context) throw new Error("浏览器无法创建图片画布。");
    if (background !== "transparent" || format === "jpeg") {
      context.fillStyle = background === "transparent" ? "#ffffff" : background;
      context.fillRect(0, 0, layout.canvasWidth, part.height);
    }
    let y = layout.padding;
    for (let index = 0; index < part.items.length; index += 1) {
      assertNotCancelled(job);
      const item = part.items[index];
      const bitmap = await createImageBitmap(blobs[item.index]);
      const x = Math.round((layout.canvasWidth - item.width) / 2);
      if (layout.radius > 0) {
        context.save();
        roundedRectPath(context, x, y, item.width, item.height, layout.radius);
        context.clip();
      }
      context.drawImage(bitmap, x, y, item.width, item.height);
      if (layout.radius > 0) context.restore();
      bitmap.close();
      y += item.height + (index < part.items.length - 1 ? layout.gap : 0);
    }
    assertNotCancelled(job);
    const blob = await canvas.convertToBlob(format === "png" ? { type: "image/png" } : {
      type: "image/jpeg",
      quality: settingValues().jpegQuality / 100
    });
    outputs.push({ blob, width: layout.canvasWidth, height: part.height });
  }
  return { parts: outputs, width: layout.canvasWidth, height: outputs.reduce((sum, part) => sum + part.height, 0) };
}

// 正文字号取用户设置的固定值，不随正文长度浮动。
// 曾按「视觉长度」反向缩放，但那条曲线的第一档覆盖面太宽：1 个字和 30 个字拿同样的
// 50px，而一条十来个字、下面跟着大图和引用卡的推文，正文根本不是主角却抢走最大字号。
// 字号大小是主观判断，交给设置项比让算法猜更可靠。
// 行高固定为字号的 1.44 倍——这是 34/49 的原始比例，换字号时观感不跳。
export function shareBodyType(fontSize) {
  const number = Number(fontSize);
  const size = Number.isFinite(number)
    ? Math.round(Math.max(28, Math.min(52, number)))
    : 36;
  return { size, lineHeight: Math.round(size * 1.44) };
}

// 正文的硬上限。X Premium 的长推文能到上万字，96 行 × 49px 会渲染出一张几千像素
// 高、没人会看完的废图。长图那边有 stitchOverflow 三选一，分享卡这边此前什么都没有。
export const SHARE_BODY_MAX_HEIGHT = 1500;
// 引用卡是次级信息，按主正文的一半封顶。
export const QUOTED_BODY_MAX_HEIGHT = Math.round(SHARE_BODY_MAX_HEIGHT / 2);

// 把正文切成 [{ code: false, text }, { code: true, text }] 的段序列。
// 只识别 ``` 围栏；缩进式代码块在推文里几乎不出现，且与引用排版容易混淆。
// 围栏数量为奇数（只开不闭）时，最后一段仍按代码处理——用户的意图很明确，
// 按正文画反而会把缩进吃掉。
// 代码段的排版常量。字号比正文小、行高更紧——等宽字本来就更宽，
// 与正文同号会让一行装不下几个 token。
const CODE_FONT_SIZE = 26;
const CODE_LINE_HEIGHT = 38;
const CODE_PAD_X = 16;
const CODE_PAD_Y = 16;
// 代码块与前后段落之间的间距。比 gapBlock(32) 小：代码块自带内边距和底色，
// 两边再各留 32 会把它推得离上下文太远，读起来不像同一段话里的东西。
const CODE_BLOCK_GAP = 20;

export function splitCodeBlocks(value) {
  const raw = String(value || "").replace(/\r\n?/g, "\n");
  if (!raw.includes("```")) return [{ code: false, text: raw }];
  const parts = [];
  raw.split("```").forEach((segment, index) => {
    const code = index % 2 === 1;
    // 开栏那行的语言标注（```js）不是内容，去掉。
    const text = code ? segment.replace(/^[^\n]*\n/, "") : segment;
    // 围栏前后天然会切出空串，跳过；但代码段内部的空行要留着。
    if (!text || (!code && !text.trim())) return;
    parts.push({ code, text: code ? text.replace(/\n+$/, "") : text });
  });
  return parts.length ? parts : [{ code: false, text: raw }];
}

// 代码行**不折行**：超宽按 maxWidth 硬截断加省略号。折行会把缩进与括号
// 对齐关系全打乱，比截断更难读。前导空格必须原样保留。
function shareCardCodeLines(context, value, maxWidth, maxLines = 96) {
  const output = [];
  for (const raw of String(value || "").split("\n")) {
    if (output.length >= maxLines) break;
    // 只去尾部空白，**不动行首**——缩进就是代码的结构。
    const line = raw.replace(/\s+$/g, "");
    if (context.measureText(line).width <= maxWidth) {
      output.push(line);
      continue;
    }
    let fragment = "";
    for (const character of Array.from(line)) {
      if (context.measureText(`${fragment}${character}…`).width > maxWidth) break;
      fragment += character;
    }
    output.push(`${fragment}…`);
  }
  return output;
}

function shareCardTextLines(context, value, maxWidth, maxLines = 96) {
  const output = [];
  const paragraphs = String(value || "").replace(/\r\n?/g, "\n").split("\n");
  const segmenter = typeof Intl?.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

  const pushLine = (line) => {
    if (output.length >= maxLines) return false;
    output.push(line.replace(/\s+$/g, ""));
    return true;
  };

  for (const paragraph of paragraphs) {
    if (output.length >= maxLines) break;
    if (!paragraph) {
      pushLine("");
      continue;
    }
    const units = segmenter
      ? Array.from(segmenter.segment(paragraph), (entry) => entry.segment)
      : Array.from(paragraph);
    let line = "";
    for (const unit of units) {
      if (output.length >= maxLines) break;
      const candidate = `${line}${unit}`;
      if (!line || context.measureText(candidate).width <= maxWidth) {
        line = candidate;
        continue;
      }
      if (!pushLine(line)) break;
      line = unit.replace(/^\s+/g, "");
      if (context.measureText(line).width <= maxWidth) continue;
      let fragment = "";
      for (const character of Array.from(line)) {
        const next = `${fragment}${character}`;
        if (fragment && context.measureText(next).width > maxWidth) {
          if (!pushLine(fragment)) break;
          fragment = character;
        } else {
          fragment = next;
        }
      }
      line = fragment;
    }
    if (line && output.length < maxLines) pushLine(line);
  }
  if (output.length >= maxLines) {
    const last = output.length - 1;
    output[last] = `${output[last].replace(/[.…]+$/g, "")}…`;
  }
  return output.length ? output : ["（推文无文字内容）"];
}

async function loadShareCardBitmap(url, job) {
  if (!/^https?:\/\//i.test(String(url || ""))) return null;
  try {
    const blob = await fetchImageBlob(url, job);
    return await createImageBitmap(blob);
  } catch (_error) {
    return null;
  }
}

async function loadExtensionBitmap(path) {
  try {
    const response = await fetch(chrome.runtime.getURL(path));
    if (!response.ok) return null;
    return await createImageBitmap(await response.blob());
  } catch (_error) {
    return null;
  }
}

// fill 是槽内露出部分的底色，一律由调用方传 theme.surfaceSubtle。
// 1.38.0 之前这里写死一个浅灰值，深色卡片下每张图周围都会出现一圈浅灰边。
function drawImageContain(context, bitmap, x, y, width, height, radius, fill) {
  if (!bitmap) return;
  const scale = Math.min(width / bitmap.width, height / bitmap.height);
  const drawWidth = bitmap.width * scale;
  const drawHeight = bitmap.height * scale;
  const drawX = x + (width - drawWidth) / 2;
  const drawY = y + (height - drawHeight) / 2;
  context.save();
  roundedRectPath(context, x, y, width, height, radius);
  context.clip();
  context.fillStyle = fill;
  context.fillRect(x, y, width, height);
  context.drawImage(bitmap, drawX, drawY, drawWidth, drawHeight);
  context.restore();
}

// 视频 / GIF 的封面帧和普通图片长得一模一样，分享出去别人看不出那是段视频。
// 角标画在槽内，颜色走 theme.mediaBadge*（两套主题同值，见 SHARE_THEMES 的注释）。
function drawShareMediaBadge(context, kind, x, y, width, height, theme, fontFamily) {
  if (kind === "video") {
    const diameter = Math.max(44, Math.min(88, Math.min(width, height) * 0.22));
    const centerX = x + width / 2;
    const centerY = y + height / 2;
    const radius = diameter / 2;
    context.save();
    context.fillStyle = theme.mediaBadgeSurface;
    context.beginPath();
    context.arc(centerX, centerY, radius, 0, Math.PI * 2);
    context.fill();
    // 三角形按外接圆算，再整体右移一点：几何重心比视觉重心偏左，不补会显得贴着左边。
    const side = diameter * 0.42;
    const offsetX = side * 0.12;
    context.fillStyle = theme.mediaBadgeOn;
    context.beginPath();
    context.moveTo(centerX - side * 0.45 + offsetX, centerY - side * 0.62);
    context.lineTo(centerX + side * 0.72 + offsetX, centerY);
    context.lineTo(centerX - side * 0.45 + offsetX, centerY + side * 0.62);
    context.closePath();
    context.fill();
    context.restore();
    return;
  }
  if (kind !== "gif") return;
  // GIF 用左下角的小标签，不遮画面主体。
  const badgeHeight = Math.max(30, Math.min(46, height * 0.12));
  const fontSize = Math.round(badgeHeight * 0.55);
  const padding = Math.round(badgeHeight * 0.42);
  const inset = 14;
  context.save();
  context.font = `700 ${fontSize}px ${fontFamily}`;
  context.textAlign = "left";
  context.textBaseline = "middle";
  const badgeWidth = context.measureText("GIF").width + padding * 2;
  const badgeX = x + inset;
  const badgeY = y + height - inset - badgeHeight;
  context.fillStyle = theme.mediaBadgeSurface;
  roundedRectPath(context, badgeX, badgeY, badgeWidth, badgeHeight, badgeHeight / 2);
  context.fill();
  context.fillStyle = theme.mediaBadgeOn;
  context.fillText("GIF", badgeX + padding, badgeY + badgeHeight / 2 + 1);
  context.restore();
}

// card.mediaUrls 与 card.mediaKinds 同序同长（content.js 保证）。这里做去重与
// 截断，两个数组必须一起走，分开处理会错位。
// **mediaKinds 缺省时一律按 image 处理，不猜测**——猜错会给普通图片盖上播放键。
function shareCardMediaSources(urls, kinds) {
  const urlList = Array.isArray(urls) ? urls : [];
  const kindList = Array.isArray(kinds) ? kinds : [];
  const seen = new Set();
  const output = [];
  urlList.forEach((value, index) => {
    const url = String(value || "");
    if (!url || seen.has(url) || output.length >= 4) return;
    seen.add(url);
    const kind = kindList[index] === "video" || kindList[index] === "gif" ? kindList[index] : "image";
    output.push({ url, kind });
  });
  return output;
}

// items 是 { bitmap, kind } 的数组，slots 原样带上 kind 供角标使用。
// 2/3/4 图的槽高按该组素材的平均比例算，再夹进区间：
// 一组 9:16 的竖图不夹会把卡片拉到两千多像素高，一组 21:9 的横图不夹会压成一条缝。
function shareMediaLayout(items, x, y, width) {
  const gap = 12;
  const ratioOf = (item) => item.bitmap.height / Math.max(1, item.bitmap.width);
  const averageRatio = (list) => list.reduce((sum, item) => sum + ratioOf(item), 0) / Math.max(1, list.length);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, Math.round(value)));
  if (items.length === 1) {
    // 单图槽高本来就是按素材比例算的，contain 不产生留白，行为保持不变。
    const height = clamp(width * ratioOf(items[0]), 260, 1600);
    return { height, slots: [{ ...items[0], x, y, width, height }] };
  }
  if (items.length === 2) {
    const itemWidth = (width - gap) / 2;
    const height = clamp(itemWidth * averageRatio(items), 320, 720);
    return {
      height,
      slots: items.map((item, index) => ({
        ...item,
        x: x + index * (itemWidth + gap),
        y,
        width: itemWidth,
        height
      }))
    };
  }
  if (items.length === 3) {
    const leftWidth = Math.round(width * 0.6);
    const rightWidth = width - leftWidth - gap;
    // 左侧大图占满整块高度，用它的宽度推比例最贴近观感。
    const height = clamp(leftWidth * averageRatio(items), 420, 820);
    const half = (height - gap) / 2;
    return {
      height,
      slots: [
        { ...items[0], x, y, width: leftWidth, height },
        { ...items[1], x: x + leftWidth + gap, y, width: rightWidth, height: half },
        { ...items[2], x: x + leftWidth + gap, y: y + half + gap, width: rightWidth, height: half }
      ]
    };
  }
  const visible = items.slice(0, 4);
  const itemWidth = (width - gap) / 2;
  // 2×2：夹的是整块高度，单元格高度再由它反推。
  const height = clamp(itemWidth * averageRatio(visible) * 2 + gap, 420, 820);
  const itemHeight = (height - gap) / 2;
  return {
    height,
    slots: visible.map((item, index) => ({
      ...item,
      x: x + (index % 2) * (itemWidth + gap),
      y: y + Math.floor(index / 2) * (itemHeight + gap),
      width: itemWidth,
      height: itemHeight
    }))
  };
}

// 引用卡的槽高保持固定值：它是次级信息，跟着素材比例伸缩会让整张卡片的
// 高度更难预测。这里只把 items 的 kind 透传出去供角标使用。
function shareQuotedMediaLayout(items, x, y, width) {
  const gap = 10;
  if (items.length === 1) {
    const first = items[0].bitmap;
    const ratio = first.height / Math.max(1, first.width);
    const height = Math.max(200, Math.min(900, Math.round(width * ratio)));
    return { height, slots: [{ ...items[0], x, y, width, height }] };
  }
  if (items.length === 2) {
    const itemWidth = (width - gap) / 2;
    const height = 300;
    return {
      height,
      slots: items.map((item, index) => ({
        ...item,
        x: x + index * (itemWidth + gap),
        y,
        width: itemWidth,
        height
      }))
    };
  }
  if (items.length === 3) {
    const leftWidth = Math.round(width * 0.58);
    const rightWidth = width - leftWidth - gap;
    const height = 360;
    const half = (height - gap) / 2;
    return {
      height,
      slots: [
        { ...items[0], x, y, width: leftWidth, height },
        { ...items[1], x: x + leftWidth + gap, y, width: rightWidth, height: half },
        { ...items[2], x: x + leftWidth + gap, y: y + half + gap, width: rightWidth, height: half }
      ]
    };
  }
  const itemWidth = (width - gap) / 2;
  const itemHeight = 230;
  return {
    height: itemHeight * 2 + gap,
    slots: items.slice(0, 4).map((item, index) => ({
      ...item,
      x: x + (index % 2) * (itemWidth + gap),
      y: y + Math.floor(index / 2) * (itemHeight + gap),
      width: itemWidth,
      height: itemHeight
    }))
  };
}

function shareCardDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

const SHARE_METRIC_FALLBACK_PATHS = {
  replies: "M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.129 0 4.49-3.64 8.129-8.129 8.129h-2.044l-4.928 3.56c-.795.574-1.906.006-1.906-.974v-2.886C3.13 16.4 1.751 14.046 1.751 11.38V10zm8.005-6.5A6.505 6.505 0 0 0 3.251 10v1.38a5.97 5.97 0 0 0 3.015 5.197l.478.273v3.01l4.85-3.502h2.528a6.629 6.629 0 1 0 0-13.258H9.756z",
  reposts: "M4.75 3.79a.75.75 0 0 1 1.06 0l2.96 2.96a.75.75 0 0 1-1.06 1.06L6 6.1v9.15A2.75 2.75 0 0 0 8.75 18h2.5a.75.75 0 0 1 0 1.5h-2.5a4.25 4.25 0 0 1-4.25-4.25V6.1L2.79 7.81a.75.75 0 1 1-1.06-1.06l3.02-2.96zm8 1.71h2.5a4.25 4.25 0 0 1 4.25 4.25v8.15l1.71-1.71a.75.75 0 1 1 1.06 1.06l-3.02 2.96a.75.75 0 0 1-1.06 0l-2.96-2.96a.75.75 0 1 1 1.06-1.06L18 17.9V9.75A2.75 2.75 0 0 0 15.25 7h-2.5a.75.75 0 0 1 0-1.5z",
  likes: "M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09A6 6 0 0 1 16.5 3C19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z",
  bookmarks: "M5.5 3.75A2.75 2.75 0 0 1 8.25 1h7.5a2.75 2.75 0 0 1 2.75 2.75v18.1a.75.75 0 0 1-1.15.635L12 18.91l-5.35 3.575A.75.75 0 0 1 5.5 21.85V3.75zM8.25 2.5A1.25 1.25 0 0 0 7 3.75v16.7l4.584-3.064a.75.75 0 0 1 .832 0L17 20.45V3.75a1.25 1.25 0 0 0-1.25-1.25h-7.5z",
  views: "M8.75 21H6.25V10h2.5v11zm4.5 0h-2.5V3h2.5v18zm4.5 0h-2.5v-7h2.5v7zm4.5 0h-2.5V7h2.5v14z"
};

// canvas 无法使用 CSS 变量，这里是与 plans/001 的 --eagle-* 平行的 JS 侧 token 表。
// 修改任一主题时，两个主题的同名键都要给出取值，不允许缺项。
// 配色基准以本表 light 为准，plans/001 执行时反向对齐，不得另立第三组色。
const SHARE_THEMES = Object.freeze({
  light: Object.freeze({
    surface: "#ffffff",         // 卡片底
    surfaceSubtle: "#f4f6f9",   // 引用卡与统计条（统一原 #f7f8fb / #f5f6f8）
    border: "#dfe3ea",          // 引用卡描边
    divider: "#e7e9ee",         // 页脚分隔线
    textPrimary: "#17191f",     // 作者名、正文、logo（统一原 #17191f / #15171a / #20232b）
    textSecondary: "#30343c",   // 引用正文、统计数值（统一原 #30343c / #343943）
    textMuted: "#69717d",       // handle、日期、翻译行、品牌名（统一原四个中灰）
    textLink: "#536071",        // 来源 URL
    accent: "#1d9bf0",          // 认证徽章兜底色
    onAccent: "#ffffff",        // 紫色渐变/品牌图标上的前景（首字母、箭头）
    avatarFrom: "#7a5cff",
    avatarTo: "#3da9ff",
    brandFrom: "#3f6df4",
    brandTo: "#7647eb",
    // 视频 / GIF 角标浮在照片上，不是浮在卡片底色上——两套主题**有意同值**。
    // 跟着主题翻成白底黑三角，在明亮照片上会直接消失。
    mediaBadgeSurface: "rgba(0, 0, 0, .55)",
    mediaBadgeOn: "#ffffff",
    shadow: "rgba(31, 35, 48, .14)",
    backdrop: Object.freeze(["#f0efff", "#f7f8fb", "#eaf6ff"]),
    solidBackdrop: "#f2f3f7"
  }),
  dark: Object.freeze({
    surface: "#16181c",
    surfaceSubtle: "#1e2127",
    border: "#2b2f37",
    divider: "#262a31",
    textPrimary: "#eef0f3",
    textSecondary: "#c3c8d0",
    textMuted: "#8b93a0",
    textLink: "#9aa6b8",
    accent: "#1d9bf0",
    onAccent: "#ffffff",
    avatarFrom: "#8b6cff",
    avatarTo: "#4fb0ff",
    brandFrom: "#5b81ff",
    brandTo: "#9268ff",
    mediaBadgeSurface: "rgba(0, 0, 0, .55)",
    mediaBadgeOn: "#ffffff",
    shadow: "rgba(0, 0, 0, .5)",
    backdrop: Object.freeze(["#14161b", "#101216", "#0f1419"]),
    solidBackdrop: "#0f1419"
  })
});

// 分享图弹窗的「编辑外观」允许按次覆盖这几个键。
// 走参数而不是"先写 storage 再渲染"，是为了避开 storage 变更广播与本次渲染
// 之间的竞态——否则点一下会渲染出上一版设置，看起来像慢半拍。
const SHARE_OVERRIDE_RULES = Object.freeze({
  shareTheme: ["light", "dark", "auto"],
  shareBackground: ["gradient", "solid", "transparent", "none"],
  shareAspect: ["auto", "1:1", "4:5"],
  shareFormat: ["png", "webp", "jpeg"],
  shareExportScale: [1, 2],
  shareBodyFontSize: "size",
  shareBackgroundColor: "color",
  showShareWatermark: "boolean",
  showShareMetrics: "boolean",
  showShareTranslationLabel: "boolean",
  showShareQrCode: "boolean"
});

// 非白名单键、越界值一律忽略——内容脚本传来的数据不能直接信。
function shareValues(overrides) {
  const values = settingValues();
  if (!overrides || typeof overrides !== "object") return values;
  const merged = { ...values };
  Object.entries(SHARE_OVERRIDE_RULES).forEach(([key, rule]) => {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) return;
    const raw = overrides[key];
    if (rule === "boolean") { merged[key] = Boolean(raw); return; }
    // 字号是连续量，没有可枚举的白名单，只能夹到合法区间。
    if (rule === "size") {
      const number = Number(raw);
      if (Number.isFinite(number)) merged[key] = Math.round(Math.max(28, Math.min(52, number)));
      return;
    }
    if (rule === "color") {
      if (/^#[0-9a-f]{6}$/i.test(String(raw))) merged[key] = String(raw);
      return;
    }
    if (rule.includes(raw)) merged[key] = raw;
    else if (rule.includes(Number(raw))) merged[key] = Number(raw);
  });
  return merged;
}

function shareTheme(values) {
  if (values.shareTheme === "dark") return SHARE_THEMES.dark;
  if (values.shareTheme === "light") return SHARE_THEMES.light;
  // auto：跟随扩展主题设置。themeMode = "auto" 时 service worker 无法读取
  // 系统偏好（无 matchMedia），保守回退到 light。
  return values.themeMode === "dark" ? SHARE_THEMES.dark : SHARE_THEMES.light;
}

function drawShareMetricIcon(context, item, centerX, centerY, size = 23, color = "#69717d") {
  const pathData = String(item.path || SHARE_METRIC_FALLBACK_PATHS[item.key] || "");
  if (!pathData || typeof Path2D !== "function") return;
  try {
    const path = new Path2D(pathData);
    context.save();
    context.translate(centerX - size / 2, centerY - size / 2);
    context.scale(size / 24, size / 24);
    context.fillStyle = color;
    context.fill(path);
    context.restore();
  } catch (_error) {
    // X 偶尔会替换图标路径；路径失效时保留数值，不影响分享图生成。
  }
}

// X 品牌 logo，24×24 viewBox。改用矢量路径而非 U+1D54F 字形：
// Segoe UI 不含该码位，靠系统回退，缺字形环境会渲染成豆腐块。
// 卡片右上角的来源标识。X 之外的站点也要能出分享图（微博是第一个），
// 所以从"硬编码一个 X logo"改成按 card.site 取。
// 微博用简化的「眼睛」轮廓：外环 + 瞳孔，evenodd 挖空。**这是示意性的来源标注，
// 不是官方标识的复刻**——真要对齐官方 logo 得拿到矢量原件。
// 站点文案。分享卡不再是"推文"专属，文件名与标签得跟着来源走。
export const SHARE_SITE_LABELS = Object.freeze({
  x: Object.freeze({ card: "推文分享图", group: "推文长图", fallbackName: "X" }),
  weibo: Object.freeze({ card: "微博分享图", group: "微博长图", fallbackName: "微博" }),
  reddit: Object.freeze({ card: "Reddit 分享图", group: "Reddit 长图", fallbackName: "Reddit" }),
  excerpt: Object.freeze({ card: "网页引用卡", group: "网页引用卡", fallbackName: "网页" })
});

function shareSiteLabels(card) {
  const source = card || {};
  if (source.kind === "excerpt") return SHARE_SITE_LABELS.excerpt;
  return SHARE_SITE_LABELS[String(source.site || "")] || SHARE_SITE_LABELS.x;
}

const SHARE_SITE_LOGOS = Object.freeze({
  reddit: Object.freeze({
    // 简化的 snoo 轮廓：圆脸 + 天线 + 两只挖空的眼睛。同样是**示意性的来源标注**，
    // 不是官方标识的复刻。天线（杆 + 球）是它最容易被认出来的特征，不能省。
    // 比例是出图调出来的：第一版脸小、眼睛只有 1.9 半径，缩到 38px 之后
    // 挖空糊成一团，看着就是个黑点。现在脸压扁撑满视图框，眼睛加大到 2.3
    // 并往两侧拉开，天线与脸之间留出空隙——小尺寸下这三处才是可辨识的关键。
    path: "M1.6 14.6a10.4 8.4 0 1 0 20.8 0a10.4 8.4 0 1 0-20.8 0Z"
      + "M6.1 13.9a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0Z"
      + "M13.3 13.9a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0Z"
      + "M11.2 4.4h1.6v3.4h-1.6Z"
      + "M9.7 2.9a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0Z",
    fillRule: "evenodd",
    size: 44
  }),
  weibo: Object.freeze({
    // 外椭圆撑满 24×24 视图框，否则同样的 size 下看着比 X logo 小一圈。
    path: "M1 12a11 9 0 1 0 22 0a11 9 0 1 0-22 0Z"
      + "M6.6 12a5.4 4.2 0 1 0 10.8 0a5.4 4.2 0 1 0-10.8 0Z"
      + "M9.1 12a2.9 2.9 0 1 0 5.8 0a2.9 2.9 0 1 0-5.8 0Z",
    fillRule: "evenodd",
    size: 40
  })
});

const SHARE_X_LOGO_PATH = "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z";

// X 认证徽章兜底路径（蓝标扇贝形状），页面能读到真实 path 时优先使用页面的。
const SHARE_VERIFIED_FALLBACK_PATH = "M22.25 12c0-1.43-.88-2.67-2.19-3.34.46-1.39.2-2.9-.81-3.91s-2.52-1.27-3.91-.81C14.67 2.63 13.43 1.75 12 1.75s-2.67.88-3.34 2.19c-1.39-.46-2.9-.2-3.91.81s-1.27 2.52-.81 3.91c-1.31.67-2.19 1.91-2.19 3.34s.88 2.67 2.19 3.34c-.46 1.39-.2 2.9.81 3.91s2.52 1.27 3.91.81c.67 1.31 1.91 2.19 3.34 2.19s2.67-.88 3.34-2.19c1.39.46 2.9.2 3.91-.81s1.27-2.52.81-3.91c1.31-.67 2.19-1.91 2.19-3.34zm-11.71 4.2L6.8 12.46l1.41-1.42 2.26 2.26 4.8-5.23 1.47 1.36-6.2 6.77z";

function drawSharePath(context, pathData, x, y, size, fillStyle, fillRule = "nonzero") {
  if (!pathData || typeof Path2D !== "function") return false;
  try {
    const path = new Path2D(pathData);
    context.save();
    context.translate(x, y);
    context.scale(size / 24, size / 24);
    context.fillStyle = fillStyle;
    // evenodd 让同一条路径里的内圈挖空——微博那个「眼睛」标就是环+瞳孔两层。
    context.fill(path, fillRule);
    context.restore();
    return true;
  } catch (_error) {
    return false;
  }
}

function drawShareVerifiedBadge(context, badge, centerX, centerY, size, fallbackColor = SHARE_THEMES.light.accent) {
  const pathData = String(badge?.path || "") || SHARE_VERIFIED_FALLBACK_PATH;
  const color = /^(?:#|rgb)/i.test(String(badge?.color || "")) ? badge.color : fallbackColor;
  drawSharePath(context, pathData, centerX - size / 2, centerY - size / 2, size, color);
}

// Microsoft YaHei 是简体中文字体，用它渲染日文时共用汉字会呈现中文字形。
// 出现假名即判定为日文（汉字单独出现无法区分中日），韩文同理按谚文判定。
// 按当前 context.font 实测宽度截断并加省略号。
// 不用 fillText 的 maxWidth 参数——那是横向压扁而不是截断，长链接会挤成一团。
function ellipsize(context, text, maxWidth) {
  const value = String(text || "");
  if (!value || context.measureText(value).width <= maxWidth) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (context.measureText(value.slice(0, mid) + "\u2026").width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low) + "\u2026";
}

function tryEncodeQr(text) {
  try {
    return encodeQr(text);
  } catch (_error) {
    // 内容超出编码能力等情况：静默跳过二维码，不影响整张图生成。
    return null;
  }
}

function shareCjkFontStack(...texts) {
  const sample = texts.filter(Boolean).join(" ");
  if (/[぀-ヿ]/.test(sample)) return '"Yu Gothic UI", "Meiryo", "Microsoft YaHei"';
  if (/[가-힯]/.test(sample)) return '"Malgun Gothic", "Microsoft YaHei"';
  return '"Microsoft YaHei"';
}

// 外圈几何只由背景模式决定，与内容无关，所以能在测量之前算出来——
// 多卡长图的每张卡共享同一份，卡宽一致才拼得齐。
function shareCardGeometry(values) {
  const canvasWidth = 1080;
  // 「无背景」：卡片铺满整图——没有外圈留白、圆角与投影。
  // 与「透明」的区别是透明只去掉底色、仍留一圈 48px 的空白边和圆角投影；
  // 这里是真的边到边，适合再排版或贴进别的设计稿。
  const bareCard = values.shareBackground === "none";
  const outer = bareCard ? 0 : 48;
  return { canvasWidth, bareCard, outer, cardWidth: canvasWidth - outer * 2 };
}

// 测量一张卡片：算出所有排版尺寸并把要用的位图取回来，但**一笔都不画**。
// 与绘制分开是 018 的地基——多卡长图必须先测完全部卡片才知道总高，
// 而总高决定 renderScale；先画后测就只能靠缩放已画好的位图，白掉一层精度。
//
// role: "only"（单卡）/ "head" / "middle" / "tail"。
// 只有 only 与 tail 带页脚元信息（分隔线、日期、链接、水印、二维码）；
// 互动数据是内容，每张都有。
async function measureShareCard(card, values, geometry, role = "only") {
  const { canvasWidth, cardWidth } = geometry;
  const cardPadding = 60;
  // 卡内坐标一律从 (0, 0) 起算，贴到画布哪个位置由 paintShareCard 的 translate 决定。
  const contentX = cardPadding;
  const contentWidth = cardWidth - cardPadding * 2;
  const isTail = role === "only" || role === "tail";
  // 019：网页划词引用卡。头部换成「页面标题 + 站点名」两行，不画头像与认证徽章，
  // 也不画 X logo——它跟 X 没关系。其余（正文、媒体、页脚出处、水印、二维码）全部复用。
  // **推文路径不带 kind，缺省即推文**，不要让缺省落到这个分支。
  const isExcerpt = card.kind === "excerpt";
  const quotedTweet = card.quotedTweet && typeof card.quotedTweet === "object"
    ? card.quotedTweet
    : null;
  const metrics = card.metrics && typeof card.metrics === "object" ? card.metrics : {};
  const metricIcons = metrics.icons && typeof metrics.icons === "object" ? metrics.icons : {};
  const showMetrics = values.showShareMetrics !== false;
  const metricItems = [
    ["replies", metrics.replies, metricIcons.replies],
    ["reposts", metrics.reposts, metricIcons.reposts],
    ["likes", metrics.likes, metricIcons.likes],
    ["bookmarks", metrics.bookmarks, metricIcons.bookmarks],
    ["views", metrics.views, metricIcons.views]
  ]
    .map(([key, value, path]) => ({
      key,
      value: String(value || "").slice(0, 18),
      path: String(path || "").slice(0, 4000)
    }))
    .filter((item) => item.value);
  // 隐藏只作用于视觉：card.metrics 保持完整，Eagle 注释仍写入全部数据。
  const visibleMetrics = showMetrics ? metricItems : [];
  const translationLabel = values.showShareTranslationLabel === false
    ? ""
    : String(card.translationLabel || "").replace(/\s+/g, " ").trim().slice(0, 80);
  // 长图里水印重复 N 遍是灾难，只留最后一张。
  const showWatermark = values.showShareWatermark !== false && isTail;
  const website = String(card.website || "https://x.com/");
  const job = {
    cancelRequested: false,
    controller: new AbortController(),
    payload: { website, site: "x" }
  };
  const avatarPromise = loadShareCardBitmap(card.avatarUrl, job);
  const brandIconPromise = showWatermark ? loadExtensionBitmap("icons/icon-128.png") : Promise.resolve(null);
  const mediaSources = shareCardMediaSources(card.mediaUrls, card.mediaKinds);
  const mediaPromises = mediaSources.map((item) => loadShareCardBitmap(item.url, job));
  const quotedAvatarPromise = quotedTweet
    ? loadShareCardBitmap(quotedTweet.avatarUrl, job)
    : Promise.resolve(null);
  const quotedMediaSources = shareCardMediaSources(quotedTweet?.mediaUrls, quotedTweet?.mediaKinds);
  const quotedMediaPromises = quotedMediaSources.map((item) => loadShareCardBitmap(item.url, job));
  const [avatar, mediaResults, brandIcon, quotedAvatar, quotedMediaResults] = await Promise.all([
    avatarPromise,
    Promise.all(mediaPromises),
    brandIconPromise,
    quotedAvatarPromise,
    Promise.all(quotedMediaPromises)
  ]);
  // 取图会失败（403、超时），失败的那条要连着它的 kind 一起丢掉，
  // 否则后面的角标会画到错位的槽上。
  const pairKinds = (bitmaps, sources) => bitmaps
    .map((bitmap, index) => (bitmap ? { bitmap, kind: sources[index]?.kind || "image" } : null))
    .filter(Boolean);
  const media = pairKinds(mediaResults, mediaSources);
  const quotedMedia = pairKinds(quotedMediaResults, quotedMediaSources);

  // 正文与作者名**分开选字体栈**。合在一起取样时，一个日文作者名（片假名）就能把
  // 整张卡拽成日文字体优先——而正文若是中文译文，日文字体里没有的简体字
  // （释 / 说 / 们 / 战 / 斗）会逐字落回中文字体，一句话里两套字形。
  // canvas 没有 CSS 的 unicode-range，字体栈只能整段生效，**只能按段落分**。
  const cjkBody = shareCjkFontStack(card.text, quotedTweet?.text);
  const cjkName = shareCjkFontStack(card.authorName, quotedTweet?.authorName);
  const withStack = (stack) => (size, weight = "") =>
    `${weight}${weight ? " " : ""}${size}px "Segoe UI", ${stack}, "Segoe UI Emoji", sans-serif`;
  const fontBody = withStack(cjkBody);
  // 作者名、handle 与头像首字母走这一个。日文名仍用日文字形，不受正文语言影响。
  const fontName = withStack(cjkName);

  const theme = shareTheme(values);
  const measureCanvas = new OffscreenCanvas(1, 1);
  const measure = measureCanvas.getContext("2d");
  if (!measure) throw new Error("浏览器无法创建分享图文字画布。");
  const bodyType = shareBodyType(values.shareBodyFontSize);
  measure.font = fontBody(bodyType.size);
  const maxBodyLines = Math.max(6, Math.floor(SHARE_BODY_MAX_HEIGHT / bodyType.lineHeight));
  // 019：正文按 ``` 围栏切成文本段与代码段。**没有围栏时 bodyBlocks 恒为单个文本块，
  // 下面每一处算式都退化成改造前的原式**——这是单卡零回归的前提，改动时不要打破。
  const codeFont = (size) => `${size}px "Cascadia Mono", Consolas, "Courier New", monospace`;
  const rawParts = splitCodeBlocks(card.text);
  // 行预算统一按主正文的行数算。代码行更矮（38 < 52），按主正文的行数发预算
  // 只会更保守，不会让代码块把卡片顶破 SHARE_BODY_MAX_HEIGHT。
  let lineBudget = maxBodyLines + 1;
  const bodyBlocks = [];
  for (const part of rawParts) {
    if (lineBudget <= 0) break;
    const isCode = part.code;
    measure.font = isCode ? codeFont(CODE_FONT_SIZE) : fontBody(bodyType.size);
    const partLines = isCode
      ? shareCardCodeLines(measure, part.text, contentWidth - CODE_PAD_X * 2, lineBudget)
      : shareCardTextLines(measure, part.text, contentWidth, lineBudget);
    if (partLines.length) bodyBlocks.push({ code: isCode, lines: partLines });
    lineBudget -= partLines.length;
  }
  if (!bodyBlocks.length) bodyBlocks.push({ code: false, lines: [""] });
  if (rawParts.length > 1) {
    // 围栏前后的换行是 Markdown 的**语法要求**，不是作者想要的空行。不去掉的话，
    // 代码块上下会各空出一整行行高（52px）再加块间距，看起来像整段掉了下去。
    // 段落**内部**的空行仍然保留。只在真的有围栏时做，无围栏路径一行不动。
    for (const block of bodyBlocks) {
      if (block.code) continue;
      while (block.lines.length && block.lines[0] === "") block.lines.shift();
      while (block.lines.length && block.lines[block.lines.length - 1] === "") block.lines.pop();
    }
    // 去空后整块没内容的（围栏紧贴开头或结尾）要丢掉，否则白留一个块间距。
    const kept = bodyBlocks.filter((block) => block.lines.length);
    bodyBlocks.length = 0;
    bodyBlocks.push(...(kept.length ? kept : [{ code: false, lines: [""] }]));
  }
  // 正文以换行结尾时会多出一个空行，白占一整行行高。段落之间的空行要保留，
  // 只掐掉末尾的。代码块内部的空行一律保留——那是代码本身的结构。
  const lastRawBlock = bodyBlocks[bodyBlocks.length - 1];
  if (!lastRawBlock.code) {
    while (lastRawBlock.lines.length > 1
      && lastRawBlock.lines[lastRawBlock.lines.length - 1] === "") lastRawBlock.lines.pop();
  }
  const totalBodyLines = bodyBlocks.reduce((sum, block) => sum + block.lines.length, 0);
  const bodyTruncated = totalBodyLines > maxBodyLines;
  if (bodyTruncated) {
    // 把总行数裁到预算内：整块超出的直接丢掉，跨在边界上的那块截断。
    let remain = maxBodyLines;
    for (let index = 0; index < bodyBlocks.length; index += 1) {
      if (remain <= 0) { bodyBlocks.length = index; break; }
      const block = bodyBlocks[index];
      if (block.lines.length > remain) block.lines.length = remain;
      remain -= block.lines.length;
    }
    // 不做底部渐隐：渐隐要按背景色画一块遮罩，而「透明」「无」两种背景下没有可依据
    // 的底色，深色主题还要换一套。显式的省略号 + 一行提示更清楚，也测得出来。
    const tailBlock = bodyBlocks[bodyBlocks.length - 1];
    const tailWidth = tailBlock.code ? contentWidth - CODE_PAD_X * 2 : contentWidth;
    measure.font = tailBlock.code ? codeFont(CODE_FONT_SIZE) : fontBody(bodyType.size);
    const ellipsisWidth = measure.measureText("\u2026").width;
    let tail = tailBlock.lines[tailBlock.lines.length - 1];
    while (tail && measure.measureText(tail).width + ellipsisWidth > tailWidth) {
      tail = tail.slice(0, -1);
    }
    tailBlock.lines[tailBlock.lines.length - 1] = `${tail}\u2026`;
  }
  const hasCodeBlock = bodyBlocks.some((block) => block.code);
  const bodyHint = bodyTruncated
    ? (card.website ? "正文过长已截断，完整内容见下方链接" : "正文过长已截断")
    : "";
  const bodyHintHeight = bodyHint ? 46 : 0;
  const textLineHeight = bodyType.lineHeight;
  // 行盒底部到**字面**底部之间还空着一截。块间距若从行盒算起，正文下方就会比
  // 上方多出这一截，看起来是"上面挤、下面虚"。画完正文先把它退回去，
  // 后面所有间距都从字面底部起算。
  // 0.9 是**实测**出来的：textBaseline="top" 把 em 盒顶部对到 y，而 CJK 字面的
  // 墨迹底部落在 y + 0.9×字号 附近（上方留了一截 leading）。行高是 1.44 倍，
  // 所以每行下面空着约 0.55 个字号。
  // **不要凭直觉推这个系数**——先按 1.02 猜、又按 1.3 猜，量出来的间距分别是
  // 26px 和 55px（目标 40）。这类比例只能拿 tests/share-card-body.html 量。
  const bodyTrailingSlack = Math.max(0, Math.round(bodyType.lineHeight - bodyType.size * 0.9));
  // 卡片的纵向间距统一走 8 的倍数：块间 32、同组内 16、内容与页脚之间 40。
  // 改前是 28/18/34/36/22/42/20 一堆随手取的值，节奏还刚好是**反的**——
  // 头部到正文空 52px，而"翻译自 X 语"贴着正文只有 18px，头部像浮在上面。
  const gapTight = 16;
  const gapBlock = 32;
  // 头部块的高度就是头像高度：handle 基线在 avatarY+76、下沿约 +82，本来就在头像里。
  // 原来写 112，等于在头像下面白塞了 24px，再加 28 的块间距就成了 52。
  const headerHeight = 88;
  const translationHeight = translationLabel ? 30 : 0;
  const translationBottomGap = translationLabel ? gapTight : 0;
  // 末块是代码块时不退 slack：代码块自带上下内边距，再退一截会和后面的媒体贴上。
  const bodyTrailing = bodyBlocks[bodyBlocks.length - 1].code ? 0 : bodyTrailingSlack;
  const textHeight = bodyBlocks.reduce((sum, block, index) => sum
    + (index > 0 ? CODE_BLOCK_GAP : 0)
    + (block.code
      ? block.lines.length * CODE_LINE_HEIGHT + CODE_PAD_Y * 2
      : block.lines.length * textLineHeight), 0)
    - bodyTrailing + bodyHintHeight;
  const mediaTopGap = media.length ? gapBlock : 0;
  const layout = media.length ? shareMediaLayout(media, contentX, 0, contentWidth) : { height: 0, slots: [] };
  const quotedPadding = 28;
  const quotedContentWidth = contentWidth - quotedPadding * 2;
  measure.font = fontBody(27);
  const quotedLineHeight = 39;
  // 023 给主正文加了上限，引用卡漏了：48 行 × 39px = 1872px，引用一条 X Premium
  // 长推文照样能把卡片撑爆。引用是次级信息，给一半预算。
  // 截断由 shareCardTextLines 自己在末行补省略号；**不加"内容过长"提示行**，
  // 再挂一行灰字会喧宾夺主。
  const maxQuotedLines = Math.max(4, Math.floor(QUOTED_BODY_MAX_HEIGHT / quotedLineHeight));
  const quotedLines = quotedTweet
    ? shareCardTextLines(measure, quotedTweet.text, quotedContentWidth, maxQuotedLines)
    : [];
  const quotedHeaderHeight = 64;
  const quotedTextHeight = quotedLines.length * quotedLineHeight;
  const quotedMediaTopGap = quotedMedia.length ? 24 : 0;
  const quotedLayout = quotedMedia.length
    ? shareQuotedMediaLayout(quotedMedia, 0, 0, quotedContentWidth)
    : { height: 0, slots: [] };
  const quotedTopGap = quotedTweet ? gapBlock : 0;
  const quotedCardHeight = quotedTweet
    ? quotedPadding + quotedHeaderHeight + gapTight + quotedTextHeight
      + quotedMediaTopGap + quotedLayout.height + quotedPadding
    : 0;
  // 互动数据从「分隔线上方一条独立的 60px 带」搬进页脚左列。
  // 一次拿两个好处：省掉 30 + 60 = 90px；左列从两行涨到三行（60 → 100px），
  // 和右侧 96px 的二维码几乎齐平，二维码左下那块空白自然消失。
  // 长图的中间卡片没有日期/链接两行，左列只剩互动数据那一行。
  // 三行 100px 的几何是「链接贴底 5 + 日期上移 34 + 数据再上移 50」反推出来的；
  // 只剩一行时给 40，让 22px 的图标在带里垂直居中还留得下呼吸。
  const footerLeftHeight = isTail
    ? (visibleMetrics.length ? 100 : 60)
    : (visibleMetrics.length ? 40 : 0);
  // 二维码只在设置开启且**卡片自带**有效 http(s) 链接时占位（默认关闭）。
  // 注意判断 card.website 而非 website——后者带 "https://x.com/" 兜底，
  // 用它会给没有来源链接的卡片画一个指向首页的无用二维码。
  // 这里**先把矩阵编出来**再算高度：编码失败（内容超出容量）时不该白留一块空档。
  const qrMatrix = values.showShareQrCode === true
    && isTail
    && /^https?:\/\//i.test(String(card.website || ""))
    ? tryEncodeQr(String(card.website))
    : null;
  // 96px：v4（真实 X 推文链接）时每模块 2.34px，ZXing 在 1× 与 2× 导出下都能解
  // （见 tests/qr-in-card-decode.mjs，实测到 80px 仍可解，但那已没有相机余量）。
  //
  // 尺寸走过 112 → 128 → 112 → 96。**页脚的空档感直接由二维码高度决定**：
  // 左边只有两行文字（视觉高约 60px），二维码比它高多少，左下就空出多少。
  // 128px 时页脚 226px，1.31.0 的 112px 仍有 194px，用户两次反馈"底部有空行"。
  // 96px + 12 留白让页脚回到 162px，只比无二维码时高 46px。
  // 想要更大的实际扫描尺寸应该**调导出倍率到 2×**，那是真的放大；在版面里加码
  // 只是挤占正文并把左下空出来。
  const qrSize = qrMatrix ? 96 : 0;
  // 页脚 = 分隔线上方留白 42 + 分隔线下方 20 + 左右两列里较高的那一列。
  // **底部不再留 20**：卡片本身已经有 60px 的 cardPadding，再叠一层就是 80px，
  // 用户看到的就是"页脚下面还有一条空行"。上方那 20 是必要的（要和分隔线分开）。
  // ⚠️ 1.29.0 之前这里写死 184，比二维码实际占位还少 18px，二维码会越过页脚底边
  // 挤进卡片内边距——这是"加了二维码排版就乱"的一半原因。现在一律由常量算出来。
  // 40 与 24 分别是分隔线的上下留白。长图的中间卡片没有分隔线，这两段就失去了依据——
  // 照搬会让正文与互动数据之间空出 64px，卡片下半截整个发虚（出图才看得出来）。
  // 收成一个 gapBlock：互动数据紧跟正文，读作同一条推文的一部分。
  const footerTopGap = isTail ? 40 : gapBlock;
  const footerPad = isTail ? 24 : 0;
  const footerBandHeight = Math.max(footerLeftHeight, qrSize);
  const footerHeight = footerTopGap + footerPad + footerBandHeight;
  const cardHeight = cardPadding + headerHeight + gapBlock + translationHeight + translationBottomGap
    + textHeight + mediaTopGap + layout.height
    + quotedTopGap + quotedCardHeight + footerHeight + cardPadding;
  return {
    card, values, theme, role, isTail, isExcerpt, website,
    cardWidth, cardHeight, cardPadding, contentX, contentWidth,
    fontBody, fontName, cjkBody,
    avatar, media, brandIcon, quotedAvatar, quotedMedia,
    quotedTweet, quotedLines, quotedLineHeight, quotedPadding, quotedContentWidth,
    quotedHeaderHeight, quotedMediaTopGap, quotedCardHeight, quotedTopGap,
    bodyBlocks, hasCodeBlock, codeFont, bodyTrailing,
    bodyType, textLineHeight, bodyHint, bodyHintHeight,
    translationLabel, translationHeight, translationBottomGap,
    headerHeight, gapTight, gapBlock, mediaTopGap,
    visibleMetrics, showWatermark, qrMatrix, qrSize,
    footerTopGap, footerPad, footerBandHeight, footerLeftHeight
  };
}

// 把一张已测量好的卡片画到 context 的 (cardX, cardY) 处。
// 卡内所有坐标从 (0, 0) 起算，落位靠 translate——这样 018 拆分时
// 370 行绘制代码一行都不用改，也就不会在几十处坐标里漏改一个。
function paintShareCard(context, m, cardX, cardY) {
  const {
    card, values, theme, isTail, isExcerpt, website,
    cardWidth, cardHeight, cardPadding, contentX, contentWidth,
    fontBody, fontName, cjkBody,
    avatar, media, brandIcon, quotedAvatar, quotedMedia,
    quotedTweet, quotedLines, quotedLineHeight, quotedPadding, quotedContentWidth,
    quotedHeaderHeight, quotedMediaTopGap, quotedCardHeight, quotedTopGap,
    bodyBlocks, codeFont, bodyTrailing,
    bodyType, textLineHeight, bodyHint, bodyHintHeight,
    translationLabel, translationHeight, translationBottomGap,
    headerHeight, gapTight, gapBlock, mediaTopGap,
    visibleMetrics, showWatermark, qrMatrix, qrSize,
    footerTopGap, footerPad, footerBandHeight
  } = m;
  const bareCard = values.shareBackground === "none";

  context.save();
  if (!bareCard) {
    context.shadowColor = theme.shadow;
    context.shadowBlur = 40;
    context.shadowOffsetY = 16;
  }
  context.fillStyle = theme.surface;
  roundedRectPath(context, cardX, cardY, cardWidth, cardHeight, bareCard ? 0 : 34);
  context.fill();
  context.restore();

  context.save();
  context.translate(cardX, cardY);

  const avatarSize = 88;
  const avatarX = contentX;
  const avatarY = cardPadding;
  if (isExcerpt) {
    // 网页引用卡的头部：一条竖色条 + 页面标题 + 站点名。
    // 竖条替代头像的视觉锚点——没有它，两行文字浮在卡片左上角，
    // 与下方正文的左缘完全对齐，整个头部就消失在正文里了。
    const barWidth = 6;
    const barGradient = context.createLinearGradient(
      contentX, avatarY, contentX, avatarY + avatarSize
    );
    barGradient.addColorStop(0, theme.avatarFrom);
    barGradient.addColorStop(1, theme.avatarTo);
    context.fillStyle = barGradient;
    roundedRectPath(context, contentX, avatarY + 6, barWidth, avatarSize - 12, 3);
    context.fill();

    const headX = contentX + barWidth + 22;
    const headWidth = contentWidth - (barWidth + 22);
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = theme.textPrimary;
    context.font = fontName(32, 700);
    context.fillText(ellipsize(context, String(card.authorName || ""), headWidth), headX, avatarY + 37);
    context.fillStyle = theme.textMuted;
    context.font = fontName(25);
    context.fillText(ellipsize(context, String(card.handle || ""), headWidth), headX, avatarY + 76);
  } else {
  context.save();
  context.beginPath();
  context.arc(avatarX + avatarSize / 2, avatarY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
  context.clip();
  if (avatar) {
    const scale = Math.max(avatarSize / avatar.width, avatarSize / avatar.height);
    const sourceWidth = avatarSize / scale;
    const sourceHeight = avatarSize / scale;
    context.drawImage(
      avatar,
      (avatar.width - sourceWidth) / 2,
      (avatar.height - sourceHeight) / 2,
      sourceWidth,
      sourceHeight,
      avatarX,
      avatarY,
      avatarSize,
      avatarSize
    );
  } else {
    const fallback = context.createLinearGradient(avatarX, avatarY, avatarX + avatarSize, avatarY + avatarSize);
    fallback.addColorStop(0, theme.avatarFrom);
    fallback.addColorStop(1, theme.avatarTo);
    context.fillStyle = fallback;
    context.fillRect(avatarX, avatarY, avatarSize, avatarSize);
    context.fillStyle = theme.onAccent;
    context.font = fontName(38, 700);
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(Array.from(String(card.authorName || card.handle || "X"))[0] || "X", avatarX + 44, avatarY + 46);
  }
  context.restore();

  const authorX = avatarX + avatarSize + 28;
  const authorName = String(card.authorName || card.handle || "X 用户");
  context.fillStyle = theme.textPrimary;
  context.font = fontName(32, 700);
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  const clippedAuthor = authorName.length > 28 ? `${Array.from(authorName).slice(0, 27).join("")}…` : authorName;
  context.fillText(clippedAuthor, authorX, avatarY + 37);
  if (card.verified) {
    const badgeSize = 26;
    const badgeX = Math.min(contentX + contentWidth - 90, authorX + context.measureText(clippedAuthor).width + 20);
    drawShareVerifiedBadge(context, card.verifiedBadge, badgeX, avatarY + 27, badgeSize);
  }
  context.fillStyle = theme.textMuted;
  context.font = fontName(25);
  context.fillText(String(card.handle || ""), authorX, avatarY + 76);
  // drawSharePath 的 (x, y) 是 24×24 视图框的**左上角**，不是中心。
  // 原来传 avatarY + 38，图标中心落在 avatarY + 55，比头像中线（+44）低 11px，
  // 悬在名字和 handle 之间，跟左边任何东西都不对齐。
  // 站点标识：缺省是 X；card.site 命中 SHARE_SITE_LOGOS 就换那一个。
  const siteLogo = SHARE_SITE_LOGOS[String(card.site || "")] || null;
  const logoSize = siteLogo?.size || 34;
  drawSharePath(
    context,
    siteLogo?.path || SHARE_X_LOGO_PATH,
    contentX + contentWidth - logoSize,
    avatarY + avatarSize / 2 - logoSize / 2,
    logoSize,
    theme.textPrimary,
    siteLogo?.fillRule || "nonzero"
  );
  }

  let y = avatarY + headerHeight + gapBlock;
  context.textAlign = "left";
  if (translationLabel) {
    context.textBaseline = "middle";
    context.fillStyle = theme.textMuted;
    context.font = fontBody(23);
    context.fillText(translationLabel, contentX, y + translationHeight / 2);
    y += translationHeight + translationBottomGap;
  }
  context.textBaseline = "top";
  bodyBlocks.forEach((block, index) => {
    if (index > 0) y += CODE_BLOCK_GAP;
    if (!block.code) {
      context.fillStyle = theme.textPrimary;
      context.font = fontBody(bodyType.size);
      block.lines.forEach((line) => {
        context.fillText(line, contentX, y);
        y += textLineHeight;
      });
      return;
    }
    // 代码块：浅底 + 等宽字。**不做语法高亮**（PRD 明确的非目标），
    // 靠底色和字形把它与正文区分开就够了。
    const blockHeight = block.lines.length * CODE_LINE_HEIGHT + CODE_PAD_Y * 2;
    context.fillStyle = theme.surfaceSubtle;
    roundedRectPath(context, contentX, y, contentWidth, blockHeight, 10);
    context.fill();
    context.fillStyle = theme.textSecondary;
    context.font = codeFont(CODE_FONT_SIZE);
    let codeY = y + CODE_PAD_Y;
    block.lines.forEach((line) => {
      context.fillText(line, contentX + CODE_PAD_X, codeY);
      codeY += CODE_LINE_HEIGHT;
    });
    y += blockHeight;
  });
  y -= bodyTrailing;
  if (bodyHint) {
    context.fillStyle = theme.textMuted;
    context.font = fontBody(23);
    context.fillText(bodyHint, contentX, y + 12);
    y += bodyHintHeight;
  }

  if (media.length) {
    y += mediaTopGap;
    const positioned = shareMediaLayout(media, contentX, y, contentWidth);
    positioned.slots.forEach((slot) => {
      // 槽高按组计算且受上限约束，每张图仍须按自己的比例完整显示。
      drawImageContain(context, slot.bitmap, slot.x, slot.y, slot.width, slot.height, 22, theme.surfaceSubtle);
      drawShareMediaBadge(
        context,
        slot.kind,
        slot.x,
        slot.y,
        slot.width,
        slot.height,
        theme,
        `"Segoe UI", ${cjkBody}, sans-serif`
      );
    });
    y += positioned.height;
  }

  if (quotedTweet) {
    y += quotedTopGap;
    const quotedX = contentX;
    const quotedY = y;
    const quotedInnerX = quotedX + quotedPadding;
    const quotedInnerRight = quotedX + contentWidth - quotedPadding;
    context.fillStyle = theme.surfaceSubtle;
    context.strokeStyle = theme.border;
    context.lineWidth = 2;
    roundedRectPath(context, quotedX, quotedY, contentWidth, quotedCardHeight, 26);
    context.fill();
    context.stroke();

    const quotedAvatarSize = 54;
    const quotedAvatarX = quotedInnerX;
    const quotedAvatarY = quotedY + quotedPadding;
    context.save();
    context.beginPath();
    context.arc(
      quotedAvatarX + quotedAvatarSize / 2,
      quotedAvatarY + quotedAvatarSize / 2,
      quotedAvatarSize / 2,
      0,
      Math.PI * 2
    );
    context.clip();
    if (quotedAvatar) {
      const scale = Math.max(
        quotedAvatarSize / quotedAvatar.width,
        quotedAvatarSize / quotedAvatar.height
      );
      const sourceWidth = quotedAvatarSize / scale;
      const sourceHeight = quotedAvatarSize / scale;
      context.drawImage(
        quotedAvatar,
        (quotedAvatar.width - sourceWidth) / 2,
        (quotedAvatar.height - sourceHeight) / 2,
        sourceWidth,
        sourceHeight,
        quotedAvatarX,
        quotedAvatarY,
        quotedAvatarSize,
        quotedAvatarSize
      );
    } else {
      const fallback = context.createLinearGradient(
        quotedAvatarX,
        quotedAvatarY,
        quotedAvatarX + quotedAvatarSize,
        quotedAvatarY + quotedAvatarSize
      );
      fallback.addColorStop(0, theme.avatarFrom);
      fallback.addColorStop(1, theme.avatarTo);
      context.fillStyle = fallback;
      context.fillRect(quotedAvatarX, quotedAvatarY, quotedAvatarSize, quotedAvatarSize);
      context.fillStyle = theme.onAccent;
      context.font = fontName(25, 700);
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(
        Array.from(String(quotedTweet.authorName || quotedTweet.handle || "X"))[0] || "X",
        quotedAvatarX + quotedAvatarSize / 2,
        quotedAvatarY + quotedAvatarSize / 2 + 1
      );
    }
    context.restore();

    const quotedAuthorX = quotedAvatarX + quotedAvatarSize + 16;
    const quotedAuthor = String(quotedTweet.authorName || quotedTweet.handle || "X 用户");
    const clippedQuotedAuthor = quotedAuthor.length > 24
      ? `${Array.from(quotedAuthor).slice(0, 23).join("")}…`
      : quotedAuthor;
    const quotedAuthorMaxWidth = Math.max(180, quotedInnerRight - quotedAuthorX - 300);
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = theme.textPrimary;
    context.font = fontName(24, 700);
    context.fillText(clippedQuotedAuthor, quotedAuthorX, quotedAvatarY + 24, quotedAuthorMaxWidth);
    if (quotedTweet.verified) {
      const badgeSize = 20;
      const badgeX = Math.min(
        quotedInnerRight - 270,
        quotedAuthorX + Math.min(
          context.measureText(clippedQuotedAuthor).width,
          quotedAuthorMaxWidth
        ) + 13
      );
      drawShareVerifiedBadge(context, quotedTweet.verifiedBadge, badgeX, quotedAvatarY + 17, badgeSize);
    }
    context.fillStyle = theme.textMuted;
    context.font = fontName(19);
    context.fillText(String(quotedTweet.handle || ""), quotedAuthorX, quotedAvatarY + 50, 300);
    const quotedDate = shareCardDate(quotedTweet.datetime);
    if (quotedDate) {
      context.textAlign = "right";
      context.fillStyle = theme.textMuted;
      context.font = fontBody(19);
      context.fillText(quotedDate, quotedInnerRight, quotedAvatarY + 50, 270);
    }

    let quotedYCursor = quotedY + quotedPadding + quotedHeaderHeight + gapTight;
    context.textAlign = "left";
    context.textBaseline = "top";
    context.fillStyle = theme.textSecondary;
    context.font = fontBody(27);
    quotedLines.forEach((line) => {
      context.fillText(line, quotedInnerX, quotedYCursor);
      quotedYCursor += quotedLineHeight;
    });
    if (quotedMedia.length) {
      quotedYCursor += quotedMediaTopGap;
      const positioned = shareQuotedMediaLayout(
        quotedMedia,
        quotedInnerX,
        quotedYCursor,
        quotedContentWidth
      );
      positioned.slots.forEach((slot) => {
        drawImageContain(context, slot.bitmap, slot.x, slot.y, slot.width, slot.height, 18, theme.surfaceSubtle);
        drawShareMediaBadge(
          context,
          slot.kind,
          slot.x,
          slot.y,
          slot.width,
          slot.height,
          theme,
          `"Segoe UI", ${cjkBody}, sans-serif`
        );
      });
    }
    y = quotedY + quotedCardHeight;
  }

  y += footerTopGap;
  // 分隔线跟着页脚元信息走：长图的中间卡片下面只跟互动数据，画一条线反而
  // 把一张卡切成两半，读起来像每条推文都结束了一次。
  if (isTail) {
    context.strokeStyle = theme.divider;
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(contentX, y);
    context.lineTo(contentX + contentWidth, y);
    context.stroke();
  }

  // 页脚是一条横排：左列是互动数据 / 日期 / 来源链接，右侧是二维码，二维码左边是水印。
  // 1.29.0 之前二维码是按文字基线摆的（qrY = 文字基线 - 6），中心比水印低 30px，
  // 看上去就是"乱了"；此后改为整体对齐，1.33.2 起对齐方式是**底边**而不是中轴线。
  const footerDividerY = y;
  const footerBandTop = footerDividerY + footerPad;
  // 页脚两列**底边对齐**，不是各自居中：左列（互动数据/日期/链接）与右侧二维码
  // 共享同一条底线，高出来的那一列自然往上长。居中排会让两列的最后一行错开，
  // 眼睛找不到对齐关系。
  const footerBandBottom = footerBandTop + footerBandHeight;
  const qrX = contentX + contentWidth - qrSize;
  if (qrMatrix) {
    const quiet = 4;
    const moduleSize = qrSize / (qrMatrix.size + quiet * 2);
    const qrY = footerBandBottom - qrSize;
    // 二维码**不跟随深色主题反色**：扫描器对反色码支持参差不齐。
    // 始终浅底深模块，用圆角浅色底板与深色卡片区分。这是有意的例外。
    context.fillStyle = "#ffffff";
    roundedRectPath(context, qrX, qrY, qrSize, qrSize, 10);
    context.fill();
    context.fillStyle = "#15171a";
    for (let row = 0; row < qrMatrix.size; row += 1) {
      for (let col = 0; col < qrMatrix.size; col += 1) {
        if (!qrMatrix.modules[row * qrMatrix.size + col]) continue;
        // 向上取整让相邻模块重叠一像素——留缝会让扫描器误判。
        context.fillRect(
          qrX + (col + quiet) * moduleSize,
          qrY + (row + quiet) * moduleSize,
          Math.ceil(moduleSize),
          Math.ceil(moduleSize)
        );
      }
    }
  }

  // 左列自下而上排：链接贴着底线，再往上是日期，最上面是互动数据。
  // 三行的间距**不均匀**是有意的：互动数据是内容，日期与链接是同一组元信息。
  // 均匀排会读成三条并列的东西，所以数据与日期之间留 50，日期与链接之间只留 34，
  // 让下面两行抱成一块。
  // 反推出来的左列总高正好是 footerLeftHeight（三行 100px、两行 60px）。
  const urlBaselineY = footerBandBottom - 5;
  const dateBaselineY = urlBaselineY - (visibleMetrics.length ? 34 : 38);
  // 中间卡片没有下面两行可以反推，互动数据直接在自己那条 40px 的带里居中。
  const metricsCenterY = isTail ? dateBaselineY - 50 : footerBandTop + footerBandHeight / 2;

  // 水印几何要先算出来，文字才知道自己能占多宽——否则长链接会钻到水印底下。
  const brandLabel = "EagleDrop";
  const brandIconSize = 32;
  const brandGap = 12;
  const brandRight = qrMatrix ? qrX - 28 : contentX + contentWidth;
  context.font = '600 20px "Segoe UI", sans-serif';
  const brandBlockWidth = brandIconSize + brandGap + context.measureText(brandLabel).width;
  const brandIconX = brandRight - brandBlockWidth;
  const footerTextRight = showWatermark
    ? brandIconX - 24
    : (qrMatrix ? qrX - 24 : contentX + contentWidth);
  const footerTextWidth = Math.max(120, footerTextRight - contentX);

  // 互动数据：图标 + 数值成对横排，装不下就停——宁可少显示两项，
  // 也不要压到水印或二维码上。
  if (visibleMetrics.length) {
    const iconSize = 22;
    const iconGap = 8;
    const pairGap = 26;
    let metricX = contentX;
    context.textAlign = "left";
    context.textBaseline = "middle";
    for (const item of visibleMetrics) {
      context.font = fontBody(22, 700);
      const pairWidth = iconSize + iconGap + context.measureText(item.value).width;
      if (metricX + pairWidth > contentX + footerTextWidth) break;
      drawShareMetricIcon(context, item, metricX + iconSize / 2, metricsCenterY, iconSize, theme.textMuted);
      context.font = fontBody(22, 700);
      context.fillStyle = theme.textSecondary;
      context.fillText(item.value, metricX + iconSize + iconGap, metricsCenterY + 1);
      metricX += pairWidth + pairGap;
    }
  }

  // 日期与来源链接是整张长图的元信息，不是每条推文的内容——只画在最后一张。
  if (isTail) {
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = theme.textMuted;
    context.font = fontBody(23);
    const dateLabel = shareCardDate(card.datetime);
    if (dateLabel) context.fillText(ellipsize(context, dateLabel, footerTextWidth), contentX, dateBaselineY);
    const shortUrl = website.replace(/^https?:\/\/(?:www\.)?/i, "").replace(/[?#].*$/, "");
    context.fillStyle = theme.textLink;
    context.font = '21px "Segoe UI", sans-serif';
    context.fillText(ellipsize(context, shortUrl, footerTextWidth), contentX, urlBaselineY);
  }

  if (showWatermark) {
    // 水印同样贴底线，和二维码、链接排在同一条基线上。
    const brandIconY = footerBandBottom - brandIconSize;
    const brandCenterY = brandIconY + brandIconSize / 2;
    if (brandIcon) {
      context.drawImage(brandIcon, brandIconX, brandIconY, brandIconSize, brandIconSize);
    } else {
      const fallback = context.createLinearGradient(brandIconX, brandIconY, brandIconX + brandIconSize, brandIconY + brandIconSize);
      fallback.addColorStop(0, theme.brandFrom);
      fallback.addColorStop(1, theme.brandTo);
      context.fillStyle = fallback;
      roundedRectPath(context, brandIconX, brandIconY, brandIconSize, brandIconSize, 8);
      context.fill();
      context.strokeStyle = theme.onAccent;
      context.lineWidth = 2.6;
      context.beginPath();
      context.moveTo(brandIconX + 16, brandIconY + 6);
      context.lineTo(brandIconX + 16, brandIconY + 20);
      context.moveTo(brandIconX + 10.5, brandIconY + 14.5);
      context.lineTo(brandIconX + 16, brandIconY + 20);
      context.lineTo(brandIconX + 21.5, brandIconY + 14.5);
      context.stroke();
    }
    context.fillStyle = theme.textMuted;
    context.textAlign = "right";
    context.textBaseline = "middle";
    context.font = '600 20px "Segoe UI", sans-serif';
    context.fillText(brandLabel, brandRight, brandCenterY);
    context.textBaseline = "alphabetic";
  }

  context.restore();
}

// 释放一张卡片持有的位图。测量与绘制分开后，位图要活到画完才能关，
// 由 compose 统一收尾——在 paint 里关掉，多卡长图第二次用到就是空图。
function releaseShareCardBitmaps(m) {
  m.avatar?.close?.();
  m.media.forEach((item) => item.bitmap?.close?.());
  m.quotedAvatar?.close?.();
  m.quotedMedia.forEach((item) => item.bitmap?.close?.());
  m.brandIcon?.close?.();
}

// 超采样档位，从高到低试。2× 是中文正文清晰度的下限而不是优化项（plan 028）：
// 1080px 上 36px 的中文横笔落在半像素上，低于 2× 绘制就粗细不匀。
// 只有画布真的放不下才降档，且先试 1.75——1.5 是肉眼可见的一档。
const SHARE_RENDER_SCALES = Object.freeze([2, 1.75, 1.5, 1.25, 1]);
// Chromium 画布单边上限。用户设的「最大高度」更小时以用户的为准。
const BROWSER_CANVAS_MAX_SIDE = 32767;

// 按面积与单边上限选超采样倍率，与拼长图共用同一组 maxCanvas* 设置。
// 返回 0 表示连 1× 都放不下。曾经按「高度 > 4200 就降到 1.5」判断，
// 恰好让正文最长的单卡最糊，而真正会撑爆画布的多卡长图反倒没挡住。
export function pickShareRenderScale(width, height, values) {
  const maxPixels = (Number(values?.maxCanvasMegapixels) || 80) * 1_000_000;
  const maxSide = Math.min(BROWSER_CANVAS_MAX_SIDE, Number(values?.maxCanvasHeight) || 30000);
  return SHARE_RENDER_SCALES.find((scale) => {
    const w = Math.ceil(width * scale);
    const h = Math.ceil(height * scale);
    return w <= maxSide && h <= maxSide && w * h <= maxPixels;
  }) || 0;
}

// 把 N 张测量好的卡片摆进一张画布：外圈留白、一整块连续背景、依次贴卡、导出。
// N=1 就是原来的单卡行为；N>1 时背景是**一整块**而不是 N 段重复。
async function composeShareOutput(layouts, values, geometry, options = {}) {
  const { canvasWidth, bareCard, outer } = geometry;
  const gap = layouts.length > 1 ? (Number(options.gap) || 24) : 0;
  const theme = shareTheme(values);
  const stackHeight = layouts.reduce((sum, m) => sum + m.cardHeight, 0)
    + gap * Math.max(0, layouts.length - 1);
  const naturalHeight = Math.max(620, stackHeight + outer * 2);
  // 画幅预设在长图下自动失效：长图本来就是超高比例，套预设只会加一堆无意义留白。
  const aspect = layouts.length > 1 ? "auto" : values.shareAspect;
  const aspectRatio = aspect === "1:1" ? 1 : aspect === "4:5" ? 1.25 : 0;
  const targetHeight = aspectRatio ? Math.round(canvasWidth * aspectRatio) : 0;
  // 内容装得下就补留白并垂直居中；装不下则回退自然高度，绝不裁切正文。
  const aspectApplied = Boolean(targetHeight) && naturalHeight <= targetHeight;
  const canvasHeight = aspectApplied ? targetHeight : naturalHeight;
  const aspectFallback = Boolean(targetHeight) && !aspectApplied;
  const aspectIgnored = layouts.length > 1 && values.shareAspect !== "auto";
  const renderScale = pickShareRenderScale(canvasWidth, canvasHeight, values);
  if (!renderScale) {
    layouts.forEach(releaseShareCardBitmaps);
    throw new Error(`分享图预计 ${canvasWidth} × ${canvasHeight}px，超过画布上限。请少选几条再导出。`);
  }
  const canvas = new OffscreenCanvas(
    Math.ceil(canvasWidth * renderScale),
    Math.ceil(canvasHeight * renderScale)
  );
  // JPEG 无 alpha 通道：透明 + JPEG 会输出黑底，降级为不透明并改走纯色背景。
  const wantsAlpha = values.shareBackground === "transparent"
    && values.shareFormat !== "jpeg";
  const backdropMode = values.shareBackground === "transparent" && !wantsAlpha
    ? "solid"
    : values.shareBackground;
  const context = canvas.getContext("2d", { alpha: wantsAlpha });
  if (!context) throw new Error("浏览器无法创建推文分享图画布。");
  context.scale(renderScale, renderScale);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";

  if (bareCard) {
    // 画幅预设把画布撑高时，多出来的部分同样填卡片底色，才是真正的边到边。
    context.fillStyle = theme.surface;
    context.fillRect(0, 0, canvasWidth, canvasHeight);
  } else if (backdropMode !== "transparent") {
    if (backdropMode === "solid") {
      context.fillStyle = values.shareBackgroundColor || theme.solidBackdrop;
    } else {
      const background = context.createLinearGradient(0, 0, canvasWidth, canvasHeight);
      background.addColorStop(0, theme.backdrop[0]);
      background.addColorStop(0.48, theme.backdrop[1]);
      background.addColorStop(1, theme.backdrop[2]);
      context.fillStyle = background;
    }
    context.fillRect(0, 0, canvasWidth, canvasHeight);
  }

  let cardY = aspectApplied ? Math.round((canvasHeight - stackHeight) / 2) : outer;
  for (const m of layouts) {
    paintShareCard(context, m, outer, cardY);
    cardY += m.cardHeight + gap;
  }
  layouts.forEach(releaseShareCardBitmaps);

  const requestedScale = Math.max(1, Math.min(2, Number(values.shareExportScale) || 2));
  // 成品不比绘制尺寸大：画布降了档还硬放大到 2×，既没多出细节，
  // 又要再开一块正是刚才放不下的那么大的画布。
  const exportScale = Math.min(requestedScale, renderScale);
  const scaleLimited = exportScale < requestedScale;
  const outputWidth = scaleLimited ? canvas.width : Math.round(canvasWidth * exportScale);
  const outputHeight = scaleLimited ? canvas.height : Math.round(canvasHeight * exportScale);
  const format = values.shareFormat === "webp"
    ? "image/webp"
    : values.shareFormat === "jpeg" ? "image/jpeg" : "image/png";
  const encodeOptions = format === "image/png" ? { type: format } : { type: format, quality: 0.94 };

  let blob;
  if (outputWidth === canvas.width && outputHeight === canvas.height) {
    // 请求尺寸与绘制尺寸一致：直接编码，省一次重绘与一整块画布的内存。
    blob = await canvas.convertToBlob(encodeOptions);
  } else {
    const outputCanvas = new OffscreenCanvas(outputWidth, outputHeight);
    const outputContext = outputCanvas.getContext("2d", { alpha: wantsAlpha });
    if (!outputContext) throw new Error("浏览器无法输出推文分享图。");
    outputContext.imageSmoothingEnabled = true;
    outputContext.imageSmoothingQuality = "high";
    outputContext.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, outputWidth, outputHeight);
    blob = await outputCanvas.convertToBlob(encodeOptions);
  }

  const dataUrl = await blobToDataUrl(blob);
  const head = layouts[0]?.card || {};
  const labels = shareSiteLabels(head);
  const fileStem = options.fileStem
    || `${head.handle || head.authorName || labels.fallbackName} - ${labels.card} - ${head.statusId || Date.now()}`;
  return {
    dataUrl,
    width: outputWidth,
    height: outputHeight,
    aspectFallback,
    aspectIgnored,
    scaleLimited,
    mimeType: format,
    filename: `${safeDownloadBaseName(fileStem)}.${format.split("/")[1].replace("jpeg", "jpg")}`
  };
}

async function renderTweetShareCard(source, overrides) {
  const card = source && typeof source === "object" ? source : {};
  // 整趟渲染用同一份快照：中途有多个 await，settings 变了也不该画出半新半旧的图。
  const values = shareValues(overrides);
  const geometry = shareCardGeometry(values);
  const layout = await measureShareCard(card, values, geometry, "only");
  return composeShareOutput([layout], values, geometry);
}

// 长图：N 张卡竖着堆进一整块背景。线程与「挑几条回复」走同一条路，
// 差别只在调用方选出了哪些 statusId。
async function renderTweetGroupCard(sources, overrides) {
  const cards = (Array.isArray(sources) ? sources : [])
    .filter((item) => item && typeof item === "object")
    .slice(0, 25);
  if (!cards.length) throw new Error("没有可导出的推文。");
  // 只剩一条时退回单卡，否则会画出一张带 head/tail 但只有一张卡的怪图。
  if (cards.length === 1) return renderTweetShareCard(cards[0], overrides);
  const values = shareValues(overrides);
  const geometry = shareCardGeometry(values);
  const layouts = [];
  // 逐张串行：与 stitchBlobs「每次只解码一张位图」的既有决策一致。
  // 25 张卡各带几张大图，并发取图的内存峰值压不住。
  for (let index = 0; index < cards.length; index += 1) {
    const role = index === 0 ? "head" : index === cards.length - 1 ? "tail" : "middle";
    layouts.push(await measureShareCard(cards[index], values, geometry, role));
  }
  const head = cards[0];
  const labels = shareSiteLabels(head);
  const fileStem = `${head.handle || head.authorName || labels.fallbackName} - ${labels.group} ${cards.length} 条 - ${head.statusId || Date.now()}`;
  return composeShareOutput(layouts, values, geometry, { gap: 24, fileStem });
}

async function blobToDataUrl(blob) {
  const limit = maxImportBytes();
  if (blob.size > limit) {
    throw new Error(`文件过大（${Math.round(blob.size / 1024 / 1024)}MB），超过单文件处理上限 ${Math.round(limit / 1024 / 1024)}MB。`);
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

function safeDownloadBaseName(value) {
  const cleaned = String(value || "EagleDrop 媒体")
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[.\s]+$/g, "")
    .trim();
  return (cleaned || "EagleDrop 媒体").slice(0, 150);
}

function extensionForMedia(blobType = "", sourceUrl = "", fallback = "bin") {
  const mimeExtensions = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/avif": "avif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/wav": "wav",
    "audio/x-wav": "wav"
  };
  const normalizedType = String(blobType).split(";")[0].toLowerCase();
  if (mimeExtensions[normalizedType]) return mimeExtensions[normalizedType];
  try {
    const match = new URL(sourceUrl).pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match && /^(?:aac|avif|bmp|flac|gif|jpe?g|m4a|m4v|mov|mp3|mp4|oga|ogg|opus|png|tiff?|wav|webm|webp)$/i.test(match[1])) {
      return match[1].toLowerCase().replace("jpeg", "jpg");
    }
  } catch (_error) {
    // data URL 或无效地址使用业务侧提供的后缀。
  }
  return fallback;
}

function waitForBrowserDownload(downloadId, job, timeoutMs = 30 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      job?.controller?.signal?.removeEventListener("abort", onAbort);
      if (job?.activeDownloadId === downloadId) job.activeDownloadId = null;
    };
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(downloadId);
    };
    const onAbort = () => {
      chrome.downloads.cancel(downloadId).catch(() => {});
      finish(new QueueCancelledError());
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.error?.current) finish(new Error(`浏览器下载失败（${delta.error.current}）。`));
      else if (delta.state?.current === "complete") finish();
      else if (delta.state?.current === "interrupted") finish(new Error("浏览器下载被中断。"));
    };
    const timer = setTimeout(() => finish(new Error("等待浏览器下载完成超时。")), timeoutMs);
    chrome.downloads.onChanged.addListener(onChanged);
    job.activeDownloadId = downloadId;
    job?.controller?.signal?.addEventListener("abort", onAbort, { once: true });
    if (job?.controller?.signal?.aborted) {
      onAbort();
      return;
    }
    chrome.downloads.search({ id: downloadId }).then(([item]) => {
      if (item?.state === "complete") finish();
      else if (item?.state === "interrupted") finish(new Error(`浏览器下载失败（${item.error || "下载被中断"}）。`));
    }).catch(() => {});
  });
}

async function downloadUrlToBrowser(url, filename, job) {
  assertNotCancelled(job);
  const downloadId = await chrome.downloads.download({
    url,
    filename,
    conflictAction: "uniquify",
    saveAs: false
  });
  if (!Number.isInteger(downloadId)) throw new Error("浏览器没有创建下载任务。");
  await waitForBrowserDownload(downloadId, job);
  assertNotCancelled(job);
  return downloadId;
}

async function downloadBlobToBrowser(blob, name, job, sourceUrl = "", fallbackExtension = "bin") {
  const extension = extensionForMedia(blob.type, sourceUrl, fallbackExtension);
  const dataUrl = await blobToDataUrl(blob);
  return downloadUrlToBrowser(dataUrl, `${safeDownloadBaseName(name)}.${extension}`, job);
}

function directItemId(result) {
  return result?.data?.id || result?.id || result?.data?.item?.id || "";
}

async function findImportedItemId(baseUrl, item, modificationTime, extraSignal) {
  const chooseMatch = (items) => {
    if (!Array.isArray(items)) return "";
    const exact = items.find((candidate) => candidate?.name === item.name
      && Number(candidate.modificationTime) === modificationTime);
    if (exact?.id) return exact.id;
    const sameSource = items
      .filter((candidate) => candidate?.name === item.name
        && (!item.website || candidate.url === item.website))
      .sort((a, b) => Math.abs(Number(a.modificationTime) - modificationTime)
        - Math.abs(Number(b.modificationTime) - modificationTime));
    if (sameSource[0]?.id) return sameSource[0].id;
    const sameWebsite = item.website
      ? items
        .filter((candidate) => candidate?.url === item.website)
        .sort((a, b) => Math.abs(Number(a.modificationTime) - modificationTime)
          - Math.abs(Number(b.modificationTime) - modificationTime))
      : [];
    return sameWebsite[0]?.id || "";
  };

  if (item.website) {
    try {
      const query = new URLSearchParams({
        url: item.website,
        fields: "id,name,url,modificationTime",
        limit: "50"
      });
      const response = await fetchWithTimeout(
        `${baseUrl}/api/v2/item/get?${query}`,
        {},
        3500,
        extraSignal
      );
      const result = await response.json().catch(() => null);
      const id = chooseMatch(result?.data?.data);
      if (id) return id;
    } catch (_error) {
      // Eagle 旧版本没有 V2 查询时继续走 V1 列表兜底。
    }
  }

  for (const delay of [0, 180, 420, 800]) {
    if (delay) await sleep(delay);
    try {
      const query = new URLSearchParams({
        orderBy: "CREATEDATE",
        orderDirection: "DESC",
        limit: "80"
      });
      const response = await fetchWithTimeout(
        `${baseUrl}/api/item/list?${query}`,
        {},
        3500,
        extraSignal
      );
      const result = await response.json().catch(() => null);
      const id = chooseMatch(result?.data);
      if (id) return id;
    } catch (_error) {
      // Eagle 写入索引可能稍有延迟，继续短暂重试。
    }
  }
  return "";
}

async function addItemToEagle(baseUrl, item, timeoutMs = 300000, extraSignal = null) {
  const modificationTime = Date.now();
  const response = await fetchWithTimeout(`${baseUrl}/api/item/addFromURL`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...item, modificationTime })
  }, timeoutMs, extraSignal);
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.status === "error") {
    throw new Error(result?.message || `Eagle 导入失败（HTTP ${response.status}）。`);
  }
  const itemId = directItemId(result)
    || await findImportedItemId(baseUrl, item, modificationTime, extraSignal);
  return { ...(result || { status: "success" }), itemId };
}

function qualityScore(label, url) {
  const value = `${label} ${url}`.toLowerCase();
  const explicit = value.match(/(?:2160|1440|1080|720|480|360)p?/);
  if (explicit) return Number(explicit[0].replace(/p$/, ""));
  if (/4k|原画|超清/.test(value)) return 2160;
  if (/高清|hd/.test(value)) return 1080;
  return 1;
}

function collectVideoUrls(value, path = [], output = []) {
  if (typeof value === "string") {
    if (/^(?:https?:)?\/\//i.test(value) && /(?:\.mp4(?:\?|$)|weibocdn\.com)/i.test(value)) {
      output.push({ label: path.join(" "), url: value.startsWith("//") ? `https:${value}` : value });
    }
    return output;
  }
  if (!value || typeof value !== "object") return output;
  for (const [key, child] of Object.entries(value)) {
    collectVideoUrls(child, [...path, key], output);
  }
  return output;
}

async function resolveWeiboFromApi(media, job) {
  const fid = media.fid?.startsWith("1034:") ? media.fid : `1034:${media.fid}`;
  const page = `/tv/show/${fid}`;
  const body = new URLSearchParams({
    data: JSON.stringify({ Component_Play_Playinfo: { oid: fid } })
  });
  const response = await fetchWithTimeout(
    `https://weibo.com/tv/api/component?page=${encodeURIComponent(page)}`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      referrer: media.url || `https://weibo.com${page}`
    },
    15000,
    job?.controller?.signal || null
  );
  if (!response.ok) throw new Error(`微博视频接口返回 HTTP ${response.status}`);
  const data = await response.json();
  const candidates = collectVideoUrls(data)
    .sort((a, b) => qualityScore(b.label, b.url) - qualityScore(a.label, a.url));
  if (!candidates.length) throw new Error("微博视频接口没有返回可用地址。");
  return candidates[0].url;
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("微博视频页面加载超时。"));
    }, timeoutMs);
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }).catch(() => {});
  });
}

async function resolveWeiboViaTemporaryTab(media, job) {
  const tab = await chrome.tabs.create({ url: media.url, active: false });
  if (!tab.id) throw new Error("无法打开微博视频解析页。");
  job.helperTabId = tab.id;
  try {
    await waitForTabComplete(tab.id);
    assertNotCancelled(job);
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const videos = Array.from(document.querySelectorAll("video"));
          const urls = videos.map((video) => video.currentSrc || video.src)
            .filter((url) => /^https?:\/\//i.test(url || ""));
          if (urls.length) return urls[0];
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return null;
      }
    });
    const url = results?.[0]?.result;
    if (!url) throw new Error("微博播放器没有提供视频地址。");
    return url;
  } finally {
    job.helperTabId = null;
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function resolveWeiboVideo(media, job) {
  try {
    return await resolveWeiboFromApi(media, job);
  } catch (_apiError) {
    assertNotCancelled(job);
    return resolveWeiboViaTemporaryTab(media, job);
  }
}

async function convertHlsToMp4(url, job, onProgress) {
  const input = new Input({
    source: new UrlSource(url, {
      requestInit: { credentials: "omit" },
      maxCacheSize: 16 * 1024 * 1024,
      parallelism: 4
    }),
    formats: HLS_FORMATS
  });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const conversion = await Conversion.init({ input, output, tracks: "primary" });
  if (!conversion.isValid) throw new Error("这个视频流无法转换为 MP4。");
  job.activeConversion = conversion;
  conversion.onProgress = (progress) => {
    onProgress(progress);
    if (job.cancelRequested) conversion.cancel().catch(() => {});
  };
  try {
    await conversion.execute();
  } finally {
    job.activeConversion = null;
  }
  assertNotCancelled(job);
  if (!target.buffer?.byteLength) throw new Error("视频转换完成，但没有生成有效文件。");
  if (target.buffer.byteLength > maxImportBytes()) {
    throw new Error(`转换后的视频过大（${Math.round(target.buffer.byteLength / 1024 / 1024)}MB），超过单文件处理上限。`);
  }
  return target.buffer;
}

async function muxBilibiliDashToMp4(media, job, onProgress) {
  if (!media.videoUrl || !media.audioUrl) {
    throw new Error("Bilibili 高画质流缺少视频轨或音频轨。");
  }
  const sourceOptions = {
    requestInit: { credentials: "omit" },
    maxCacheSize: 24 * 1024 * 1024,
    parallelism: 4
  };
  const videoInput = new Input({
    source: new UrlSource(media.videoUrl, sourceOptions),
    formats: HLS_FORMATS
  });
  const audioInput = new Input({
    source: new UrlSource(media.audioUrl, sourceOptions),
    formats: HLS_FORMATS
  });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  let cancelled = false;
  job.activeConversion = {
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      videoInput.dispose();
      audioInput.dispose();
      await output.cancel().catch(() => {});
    }
  };

  try {
    const [videoTrack, audioTrack] = await Promise.all([
      videoInput.getPrimaryVideoTrack(),
      audioInput.getPrimaryAudioTrack()
    ]);
    if (!videoTrack || !audioTrack) throw new Error("无法读取 Bilibili DASH 音视频轨道。");

    const [videoCodec, audioCodec, decoderVideo, decoderAudio, actualWidth, actualHeight] = await Promise.all([
      videoTrack.getCodec(),
      audioTrack.getCodec(),
      videoTrack.getDecoderConfig(),
      audioTrack.getDecoderConfig(),
      videoTrack.getSquarePixelWidth(),
      videoTrack.getSquarePixelHeight()
    ]);
    if (!videoCodec || !audioCodec || !decoderVideo || !decoderAudio) {
      throw new Error("Bilibili DASH 轨道编码信息不完整，无法合并。");
    }

    const expectedWidth = Number(media.expectedWidth || 0);
    const expectedHeight = Number(media.expectedHeight || 0);
    const actualSides = [actualWidth, actualHeight].sort((a, b) => a - b);
    const expectedSides = [expectedWidth, expectedHeight].sort((a, b) => a - b);
    if (expectedWidth && expectedHeight
      && (Math.abs(actualSides[0] - expectedSides[0]) > 2
        || Math.abs(actualSides[1] - expectedSides[1]) > 2)) {
      throw new Error(`清晰度校验失败：请求 ${expectedWidth}×${expectedHeight}，实际流为 ${actualWidth}×${actualHeight}。`);
    }

    const videoSource = new EncodedVideoPacketSource(videoCodec);
    const audioSource = new EncodedAudioPacketSource(audioCodec);
    // 不指定 frameRate，完整保留 DASH 轨道原本的时间戳与帧间隔。
    output.addVideoTrack(videoSource);
    output.addAudioTrack(audioSource);
    await output.start();

    const [videoMetadataDuration, audioMetadataDuration] = await Promise.all([
      videoTrack.getDurationFromMetadata(),
      audioTrack.getDurationFromMetadata()
    ]);
    const [videoDuration, audioDuration] = await Promise.all([
      videoMetadataDuration ?? videoTrack.computeDuration(),
      audioMetadataDuration ?? audioTrack.computeDuration()
    ]);
    const duration = Math.max(videoDuration || 0, audioDuration || 0, 0.001);
    const videoIterator = new EncodedPacketSink(videoTrack).packets()[Symbol.asyncIterator]();
    const audioIterator = new EncodedPacketSink(audioTrack).packets()[Symbol.asyncIterator]();
    let [videoPacket, audioPacket] = await Promise.all([videoIterator.next(), audioIterator.next()]);
    if (videoPacket.done || audioPacket.done) throw new Error("Bilibili DASH 音视频轨道为空。");
    const firstTimestamp = Math.min(videoPacket.value.timestamp, audioPacket.value.timestamp);
    let latestTimestamp = 0;

    while (!videoPacket.done || !audioPacket.done) {
      assertNotCancelled(job);
      const useVideo = audioPacket.done
        || (!videoPacket.done && videoPacket.value.timestamp <= audioPacket.value.timestamp);
      const current = useVideo ? videoPacket.value : audioPacket.value;
      const normalized = current.clone({ timestamp: Math.max(0, current.timestamp - firstTimestamp) });
      if (useVideo) {
        await videoSource.add(normalized, { decoderConfig: decoderVideo });
        videoPacket = await videoIterator.next();
      } else {
        await audioSource.add(normalized, { decoderConfig: decoderAudio });
        audioPacket = await audioIterator.next();
      }
      latestTimestamp = Math.max(latestTimestamp, normalized.timestamp + normalized.duration);
      onProgress(Math.min(0.98, latestTimestamp / duration));
    }
    videoSource.close();
    audioSource.close();
    await output.finalize();
    onProgress(1);
  } finally {
    job.activeConversion = null;
    videoInput.dispose();
    audioInput.dispose();
  }

  assertNotCancelled(job);
  if (!target.buffer?.byteLength) throw new Error("Bilibili 高画质音视频合并后没有生成有效文件。");
  if (target.buffer.byteLength > maxImportBytes()) {
    throw new Error(`合并后的视频过大（${Math.round(target.buffer.byteLength / 1024 / 1024)}MB），超过单文件处理上限。`);
  }
  return target.buffer;
}

function describeResult(results, destination = "eagle") {
  const { imageCount, mediaCount, width } = results;
  const target = destination === "browser" ? "浏览器下载目录" : "Eagle";
  if (results.separateImages && imageCount) return `已分别保存 ${imageCount} 张图片到${target}`;
  if (results.stitchedParts > 1 && imageCount) return `已将 ${imageCount} 张图片分为 ${results.stitchedParts} 张长图保存到${target}`;
  const imageLabel = imageCount === 1 && !width ? "原图" : "图片长图";
  if (imageCount && mediaCount) return `已保存${imageLabel}和 ${mediaCount} 个媒体文件到${target}`;
  if (imageCount === 1 && !width) return `已保存 1 张原图到${target}`;
  if (imageCount) return `已将 ${imageCount} 张图片拼接保存到${target}`;
  return `已保存 ${mediaCount} 个媒体文件到${target}`;
}

function recordEagleResult(results, result) {
  results.eagleResults.push(result);
  if (result?.itemId && !results.eagleItemIds.includes(result.itemId)) {
    results.eagleItemIds.push(result.itemId);
  }
}

async function executeSaveJob(job) {
  const payload = job.payload;
  const destination = payload.destination === "browser" ? "browser" : "eagle";
  const savesToBrowser = destination === "browser";
  assertNotCancelled(job);
  updateJob(job, { stage: savesToBrowser ? "准备浏览器下载" : "连接 Eagle", progress: 3 });
  const baseUrl = savesToBrowser ? null : await findEagleServer();
  const imageUrls = Array.isArray(payload.imageUrls) ? payload.imageUrls : [];
  const mediaItems = Array.isArray(payload.media) ? payload.media : [];
  const results = { imageCount: 0, mediaCount: 0, eagleResults: [], eagleItemIds: [], downloadIds: [] };
  // 标签模板在执行时套用（而不是入队时）：「保存前确认」里改过的标签在 payload.tags 里，
  // 模板标签追加在后面；改了设置之后点「重试」也会用上新模板。
  const tags = resolveSaveTags(payload.tags, {
    site: payload.site,
    author: payloadAuthor(payload),
    website: payload.website
  });

  if (imageUrls.length > 1 && payload.imageMode === "separate") {
    results.separateImages = true;
    for (let index = 0; index < imageUrls.length; index += 1) {
      assertNotCancelled(job);
      updateJob(job, {
        stage: `保存单张图片 ${index + 1}/${imageUrls.length}`,
        progress: Math.round(8 + (index / imageUrls.length) * 44)
      });
      const blob = await fetchImageBlob(imageUrls[index], job);
      if (savesToBrowser) {
        const downloadId = await downloadBlobToBrowser(
          blob,
          `${payload.name} - 图片 ${index + 1}`,
          job,
          imageUrls[index],
          "jpg"
        );
        results.downloadIds.push(downloadId);
      } else {
        const dataUrl = await blobToDataUrl(blob);
        const result = await addItemToEagle(baseUrl, {
          url: dataUrl,
          name: `${payload.name} - 图片 ${index + 1}`,
          website: payload.website,
          tags,
          annotation: payload.annotation,
          folderId: payload.folderId || undefined
        }, 300000, job.controller?.signal || null);
        recordEagleResult(results, result);
      }
      results.imageCount += 1;
    }
  } else if (imageUrls.length === 1) {
    // 单张图片不重编码：原样导入，保留原始格式与画质。
    const directWebImage = payload.site === "web" && /^https?:/i.test(imageUrls[0]);
    updateJob(job, { stage: directWebImage ? "保存网页原图" : "下载图片 1/1", progress: 10 });
    if (directWebImage && savesToBrowser) {
      const extension = extensionForMedia("", imageUrls[0], "jpg");
      const downloadId = await downloadUrlToBrowser(
        imageUrls[0],
        `${safeDownloadBaseName(payload.name)}.${extension}`,
        job
      );
      results.downloadIds.push(downloadId);
    } else if (directWebImage) {
      const result = await addItemToEagle(baseUrl, {
        url: imageUrls[0],
        name: payload.name,
        website: payload.website,
        tags,
        annotation: payload.annotation,
        folderId: payload.folderId || undefined,
        headers: { referer: payload.website }
      }, 300000, job.controller?.signal || null);
      recordEagleResult(results, result);
    } else {
      const blob = await fetchImageBlob(imageUrls[0], job);
      assertNotCancelled(job);
      updateJob(job, { stage: savesToBrowser ? "保存到下载目录" : "导入图片到 Eagle", progress: 40 });
      if (savesToBrowser) {
        const downloadId = await downloadBlobToBrowser(blob, payload.name, job, imageUrls[0], "jpg");
        results.downloadIds.push(downloadId);
      } else {
        const dataUrl = await blobToDataUrl(blob);
        const result = await addItemToEagle(baseUrl, {
          url: dataUrl,
          name: payload.name,
          website: payload.website,
          tags,
          annotation: payload.annotation,
          folderId: payload.folderId || undefined
        }, 300000, job.controller?.signal || null);
        recordEagleResult(results, result);
      }
    }
    results.imageCount = 1;
  } else if (imageUrls.length) {
    updateJob(job, { stage: `下载图片 0/${imageUrls.length}`, progress: 6 });
    const stitched = await stitchImages(imageUrls, job, (progress) => {
      updateJob(job, {
        stage: `下载图片 ${Math.max(1, Math.ceil(progress * imageUrls.length))}/${imageUrls.length}`,
        progress: Math.round(6 + progress * 28)
      });
    });
    assertNotCancelled(job);
    updateJob(job, { stage: "拼接图片长图", progress: 38 });
    for (let index = 0; index < stitched.parts.length; index += 1) {
      const part = stitched.parts[index];
      updateJob(job, {
        stage: stitched.parts.length > 1
          ? `${savesToBrowser ? "下载" : "导入"}长图 ${index + 1}/${stitched.parts.length}`
          : savesToBrowser ? "保存到下载目录" : "导入图片到 Eagle",
        progress: Math.round(42 + ((index + 1) / stitched.parts.length) * 8)
      });
      const itemName = stitched.parts.length > 1 ? `${payload.name} - 长图 ${index + 1}` : payload.name;
      if (savesToBrowser) {
        const downloadId = await downloadBlobToBrowser(part.blob, itemName, job, "", "jpg");
        results.downloadIds.push(downloadId);
      } else {
        const dataUrl = await blobToDataUrl(part.blob);
        const result = await addItemToEagle(baseUrl, {
          url: dataUrl,
          name: itemName,
          website: payload.website,
          tags,
          annotation: payload.annotation,
          folderId: payload.folderId || undefined
        }, 300000, job.controller?.signal || null);
        recordEagleResult(results, result);
      }
    }
    results.imageCount = imageUrls.length;
    results.width = stitched.width;
    results.height = stitched.height;
    results.stitchedParts = stitched.parts.length;
  }

  for (let index = 0; index < mediaItems.length; index += 1) {
    assertNotCancelled(job);
    const original = mediaItems[index];
    const start = imageUrls.length ? 52 : 8;
    const span = (94 - start) / Math.max(1, mediaItems.length);
    const baseProgress = start + index * span;
    const kindLabel = original.kind === "gif"
      ? "GIF"
      : original.kind === "audio"
        ? "音频"
        : `视频${original.qualityLabel ? ` ${original.qualityLabel}` : ""}`;
    let media = { ...original };

    if (media.sourceType === "weibo-page") {
      updateJob(job, {
        stage: `解析微博${kindLabel} ${index + 1}/${mediaItems.length}`,
        progress: Math.round(baseProgress)
      });
      media.url = await resolveWeiboVideo(media, job);
      media.sourceType = "mp4";
      media.referer = original.url;
    }

    let importUrl = media.url;
    let convertedBlob = null;
    if (media.sourceType === "hls") {
      updateJob(job, { stage: `转换${kindLabel} ${index + 1}/${mediaItems.length}`, progress: Math.round(baseProgress) });
      const mp4 = await convertHlsToMp4(media.url, job, (progress) => {
        updateJob(job, {
          stage: `转换${kindLabel} ${index + 1}/${mediaItems.length}`,
          progress: Math.round(baseProgress + progress * span * 0.78)
        });
      });
      convertedBlob = new Blob([mp4], { type: "video/mp4" });
      if (!savesToBrowser) importUrl = await blobToDataUrl(convertedBlob);
    } else if (media.sourceType === "bilibili-dash") {
      updateJob(job, { stage: `合并${kindLabel}音视频`, progress: Math.round(baseProgress) });
      const mp4 = await muxBilibiliDashToMp4(media, job, (progress) => {
        updateJob(job, {
          stage: `合并${kindLabel}音视频`,
          progress: Math.round(baseProgress + progress * span * 0.78)
        });
      });
      convertedBlob = new Blob([mp4], { type: "video/mp4" });
      if (!savesToBrowser) importUrl = await blobToDataUrl(convertedBlob);
    }

    assertNotCancelled(job);
    updateJob(job, {
      stage: `${savesToBrowser ? "下载" : "导入"}${kindLabel} ${index + 1}/${mediaItems.length}`,
      progress: Math.round(baseProgress + span * 0.82)
    });
    const suffix = mediaItems.length > 1 ? ` ${index + 1}` : "";
    const itemName = `${payload.name} - ${kindLabel}${suffix}`;
    if (savesToBrowser) {
      const downloadId = convertedBlob
        ? await downloadBlobToBrowser(convertedBlob, itemName, job, "", "mp4")
        : await downloadUrlToBrowser(
          media.url,
          `${safeDownloadBaseName(itemName)}.${extensionForMedia("", media.url, original.kind === "gif" ? "gif" : original.kind === "audio" ? "mp3" : "mp4")}`,
          job
        );
      results.downloadIds.push(downloadId);
    } else {
      const result = await addItemToEagle(baseUrl, {
        url: importUrl,
        name: itemName,
        website: payload.website,
        tags: Array.from(new Set([...tags, kindLabel])),
        annotation: payload.annotation,
        folderId: payload.folderId || undefined,
        ...(["hls", "bilibili-dash"].includes(media.sourceType) ? {} : {
          headers: { referer: media.referer || (payload.site === "weibo" ? "https://weibo.com/" : "https://x.com/") }
        })
      }, 300000, job.controller?.signal || null);
      recordEagleResult(results, result);
    }
    results.mediaCount += 1;
  }

  assertNotCancelled(job);
  results.resultMessage = describeResult(results, destination);
  return results;
}

// ---------- 队列 ----------

function orderedJobs() {
  const active = jobs.filter((job) => job.state === "running");
  const queued = jobs.filter((job) => job.state === "queued");
  const history = jobs.filter((job) => !["running", "queued"].includes(job.state))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return [...active, ...queued, ...history];
}

function snapshotQueue() {
  const ordered = orderedJobs();
  const activeCount = ordered.some((job) => job.state === "running") ? 1 : 0;
  let queuedIndex = 0;
  return ordered.map((job) => {
    if (job.state === "queued") queuedIndex += 1;
    return {
      id: job.id,
      sourceKey: job.payload.sourceKey || "",
      site: job.payload.site || "",
      destination: job.payload.destination === "browser" ? "browser" : "eagle",
      name: job.payload.name || "媒体素材",
      thumbnail: job.payload.thumbnail
        || (Array.isArray(job.payload.imageUrls) && job.payload.imageUrls[0])
        || job.payload.media?.[0]?.poster
        || "",
      state: job.state,
      stage: job.stage,
      progress: job.progress,
      error: job.error || "",
      resultMessage: job.result?.resultMessage || "",
      eagleItemIds: job.result?.eagleItemIds || [],
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      // 等待自动重试的任务也是 queued，界面靠它区分「排队」与「几秒后重试」。
      retrying: Boolean(job.retryPending),
      position: job.state === "running" ? 1 : job.state === "queued" ? activeCount + queuedIndex : 0
    };
  });
}

async function broadcastQueue() {
  const queue = snapshotQueue();
  chrome.runtime.sendMessage({ type: "QUEUE_UPDATED", queue }).catch(() => {});
  try {
    const tabs = await chrome.tabs.query({ url: SUPPORTED_TAB_URLS });
    await Promise.all(tabs.map((tab) => tab.id
      ? chrome.tabs.sendMessage(tab.id, { type: "QUEUE_UPDATED", queue }).catch(() => {})
      : Promise.resolve()));
  } catch (_error) {
    // 没有可接收更新的页面时忽略。
  }
}

function scheduleBroadcast(immediate = false) {
  schedulePersistJobs();
  if (immediate) {
    if (notifyTimer) clearTimeout(notifyTimer);
    notifyTimer = null;
    broadcastQueue();
    return;
  }
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    broadcastQueue();
  }, 120);
}

function updateJob(job, patch, immediate = false) {
  Object.assign(job, patch, { updatedAt: Date.now() });
  scheduleBroadcast(immediate);
}

function createJob(payload, requestedId = null) {
  if (!payload || !Array.isArray(payload.imageUrls) || !Array.isArray(payload.media)) {
    throw new Error("保存任务缺少媒体数据。");
  }
  if (!payload.imageUrls.length && !payload.media.length) throw new Error("没有可保存的媒体。");
  const sourceKey = payload.sourceKey || "";
  if (sourceKey && jobs.some((job) => job.payload?.sourceKey === sourceKey
    && ["queued", "running"].includes(job.state))) {
    throw new Error("这条内容已经在保存队列中了。");
  }
  const id = requestedId || crypto.randomUUID();
  if (jobs.some((job) => job.id === id)) throw new Error("保存任务编号重复。");
  const now = Date.now();
  const job = {
    id,
    payload,
    state: "queued",
    stage: "等待处理",
    progress: 0,
    createdAt: now,
    updatedAt: now,
    cancelRequested: false,
    controller: new AbortController(),
    activeConversion: null,
    activeDownloadId: null,
    helperTabId: null,
    result: null,
    error: ""
  };
  jobs.push(job);
  pendingJobs.push(job);
  while (jobs.length > settingValues().queueHistoryLimit
    && !["queued", "running"].includes(jobs[0].state)) jobs.shift();
  scheduleBroadcast(true);
  processQueue();
  return job;
}

function waitForCompletion(jobId) {
  return new Promise((resolve) => completionWaiters.set(jobId, resolve));
}

function resolveCompletion(job, response) {
  const resolve = completionWaiters.get(job.id);
  if (resolve) {
    completionWaiters.delete(job.id);
    resolve(response);
  }
}

function startKeepAlive() {
  if (keepAliveTimer) return;
  // 有任务在跑时周期性调用扩展 API，避免 service worker 因空闲被回收。
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
}

function stopKeepAlive() {
  if (!keepAliveTimer) return;
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

// ---------- 剪藏历史（plan 020）：写入点与辅助 ----------

function historyLimits() {
  const values = settingValues();
  return {
    maxCount: values.clipHistoryLimit,
    maxBytes: values.clipHistoryMaxMegabytes * 1024 * 1024,
    retentionDays: values.clipHistoryRetentionDays
  };
}

function historyEnabled(incognito) {
  // 无痕窗口不记录；总开关关闭时也不记录。
  return settingValues().clipHistoryEnabled !== false && !incognito;
}

// 缩略图：宽 320 的 WebP，约 20KB。取不到就返回 null，绝不抛错。
async function makeHistoryThumbnail(source) {
  try {
    const blob = typeof source === "string"
      ? await fetchImageBlob(source, { cancelRequested: false, controller: new AbortController(), payload: {} })
      : source;
    if (!blob) return null;
    const bitmap = await createImageBitmap(blob);
    const width = Math.min(320, bitmap.width || 320);
    const scale = bitmap.width ? width / bitmap.width : 1;
    const height = Math.max(1, Math.round((bitmap.height || width) * scale));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(width)), height);
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close?.();
      return null;
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return await canvas.convertToBlob({ type: "image/webp", quality: 0.8 });
  } catch (_error) {
    return null;
  }
}

function historyKindOf(payload, result) {
  if (result?.mediaCount && !result?.imageCount) {
    const first = Array.isArray(payload.media) ? payload.media[0] : null;
    if (first?.kind === "gif") return "gif";
    if (first?.kind === "audio") return "audio";
    return "video";
  }
  if (payload.site === "web" && !result?.imageCount) return "page";
  return "image";
}

async function recordHistoryFromJob(job, result) {
  const payload = job.payload || {};
  if (!historyEnabled(payload.incognito)) return;
  // 站点原始媒体只存缩略图：原件已经在 Eagle 或下载目录里，重复保存无意义。
  const thumbBlob = payload.thumbnail ? await makeHistoryThumbnail(payload.thumbnail) : null;
  await History.addEntry({
    kind: historyKindOf(payload, result),
    site: payload.site || "",
    sourceKey: payload.sourceKey || "",
    title: payload.name || "",
    author: payload.authorName || "",
    handle: payload.handle || "",
    website: payload.website || "",
    text: payload.annotation || "",
    destination: payload.destination === "browser" ? "browser" : "eagle",
    eagleItemIds: result?.eagleItemIds || [],
    thumbBlob,
    fileBlob: null,
    payload: null,
    filename: payload.name || ""
  }, historyLimits());
}

// existingId 非空表示这是同一次弹窗里的**重渲染**（用户在「编辑外观」里改了选项）。
// 这种情况必须回填同一条记录而不是新增——1.30.0 漏了这一步，改一次外观就多一条
// 历史，用户一轮下来能刷出十几条同一推文的重复记录。
async function recordHistoryFromShareCard(card, result, incognito, existingId = "") {
  if (!historyEnabled(incognito)) return "";
  const source = card && typeof card === "object" ? card : {};
  const fileBlob = await fetch(result.dataUrl).then((response) => response.blob()).catch(() => null);
  const thumbBlob = fileBlob ? await makeHistoryThumbnail(fileBlob) : null;
  const sourceKey = source.statusId ? `x-share:${source.statusId}` : "";
  const patch = {
    thumbBlob,
    fileBlob,
    filename: result.filename || "",
    title: (result.filename || "推文分享图").replace(/\.(?:png|webp|jpe?g)$/i, "")
  };
  // 优先回填本次弹窗那条；没有的话按 sourceKey 找同一条推文已有的记录。
  // **同一条推文只留一条剪藏**——反复生成同一张分享图不该刷出十几条重复记录。
  // patch 只覆盖图片相关字段，destination 与 eagleItemIds 原样保留。
  const reuseId = existingId
    || (sourceKey ? (await History.findBySourceKey(sourceKey).catch(() => null))?.id || "" : "");
  if (reuseId) {
    // patch 失败只可能是这条已被用户删掉，那就当新的一条重新记。
    if (await History.patchEntry(reuseId, patch)) return reuseId;
  }
  // 分享图是插件自己生成、可能没有别处副本的文件：完整原件与可重渲染的
  // payload 都要留下，destination 先记 "none"（用户可能只复制或下载）。
  return History.addEntry({
    kind: "share-card",
    // 以前写死 "x"，微博 / Reddit 的分享图在历史页按站点筛选时全混进 X。
    site: String(source.site || "x"),
    sourceKey,
    title: patch.title,
    author: source.authorName || "",
    handle: source.handle || "",
    website: source.website || "",
    text: source.text || "",
    destination: "none",
    eagleItemIds: [],
    thumbBlob,
    fileBlob,
    payload: source,
    filename: result.filename || ""
  }, historyLimits());
}

// ⚠️ 长图的 sourceKey **必须**与单卡分开。单卡按 `x-share:<statusId>` 合并同一条
// 推文的记录；长图若沿用同一个 key，一次线程导出就会把那条推文已有的单卡剪藏
// 连同它的 destination / eagleItemIds 一起覆盖掉。
async function recordHistoryFromGroupCard(cards, result, kind, incognito, existingId = "") {
  if (!historyEnabled(incognito)) return "";
  const list = Array.isArray(cards) ? cards : [];
  const head = list[0] && typeof list[0] === "object" ? list[0] : {};
  const fileBlob = await fetch(result.dataUrl).then((response) => response.blob()).catch(() => null);
  const thumbBlob = fileBlob ? await makeHistoryThumbnail(fileBlob) : null;
  // 换了条数或换了 kind 就是另一条记录；同一组重复导出仍然合并。
  const sourceKey = head.statusId ? `x-group:${kind}:${head.statusId}:${list.length}` : "";
  const title = (result.filename || "推文长图").replace(/\.(?:png|webp|jpe?g)$/i, "");
  const patch = { thumbBlob, fileBlob, filename: result.filename || "", title };
  const reuseId = existingId
    || (sourceKey ? (await History.findBySourceKey(sourceKey).catch(() => null))?.id || "" : "");
  if (reuseId) {
    if (await History.patchEntry(reuseId, patch)) return reuseId;
  }
  return History.addEntry({
    kind: "share-card",
    site: String(head.site || "x"),
    sourceKey,
    title,
    author: head.authorName || "",
    handle: head.handle || "",
    website: head.website || "",
    // 正文按顺序拼起来，历史页搜索才能搜到后面几条的内容。
    text: list.map((item) => String(item?.text || "")).filter(Boolean).join("\n\n"),
    destination: "none",
    eagleItemIds: [],
    thumbBlob,
    fileBlob,
    // group 标记让历史页的「用当前样式重新生成」知道该发哪个消息——
    // 当成单卡发过去只会渲染出一张空卡。
    payload: { group: kind, cards: list },
    filename: result.filename || ""
  }, historyLimits());
}

// ---- 按站点自动追加标签 ------------------------------------------------------
// 设置页每个站点一条模板，外加一条「所有站点」。逗号 / 顿号 / 换行分隔，
// 支持 {作者} {站点} {日期} {年} {月} {域名}。某个变量取不到值时**整条标签丢掉**——
// 「作者:{作者}」在没有作者的网页上写成「作者:」只会在 Eagle 里制造一个垃圾标签。
// 队列保存与分享图保存都经过这里，所以模板只在这一处解释。
const SITE_TAG_SETTING = Object.freeze({
  x: "saveTagsX",
  weibo: "saveTagsWeibo",
  xiaohongshu: "saveTagsXiaohongshu",
  bilibili: "saveTagsBilibili",
  hpoi: "saveTagsHpoi",
  reddit: "saveTagsReddit",
  web: "saveTagsWeb",
  excerpt: "saveTagsWeb"
});
const SITE_DISPLAY_NAME = Object.freeze({
  x: "X",
  weibo: "微博",
  xiaohongshu: "小红书",
  bilibili: "Bilibili",
  hpoi: "Hpoi",
  reddit: "Reddit",
  web: "网页",
  excerpt: "网页"
});

export function parseTagTemplate(template) {
  return String(template || "")
    .split(/[,，、;；\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

// 各站点的注释里都有「作者：xxx」或「UP主：xxx」这一行；payload 上没有作者字段时从这里取。
function payloadAuthor(payload) {
  const direct = payload?.authorName || payload?.author || "";
  const fromAnnotation = String(payload?.annotation || "")
    .match(/^(?:作者|UP ?主)[：:]\s*(.+)$/m)?.[1] || "";
  // X 的写法是「作者：名字 (@handle)」，标签只要名字。
  return String(direct || fromAnnotation).replace(/\s*\(@[^)]*\)\s*$/, "").trim();
}

export function resolveSaveTags(baseTags, context = {}, values = settingValues(), now = new Date()) {
  const site = String(context.site || "");
  let host = "";
  try {
    host = context.website ? new URL(context.website).hostname.replace(/^www\./, "") : "";
  } catch (_error) {
    host = "";
  }
  const pad = (value) => String(value).padStart(2, "0");
  const vars = {
    站点: SITE_DISPLAY_NAME[site] || "",
    作者: String(context.author || "").trim(),
    日期: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    年: String(now.getFullYear()),
    月: pad(now.getMonth() + 1),
    域名: host
  };
  const templates = [values.saveTagsAll, values[SITE_TAG_SETTING[site]]];
  const extra = templates.flatMap(parseTagTemplate).map((tag) => {
    let missing = false;
    const filled = tag.replace(/\{([^{}]+)\}/g, (match, name) => {
      if (!(name in vars)) return match;
      if (!vars[name]) missing = true;
      return vars[name];
    });
    return missing ? "" : filled.trim();
  }).filter(Boolean);
  const builtin = values.keepBuiltinTags === false ? [] : (Array.isArray(baseTags) ? baseTags : []);
  return Array.from(new Set([...builtin, ...extra]
    .map((tag) => String(tag || "").trim())
    .filter(Boolean)))
    .slice(0, 60);
}

// 分享图的插件自带标签。以前由弹窗写死成 X / Twitter，微博、Reddit 的分享图存进 Eagle
// 也被打上 X 标签。
function shareCardBuiltinTags(source) {
  const site = source?.kind === "excerpt" ? "excerpt" : String(source?.site || "x");
  const labels = shareSiteLabels({ site, kind: source?.kind });
  const siteTags = {
    x: ["X", "Twitter"],
    weibo: ["微博", "Weibo"],
    reddit: ["Reddit"],
    excerpt: ["网页摘录"]
  }[site] || ["X", "Twitter"];
  return [...siteTags, source?.group ? labels.group : labels.card];
}

// ---- 整任务自动重试 --------------------------------------------------------
// 图片候选地址级的重试（fetchImageBlob）挡不住「整段网络抖了几秒」或「Eagle 刚启动还没就绪」，
// 以前只能等用户手动点重试。这里只认**暂时性**错误：断网、超时、限流、服务端 5xx、
// Eagle 暂时连不上、浏览器下载的 NETWORK_* 中断。404、内容过大、找不到推文这类
// 重试多少次结果都一样的错误，照旧立即失败——白等几秒只会让用户以为卡住了。
// 导出为可变数组供测试缩短等待（tests/save-retry.html），产品代码不要改它。
export const SAVE_RETRY_DELAYS_MS = [2000, 5000];

export function isTransientSaveError(error) {
  if (!error) return false;
  // 只认超时；TypeError 不能整类放行——「读 undefined 的属性」也是 TypeError，那是代码 bug。
  // fetch 断网抛的 TypeError 由下面的「Failed to fetch」文案认出来。
  if (error.name === "AbortError") return true;
  const message = String(error.message || error);
  return /Failed to fetch|NetworkError|网络错误|网络请求|HTTP (?:408|429|5\d\d)|无法连接 Eagle|NETWORK_(?:FAILED|TIMEOUT|DISCONNECTED)|SERVER_FAILED/i
    .test(message);
}

function scheduleAutoRetry(job, error) {
  const attempt = job.autoRetries || 0;
  if (job.cancelRequested || attempt >= SAVE_RETRY_DELAYS_MS.length || !isTransientSaveError(error)) {
    return false;
  }
  job.autoRetries = attempt + 1;
  job.retryPending = true;
  const delay = SAVE_RETRY_DELAYS_MS[attempt];
  // 状态回到 queued：取消按钮照常可用，cancelJob 会把它标成已取消，计时到了也不会再跑。
  updateJob(job, {
    state: "queued",
    stage: `网络不稳，${Math.max(1, Math.round(delay / 1000))} 秒后自动重试（第 ${job.autoRetries} 次）`,
    progress: 0,
    error: ""
  }, true);
  setTimeout(() => {
    job.retryPending = false;
    if (job.state !== "queued" || job.cancelRequested) return;
    // 上一轮的超时可能已经让 controller 进入 aborted；不换一个新的，重跑第一个请求就会被立即中断。
    if (job.controller?.signal?.aborted) job.controller = new AbortController();
    pendingJobs.unshift(job);
    processQueue();
  }, delay);
  return true;
}

async function processQueue() {
  if (queueRunning) return;
  queueRunning = true;
  startKeepAlive();
  try {
    while (pendingJobs.length) {
      const job = pendingJobs.shift();
      if (job.state === "cancelled") continue;
      updateJob(job, { state: "running", stage: "准备任务", progress: 1 }, true);
      try {
        const result = await executeSaveJob(job);
        job.result = result;
        updateJob(job, { state: "success", stage: "保存完成", progress: 100 }, true);
        recordHistoryFromJob(job, result).catch(() => {});   // 不阻塞队列，失败静默
        resolveCompletion(job, { ok: true, jobId: job.id, ...result });
      } catch (error) {
        const cancelled = job.cancelRequested
          || error?.name === "QueueCancelledError"
          || error?.name === "ConversionCanceledError";
        if (!cancelled && scheduleAutoRetry(job, error)) continue;
        const baseMessage = cancelled
          ? "保存任务已取消。"
          : error?.name === "AbortError"
            ? "网络请求超时或中断。"
            : error?.message || String(error);
        const message = !cancelled && job.autoRetries
          ? `${baseMessage}（已自动重试 ${job.autoRetries} 次）`
          : baseMessage;
        updateJob(job, {
          state: cancelled ? "cancelled" : "error",
          stage: cancelled ? "已取消" : "保存失败",
          error: message
        }, true);
        resolveCompletion(job, { ok: false, jobId: job.id, error: message, cancelled });
      } finally {
        if (job.helperTabId) chrome.tabs.remove(job.helperTabId).catch(() => {});
      }
    }
  } finally {
    queueRunning = false;
    stopKeepAlive();
    scheduleBroadcast(true);
  }
}

function cancelJob(jobId) {
  const job = jobs.find((item) => item.id === jobId);
  if (!job) throw new Error("找不到该保存任务。");
  if (!["queued", "running"].includes(job.state)) return job;
  job.cancelRequested = true;
  job.controller?.abort();
  if (job.activeConversion) job.activeConversion.cancel().catch(() => {});
  if (Number.isInteger(job.activeDownloadId)) chrome.downloads.cancel(job.activeDownloadId).catch(() => {});
  if (job.state === "queued") {
    const index = pendingJobs.indexOf(job);
    if (index >= 0) pendingJobs.splice(index, 1);
    updateJob(job, { state: "cancelled", stage: "已取消", error: "保存任务已取消。" }, true);
    resolveCompletion(job, { ok: false, jobId: job.id, error: "保存任务已取消。", cancelled: true });
  } else {
    updateJob(job, { stage: "正在取消" }, true);
  }
  return job;
}

function dismissJob(jobId) {
  const index = jobs.findIndex((item) => item.id === jobId);
  if (index < 0) throw new Error("找不到该保存任务。");
  const job = jobs[index];
  if (["queued", "running"].includes(job.state)) {
    throw new Error("进行中的任务请先取消，再删除记录。");
  }
  jobs.splice(index, 1);
  const pendingIndex = pendingJobs.indexOf(job);
  if (pendingIndex >= 0) pendingJobs.splice(pendingIndex, 1);
  scheduleBroadcast(true);
}

async function backfillMissingItemIds() {
  const missing = jobs.filter((job) => job.state === "success"
    && job.payload?.destination !== "browser"
    && !job.result?.eagleItemIds?.length
    && job.payload?.website);
  if (!missing.length) return;
  const baseUrl = await findEagleServer();
  let changed = false;
  for (const job of missing.slice(0, 8)) {
    const id = await findImportedItemId(baseUrl, {
      name: job.payload.name,
      website: job.payload.website
    }, job.updatedAt || Date.now(), null);
    if (!id) continue;
    job.result = { ...(job.result || {}), eagleItemIds: [id] };
    changed = true;
  }
  if (changed) schedulePersistJobs();
}

function enqueueAndWait(payload, requestedId = null) {
  const job = createJob(payload, requestedId);
  return waitForCompletion(job.id);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "RENDER_TWEET_SHARE_CARD") {
    const incognito = Boolean(sender?.tab?.incognito);
    renderTweetShareCard(message.card, message.overrides)
      .then(async (result) => {
        // 生成即记录：用户可能只复制或下载，不走 Eagle 保存路径。
        // 带回 historyId 表示是同一次弹窗的重渲染，回填而不是新增。
        const historyId = await recordHistoryFromShareCard(
          message.card, result, incognito, String(message.historyId || "")
        ).catch(() => "");
        sendResponse({ ok: true, ...result, historyId: historyId || "" });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  // 新增类型，不改既有契约：单卡仍走 RENDER_TWEET_SHARE_CARD。
  if (message?.type === "RENDER_TWEET_GROUP_CARD") {
    const incognito = Boolean(sender?.tab?.incognito);
    const cards = Array.isArray(message.cards) ? message.cards.slice(0, 25) : [];
    const kind = message.group === "replies" ? "replies" : "thread";
    renderTweetGroupCard(cards, message.overrides)
      .then(async (result) => {
        const historyId = await recordHistoryFromGroupCard(
          cards, result, kind, incognito, String(message.historyId || "")
        ).catch(() => "");
        sendResponse({ ok: true, ...result, historyId: historyId || "" });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "SAVE_GENERATED_TO_EAGLE") {
    const dataUrl = String(message.dataUrl || "");
    if (!/^data:image\/(?:png|webp|jpeg)/.test(dataUrl)) {
      sendResponse({ ok: false, error: "没有收到可保存的图片数据。" });
      return undefined;
    }
    const source = message.item && typeof message.item === "object" ? message.item : {};
    const website = /^https?:\/\//i.test(String(source.website || ""))
      ? String(source.website)
      : "";
    const baseTags = Array.isArray(source.tags)
      ? source.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 40)
      : shareCardBuiltinTags(source);
    const item = {
      url: dataUrl,
      name: safeDownloadBaseName(source.name || "推文分享图"),
      website,
      annotation: String(source.annotation || "").slice(0, 100000),
      tags: resolveSaveTags(baseTags, {
        site: source.kind === "excerpt" ? "excerpt" : String(source.site || "x"),
        author: String(source.author || ""),
        website
      })
    };
    const historyId = String(message.historyId || "");
    stateReady
      .then(() => findEagleServer())
      .then((baseUrl) => addItemToEagle(baseUrl, item))
      .then(async (result) => {
        // 回填生成时那条记录，而不是新增一条：靠 RENDER 返回的 historyId 精确命中。
        if (historyId) {
          await History.patchEntry(historyId, {
            destination: "eagle",
            eagleItemIds: result?.itemId ? [result.itemId] : []
          }).catch(() => {});
        }
        sendResponse({ ok: true, itemId: result?.itemId || "" });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "DOWNLOAD_GENERATED_FILE") {
    const dataUrl = String(message.dataUrl || "");
    if (!dataUrl.startsWith("data:")) {
      sendResponse({ ok: false, error: "没有收到可下载的图片数据。" });
      return undefined;
    }
    chrome.downloads.download({
      url: dataUrl,
      filename: safeDownloadBaseName(message.filename || "推文分享图.png"),
      conflictAction: "uniquify",
      saveAs: false
    })
      .then((downloadId) => sendResponse({ ok: true, downloadId }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "CHECK_EAGLE") {
    stateReady.then(() => findEagleServer())
      .then((baseUrl) => sendResponse({
        ok: true,
        baseUrl,
        version: eagleServerCache.info?.version || "",
        buildVersion: eagleServerCache.info?.buildVersion || ""
      }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "GET_EAGLE_FOLDERS") {
    stateReady.then(() => getEagleFolders())
      .then((folders) => sendResponse({ ok: true, folders }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "OPEN_EAGLE_ITEM") {
    stateReady
      .then(() => openEagleItem(message.itemId))
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "GET_QUEUE") {
    stateReady
      .then(() => backfillMissingItemIds().catch(() => {}))
      .then(() => sendResponse({ ok: true, queue: snapshotQueue() }));
    return true;
  }

  if (message?.type === "GET_OBSERVED_VIDEO_URLS") {
    stateReady.then(() => sendResponse({
      ok: true,
      urls: getObservedVideoRequests(sender.tab?.id ?? -1, message.mediaKey || "")
    }));
    return true;
  }

  if (message?.type === "PROBE_MEDIA_SIZE") {
    const urls = Array.isArray(message.urls) ? message.urls.slice(0, 16) : [];
    const referer = message.referer || sender.tab?.url || "";
    Promise.all(urls.map(async (url) => [url, await probeMediaSize(String(url || ""), referer)]))
      .then((entries) => sendResponse({ ok: true, sizes: Object.fromEntries(entries) }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message?.type === "GET_X_VIDEO_VARIANTS") {
    stateReady
      .then(() => getXVideoVariants(sender.tab?.id ?? -1, message.mediaKey || "", message.masterUrl || ""))
      .then((variants) => sendResponse({ ok: true, variants }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "GET_BILIBILI_INFO") {
    stateReady
      .then(() => fetchBilibiliInfo(message.bvid, message.page, message.quality))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "CANCEL_JOB") {
    stateReady.then(() => {
      try {
        cancelJob(message.jobId);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    });
    return true;
  }

  if (message?.type === "DISMISS_JOB") {
    stateReady.then(() => {
      try {
        dismissJob(message.jobId);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    });
    return true;
  }

  if (message?.type === "RETRY_JOB") {
    stateReady.then(() => {
      const original = jobs.find((job) => job.id === message.jobId);
      if (!original) {
        sendResponse({ ok: false, error: "找不到需要重试的任务。" });
        return;
      }
      enqueueAndWait(structuredClone(original.payload), message.newJobId || null)
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, error: error.message }));
    });
    return true;
  }

  if (message?.type === "ENQUEUE_SAVE") {
    // 无痕标记必须在入队时捕获：job 执行时已经拿不到 sender。
    if (message.payload && typeof message.payload === "object") {
      message.payload.incognito = Boolean(sender?.tab?.incognito);
    }
    // 「这条存过吗」：只提示不拦截——重复保存往往是有意的（换了目标或文件夹）。
    // 查询在入队前做，避免把刚写入的本次记录当成"上次"。
    const previousPromise = History.findBySourceKey(message.payload?.sourceKey || "")
      .catch(() => null);
    stateReady
      .then(() => Promise.all([enqueueAndWait(message.payload, message.jobId), previousPromise]))
      .then(([result, previous]) => sendResponse(
        previous?.createdAt ? { ...result, previouslySavedAt: previous.createdAt } : result
      ))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "ENQUEUE_SAVE_NOWAIT") {
    if (message.payload && typeof message.payload === "object") {
      message.payload.incognito = Boolean(sender?.tab?.incognito);
    }
    stateReady.then(() => {
      try {
        const job = createJob(message.payload, message.jobId);
        sendResponse({ ok: true, jobId: job.id, queued: true });
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    });
    return true;
  }

  if (message?.type === "STITCH_AND_SAVE") {
    stateReady
      .then(() => enqueueAndWait({ ...message.payload, media: [] }))
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "SAVE_MEDIA_FILES") {
    stateReady
      .then(() => enqueueAndWait({ ...message.payload, imageUrls: message.payload.imageUrls || [] }))
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return undefined;
});
