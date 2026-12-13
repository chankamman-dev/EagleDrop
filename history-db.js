// EagleDrop 剪藏历史数据层（plan 020）
//
// 记录结构：
// {
//   id: string,                 // crypto.randomUUID()
//   createdAt: number,          // Date.now()，主排序索引
//   kind: string,               // "image" | "video" | "gif" | "audio" | "share-card" | "page"
//   site: string,               // "x" | "weibo" | "xiaohongshu" | "bilibili" | "hpoi" | 域名
//   sourceKey: string,          // 与队列一致，用于「这条存过吗」
//   title: string,
//   author: string,
//   handle: string,
//   website: string,
//   text: string,               // 正文摘要，供搜索（截断 2000 字）
//   destination: string,        // "eagle" | "browser" | "none"（生成但未保存）
//   eagleItemIds: string[],
//   thumbBlob: Blob | null,     // WebP 宽 320，约 20KB
//   fileBlob: Blob | null,      // 仅自生成文件（分享图）保留完整原件
//   payload: object | null,     // 可重新渲染的原稿；站点媒体为 null
//   bytes: number,              // thumbBlob.size + fileBlob.size，用于体积上限
//   filename: string
// }
//
// 设计约束（见 plans/020）：
// - service worker 会被回收，**不持有长连接**：每次操作重新打开、用完即关。
// - Blob 直接存 IndexedDB，**不要**经 chrome.runtime.sendMessage 传递（会被 JSON 序列化丢失）。
// - 内容脚本跨源访问不到本库；历史 UI 只放在扩展页面（popup / history.html）。

const DB_NAME = "eagledrop-history";
const DB_VERSION = 1;
const STORE = "entries";
const META = "meta";
const STATS_KEY = "stats";

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt");
        store.createIndex("site", "site");
        store.createIndex("sourceKey", "sourceKey");
        store.createIndex("kind", "kind");
        store.createIndex("author", "author");
      }
      if (!db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("历史记录事务被中断。"));
  });
}

async function withDb(run) {
  const db = await openDb();
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

function textOf(value, limit) {
  return String(value ?? "").slice(0, limit);
}

function blobSize(blob) {
  return blob && typeof blob.size === "number" ? blob.size : 0;
}

function normalizeEntry(input) {
  const entry = input && typeof input === "object" ? input : {};
  const thumbBlob = entry.thumbBlob || null;
  const fileBlob = entry.fileBlob || null;
  return {
    id: String(entry.id || crypto.randomUUID()),
    createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
    kind: textOf(entry.kind || "image", 32),
    site: textOf(entry.site, 120),
    sourceKey: textOf(entry.sourceKey, 200),
    title: textOf(entry.title, 200),
    author: textOf(entry.author, 120),
    handle: textOf(entry.handle, 120),
    website: textOf(entry.website, 2000),
    text: textOf(entry.text, 2000),
    destination: ["eagle", "browser", "none"].includes(entry.destination) ? entry.destination : "none",
    eagleItemIds: Array.isArray(entry.eagleItemIds)
      ? entry.eagleItemIds.map((id) => String(id)).filter(Boolean).slice(0, 40)
      : [],
    thumbBlob,
    fileBlob,
    payload: entry.payload && typeof entry.payload === "object" ? entry.payload : null,
    bytes: blobSize(thumbBlob) + blobSize(fileBlob),
    filename: textOf(entry.filename, 300)
  };
}

function readStats(store) {
  return requestResult(store.get(STATS_KEY)).then((value) => ({
    key: STATS_KEY,
    count: Number.isFinite(value?.count) ? value.count : 0,
    bytes: Number.isFinite(value?.bytes) ? value.bytes : 0
  }));
}

/**
 * 写入一条记录，并按上限淘汰最早的记录。
 * limits 由调用方（background.js）从 EagleSettings 读入后传进来——
 * 本模块不依赖 EagleSettings，才能在 tests/history-db.html 里独立跑。
 */
export async function addEntry(rawEntry, limits = {}) {
  const entry = normalizeEntry(rawEntry);
  await withDb(async (db) => {
    const tx = db.transaction([STORE, META], "readwrite");
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    const previous = await requestResult(store.get(entry.id));
    const stats = await readStats(meta);
    store.put(entry);
    meta.put({
      key: STATS_KEY,
      count: stats.count + (previous ? 0 : 1),
      bytes: stats.bytes - (previous?.bytes || 0) + entry.bytes
    });
    await transactionDone(tx);
  });
  await evict(limits);
  return entry.id;
}

/** 回填已有记录的字段（如生成后才保存到 Eagle）。找不到返回 false。 */
export async function patchEntry(id, patch = {}) {
  if (!id) return false;
  return withDb(async (db) => {
    const tx = db.transaction([STORE, META], "readwrite");
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    const existing = await requestResult(store.get(String(id)));
    if (!existing) {
      tx.abort();
      return false;
    }
    const merged = normalizeEntry({ ...existing, ...patch, id: existing.id, createdAt: existing.createdAt });
    const stats = await readStats(meta);
    store.put(merged);
    meta.put({ key: STATS_KEY, count: stats.count, bytes: stats.bytes - existing.bytes + merged.bytes });
    await transactionDone(tx);
    return true;
  }).catch(() => false);
}

export async function getEntry(id) {
  if (!id) return null;
  return withDb(async (db) => {
    const tx = db.transaction(STORE, "readonly");
    return requestResult(tx.objectStore(STORE).get(String(id)));
  });
}

/**
 * 按时间倒序列出记录。
 * query 在游标遍历时对 title/author/text/handle 做包含匹配——
 * IndexedDB 没有全文索引，但上限 5000 条的一次遍历只有几十毫秒，
 * 不值得为此维护额外的索引结构。
 */
export async function listEntries({ query = "", kind = "", site = "", limit = 60, before = 0 } = {}) {
  const needle = String(query || "").trim().toLowerCase();
  const max = Math.max(1, Math.min(500, Number(limit) || 60));
  return withDb(async (db) => {
    const tx = db.transaction(STORE, "readonly");
    const index = tx.objectStore(STORE).index("createdAt");
    const range = before ? IDBKeyRange.upperBound(before, true) : null;
    const output = [];
    return new Promise((resolve, reject) => {
      const request = index.openCursor(range, "prev");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || output.length >= max) {
          resolve(output);
          return;
        }
        const value = cursor.value;
        const kindOk = !kind || value.kind === kind;
        const siteOk = !site || value.site === site;
        const queryOk = !needle
          || `${value.title} ${value.author} ${value.handle} ${value.text}`.toLowerCase().includes(needle);
        if (kindOk && siteOk && queryOk) output.push(value);
        cursor.continue();
      };
    });
  });
}

