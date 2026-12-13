(() => {
  if (globalThis.EagleSettings) return;

  const SYNC_KEY = "preferences";
  const LOCAL_KEY = "connectionPreferences";
  const LOCAL_FIELDS = new Set(["eaglePort"]);

  const DEFAULTS = Object.freeze({
    schemaVersion: 7,
    saveDestination: "eagle",
    eaglePort: 41595,
    jpegQuality: 95,
    maxCanvasWidth: 8192,
    maxCanvasHeight: 30000,
    maxCanvasMegapixels: 80,
    maxImportMegabytes: 400,
    confirmBeforeSave: false,
    stitchPreset: "compact",
    stitchWidth: "auto",
    stitchCustomWidth: 1080,
    stitchGap: 0,
    stitchPadding: 0,
    stitchBackground: "transparent",
    stitchFormat: "auto",
    stitchOverflow: "scale",
    stitchSplitHeight: 24000,
    stitchRadius: 0,
    xTextMode: "translated",
    showShareWatermark: true,
    shareBodyFontSize: 36,
    shareExportScale: 2,
    shareFormat: "png",
    shareTheme: "light",
    shareBackground: "gradient",
    shareBackgroundColor: "#f2f3f7",
    showShareMetrics: true,
    showShareTranslationLabel: true,
    shareAspect: "auto",
    showShareQrCode: false,
    // 保存到 Eagle 时自动追加的标签模板（见 background.js resolveSaveTags）。
    // 加键不需要 bump schemaVersion：缺的键由 normalize() 补默认值。
    keepBuiltinTags: true,
    saveTagsAll: "",
    saveTagsX: "",
    saveTagsWeibo: "",
    saveTagsXiaohongshu: "",
    saveTagsBilibili: "",
    saveTagsHpoi: "",
    saveTagsReddit: "",
    saveTagsWeb: "",
    clipHistoryEnabled: true,
    clipHistoryLimit: 500,
    clipHistoryMaxMegabytes: 1024,
    clipHistoryRetentionDays: 0,
    showVideoQualityMenu: true,
    feedbackSound: true,
    themeMode: "auto",
    motionMode: "full",
    panelPosition: "bottom-right",
    collectorViewMode: "grid",
    collectorGridColumns: 4,
    collectorImageMode: "stitch",
    completedRetentionSeconds: 15,
    showThumbnails: true,
    queueHistoryLimit: 24
  });

  const ENUMS = {
    saveDestination: new Set(["eagle", "browser"]),
    xTextMode: new Set(["original", "translated", "bilingual"]),
    themeMode: new Set(["auto", "light", "dark"]),
    motionMode: new Set(["full", "reduced", "system"]),
    panelPosition: new Set(["bottom-right", "bottom-left"]),
    collectorViewMode: new Set(["grid", "list"]),
    collectorImageMode: new Set(["stitch", "separate"]),
    stitchPreset: new Set(["compact", "card", "dark", "custom"]),
    stitchWidth: new Set(["auto", "1080", "1440", "2160", "custom"]),
    stitchFormat: new Set(["auto", "jpeg", "png"]),
    stitchOverflow: new Set(["scale", "split", "error"]),
    shareFormat: new Set(["png", "webp", "jpeg"]),
    shareTheme: new Set(["light", "dark", "auto"]),
    shareBackground: new Set(["gradient", "solid", "transparent", "none"]),
    shareAspect: new Set(["auto", "1:1", "4:5"])
  };

  const NUMBER_RANGES = {
    eaglePort: [1024, 65535],
    jpegQuality: [70, 100],
    maxCanvasWidth: [1024, 16384],
    maxCanvasHeight: [5000, 60000],
    maxCanvasMegapixels: [20, 160],
    maxImportMegabytes: [50, 800],
    stitchCustomWidth: [480, 4096],
    stitchGap: [0, 64],
    stitchPadding: [0, 96],
    stitchSplitHeight: [5000, 30000],
    stitchRadius: [0, 48],
    completedRetentionSeconds: [3, 60],
    queueHistoryLimit: [8, 60],
    collectorGridColumns: [2, 6],
    shareExportScale: [1, 2],
    shareBodyFontSize: [28, 52],
    clipHistoryLimit: [50, 5000],
    clipHistoryMaxMegabytes: [128, 8192],
    clipHistoryRetentionDays: [0, 365]
  };

  // 自由文本键：只做类型与长度兜底，内容由使用方解析。
  const TEXT_LIMITS = {
    saveTagsAll: 500,
    saveTagsX: 500,
    saveTagsWeibo: 500,
    saveTagsXiaohongshu: 500,
    saveTagsBilibili: 500,
    saveTagsHpoi: 500,
    saveTagsReddit: 500,
    saveTagsWeb: 500
  };

  let current = { ...DEFAULTS };
  const listeners = new Set();

  function normalizeValue(key, value) {
    if (!(key in DEFAULTS)) return undefined;
    if (key === "schemaVersion") return DEFAULTS.schemaVersion;
    if (ENUMS[key]) return ENUMS[key].has(value) ? value : DEFAULTS[key];
    if (NUMBER_RANGES[key]) {
      const number = Number(value);
      const [min, max] = NUMBER_RANGES[key];
      return Number.isFinite(number)
        ? Math.round(Math.max(min, Math.min(max, number)))
        : DEFAULTS[key];
    }
    if (TEXT_LIMITS[key]) return typeof value === "string" ? value.slice(0, TEXT_LIMITS[key]) : DEFAULTS[key];
    if (typeof DEFAULTS[key] === "boolean") return Boolean(value);
    return value;
  }

  function normalize(values = {}) {
    const migrated = { ...values };
    if (!Object.prototype.hasOwnProperty.call(migrated, "xTextMode")
      && Object.prototype.hasOwnProperty.call(migrated, "preferChineseTranslation")) {
      migrated.xTextMode = migrated.preferChineseTranslation === false ? "original" : "translated";
    }
    // schema 7（plan 028）：分享图默认倍率 1× → 2×，1080px 上中文正文笔画粗细不匀。
    // 7 之前 schemaVersion 从不落库，而 update() 会把每个键都写进去，
    // 所以旧存档里的 shareExportScale: 1 分不清是用户选的还是顺手写进去的默认值——一律抬到 2。
    // 7 起 schemaVersion 随 update() 落库，此后显式选的 1× 不会再被改写。
    if ((Number(migrated.schemaVersion) || 0) < 7 && Number(migrated.shareExportScale) === 1) {
      migrated.shareExportScale = 2;
    }
    const output = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      if (Object.prototype.hasOwnProperty.call(migrated, key)) {
        output[key] = normalizeValue(key, migrated[key]);
      }
    }
    return output;
  }

  function emit() {
    const snapshot = { ...current };
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (error) {
        console.error("Eagle settings listener failed", error);
      }
    });
  }

  async function load() {
    const [syncData, localData] = await Promise.all([
      chrome.storage.sync.get(SYNC_KEY),
      chrome.storage.local.get(LOCAL_KEY)
    ]);
    current = normalize({
      ...(syncData[SYNC_KEY] || {}),
      ...(localData[LOCAL_KEY] || {})
    });
    emit();
    return { ...current };
  }

  const ready = load().catch((error) => {
    console.warn("无法读取扩展设置，已使用默认值。", error);
    return { ...current };
  });

  async function update(patch = {}) {
    await ready;
    const next = normalize({ ...current, ...patch });
    const syncValues = {};
    const localValues = {};
    for (const [key, value] of Object.entries(next)) {
      (LOCAL_FIELDS.has(key) ? localValues : syncValues)[key] = value;
    }
    await Promise.all([
      chrome.storage.sync.set({ [SYNC_KEY]: syncValues }),
      chrome.storage.local.set({ [LOCAL_KEY]: localValues })
    ]);
    current = next;
    emit();
    return { ...current };
  }

  async function reset() {
    await Promise.all([
      chrome.storage.sync.remove(SYNC_KEY),
      chrome.storage.local.remove(LOCAL_KEY)
    ]);
    current = { ...DEFAULTS };
    emit();
    return { ...current };
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if ((areaName === "sync" && changes[SYNC_KEY])
      || (areaName === "local" && changes[LOCAL_KEY])) {
      load().catch(() => {});
    }
  });

  globalThis.EagleSettings = Object.freeze({
    DEFAULTS,
    ready,
    get: () => ({ ...current }),
    update,
    reset,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  });
})();
