const saveButton = document.querySelector("#saveButton");
const scanPageButton = document.querySelector("#scanPageButton");
const statusElement = document.querySelector("#status");
const eagleState = document.querySelector("#eagleState");
const queueList = document.querySelector("#queueList");
const queueBadge = document.querySelector("#queueBadge");
const queueSummary = document.querySelector("#queueSummary");
const queuePulse = document.querySelector("#queuePulse");
const brandMark = document.querySelector("#brandMark");
const primaryArrow = saveButton.querySelector(".primary-arrow");
const saveControls = document.querySelector("#saveControls");
const saveModeTitle = document.querySelector("#saveModeTitle");
const saveModeSelect = document.querySelector("#saveModeSelect");
const saveModeDescription = document.querySelector("#saveModeDescription");
const pickImagesButton = document.querySelector("#pickImagesButton");
const pickImagesLabel = document.querySelector("#pickImagesLabel");
const eagleStateText = document.querySelector("#eagleStateText");
const connectionNotice = document.querySelector("#connectionNotice");
const quickPreferences = document.querySelector("#quickPreferences");
const settingsButton = document.querySelector("#settingsButton");
const allSettingsButton = document.querySelector("#allSettingsButton");
const quickDestinationButton = document.querySelector("#quickDestinationButton");
const quickSettingInputs = Array.from(document.querySelectorAll("[data-quick-setting]"));
const tabs = document.querySelector(".tabs");
const shared = globalThis.EagleShared;
const settings = globalThis.EagleSettings;

const brandIcon = document.createElement("img");
brandIcon.className = "brand-icon";
brandIcon.src = "icons/icon-128.png";
brandIcon.alt = "";
const primaryIcon = shared.createSaveIcon("primary-save-icon");
const queueIcon = shared.createStatusMark("idle", "popup-queue-status");
brandMark.append(brandIcon);

function createEmptyMascot() {
  const mascot = document.createElement("img");
  mascot.src = "icons/mascot.webp";
  mascot.alt = "";
  return mascot;
}
primaryArrow.append(primaryIcon);
queuePulse.append(queueIcon);

function setSaveState(icon, state) {
  icon?.setAttribute("data-save-state", state);
}

function setStatusState(icon, state) {
  icon?.setAttribute("data-status-state", state);
}

let currentSaveContext = { options: [], images: [] };

function selectedSaveOption() {
  return currentSaveContext.options.find((option) => option.id === saveModeSelect.value)
    || currentSaveContext.options[0]
    || null;
}

// 选图统一走 shared.openImagePicker，与页内点保存按钮时看到的是同一个面板。
function openPopupImagePicker() {
  const option = selectedSaveOption();
  if (!option?.requiresSelection) return;
  const images = currentSaveContext.images;
  if (!images.length) {
    setStatus("这条内容里没有可选择的图片。", "error");
    return;
  }
  shared.openImagePicker({
    imageUrls: images.map((image) => image.url),
    previewUrl: (url) => images.find((image) => image.url === url)?.previewUrl || url,
    title: option.pickerTitle || "选择要拼接的图片",
    subtitle: option.pickerSubtitle || "拼接顺序与原帖一致",
    altPrefix: "图片",
    onSave: (selectedUrls) => runSave(option, selectedUrls)
  });
}

function updateSaveChoice() {
  const option = selectedSaveOption();
  if (!option) return;
  saveModeDescription.textContent = option.description || shared.saveActionLabel();
  const needsPick = Boolean(option.requiresSelection);
  pickImagesButton.hidden = !needsPick;
  saveButton.disabled = false;
  if (needsPick) {
    const total = currentSaveContext.images.length;
    pickImagesLabel.textContent = total ? `选择要保存的图片…（共 ${total} 张）` : "选择要保存的图片…";
    saveButton.querySelector(".primary-label").textContent = option.label || "保存当前页面媒体";
  } else {
    saveButton.querySelector(".primary-label").textContent = option.label || "保存当前页面媒体";
  }
}

function renderSaveOptions(response) {
  const options = Array.isArray(response?.options) ? response.options.filter((option) => option?.id && option?.label) : [];
  const images = Array.isArray(response?.images) ? response.images.filter((image) => image?.url) : [];
  currentSaveContext = { options, images };
  saveModeSelect.replaceChildren(...options.map((option) => {
    const node = document.createElement("option");
    node.value = option.id;
    node.textContent = option.label;
    return node;
  }));
  saveModeTitle.textContent = response?.title || "保存方式";
  saveControls.hidden = options.length <= 1;
  updateSaveChoice();
}