/** 「这条存过吗」：返回该 sourceKey 最近的一条，没有则 null。 */
export async function findBySourceKey(sourceKey) {
  const key = String(sourceKey || "");
  if (!key) return null;
  return withDb(async (db) => {
    const tx = db.transaction(STORE, "readonly");
    const matches = await requestResult(tx.objectStore(STORE).index("sourceKey").getAll(key));
    if (!Array.isArray(matches) || !matches.length) return null;
    return matches.sort((a, b) => b.createdAt - a.createdAt)[0];
  });
}

export async function deleteEntry(id) {
  if (!id) return false;
  return withDb(async (db) => {
    const tx = db.transaction([STORE, META], "readwrite");
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    const existing = await requestResult(store.get(String(id)));
    if (!existing) {
      tx.abort();
      return false;
    }
    const stats = await readStats(meta);
    store.delete(String(id));
    meta.put({
      key: STATS_KEY,
      count: Math.max(0, stats.count - 1),
      bytes: Math.max(0, stats.bytes - existing.bytes)
    });
    await transactionDone(tx);
    return true;
  }).catch(() => false);
}

export async function clearAll() {
  return withDb(async (db) => {
    const tx = db.transaction([STORE, META], "readwrite");
    tx.objectStore(STORE).clear();
    tx.objectStore(META).put({ key: STATS_KEY, count: 0, bytes: 0 });
    await transactionDone(tx);
    return true;
  });
}

export async function stats() {
  return withDb(async (db) => {
    const tx = db.transaction(META, "readonly");
    const value = await requestResult(tx.objectStore(META).get(STATS_KEY));
    return {
      count: Number.isFinite(value?.count) ? value.count : 0,
      bytes: Number.isFinite(value?.bytes) ? value.bytes : 0
    };
  });
}

/** 从 entries 重算 meta.stats，用于修复可能的计数漂移。 */
export async function rebuildStats() {
  return withDb(async (db) => {
    const tx = db.transaction([STORE, META], "readwrite");
    const all = await requestResult(tx.objectStore(STORE).getAll());
    const count = all.length;
    const bytes = all.reduce((sum, item) => sum + (Number.isFinite(item.bytes) ? item.bytes : 0), 0);
    tx.objectStore(META).put({ key: STATS_KEY, count, bytes });
    await transactionDone(tx);
    return { count, bytes };
  });
}

/**
 * 三条上限依次生效：保留天数 → 条数 → 体积。
 * 淘汰按 createdAt 升序，**不区分是否已存 Eagle**——
 * 历史只是索引，删除它不影响 Eagle 素材。
 */
export async function evict(limits = {}) {
  const maxCount = Number.isFinite(limits.maxCount) ? limits.maxCount : 0;
  const maxBytes = Number.isFinite(limits.maxBytes) ? limits.maxBytes : 0;
  const retentionDays = Number.isFinite(limits.retentionDays) ? limits.retentionDays : 0;
  if (!maxCount && !maxBytes && !retentionDays) return { removed: 0 };

  return withDb(async (db) => {
    const tx = db.transaction([STORE, META], "readwrite");
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    const index = store.index("createdAt");
    const ordered = await requestResult(index.getAll());
    let count = ordered.length;
    let bytes = ordered.reduce((sum, item) => sum + (Number.isFinite(item.bytes) ? item.bytes : 0), 0);
    const cutoff = retentionDays ? Date.now() - retentionDays * 86400000 : 0;
    let removed = 0;

    for (const item of ordered) {
      const tooOld = cutoff && item.createdAt < cutoff;
      const overCount = maxCount && count > maxCount;
      const overBytes = maxBytes && bytes > maxBytes;
      if (!tooOld && !overCount && !overBytes) break;
      store.delete(item.id);
      count -= 1;
      bytes -= Number.isFinite(item.bytes) ? item.bytes : 0;
      removed += 1;
    }

    meta.put({ key: STATS_KEY, count: Math.max(0, count), bytes: Math.max(0, bytes) });
    await transactionDone(tx);
    return { removed };
  }).catch(() => ({ removed: 0 }));
}

// popup / history 页以 <script type="module"> 加载后直接取用；
// background.js 走 import。内容脚本跨源访问不到，也不需要。
globalThis.EagleHistoryDB = {
  addEntry,
  patchEntry,
  getEntry,
  listEntries,
  findBySourceKey,
  deleteEntry,
  clearAll,
  stats,
  rebuildStats,
  evict
};
