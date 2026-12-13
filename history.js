// 剪藏记录独立页（plan 021）。
// 直接读 IndexedDB —— Blob 不能经 chrome.runtime.sendMessage 传递（会被 JSON 序列化丢掉）。
const db = globalThis.EagleHistoryDB;
const settings = globalThis.EagleSettings;

const grid = document.querySelector("#grid");
const headerSummary = document.querySelector("#headerSummary");
const searchInput = document.querySelector("#searchInput");
const kindChips = document.querySelector("#kindChips");
const siteFilter = document.querySelector("#siteFilter");
const emptyState = document.querySelector("#emptyState");
const sentinel = document.querySelector("#loadMoreSentinel");
const bulkBar = document.querySelector("#bulkBar");
const bulkCount = document.querySelector("#bulkCount");
const selectModeButton = document.querySelector("#selectModeButton");
const lightbox = document.querySelector("#lightbox");
const lightboxImage = document.querySelector("#lightboxImage");
const lightboxTitle = document.querySelector("#lightboxTitle");
const lightboxMeta = document.querySelector("#lightboxMeta");
const lightboxText = document.querySelector("#lightboxText");
const lightboxActions = document.querySelector("#lightboxActions");
const lightboxClose = document.querySelector("#lightboxClose");

const PAGE_SIZE = 60;
const KIND_LABEL = {
  "share-card": "分享图", image: "图片", video: "视频",
  gif: "GIF", audio: "音频", page: "网页"
};
const DESTINATION_LABEL = { eagle: "已存 Eagle", browser: "已下载", none: "仅生成" };

const state = { query: "", kind: "", site: "", before: 0, loading: false, exhausted: false };
const loaded = new Map();          // id -> entry
const selection = new Set();
let selectMode = false;
let objectUrls = [];
// 请求令牌：筛选变化时自增。异步返回后令牌不匹配说明条件已经变了，
// 直接丢弃这批结果——否则慢的旧请求会覆盖快的新请求，UI 显示过期数据。
let requestToken = 0;

function releaseObjectUrls() {
  objectUrls.forEach((url) => URL.revokeObjectURL(url));
  objectUrls = [];
}

function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  objectUrls.push(url);
  return url;
}

function timeLabel(timestamp) {
  const diff = Date.now() - timestamp;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
  return new Date(timestamp).toLocaleDateString("zh-CN");
}