function clearSaveOptions() {
  currentSaveContext = { options: [], images: [] };
  saveControls.hidden = true;
  pickImagesButton.hidden = true;
  saveModeSelect.replaceChildren();
}

const DETAIL_PAGE_PATTERNS = [
  { site: "X", title: "X 推文详情页", pattern: /^https:\/\/(?:x\.com|twitter\.com)\/[^/]+\/status\/\d+/ },
  { site: "微博", title: "微博详情页", pattern: /^https:\/\/(?:www\.)?weibo\.com\/\d+\/[A-Za-z0-9]+(?:[/?#]|$)/ },
  { site: "小红书", title: "小红书笔记详情页", pattern: /^https:\/\/(?:www\.)?xiaohongshu\.com\/(?:explore|discovery\/item)\/[A-Za-z0-9]+/ },
  { site: "Bilibili", title: "Bilibili 视频播放页", pattern: /^https:\/\/www\.bilibili\.com\/video\/BV[A-Za-z0-9]+/ },
  { site: "Hpoi", title: "Hpoi 商品详情页", pattern: /^https:\/\/(?:www\.)?hpoi\.net\/hobby\/\d+/ }
];
const QUICK_STITCH_PRESETS = {
  compact: { stitchGap: 0, stitchPadding: 0, stitchBackground: "transparent", stitchRadius: 0 },
  card: { stitchGap: 24, stitchPadding: 32, stitchBackground: "#f5f6fa", stitchRadius: 12 },
  dark: { stitchGap: 24, stitchPadding: 32, stitchBackground: "#15171c", stitchRadius: 12 }
};
const SUPPORTED_SITE_PATTERN = /^https:\/\/(?:x\.com|twitter\.com|(?:www\.)?weibo\.com|(?:www\.)?xiaohongshu\.com|www\.bilibili\.com|(?:www\.)?hpoi\.net)\//;
const COLLECTABLE_PAGE_PATTERN = /^https?:\/\//i;
const RESTRICTED_WEB_PAGE_PATTERN = /^https:\/\/(?:chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons)\//i;
let latestQueue = [];
let displayedDestination = null;

function defaultHint() {
  const mode = settings.get().xTextMode;
  if (mode === "bilingual") return "自动选择高质量媒体；X 正文按原文与译文双语保存。";
  if (mode === "original") return "自动选择高质量媒体；X 正文保留作者原文。";
  return "自动选择高质量媒体；X 有中文译文时优先写入注释。";
}

function setStatus(message, type = "") {
  statusElement.textContent = message;
  statusElement.className = `status ${type}`.trim();
}

// 连接正常是常态，只用 header 上的一个小 chip 表示；
// 异常才展开为说明条，排查信息不丢。
function setConnectionNotice(message) {
  connectionNotice.textContent = message || "";
  connectionNotice.hidden = !message;
}

function setEagleState(online, detail = "") {
  eagleState.className = `connection-chip ${online ? "online" : "offline"}`;
  eagleStateText.textContent = online ? "已连接" : "未连接";
  eagleState.title = online ? "Eagle 已连接 · 点击重新检测" : "点击重新检测 Eagle 连接";
  setConnectionNotice(online ? "" : (detail || "Eagle 未连接。请先启动 Eagle，或在设置中检查端口（默认 41595）。"));
}

function setEagleChecking() {
  eagleState.className = "connection-chip checking";
  eagleStateText.textContent = "检测中";
  eagleState.title = "正在检测 Eagle 连接";
  setConnectionNotice("");
}

function setBrowserDownloadState() {
  eagleState.className = "connection-chip online";
  eagleStateText.textContent = "下载目录";
  eagleState.title = "保存到浏览器默认下载目录 · 点击打开该目录";
  setConnectionNotice("");
}

function setActiveTab(name) {
  tabs.dataset.active = name;
  document.querySelectorAll(".tab-button").forEach((button) => {
    const active = button.dataset.tab === name;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    const active = panel.dataset.panel === name;
    panel.hidden = !active;
    panel.classList.toggle("is-active", active);
  });
}

function applyPreferences(preferences) {
  const dark = preferences.themeMode === "dark"
    || (preferences.themeMode === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.dataset.motion = preferences.motionMode;
  document.body.classList.toggle("hide-thumbnails", preferences.showThumbnails === false);
  quickSettingInputs.forEach((input) => {
    const value = preferences[input.dataset.quickSetting];
    if (input.type === "checkbox") input.checked = Boolean(value);
    else input.value = String(value);
  });
  const downloadsToBrowser = preferences.saveDestination === "browser";
  quickDestinationButton.dataset.destination = downloadsToBrowser ? "browser" : "eagle";
  quickDestinationButton.querySelector("strong").textContent = downloadsToBrowser ? "保存到下载目录" : "保存到 Eagle";
  quickDestinationButton.querySelector("small").textContent = downloadsToBrowser ? "切换到 Eagle" : "切换到下载目录";
  quickDestinationButton.setAttribute("aria-label", downloadsToBrowser ? "当前保存到下载目录，点击切换到 Eagle" : "当前保存到 Eagle，点击切换到下载目录");
  if (displayedDestination !== preferences.saveDestination) {
    displayedDestination = preferences.saveDestination;
    if (preferences.saveDestination === "browser") setBrowserDownloadState();
    else checkEagle().catch((error) => setEagleState(false, error.message));
  }
  if (!statusElement.classList.contains("success") && !statusElement.classList.contains("error")) {
    setStatus(defaultHint());
  }
  renderQueue(latestQueue);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("无法读取当前标签页。");
  return tab;
}

function setPageContext({ site, title, description, supported, collectable = false }) {
  document.querySelector("#sitePill").textContent = site;
  const pageTitle = document.querySelector("#pageTitle");
  pageTitle.textContent = title;
  pageTitle.title = title;
  document.querySelector("#pageDescription").textContent = description;
  const support = document.querySelector("#pageSupport");
  support.textContent = supported ? "可以直接保存" : collectable ? "可批量抓取" : "需要在帖子中操作";
  support.className = `support-state ${supported || collectable ? "supported" : "unsupported"}`;
  saveButton.disabled = true;
  saveButton.hidden = !supported && collectable;
  scanPageButton.hidden = !collectable;
  scanPageButton.disabled = !collectable;
  if (!supported) clearSaveOptions();
}

async function loadPageSaveOptions(tab) {
  saveButton.disabled = true;
  saveButton.querySelector(".primary-label").textContent = "正在读取保存选项";
  setSaveState(primaryIcon, "busy");
  try {
    const response = await sendToContent(tab, { type: "GET_PAGE_SAVE_OPTIONS" });
    if (!response?.ok) throw new Error(response?.error || "无法读取当前页面的保存选项。");
    renderSaveOptions(response);
    setSaveState(primaryIcon, "idle");
  } catch (error) {
    renderSaveOptions({
      title: "保存方式",
      options: [{ id: "default", label: "保存当前页面媒体", description: "使用页面默认保存方式" }],
      images: []
    });
    saveButton.disabled = false;
    setSaveState(primaryIcon, "idle");
    setStatus(`详细选项读取失败，将使用默认方式：${friendlyError(error.message || String(error))}`, "error");
  }
}

async function refreshPageContext() {
  try {
    const tab = await getActiveTab();
    const url = tab.url || "";
    const detail = DETAIL_PAGE_PATTERNS.find((entry) => entry.pattern.test(url));
    if (detail) {
      setPageContext({
        site: detail.site,
        title: detail.title,
        description: "保存原图、视频或 GIF，也可挑选页面中的媒体。",
        supported: true,
        collectable: true
      });
      setStatus("正在读取图片、视频与可用画质…");
      await loadPageSaveOptions(tab);
      if (!statusElement.classList.contains("error")) setStatus(defaultHint());
      return;
    }
    if (SUPPORTED_SITE_PATTERN.test(url)) {
      const site = /weibo\.com/.test(url)
        ? "微博"
        : /xiaohongshu\.com/.test(url)
          ? "小红书"
          : /bilibili\.com/.test(url)
            ? "Bilibili"
          : /hpoi\.net/.test(url)
            ? "Hpoi"
            : /reddit\.com/.test(url) ? "Reddit" : "X";
      setPageContext({
        site,
        title: "采集信息流媒体",
        description: "筛选已加载的图片、视频和 GIF，批量保存。",
        supported: false,
        collectable: true
      });
      setStatus("打开面板后，滚动页面会自动累计新媒体。");
      return;
    }
    if (COLLECTABLE_PAGE_PATTERN.test(url) && !RESTRICTED_WEB_PAGE_PATTERN.test(url)) {
      let hostname = "当前网页";
      try {
        hostname = new URL(url).hostname.replace(/^www\./i, "") || hostname;
      } catch (_error) {
        // 保留通用站点名。
      }
      setPageContext({
        site: hostname,
        title: tab.title || "当前网页媒体",
        description: "扫描图片、视频和音频，自动过滤图标和重复资源。",
        supported: false,
        collectable: true
      });
      setStatus("打开面板后，滚动页面会自动累计新媒体。");
      return;
    }
    setPageContext({
      site: "当前页面",
      title: "此页面无法采集",
      description: "浏览器内部页面、扩展商店和受保护页面不支持采集。",
      supported: false
    });
    document.querySelector("#pageSupport").textContent = "不支持此页面";
    setStatus("请在普通网页中使用页面媒体采集。", "error");
  } catch (_error) {
    setPageContext({
      site: "当前页面",
      title: "无法读取页面信息",
      description: "刷新当前网页后重试，或直接使用帖子上的保存按钮。",
      supported: false
    });
  }
}

async function sendToContent(tab, message = { type: "EXPORT_CURRENT_POST" }) {
  const adapter = message?.type === "OPEN_PAGE_MEDIA_COLLECTOR"
    && !/https:\/\/(?:x\.com|twitter\.com|(?:www\.)?weibo\.com)\//.test(tab.url || "")
    ? "generic-page.js"
    : /https:\/\/(?:www\.)?weibo\.com\//.test(tab.url || "")
      ? "weibo.js"
      : /https:\/\/(?:www\.)?xiaohongshu\.com\//.test(tab.url || "")
        ? "xiaohongshu.js"
        : /https:\/\/www\.bilibili\.com\/video\//.test(tab.url || "")
          ? "bilibili.js"
          : /https:\/\/(?:www\.)?hpoi\.net\/hobby\//.test(tab.url || "")
            ? "hpoi.js"
            : /https:\/\/(?:www|sh)\.reddit\.com\//.test(tab.url || "")
              ? "reddit.js"
              : message?.type === "OPEN_PAGE_MEDIA_COLLECTOR" ? "generic-page.js" : "content.js";
  let response;
  try {
    response = await chrome.tabs.sendMessage(tab.id, message);
    if (response !== undefined) return response;
  } catch (error) {
    if (!String(error).includes("Receiving end does not exist")) throw error;
  }
  // 顺序即层叠顺序，必须与 manifest.json 里 content_scripts[].css 完全一致。
  // 通用网页走的是这条注入路径，不受 manifest 影响——改一边漏一边会让这里样式不全。
  await chrome.scripting.insertCSS({
    target: { tabId: tab.id },
    files: [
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
    ]
  });
  const files = ["settings.js", "shared.js", "confirm-ui.js", "queue-ui.js", "collector-ui.js"];
  if (adapter === "content.js") files.push("tweet-share-ui.js");
  files.push(adapter);
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files
  });
  return chrome.tabs.sendMessage(tab.id, message);
}

// 与 history.js 的同名函数一致：标签由后台按站点生成，站点优先取卡片自己的
// （1.47.0 之前的记录 entry.site 一律是 "x"）。
function shareEntrySource(entry) {
  const card = entry.payload?.cards?.[0] || entry.payload || {};
  return {
    site: card.site || entry.site || "x",
    kind: card.kind || "",
    group: Boolean(entry.payload?.group),
    author: entry.author || card.authorName || ""
  };
}

function friendlyError(message) {
  const text = message || "保存失败";
  // 后台自动重试过的会带上这句，换成友好文案时别把它丢了——否则用户会再手动点好几次。
  const retried = text.match(/（已自动重试 \d+ 次）$/)?.[0] || "";
  if (/Failed to fetch/i.test(text)) return `媒体下载失败，请检查网络后重试${retried}`;
  if (/HTTP\s*403|\b403\b/.test(text)) return "媒体服务器拒绝访问，请检查防盗链设置";
  if (/超时|timeout|AbortError/i.test(text)) return `网络请求超时，请稍后重试${retried}`;
  return text;
}

function queueStateText(job) {
  if (job.state === "queued" && job.retrying) return job.stage || "即将自动重试";
  if (job.state === "queued") return job.position > 1 ? `前面还有 ${job.position - 1} 项` : "等待处理";
  if (job.state === "running") return `${job.stage || "处理中"} · ${job.progress || 0}%`;
  if (job.state === "success") return job.resultMessage || "保存完成";
  if (job.state === "cancelled") return "已取消";
  return friendlyError(job.error);
}

function createQueueItem(job) {
  const item = document.createElement("article");
  item.className = "popup-queue-item";
  item.dataset.state = job.state;

  const thumb = document.createElement("span");
  thumb.className = "popup-queue-thumb";
  const thumbIconState = ["queued", "running"].includes(job.state)
    ? "busy"
    : job.state === "success" ? "success" : job.state === "error" ? "error" : "idle";
  thumb.append(shared.createSaveIcon("popup-thumb-icon", thumbIconState));
  if (job.thumbnail) {
    const image = document.createElement("img");
    image.alt = "";
    image.src = job.thumbnail;
    image.addEventListener("error", () => image.remove());
    thumb.append(image);
  }

  const main = document.createElement("div");
  main.className = "popup-queue-main";
  const name = document.createElement("span");
  name.className = "popup-queue-name";
  name.textContent = job.name || "媒体素材";
  name.title = name.textContent;
  const state = document.createElement("span");
  state.className = "popup-queue-status";
  state.textContent = queueStateText(job);
  main.append(name, state);

  if (["queued", "running"].includes(job.state)) {
    const track = document.createElement("span");
    track.className = "popup-progress-track";
    const bar = document.createElement("span");
    bar.className = "popup-progress-bar";
    bar.style.width = `${Math.max(0, Math.min(100, job.progress || 0))}%`;
    track.append(bar);
    main.append(track);
  }

  const actions = document.createElement("div");
  actions.className = "popup-queue-actions";
  if (["queued", "running"].includes(job.state)) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "popup-queue-action cancel";
    action.textContent = "取消";
    action.addEventListener("click", () => {
      action.disabled = true;
      chrome.runtime.sendMessage({ type: "CANCEL_JOB", jobId: job.id }).catch(() => {});
    });
    actions.append(action);
  } else if (["error", "cancelled"].includes(job.state)) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "popup-queue-action";
    action.textContent = "重试";
    action.addEventListener("click", async () => {
      shared.prepareFeedbackAudio();
      action.disabled = true;
      const response = await chrome.runtime.sendMessage({
        type: "RETRY_JOB",
        jobId: job.id,
        newJobId: crypto.randomUUID()
      }).catch((error) => ({ ok: false, error: error.message }));
      shared.playFeedbackSound(response?.ok ? "success" : "error");
      if (!response?.ok) {
        action.disabled = false;
        setStatus(response?.error || "重试失败。", "error");
      }
    });
    actions.append(action);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "popup-queue-action delete";
    remove.textContent = "删除";
    remove.title = "删除这条队列记录";
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      const response = await chrome.runtime.sendMessage({
        type: "DISMISS_JOB",
        jobId: job.id
      }).catch((error) => ({ ok: false, error: error.message }));
      if (!response?.ok) {
        remove.disabled = false;
        setStatus(response?.error || "删除失败。", "error");
      }
    });
    actions.append(remove);
  } else if (job.state === "success" && job.eagleItemIds?.[0]) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "popup-queue-action";
    action.textContent = "打开";
    action.title = "在 Eagle 中打开";
    action.addEventListener("click", async () => {
      action.disabled = true;
      try {
        const response = await chrome.runtime.sendMessage({
          type: "OPEN_EAGLE_ITEM",
          itemId: job.eagleItemIds[0]
        });
        if (response?.ok) {
          setStatus("已在 Eagle 中定位素材。", "success");
          return;
        }
        if (response?.protocolUrl) {
          window.location.assign(response.protocolUrl);
          return;
        }
        throw new Error(response?.error || "无法在 Eagle 中打开素材。");
      } catch (error) {
        setStatus(error.message || String(error), "error");
        shared.playFeedbackSound("error");
      } finally {
        action.disabled = false;
      }
    });
    actions.append(action);
  }

  item.append(thumb, main, actions);
  return item;
}

function renderQueue(queue = []) {
  latestQueue = Array.isArray(queue) ? queue : [];
  const preferences = settings.get();
  const retention = preferences.completedRetentionSeconds * 1000;
  const now = Date.now();
  const visible = latestQueue.filter((job) => {
    if (["queued", "running", "error"].includes(job.state)) return true;
    return now - (job.updatedAt || 0) < retention;
  }).slice(0, 8);
  const activeCount = latestQueue.filter((job) => ["queued", "running"].includes(job.state)).length;
  const errorCount = latestQueue.filter((job) => job.state === "error").length;
  const badgeCount = activeCount + errorCount;

  queueBadge.hidden = badgeCount === 0;
  queueBadge.textContent = String(badgeCount);
  queuePulse.classList.toggle("is-running", activeCount > 0);
  setStatusState(queueIcon, activeCount > 0 ? "busy" : errorCount > 0 ? "error" : visible.length ? "success" : "idle");
  if (activeCount && errorCount) queueSummary.textContent = `进行中 ${activeCount} · 失败 ${errorCount}`;
  else if (activeCount) queueSummary.textContent = `进行中 ${activeCount}`;
  else if (errorCount) queueSummary.textContent = `失败 ${errorCount}`;
  else if (visible.length) queueSummary.textContent = `最近完成 ${visible.length}`;
  else queueSummary.textContent = "当前没有任务";

  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "queue-empty";
    const visual = createEmptyMascot();
    const title = document.createElement("strong");
    title.textContent = "等待下一份素材";
    const description = document.createElement("p");
    description.textContent = "点击保存后，可在这里查看进度。";
    empty.append(visual, title, description);
    queueList.replaceChildren(empty);
    return;
  }
  queueList.replaceChildren(...visible.map(createQueueItem));
}