function formatBytes(bytes) {
  if (!bytes) return "0 MB";
  const megabytes = bytes / 1024 / 1024;
  return megabytes < 1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${megabytes.toFixed(1)} MB`;
}

function actionButton(label, onClick, className = "ghost-button") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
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

function reencodeToPng(blob) {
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

// 标签由后台按站点生成并套用设置页的模板。站点优先取卡片自己的：
// 1.47.0 之前的记录 entry.site 一律是 "x"，微博 / Reddit 的图要靠 payload 认回来。
function shareEntrySource(entry) {
  const card = entry.payload?.cards?.[0] || entry.payload || {};
  return {
    site: card.site || entry.site || "x",
    kind: card.kind || "",
    group: Boolean(entry.payload?.group),
    author: entry.author || card.authorName || ""
  };
}

async function saveEntryToEagle(entry) {
  if (!entry.fileBlob) throw new Error("这条记录没有保留原件。");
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
  return saved;
}

function buildCard(entry) {
  const card = document.createElement("article");
  card.className = "card";
  card.dataset.id = entry.id;

  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "card-check";
  check.hidden = !selectMode;
  check.checked = selection.has(entry.id);
  check.addEventListener("click", (event) => event.stopPropagation());
  check.addEventListener("change", () => {
    if (check.checked) selection.add(entry.id);
    else selection.delete(entry.id);
    card.classList.toggle("is-selected", check.checked);
    updateBulkBar();
  });

  const thumb = document.createElement("div");
  thumb.className = "card-thumb";
  if (entry.thumbBlob) {
    const img = document.createElement("img");
    img.src = objectUrl(entry.thumbBlob);
    img.alt = "";
    img.loading = "lazy";
    thumb.append(img);
  } else {
    thumb.classList.add("is-empty");
  }

  const body = document.createElement("div");
  body.className = "card-body";
  const title = document.createElement("div");
  title.className = "card-title";
  title.textContent = entry.title || "未命名内容";
  title.title = entry.title || "";
  const meta = document.createElement("div");
  meta.className = "card-meta";
  meta.textContent = [entry.author, timeLabel(entry.createdAt)].filter(Boolean).join(" · ");
  const badges = document.createElement("div");
  badges.className = "card-badges";
  const kindBadge = document.createElement("span");
  kindBadge.className = "badge";
  kindBadge.textContent = KIND_LABEL[entry.kind] || entry.kind;
  const destBadge = document.createElement("span");
  destBadge.className = `badge ${entry.destination === "eagle" ? "is-eagle" : entry.destination === "none" ? "is-none" : ""}`.trim();
  destBadge.textContent = DESTINATION_LABEL[entry.destination] || entry.destination;
  badges.append(kindBadge, destBadge);
  body.append(title, meta, badges);

  card.append(check, thumb, body);
  card.addEventListener("click", () => {
    if (selectMode) {
      check.checked = !check.checked;
      check.dispatchEvent(new Event("change"));
      return;
    }
    openLightbox(entry);
  });
  return card;
}

function updateBulkBar() {
  bulkBar.hidden = !selectMode;
  bulkCount.textContent = `已选择 ${selection.size} 条`;
}

async function refreshSummary() {
  try {
    const { count, bytes } = await db.stats();
    headerSummary.textContent = count
      ? `共 ${count} 条 · 占用 ${formatBytes(bytes)}`
      : "还没有任何记录";
  } catch (_error) {
    headerSummary.textContent = "无法读取统计";
  }
}

// 供测试等待"当前这次加载已结算"，避免用固定 sleep 猜时序。
function loadPage(reset = false) {
  const pending = loadPageInner(reset);
  globalThis.__historyPending = pending;
  return pending;
}

async function loadPageInner(reset = false) {
  // 重置（筛选变化）永远不能被"正在加载"挡掉，否则新条件会被静默丢弃、
  // UI 停留在上一次的结果。只有追加下一页时才需要防重入。
  if (state.loading && !reset) return;
  if (reset) {
    requestToken += 1;
    state.before = 0;
    state.exhausted = false;
    loaded.clear();
    releaseObjectUrls();
    grid.replaceChildren();
  }
  if (state.exhausted) return;
  const token = requestToken;
  state.loading = true;
  try {
    const entries = await db.listEntries({
      query: state.query,
      kind: state.kind,
      site: state.site,
      limit: PAGE_SIZE,
      before: state.before
    });
    if (token !== requestToken) return;   // 条件已变，丢弃这批过期结果
    if (entries.length < PAGE_SIZE) state.exhausted = true;
    if (entries.length) {
      state.before = entries[entries.length - 1].createdAt;
      const fragment = document.createDocumentFragment();
      for (const entry of entries) {
        if (loaded.has(entry.id)) continue;   // 游标边界同 createdAt 时可能重复
        loaded.set(entry.id, entry);
        fragment.append(buildCard(entry));
      }
      grid.append(fragment);
    }
    emptyState.hidden = loaded.size > 0;
  } catch (error) {
    console.error(error);
    headerSummary.textContent = "读取记录失败";
  } finally {
    if (token === requestToken) state.loading = false;
  }
}

// ---------- 大图预览 ----------

function openLightbox(entry) {
  lightboxTitle.textContent = entry.title || "未命名内容";
  lightboxMeta.textContent = [
    KIND_LABEL[entry.kind] || entry.kind,
    DESTINATION_LABEL[entry.destination],
    entry.author,
    new Date(entry.createdAt).toLocaleString("zh-CN")
  ].filter(Boolean).join(" · ");
  lightboxText.textContent = entry.text || "";
  const preview = entry.fileBlob || entry.thumbBlob;
  lightboxImage.src = preview ? objectUrl(preview) : "";
  lightboxImage.hidden = !preview;

  lightboxActions.replaceChildren();
  if (entry.fileBlob) {
    lightboxActions.append(actionButton("复制图片", async (button) => {
      const blob = entry.fileBlob.type === "image/png" ? entry.fileBlob : await reencodeToPng(entry.fileBlob);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      button.textContent = "已复制";
    }));
    lightboxActions.append(actionButton("下载", async (button) => {
      await chrome.downloads.download({
        url: objectUrl(entry.fileBlob),
        filename: entry.filename || "推文分享图.png",
        saveAs: false
      });
      button.textContent = "已下载";
    }));
    if (entry.destination !== "eagle") {
      lightboxActions.append(actionButton("补存 Eagle", async (button) => {
        await saveEntryToEagle(entry);
        button.textContent = "已保存";
        await reloadAll();
      }));
    }
  }
  // 020 保留 payload 的兑现点：用当前主题/设置重新渲染旧卡片。
  if (entry.kind === "share-card" && entry.payload) {
    // 018 起 payload 有两种形态：单卡是推文对象本身，长图是 { group, cards }。
    // 当成单卡发过去只会渲染出一张空卡，所以先看有没有 group 标记。
    const group = entry.payload.group;
    lightboxActions.append(actionButton("用当前样式重新生成", async (button) => {
      const rendered = await chrome.runtime.sendMessage(group
        ? { type: "RENDER_TWEET_GROUP_CARD", cards: entry.payload.cards || [], group }
        : { type: "RENDER_TWEET_SHARE_CARD", card: entry.payload });
      if (!rendered?.ok) throw new Error(rendered?.error || "重新生成失败");
      button.textContent = "已生成新记录";
      await reloadAll();
    }));
  }
  if (entry.eagleItemIds?.length) {
    lightboxActions.append(actionButton("在 Eagle 中打开", async () => {
      await chrome.runtime.sendMessage({ type: "OPEN_EAGLE_ITEM", itemId: entry.eagleItemIds[0] });
    }));
  }
  if (entry.website) {
    lightboxActions.append(actionButton("打开原页", async () => {
      await chrome.tabs.create({ url: entry.website });
    }));
  }
  lightboxActions.append(actionButton("删除记录", async () => {
    // 只删插件侧索引，Eagle 素材不受影响。
    await db.deleteEntry(entry.id);
    closeLightbox();
    await reloadAll();
  }, "danger-button"));

  lightbox.hidden = false;
}

function closeLightbox() {
  lightbox.hidden = true;
  lightboxImage.src = "";
}

async function reloadAll() {
  await loadPage(true);
  await refreshSummary();
  await refreshSiteOptions();
}

async function refreshSiteOptions() {
  try {
    // 站点选项从已加载的记录里归纳；上限 5000 条时全量扫描也只有几十毫秒。
    const all = await db.listEntries({ limit: 500 });
    const sites = [...new Set(all.map((entry) => entry.site).filter(Boolean))].sort();
    const current = siteFilter.value;
    siteFilter.replaceChildren();
    const allOption = document.createElement("option");
    allOption.value = "";
    allOption.textContent = "全部站点";
    siteFilter.append(allOption);
    for (const site of sites) {
      const option = document.createElement("option");
      option.value = site;
      option.textContent = site;
      siteFilter.append(option);
    }
    if (sites.includes(current)) siteFilter.value = current;
  } catch (_error) {
    // 站点筛选是锦上添花，失败时保持"全部站点"即可。
  }
}

// ---------- 事件绑定 ----------

let searchTimer = null;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = searchInput.value.trim();
    loadPage(true);
  }, 200);
});

kindChips.addEventListener("click", (event) => {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  kindChips.querySelectorAll(".chip").forEach((item) => item.classList.toggle("is-active", item === chip));
  state.kind = chip.dataset.kind || "";
  loadPage(true);
});

siteFilter.addEventListener("change", () => {
  state.site = siteFilter.value;
  loadPage(true);
});

selectModeButton.addEventListener("click", () => {
  selectMode = !selectMode;
  selectModeButton.classList.toggle("is-active", selectMode);
  selectModeButton.textContent = selectMode ? "退出批量" : "批量选择";
  if (!selectMode) selection.clear();
  grid.querySelectorAll(".card").forEach((card) => {
    const check = card.querySelector(".card-check");
    check.hidden = !selectMode;
    if (!selectMode) {
      check.checked = false;
      card.classList.remove("is-selected");
    }
  });
  updateBulkBar();
});

document.querySelector("#bulkCancel").addEventListener("click", () => selectModeButton.click());

document.querySelector("#bulkSelectAll").addEventListener("click", () => {
  grid.querySelectorAll(".card").forEach((card) => {
    const check = card.querySelector(".card-check");
    if (!check.checked) {
      check.checked = true;
      check.dispatchEvent(new Event("change"));
    }
  });
});

document.querySelector("#bulkDelete").addEventListener("click", async (event) => {
  if (!selection.size) return;
  if (!confirm(`确定删除所选的 ${selection.size} 条记录吗？这不会删除 Eagle 中的素材。`)) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    for (const id of [...selection]) await db.deleteEntry(id);
    selection.clear();
    await reloadAll();
  } finally {
    button.disabled = false;
    updateBulkBar();
  }
});

document.querySelector("#bulkSaveEagle").addEventListener("click", async (event) => {
  if (!selection.size) return;
  const button = event.currentTarget;
  button.disabled = true;
  let failed = 0;
  try {
    for (const id of [...selection]) {
      const entry = loaded.get(id);
      if (!entry?.fileBlob || entry.destination === "eagle") continue;
      try {
        await saveEntryToEagle(entry);
      } catch (_error) {
        failed += 1;
      }
    }
    selection.clear();
    await reloadAll();
    if (failed) headerSummary.textContent = `${failed} 条补存失败，其余已完成`;
  } finally {
    button.disabled = false;
    updateBulkBar();
  }
});

document.querySelector("#settingsLink").addEventListener("click", () => chrome.runtime.openOptionsPage());

lightboxClose.addEventListener("click", closeLightbox);
lightbox.addEventListener("click", (event) => {
  if (event.target === lightbox) closeLightbox();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !lightbox.hidden) closeLightbox();
});

// 滚动到底加载下一页——不一次性 getAll()，避免把所有 Blob 读进内存。
new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting)) loadPage(false);
}, { rootMargin: "300px" }).observe(sentinel);

function applyTheme(values) {
  const dark = values.themeMode === "dark"
    || (values.themeMode === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

settings?.ready.then(applyTheme).catch(() => {});
settings?.subscribe(applyTheme);

updateBulkBar();
// 只初始化一次——重复调用会让两次 reloadAll 并发，互相干扰筛选状态。
globalThis.__historyPageReady = reloadAll().then(() => true);