async function checkEagle() {
  if (settings.get().saveDestination === "browser") {
    setBrowserDownloadState();
    return;
  }
  eagleState.title = "重新检测 Eagle";
  setEagleChecking();
  const response = await chrome.runtime.sendMessage({ type: "CHECK_EAGLE" });
  if (response?.ok) {
    const detail = response.version ? `Eagle ${response.version} · 端口 ${settings.get().eaglePort}` : "本机素材库连接正常";
    setEagleState(true, detail);
  } else {
    setEagleState(false, response?.error || "请先启动 Eagle");
  }
}

// ---------- 剪藏记录页签（plan 021） ----------

const historyList = document.querySelector("#historyList");
const historySummary = document.querySelector("#historySummary");
const openHistoryPage = document.querySelector("#openHistoryPage");
// 每次重渲染都要撤销上一批 object URL，否则反复开合 popup 会累积泄漏。
let historyObjectUrls = [];

function releaseHistoryUrls() {
  historyObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  historyObjectUrls = [];
}

function historyObjectUrl(blob) {
  const url = URL.createObjectURL(blob);
  historyObjectUrls.push(url);
  return url;
}

const HISTORY_KIND_LABEL = {
  "share-card": "分享图",
  image: "图片",
  video: "视频",
  gif: "GIF",
  audio: "音频",
  page: "网页"
};

const HISTORY_DESTINATION_LABEL = {
  eagle: "已存 Eagle",
  browser: "已下载",
  none: "仅生成"
};

function historyTimeLabel(timestamp) {
  const diff = Date.now() - timestamp;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
  return new Date(timestamp).toLocaleDateString("zh-CN");
}

function historyActionButton(label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "history-action";
  button.textContent = label;
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    button.disabled = true;
    try {
      await onClick(button);
    } catch (error) {
      button.textContent = "失败";
      console.error(error);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  });
  return button;
}

function buildHistoryItem(entry) {
  const item = document.createElement("div");
  item.className = "history-item";

  const thumb = document.createElement("span");
  thumb.className = "history-thumb";
  if (entry.thumbBlob) {
    const img = document.createElement("img");
    img.src = historyObjectUrl(entry.thumbBlob);
    img.alt = "";
    img.loading = "lazy";
    thumb.append(img);
  } else {
    thumb.classList.add("is-empty");
  }

  const main = document.createElement("span");
  main.className = "history-main";
  const title = document.createElement("span");
  title.className = "history-title";
  title.textContent = entry.title || "未命名内容";
  title.title = entry.title || "";
  const meta = document.createElement("span");
  meta.className = "history-meta";
  meta.textContent = `${HISTORY_KIND_LABEL[entry.kind] || entry.kind} · ${HISTORY_DESTINATION_LABEL[entry.destination] || ""} · ${historyTimeLabel(entry.createdAt)}`;
  const actions = document.createElement("span");
  actions.className = "history-actions";
  main.append(title, meta, actions);

  // 分享图有完整原件，可以重新复制/下载/补存；其余只有缩略图，给定位类动作。
  if (entry.kind === "share-card" && entry.fileBlob) {
    actions.append(historyActionButton("复制", async (button) => {
      const blob = entry.fileBlob.type === "image/png"
        ? entry.fileBlob
        : await reencodeBlobToPng(entry.fileBlob);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      button.textContent = "已复制";
    }));
    actions.append(historyActionButton("下载", async (button) => {
      const url = historyObjectUrl(entry.fileBlob);
      await chrome.downloads.download({ url, filename: entry.filename || "推文分享图.png", saveAs: false });
      button.textContent = "已下载";
    }));
    if (entry.destination !== "eagle") {
      actions.append(historyActionButton("存 Eagle", async (button) => {
        const dataUrl = await blobToDataUrl(entry.fileBlob);
        const saved = await chrome.runtime.sendMessage({
          type: "SAVE_GENERATED_TO_EAGLE",
          dataUrl,
          historyId: entry.id,
          item: {
            name: entry.title || "推文分享图",
            website: entry.website || "",
            annotation: entry.text || "",
            ...shareEntrySource(entry)
          }
        });
        if (!saved?.ok) throw new Error(saved?.error || "Eagle 导入失败");
        button.textContent = "已保存";
        renderHistory();
      }));
    }
  } else if (entry.eagleItemIds?.length) {
    actions.append(historyActionButton("在 Eagle 中打开", async () => {
      await chrome.runtime.sendMessage({ type: "OPEN_EAGLE_ITEM", itemId: entry.eagleItemIds[0] });
    }));
  }
  if (entry.website) {
    actions.append(historyActionButton("原页", async () => {
      await chrome.tabs.create({ url: entry.website });
    }));
  }
  actions.append(historyActionButton("删除", async () => {
    // 只删插件侧的索引，Eagle 素材不受影响。
    await globalThis.EagleHistoryDB.deleteEntry(entry.id);
    renderHistory();
  }));

  item.append(thumb, main);
  return item;
}

function reencodeBlobToPng(blob) {
  return createImageBitmap(blob).then((bitmap) => {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    return canvas.convertToBlob({ type: "image/png" });
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function renderHistory() {
  if (!historyList) return;
  releaseHistoryUrls();
  try {
    const [entries, { count }] = await Promise.all([
      globalThis.EagleHistoryDB.listEntries({ limit: 20 }),
      globalThis.EagleHistoryDB.stats()
    ]);
    historySummary.textContent = count ? `共 ${count} 条 · 显示最近 ${entries.length} 条` : "还没有记录";
    if (!entries.length) {
      historyList.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "queue-empty";
      const strong = document.createElement("strong");
      strong.textContent = "还没有剪藏记录";
      const hint = document.createElement("p");
      hint.textContent = "保存媒体或生成分享图后，都会记录在这里。";
      empty.append(createEmptyMascot(), strong, hint);
      historyList.append(empty);
      return;
    }
    historyList.replaceChildren(...entries.map(buildHistoryItem));
  } catch (error) {
    historySummary.textContent = "无法读取记录";
    console.error(error);
  }
}

openHistoryPage?.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("history.html") });
});

document.querySelectorAll(".tab-button").forEach((button) => {
  button.addEventListener("click", () => {
    setActiveTab(button.dataset.tab);
    if (button.dataset.tab === "history") renderHistory();
    else releaseHistoryUrls();
  });
});

settingsButton.addEventListener("click", () => chrome.runtime.openOptionsPage());
allSettingsButton.addEventListener("click", () => chrome.runtime.openOptionsPage());

// 快捷偏好的展开状态属于 UI 状态而非用户偏好，放 storage.local 而不是 EagleSettings。
const QUICK_PREFS_KEY = "popupQuickPrefsOpen";
chrome.storage.local.get(QUICK_PREFS_KEY)
  .then((data) => { quickPreferences.open = Boolean(data?.[QUICK_PREFS_KEY]); })
  .catch(() => {});
quickPreferences.addEventListener("toggle", () => {
  chrome.storage.local.set({ [QUICK_PREFS_KEY]: quickPreferences.open }).catch(() => {});
});
saveModeSelect.addEventListener("change", updateSaveChoice);
quickSettingInputs.forEach((input) => {
  input.addEventListener("change", async () => {
    const key = input.dataset.quickSetting;
    const value = input.type === "checkbox" ? input.checked : input.value;
    input.disabled = true;
    try {
      const patch = { [key]: value };
      if (key === "stitchPreset" && QUICK_STITCH_PRESETS[value]) {
        Object.assign(patch, QUICK_STITCH_PRESETS[value]);
      }
      await settings.update(patch);
      setStatus("快捷偏好已保存。", "success");
    } catch (error) {
      setStatus(error.message || "设置保存失败。", "error");
    } finally {
      input.disabled = false;
    }
  });
});
quickDestinationButton.addEventListener("click", async () => {
  const next = settings.get().saveDestination === "browser" ? "eagle" : "browser";
  quickDestinationButton.disabled = true;
  try {
    await settings.update({ saveDestination: next });
    setStatus(next === "browser" ? "已切换为浏览器默认下载目录。" : "已切换为 Eagle 素材库。", "success");
  } catch (error) {
    setStatus(error.message || "保存目标切换失败。", "error");
  } finally {
    quickDestinationButton.disabled = false;
  }
});
scanPageButton.addEventListener("click", async () => {
  scanPageButton.disabled = true;
  setStatus("正在打开页面媒体采集面板…");
  try {
    const tab = await getActiveTab();
    const response = await sendToContent(tab, { type: "OPEN_PAGE_MEDIA_COLLECTOR" });
    if (!response?.ok) throw new Error(response?.error || "页面媒体扫描失败。");
    setStatus(`已扫描到 ${response.count || 0} 条媒体内容。`, "success");
    setTimeout(() => window.close(), 120);
  } catch (error) {
    setStatus(friendlyError(error.message || String(error)), "error");
    scanPageButton.disabled = false;
  }
});
eagleState.addEventListener("click", () => {
  if (settings.get().saveDestination === "browser") {
    chrome.downloads.showDefaultFolder();
    return;
  }
  checkEagle().catch((error) => setEagleState(false, error.message));
});

async function runSave(option, selectedImageUrls = null) {
  shared.playSaveBurst?.(saveButton);
  shared.prepareFeedbackAudio();
  setSaveState(primaryIcon, "busy");
  saveButton.classList.add("is-busy");
  saveButton.disabled = true;
  saveButton.querySelector(".primary-label").textContent = "正在加入保存队列";
  setStatus("正在读取当前页面的媒体与正文信息…");

  try {
    const tab = await getActiveTab();
    if (!SUPPORTED_SITE_PATTERN.test(tab.url || "")) {
      throw new Error("请在 X/Twitter、微博、小红书笔记、Bilibili 视频或 Hpoi 商品详情页使用此扩展。");
    }
    const isShareCard = option?.mode === "share-card";
    if (isShareCard) {
      saveButton.querySelector(".primary-label").textContent = "正在生成推文分享图";
      setStatus("正在排版推文正文与媒体预览…");
    }
    const exportMessage = { type: "EXPORT_CURRENT_POST" };
    if (option?.mode) exportMessage.mode = option.mode;
    if (option?.quality != null) exportMessage.quality = option.quality;
    if (option?.videoQuality) exportMessage.videoQuality = option.videoQuality;
    if (option?.requiresSelection) {
      exportMessage.selectedImageUrls = Array.isArray(selectedImageUrls) ? selectedImageUrls : [];
      if (!exportMessage.selectedImageUrls.length) throw new Error("请至少选择一张图片。");
    }
    const pendingResult = sendToContent(tab, exportMessage);
    if (settings.get().confirmBeforeSave) {
      setStatus(isShareCard ? "分享图面板正在当前网页生成。" : "确认面板已在当前网页打开。", "success");
      pendingResult.catch(() => {});
      setTimeout(() => window.close(), 120);
      return;
    }
    const result = await pendingResult;
    if (!result?.ok) throw new Error(result?.error || "保存失败。");
    setStatus(result.resultMessage || "媒体已保存。", "success");
    setSaveState(primaryIcon, "success");
    shared.playFeedbackSound("success");
    if (result.shareCard) {
      setTimeout(() => window.close(), 160);
      return;
    }
    if (settings.get().saveDestination === "eagle") setEagleState(true);
    setActiveTab("queue");
  } catch (error) {
    setStatus(friendlyError(error.message || String(error)), "error");
    setSaveState(primaryIcon, "error");
    shared.playFeedbackSound("error");
    if (settings.get().saveDestination === "eagle" && String(error.message || error).includes("Eagle")) setEagleState(false);
  } finally {
    saveButton.classList.remove("is-busy");
    updateSaveChoice();
    setTimeout(() => setSaveState(primaryIcon, "idle"), 640);
    refreshPageContext();
  }
}

saveButton.addEventListener("click", () => {
  const option = selectedSaveOption();
  // 需要选图的方式先打开统一选图面板，真正的保存由面板的保存回调触发。
  if (option?.requiresSelection) {
    openPopupImagePicker();
    return;
  }
  runSave(option);
});

pickImagesButton.addEventListener("click", openPopupImagePicker);

settings.ready.then((preferences) => applyPreferences(preferences));
settings.subscribe(applyPreferences);
refreshPageContext();

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "QUEUE_UPDATED") renderQueue(message.queue || []);
});

chrome.runtime.sendMessage({ type: "GET_QUEUE" })
  .then((response) => renderQueue(response?.queue || []))
  .catch(() => {});
