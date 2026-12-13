// 页面采集 provider 协议见 docs/provider-protocol.md。
// 新增站点适配器时请对照该文档，不要只参考单个现有实现——
(() => {
  if (globalThis.EaglePageCollector) return;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;
  const settings = () => globalThis.EagleSettings;
  // 采集上限；超出后优先淘汰"最早且未勾选"的条目，避免静默丢掉用户的选择。
  const MAX_ITEMS = 400;
  const MIN_COLUMNS = 2;
  const MAX_COLUMNS = 6;
  const FILTERS = [
    { value: "all", label: "全部", match: () => true },
    { value: "images", label: "图片", match: (item) => item.imageCount > 0 },
    { value: "videos", label: "视频/GIF", match: (item) => item.videoCount + item.gifCount > 0 },
    { value: "audio", label: "音频", match: (item) => item.audioCount > 0 }
  ];

  let registeredProvider = null;
  let activePanel = null;
  let keydownHandler = null;
  let feedObserver = null;
  let autoScanTimer = null;
  let activeLightbox = null;
  let probeObserverRef = null;
  // 视图偏好在面板之间保持，并写回设置。
  let viewMode = "grid";
  let gridColumns = 4;
  let imageMode = "stitch";
  settings()?.ready?.then(() => {
    const values = settings()?.get?.() || {};
    viewMode = values.collectorViewMode === "list" ? "list" : "grid";
    gridColumns = clampColumns(values.collectorGridColumns);
    imageMode = values.collectorImageMode === "separate" ? "separate" : "stitch";
  }).catch(() => {});

  function clampColumns(value) {
    const number = Math.round(Number(value) || 0);
    if (!Number.isFinite(number) || !number) return 4;
    return Math.max(MIN_COLUMNS, Math.min(MAX_COLUMNS, number));
  }

  function motionEnabled() {
    const mode = activePanel?.dataset.motion || "full";
    if (mode === "reduced") return false;
    if (mode !== "system") return true;
    return !globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  }

  // 曲线从 CSS token 读，别在 JS 里再抄一份字面量（plan 001）。
  // content.css 顶部的 :root 块挂在宿主页面的根元素上，这里读得到；
  // 读不到时（样式还没注入、或站点做了极端隔离）退回同值的字面量。
  const EASE_OUT_FALLBACK = "cubic-bezier(0.23, 1, 0.32, 1)";
  function easing(name = "--eagle-ease-out", fallback = EASE_OUT_FALLBACK) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  }

  function animateOnce(element, keyframes, options) {
    if (!motionEnabled() || typeof element?.animate !== "function") return null;
    try {
      return element.animate(keyframes, options);
    } catch (_error) {
      return null;
    }
  }

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return "";
    if (value < 1024) return `${value} B`;
    const units = ["KB", "MB", "GB"];
    let scaled = value / 1024;
    let index = 0;
    while (scaled >= 1024 && index < units.length - 1) {
      scaled /= 1024;
      index += 1;
    }
    return `${scaled >= 100 ? Math.round(scaled) : Number(scaled.toFixed(1))} ${units[index]}`;
  }

  function formatDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return "";
    const total = Math.round(value);
    const minutes = Math.floor(total / 60);
    const rest = String(total % 60).padStart(2, "0");
    if (minutes < 60) return `${minutes}:${rest}`;
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${rest}`;
  }

  function formatFromType(type) {
    const subtype = String(type || "").split(";")[0].split("/")[1] || "";
    if (!subtype) return "";
    const normalized = subtype.replace(/^x-/, "").toUpperCase();
    return normalized === "JPEG" ? "JPG" : normalized === "QUICKTIME" ? "MOV" : normalized.slice(0, 5);
  }

  function mediaSummary(item) {
    const parts = [];
    if (item.imageCount) parts.push(`${item.imageCount} 张图片`);
    if (item.videoCount) parts.push(`${item.videoCount} 个视频`);
    if (item.gifCount) parts.push(`${item.gifCount} 个 GIF`);
    if (item.audioCount) parts.push(`${item.audioCount} 段音频`);
    return parts.join(" · ") || "媒体内容";
  }

  function mediaGlyph(item) {
    if (item.audioCount) return "♪";
    if (item.videoCount || item.gifCount) return "▶";
    return "▧";
  }

  function badgeText(item) {
    if (item.gifCount) return "GIF";
    if (item.videoCount) return "▶";
    if (item.audioCount) return "♪";
    return item.imageCount > 1 ? String(item.imageCount) : "";
  }

  function routeKeyOf(provider) {
    if (typeof provider?.routeKey === "function") {
      try {
        return String(provider.routeKey());
      } catch (_error) {
        // provider 计算失败时退回默认路径。
      }
    }
    return location.pathname;
  }

  function normalizeItems(items) {
    const unique = new Map();
    for (const source of Array.isArray(items) ? items : []) {
      if (!source?.id || unique.has(String(source.id))) continue;
      const item = {
        id: String(source.id),
        title: String(source.title || "媒体帖子").replace(/\s+/g, " ").trim(),
        subtitle: String(source.subtitle || "").replace(/\s+/g, " ").trim(),
        thumbnail: String(source.thumbnail || ""),
        imageCount: Math.max(0, Number(source.imageCount) || 0),
        videoCount: Math.max(0, Number(source.videoCount) || 0),
        gifCount: Math.max(0, Number(source.gifCount) || 0),
        audioCount: Math.max(0, Number(source.audioCount) || 0),
        website: String(source.website || ""),
        // 以下为可选的展示信息，provider 能免费拿到多少就给多少。
        format: String(source.format || "").toUpperCase().slice(0, 5),
        sizeBytes: Math.max(0, Number(source.sizeBytes) || 0),
        width: Math.max(0, Math.round(Number(source.width) || 0)),
        height: Math.max(0, Math.round(Number(source.height) || 0)),
        duration: Math.max(0, Number(source.duration) || 0)
      };
      if (item.imageCount || item.videoCount || item.gifCount || item.audioCount) {
        // 仅比较展示字段。离屏快照随条目一起淘汰，不序列化正文或视频源。
        item.signature = JSON.stringify(item);
        item.snapshot = source.snapshot;
        unique.set(item.id, item);
      }
    }
    return Array.from(unique.values());
  }

  function closePanel() {
    activeLightbox?.close();
    if (!activePanel) return;
    const panel = activePanel;
    activePanel = null;
    if (keydownHandler) document.removeEventListener("keydown", keydownHandler);
    keydownHandler = null;
    feedObserver?.disconnect();
    feedObserver = null;
    probeObserverRef?.disconnect();
    probeObserverRef = null;
    clearTimeout(autoScanTimer);
    autoScanTimer = null;
    panel.classList.remove("is-open");
    queueUi()?.setYielding?.(false);
    // 260ms 位移 + 60ms 余量；小于这个数字会让面板滑到一半就被摘掉。
    setTimeout(() => panel.remove(), 320);
  }

  function createButton(label, className = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    return button;
  }

  function createIconButton(label, title, className) {
    const button = createButton(label, className);
    button.title = title;
    button.setAttribute("aria-label", title);
    return button;
  }

  function lineIcon(path) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const shape = document.createElementNS(svg.namespaceURI, "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    shape.setAttribute("d", path);
    svg.append(shape);
    return svg;
  }

  function brandImage(file) {
    const img = document.createElement("img");
    img.alt = "";
    img.addEventListener("error", () => img.remove(), { once: true });
    const src = chrome.runtime.getURL?.("icons/" + file);
    if (src) img.src = src;
    return img;
  }

  function createSegment(options, onPick) {
    const group = document.createElement("div");
    group.className = "eagle-collector-segment";
    group.setAttribute("role", "group");
    const buttons = options.map(([value, label]) => {
      const button = createButton(label, "eagle-collector-segment-button");
      button.dataset.value = value;
      button.addEventListener("click", () => onPick(value));
      group.append(button);
      return button;
    });
    return {
      group,
      sync(active) {
        buttons.forEach((button) => {
          const on = button.dataset.value === active;
          button.classList.toggle("is-active", on);
          button.setAttribute("aria-pressed", String(on));
        });
      }
    };
  }

  // 大图预览：脱离面板挂到 body，保证可以铺满视口。
  function openLightbox({ entries, index, isSelected, onToggle }) {
    activeLightbox?.close();
    if (!entries.length) return null;

    const root = document.createElement("div");
    root.className = `eagle-collector-lightbox ${shared?.themeClass?.() || ""}`.trim();
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", "媒体大图预览");

    const backdrop = document.createElement("div");
    backdrop.className = "eagle-collector-lightbox-backdrop";

    const stage = document.createElement("div");
    stage.className = "eagle-collector-lightbox-stage";
    const image = document.createElement("img");
    image.alt = "";
    image.decoding = "async";
    const hint = document.createElement("span");
    hint.className = "eagle-collector-lightbox-hint";
    stage.append(image, hint);

    const prev = createIconButton("‹", "上一张", "eagle-collector-lightbox-nav is-prev");
    const next = createIconButton("›", "下一张", "eagle-collector-lightbox-nav is-next");

    const bar = document.createElement("div");
    bar.className = "eagle-collector-lightbox-bar";
    const caption = document.createElement("div");
    caption.className = "eagle-collector-lightbox-caption";
    const captionTitle = document.createElement("strong");
    const captionMeta = document.createElement("small");
    caption.append(captionTitle, captionMeta);
    const actions = document.createElement("div");
    actions.className = "eagle-collector-lightbox-actions";
    const pick = createButton("", "eagle-collector-lightbox-pick");
    const source = createButton("打开原页", "eagle-collector-lightbox-source");
    const close = createIconButton("×", "关闭预览", "eagle-collector-lightbox-close");
    actions.append(pick, source, close);
    bar.append(caption, actions);

    root.append(backdrop, stage, prev, next, bar);
    document.body.append(root);

    let current = Math.max(0, Math.min(entries.length - 1, index));
    let keyHandler = null;

    const preload = (position) => {
      const entry = entries[position];
      if (!entry?.url) return;
      const loader = new Image();
      loader.decoding = "async";
      loader.src = entry.url;
    };

    const paint = (direction = 0) => {
      const entry = entries[current];
      image.src = entry.url;
      hint.textContent = entry.kind === "image"
        ? ""
        : entry.kind === "gif" ? "GIF 预览为封面帧，保存时取原始文件" : "视频预览为封面帧，保存时解析原始视频";
      hint.hidden = entry.kind === "image";
      captionTitle.textContent = entry.title || "媒体内容";
      const metaParts = [
        entry.subtitle,
        entry.detail,
        entry.total > 1 ? `第 ${entry.seq}/${entry.total} 个媒体` : "",
        entries.length > 1 ? `${current + 1}/${entries.length}` : ""
      ].filter(Boolean);
      captionMeta.textContent = metaParts.join(" · ");
      // 原图的真实像素只有加载完才知道，补在同一行末尾。
      image.onload = () => {
        if (entries[current] !== entry || !image.naturalWidth) return;
        captionMeta.textContent = [`${image.naturalWidth}×${image.naturalHeight}`, ...metaParts].join(" · ");
      };
      const selected = isSelected(entry.itemId);
      pick.textContent = selected ? "已选择" : "选择这条";
      pick.classList.toggle("is-active", selected);
      source.hidden = !entry.website;
      prev.disabled = current <= 0;
      next.disabled = current >= entries.length - 1;
      if (direction) {
        animateOnce(stage, [
          { opacity: 0, transform: `translateX(${direction * 26}px) scale(.985)` },
          { opacity: 1, transform: "translateX(0) scale(1)" }
        ], { duration: 260, easing: easing() });
      }
      preload(current + 1);
      preload(current - 1);
    };

    const go = (step) => {
      const target = current + step;
      if (target < 0 || target >= entries.length) return;
      current = target;
      paint(step > 0 ? 1 : -1);
    };

    const dispose = () => {
      if (activeLightbox?.root !== root) return;
      activeLightbox = null;
      if (keyHandler) document.removeEventListener("keydown", keyHandler, true);
      // 进场是 stage 从 .94 放大，退场此前只有 root 淡出、stage 一动不动，两头不对称。
      animateOnce(stage, [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(.97)" }
      ], { duration: 160, easing: easing(), fill: "both" });
      const fade = animateOnce(root, [{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease" });
      if (fade) {
        fade.addEventListener("finish", () => root.remove());
        setTimeout(() => root.remove(), 400);
      } else {
        root.remove();
      }
    };

    prev.addEventListener("click", () => go(-1));
    next.addEventListener("click", () => go(1));
    close.addEventListener("click", dispose);
    backdrop.addEventListener("click", dispose);
    pick.addEventListener("click", () => {
      const entry = entries[current];
      onToggle(entry.itemId, !isSelected(entry.itemId));
      paint();
    });
    source.addEventListener("click", () => {
      const entry = entries[current];
      if (entry.website) globalThis.open(entry.website, "_blank", "noopener,noreferrer");
    });
    root.addEventListener("pointerdown", (event) => event.stopPropagation());
    root.addEventListener("click", (event) => event.stopPropagation());
    keyHandler = (event) => {
      if (!["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") dispose();
      else go(event.key === "ArrowRight" ? 1 : -1);
    };
    document.addEventListener("keydown", keyHandler, true);

    paint();
    animateOnce(root, [{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease" });
    animateOnce(stage, [
      { opacity: 0, transform: "scale(.94)" },
      { opacity: 1, transform: "scale(1)" }
    ], { duration: 300, easing: easing() });
    close.focus({ preventScroll: true });

    activeLightbox = { root, close: dispose, refresh: () => paint() };
    return activeLightbox;
  }

  async function open() {
    const provider = registeredProvider;
    if (!provider) throw new Error("当前网站尚未提供页面采集能力。");
    if (activePanel) {
      activePanel.classList.add("is-open");
      return { ok: true, count: activePanel.querySelectorAll(".eagle-collector-item").length };
    }

    const supportsPreview = typeof provider.preview === "function";
    const supportsImageMode = provider.supportsImageMode === true;

    const panel = document.createElement("aside");
    panel.className = `eagle-collector-panel ${shared?.themeClass?.() || ""}`.trim();
    panel.dataset.motion = settings()?.get?.().motionMode || "full";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "false");
    panel.setAttribute("aria-labelledby", "eagle-collector-title");

    const header = document.createElement("header");
    const heading = document.createElement("div");
    const title = document.createElement("h2");
    title.id = "eagle-collector-title";
    title.textContent = "页面媒体采集";
    const eyebrow = document.createElement("span");
    eyebrow.textContent = provider.siteLabel || "当前页面";
    heading.append(title, eyebrow);
    const close = createIconButton("", "关闭页面媒体采集", "eagle-collector-close");
    close.append(lineIcon("M6 6l12 12M18 6 6 18"));
    const refresh = createIconButton("", "重新扫描当前页面", "eagle-collector-refresh");
    refresh.append(lineIcon("M20 10a8 8 0 1 0-.7 6M20 4v6h-6"));
    header.append(brandImage("icon-128.png"), heading, refresh, close);

    // 筛选从下拉框改为一次点击的分段筛选，并直接显示各类条数。
    const controls = document.createElement("div");
    controls.className = "eagle-collector-controls";
    const filters = document.createElement("div");
    filters.className = "eagle-collector-filters";
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "媒体筛选");
    let filterValue = "all";
    const chips = FILTERS.map((config) => {
      const button = createButton("", "eagle-collector-chip");
      const text = document.createElement("span");
      text.textContent = config.label;
      const count = document.createElement("b");
      count.textContent = "0";
      button.append(text, count);
      button.addEventListener("click", () => {
        if (filterValue === config.value) return;
        filterValue = config.value;
        if (!motionEnabled()) { render(); return; }
        // 淡出期间不加锁：再点别的 chip 应当照常响应，后一次 render() 覆盖前一次即可。
        list.classList.add("is-swapping");
        setTimeout(() => {
          render();
          list.classList.remove("is-swapping");
        }, 120);
      });
      filters.append(button);
      return { config, button, count };
    });
    controls.append(filters);

    const summary = document.createElement("div");
    summary.className = "eagle-collector-summary";
    const summaryText = document.createElement("span");
    const summaryActions = document.createElement("span");
    summaryActions.className = "eagle-collector-summary-actions";
    const viewButton = createButton("视图", "eagle-collector-view");
    viewButton.prepend(lineIcon("M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"));
    viewButton.title = "视图与保存方式";
    viewButton.setAttribute("aria-haspopup", "true");
    viewButton.setAttribute("aria-expanded", "false");
    const toggleAll = createButton("取消全选", "eagle-collector-toggle");
    summaryActions.append(viewButton, toggleAll);
    summary.append(summaryText, summaryActions);

    // 视图设置浮层：视图切换、网格列数与多图保存方式。
    const menu = document.createElement("div");
    menu.className = "eagle-collector-menu";
    menu.hidden = true;
    const viewRow = document.createElement("div");
    viewRow.className = "eagle-collector-menu-row";
    const viewLabel = document.createElement("span");
    viewLabel.textContent = "视图";
    const viewSegment = createSegment([["grid", "网格"], ["list", "列表"]], (value) => {
      if (viewMode === value) return;
      viewMode = value;
      settings()?.update?.({ collectorViewMode: value }).catch(() => {});
      syncMenu();
      render();
    });
    viewRow.append(viewLabel, viewSegment.group);

    const columnRow = document.createElement("div");
    columnRow.className = "eagle-collector-menu-row";
    const columnLabel = document.createElement("span");
    columnLabel.textContent = "每行列数";
    const stepper = document.createElement("div");
    stepper.className = "eagle-collector-stepper";
    const minus = createIconButton("−", "减少列数", "eagle-collector-step");
    const columnValue = document.createElement("b");
    const plus = createIconButton("+", "增加列数", "eagle-collector-step");
    stepper.append(minus, columnValue, plus);
    columnRow.append(columnLabel, stepper);
    const stepColumns = (delta) => {
      const next = clampColumns(gridColumns + delta);
      if (next === gridColumns) return;
      gridColumns = next;
      settings()?.update?.({ collectorGridColumns: next }).catch(() => {});
      applyColumns();
      syncMenu();
    };
    minus.addEventListener("click", () => stepColumns(-1));
    plus.addEventListener("click", () => stepColumns(1));

    const imageRow = document.createElement("div");
    imageRow.className = "eagle-collector-menu-row";
    imageRow.hidden = !supportsImageMode;
    const imageLabel = document.createElement("span");
    imageLabel.textContent = "多图保存";
    const imageSegment = createSegment([["stitch", "拼长图"], ["separate", "分别保存"]], (value) => {
      if (imageMode === value) return;
      imageMode = value;
      settings()?.update?.({ collectorImageMode: value }).catch(() => {});
      syncMenu();
      updateSelection();
    });
    imageRow.append(imageLabel, imageSegment.group);
    menu.append(viewRow, columnRow, imageRow);
    summary.append(menu);

    const list = document.createElement("div");
    list.className = "eagle-collector-list";
    list.id = "eagle-collector-items";
    const empty = document.createElement("div");
    empty.className = "eagle-collector-empty";
    const emptyMessage = document.createElement("span");
    emptyMessage.textContent = provider.loadingText || "正在扫描当前页面已加载的媒体…";
    empty.append(brandImage("mascot.webp"), emptyMessage);
    list.append(empty);

    const footer = document.createElement("footer");
    const status = document.createElement("span");
    status.className = "eagle-collector-status";
    const save = createButton("", "eagle-collector-save");
    const saveLabel = document.createElement("span");
    saveLabel.textContent = "保存所选内容";
    save.append(lineIcon("M12 3v12m-5-5 5 5 5-5M4 15v3q0 2 2 2h12q2 0 2-2v-3"), saveLabel);
    footer.append(status, save);
    panel.append(header, controls, summary, list, footer);
    document.body.append(panel);
    activePanel = panel;

    let items = [];
    const collectedItems = new Map();
    // 勾选状态由这个集合统一持有，不再依赖 DOM，切换筛选/重新渲染都不会丢。
    const selection = new Set();
    const savedIds = new Set();
    const rowMap = new Map();
    let knownIds = new Set();
    let selectAllMode = true;
    let saving = false;
    let hasScanned = false;
    let routeKey = routeKeyOf(provider);
    let statusMessage = "";
    let hiddenSelected = 0;
    let capacityDropped = false;

    const visibleItems = () => {
      const config = FILTERS.find((entry) => entry.value === filterValue) || FILTERS[0];
      return items.filter((item) => config.match(item));
    };

    const applyColumns = () => {
      list.style.setProperty("--collector-cols", String(gridColumns));
      // 列数太多时格子放不下信息行，只保留缩略图与角标。
      list.dataset.density = gridColumns >= 5 ? "compact" : "normal";
    };

    const syncMenu = () => {
      viewSegment.sync(viewMode);
      imageSegment.sync(imageMode);
      columnValue.textContent = String(gridColumns);
      minus.disabled = gridColumns <= MIN_COLUMNS;
      plus.disabled = gridColumns >= MAX_COLUMNS;
      columnRow.hidden = viewMode !== "grid";
    };

    const setMenuOpen = (open) => {
      if (menu.hidden === !open) return;
      menu.hidden = !open;
      viewButton.classList.toggle("is-active", open);
      viewButton.setAttribute("aria-expanded", String(open));
      if (open) {
        syncMenu();
        animateOnce(menu, [
          { opacity: 0, transform: "translateY(-6px) scale(.97)" },
          { opacity: 1, transform: "translateY(0) scale(1)" }
        ], { duration: 200, easing: easing() });
      }
    };

    const setStatus = (text) => {
      statusMessage = text;
      paintStatus();
    };

    const paintStatus = () => {
      const parts = [];
      if (statusMessage) parts.push(statusMessage);
      // 跨筛选的选择不再静默丢失，而是在这里显式说明。
      if (!saving && hiddenSelected > 0) parts.push(`含 ${hiddenSelected} 条不在当前筛选`);
      if (!saving && supportsImageMode && imageMode === "separate") parts.push("多图将分别保存");
      status.textContent = parts.join(" · ");
    };

    const setSelected = (id, selected) => {
      if (!collectedItems.has(id)) return;
      if (selected) {
        selection.add(id);
      } else {
        selection.delete(id);
        // 用户主动取消勾选后，后续自动累计的新条目不再默认选中。
        selectAllMode = false;
      }
      const row = rowMap.get(id);
      if (row) {
        row.classList.toggle("is-selected", selected);
        const input = row.querySelector('input[type="checkbox"]');
        if (input && input.checked !== selected) input.checked = selected;
        // 勾选是采集面板每天做几十次的动作，不给它弹跳动效（plan 003）。
        // 状态反馈只留 CSS 里的底色过渡与勾号淡入。
      }
      updateSelection();
      activeLightbox?.refresh?.();
    };

    const syncRows = () => {
      rowMap.forEach((row, id) => {
        const selected = selection.has(id);
        row.classList.toggle("is-selected", selected);
        row.classList.toggle("is-saved", savedIds.has(id));
        const input = row.querySelector('input[type="checkbox"]');
        if (input && input.checked !== selected) input.checked = selected;
      });
    };

    const updateSelection = () => {
      const visible = visibleItems();
      const visibleSelected = visible.filter((item) => selection.has(item.id)).length;
      const total = selection.size;
      hiddenSelected = Math.max(0, total - visibleSelected);
      save.disabled = saving || total === 0;
      saveLabel.textContent = saving
        ? "正在加入队列…"
        : total ? `保存 ${total} 条内容` : "请选择要保存的内容";
      toggleAll.disabled = saving || visible.length === 0;
      toggleAll.textContent = visible.some((item) => !selection.has(item.id)) ? "全选" : "取消全选";
      paintStatus();
    };

    const paintChips = () => {
      // provider 可用 mediaKinds 声明它会产出哪些类型；未声明则四个筛选全显示。
      const kinds = Array.isArray(provider?.mediaKinds) ? provider.mediaKinds : null;
      chips.forEach(({ config, button, count }) => {
        if (kinds && config.value !== "all" && !kinds.includes(config.value)) {
          button.hidden = true;
          return;
        }
        button.hidden = false;
        const matched = items.filter((item) => config.match(item)).length;
        count.textContent = String(matched);
        button.classList.toggle("is-active", filterValue === config.value);
        button.classList.toggle("is-empty", matched === 0);
        button.setAttribute("aria-pressed", String(filterValue === config.value));
      });
    };

    // 体积信息：能从 provider 直接拿到就用，拿不到的在条目滚入视野时向后台探测一次。
    const probeResults = new Map();
    const probeQueue = new Set();
    let probeRunning = false;
    let epoch = 0;

    const probeUrlsFor = (id) => {
      if (typeof provider.probeUrls !== "function") return [];
      try {
        return (provider.probeUrls(id, collectedItems.get(id)?.snapshot) || []).filter((url) => typeof url === "string"
          && /^https?:\/\//i.test(url)
          && !/\.(?:m3u8|mpd)(?:$|[?#])/i.test(url));
      } catch (_error) {
        return [];
      }
    };

    const detailText = (item) => {
      const probed = probeResults.get(item.id);
      const bytes = probed?.bytes || item.sizeBytes || 0;
      return [
        item.format || probed?.format || "",
        item.width && item.height ? `${item.width}×${item.height}` : "",
        formatDuration(item.duration),
        formatBytes(bytes)
      ].filter(Boolean).join(" · ");
    };

    // 网格格子只有几十像素宽，完整信息会被截成"1920×108…"，这里只保留最有用的时长与体积。
    const detailBrief = (item) => {
      const probed = probeResults.get(item.id);
      const size = formatBytes(probed?.bytes || item.sizeBytes || 0);
      return [formatDuration(item.duration), size || item.format || ""].filter(Boolean).join(" · ");
    };

    const paintDetail = (id) => {
      const item = collectedItems.get(id);
      const row = rowMap.get(id);
      if (!item || !row) return;
      const full = detailText(item);
      const brief = detailBrief(item);
      const listNode = row.querySelector(".eagle-collector-copy .eagle-collector-detail");
      const captionNode = row.querySelector(".eagle-collector-caption .eagle-collector-detail");
      const changed = Boolean(listNode) && listNode.textContent !== full;
      if (listNode) listNode.textContent = full;
      if (captionNode) captionNode.textContent = brief;
      row.classList.toggle("has-detail", Boolean(full));
      // 探测结果后到时淡入，避免信息行凭空多出一截。
      // 双 rAF 是必要的：单个 rAF 有时不足以让浏览器先提交 opacity: 0 那一帧，
      // 结果直接跳到终态、过渡等于没发生。
      if (changed && full && motionEnabled()) {
        [listNode, captionNode].filter(Boolean).forEach((node) => {
          node.classList.add("is-fresh");
          requestAnimationFrame(() => requestAnimationFrame(() => node.classList.remove("is-fresh")));
        });
      }
    };

    const runProbes = async () => {
      if (probeRunning) return;
      probeRunning = true;
      try {
        while (probeQueue.size && activePanel === panel) {
          const batchEpoch = epoch;
          const batch = Array.from(probeQueue).slice(0, 6);
          batch.forEach((id) => probeQueue.delete(id));
          const wanted = new Map();
          for (const id of batch) {
            const urls = probeUrlsFor(id);
            if (!collectedItems.has(id)) continue;
            probeResults.set(id, null); // 也标记正在请求的条目，避免重复探测。
            if (urls.length) wanted.set(id, { urls, item: collectedItems.get(id) });
          }
          if (!wanted.size) continue;
          const urls = Array.from(new Set(Array.from(wanted.values()).flatMap((entry) => entry.urls)));
          const sizes = {};
          for (let offset = 0; offset < urls.length; offset += 16) {
            try {
              const response = await chrome.runtime.sendMessage({
                type: "PROBE_MEDIA_SIZE", urls: urls.slice(offset, offset + 16)
              });
              Object.assign(sizes, response?.sizes);
            } catch (_error) { /* 体积可选，继续下一批。 */ }
            if (activePanel !== panel) return;
            if (batchEpoch !== epoch) break;
          }
          if (batchEpoch !== epoch) continue;
          wanted.forEach(({ urls: list, item }, id) => {
            if (collectedItems.get(id) !== item) return;
            let bytes = 0;
            let type = "";
            list.forEach((url) => {
              const entry = sizes[url];
              if (!entry) return;
              bytes += Number(entry.bytes) || 0;
              if (!type) type = entry.type || "";
            });
            const complete = list.every((url) => Number(sizes[url]?.bytes) > 0);
            probeResults.set(id, complete ? { bytes, format: formatFromType(type) } : null);
            paintDetail(id);
          });
        }
      } finally {
        probeRunning = false;
      }
    };

    const queueProbe = (id) => {
      if (activePanel !== panel || !collectedItems.has(id) || probeResults.has(id) || probeQueue.has(id)) return;
      probeQueue.add(id);
      runProbes().catch(() => {});
    };

    const observeForProbe = (nodes) => {
      probeObserverRef?.disconnect();
      if (typeof provider.probeUrls !== "function") return;
      // 首屏这几条直接探测，不依赖 IntersectionObserver（页面未渲染时它不会回调）。
      nodes.slice(0, 8).forEach((node) => queueProbe(node.dataset.eagleItemId));
      if (typeof IntersectionObserver !== "function") return;
      if (!probeObserverRef) {
        probeObserverRef = new IntersectionObserver((entries) => {
          if (activePanel !== panel) return;
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            probeObserverRef.unobserve(entry.target);
            const id = entry.target.dataset.eagleItemId;
            if (id) queueProbe(id);
          });
        }, { root: list, rootMargin: "220px 0px" });
      }
      nodes.forEach((node) => {
        if (!probeResults.has(node.dataset.eagleItemId)) probeObserverRef.observe(node);
      });
    };

    // 把当前筛选内所有条目的媒体摊平成一条预览序列，方向键可以连续翻看。
    const previewEntries = () => {
      const entries = [];
      for (const item of visibleItems()) {
        let data = null;
        if (supportsPreview) {
          try {
            data = provider.preview(item.id, item.snapshot);
          } catch (_error) {
            data = null;
          }
        }
        const images = (data?.images || []).filter(Boolean);
        const videos = (data?.videos || []).filter((video) => video?.poster);
        const base = {
          itemId: item.id,
          title: data?.title || item.title,
          subtitle: data?.subtitle || item.subtitle,
          website: data?.website || item.website,
          detail: detailText(item)
        };
        const total = images.length + videos.length;
        if (!total) {
          if (item.thumbnail) entries.push({ ...base, url: item.thumbnail, kind: "image", seq: 1, total: 1 });
          continue;
        }
        let seq = 0;
        images.forEach((url) => {
          seq += 1;
          entries.push({ ...base, url, kind: "image", seq, total });
        });
        videos.forEach((video) => {
          seq += 1;
          entries.push({ ...base, url: video.poster, kind: video.kind || "video", seq, total });
        });
      }
      return entries;
    };

    const showPreview = (itemId) => {
      const entries = previewEntries();
      const index = entries.findIndex((entry) => entry.itemId === itemId);
      if (index < 0) {
        setStatus("这条内容还没有可预览的大图。");
        return;
      }
      openLightbox({
        entries,
        index,
        isSelected: (id) => selection.has(id),
        onToggle: (id, next) => setSelected(id, next)
      });
    };

    const buildRow = (item, visible) => {
      const row = document.createElement("label");
      row.className = "eagle-collector-item";
      row.hidden = !visible.has(item.id);
      row.dataset.eagleItemId = item.id;
      row.title = item.subtitle ? `${item.title} · ${item.subtitle}` : item.title;
      if (selection.has(item.id)) row.classList.add("is-selected");
      if (savedIds.has(item.id)) row.classList.add("is-saved");

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = item.id;
      checkbox.checked = selection.has(item.id);
      const tick = document.createElement("span");
      tick.className = "eagle-collector-tick";
      tick.setAttribute("aria-hidden", "true");

      const thumb = document.createElement("span");
      thumb.className = "eagle-collector-thumb";
      thumb.textContent = mediaGlyph(item);
      if (item.thumbnail) {
        const image = document.createElement("img");
        image.alt = "";
        image.loading = "lazy";
        image.decoding = "async";
        image.src = item.thumbnail;
        image.addEventListener("error", () => image.remove());
        thumb.append(image);
      }

      const copy = document.createElement("span");
      copy.className = "eagle-collector-copy";
      const itemTitle = document.createElement("strong");
      itemTitle.textContent = item.title;
      const meta = document.createElement("small");
      meta.textContent = item.subtitle ? `${mediaSummary(item)} · ${item.subtitle}` : mediaSummary(item);
      const listDetail = document.createElement("small");
      listDetail.className = "eagle-collector-detail";
      copy.append(itemTitle, meta, listDetail);

      const caption = document.createElement("span");
      caption.className = "eagle-collector-caption";
      const captionName = document.createElement("b");
      captionName.textContent = item.subtitle || item.title;
      const captionDetail = document.createElement("span");
      captionDetail.className = "eagle-collector-detail";
      caption.append(captionName, captionDetail);

      row.append(checkbox, tick, thumb, copy, caption);
      const badge = badgeText(item);
      if (badge) {
        const badgeNode = document.createElement("span");
        badgeNode.className = "eagle-collector-badge";
        badgeNode.textContent = badge;
        row.append(badgeNode);
      }
      const zoom = createIconButton("⤢", "查看大图", "eagle-collector-zoom");
      zoom.addEventListener("click", (event) => {
        // 按钮位于 label 内，必须阻止冒泡，否则会连带切换勾选。
        event.preventDefault();
        event.stopPropagation();
        showPreview(item.id);
      });
      row.append(zoom);

      checkbox.addEventListener("change", () => setSelected(item.id, checkbox.checked));
      rowMap.set(item.id, row);
      paintDetail(item.id);
      return row;
    };

    const playEntrance = (nodes) => {
      if (!nodes.length || !motionEnabled()) return;
      nodes.slice(0, 24).forEach((node, index) => {
        animateOnce(node, [
          { opacity: 0, transform: "translateY(10px) scale(.96)" },
          { opacity: 1, transform: "translateY(0) scale(1)" }
        ], { duration: 320, delay: Math.min(index, 12) * 26, easing: easing() });
      });
    };

    const render = () => {
      const visibleList = visibleItems();
      const visible = new Set(visibleList.map((item) => item.id));
      const imageTotal = items.reduce((sum, item) => sum + item.imageCount, 0);
      const movingTotal = items.reduce((sum, item) => sum + item.videoCount + item.gifCount, 0);
      const audioTotal = items.reduce((sum, item) => sum + item.audioCount, 0);
      // 摘要恒定描述"已采集的全部内容"，分类条数交给筛选按钮，两者不再互相矛盾。
      summaryText.textContent = [
        `已采集 ${items.length} 条`,
        imageTotal ? `${imageTotal} 张图` : "",
        movingTotal ? `${movingTotal} 视频/GIF` : "",
        audioTotal ? `${audioTotal} 音频` : ""
      ].filter(Boolean).map(part => part.replaceAll(" ", "\u00a0")).join(" · ");
      paintChips();
      applyColumns();
      list.classList.toggle("is-grid", viewMode === "grid");
      if (!items.length) {
        emptyMessage.textContent = provider.emptyText || "还没有找到媒体。试试向下滚动页面，再重新扫描。";
        list.replaceChildren(empty);
        observeForProbe([]);
        summaryActions.hidden = true;
        knownIds = new Set();
        updateSelection();
        return;
      }

      const nodes = items.map((item) => {
        const row = rowMap.get(item.id) || buildRow(item, visible);
        row.hidden = !visible.has(item.id);
        return row;
      });
      const shown = nodes.filter((node) => !node.hidden);
      const children = [...nodes];
      // 筛选后一条都不剩时给出明确说明，而不是留一片空白。
      if (!shown.length) {
        emptyMessage.textContent = "当前筛选下没有匹配的内容，可切换到“全部”查看。";
        children.push(empty);
      }
      // 未变的卡片原位复用，避免每次滚动都重新解码几百张缩略图或丢失焦点。
      let cursor = list.firstChild;
      for (const node of children) {
        if (node === cursor) cursor = cursor.nextSibling;
        else list.insertBefore(node, cursor);
      }
      while (cursor) {
        const next = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
      observeForProbe(shown);
      summaryActions.hidden = false;
      if (hasScanned) {
        // 只给这次新出现的条目做入场动画，已经在列表里的不重复抖动。
        playEntrance(shown.filter((node) => !knownIds.has(node.dataset.eagleItemId)));
      }
      knownIds = new Set(items.map((item) => item.id));
      updateSelection();
    };

    const discardRow = (id) => {
      rowMap.get(id)?.remove();
      rowMap.delete(id);
      probeResults.delete(id);
      probeQueue.delete(id);
    };

    const rememberItems = (nextItems) => {
      let changed = false;
      for (const item of nextItems) {
        const previous = collectedItems.get(item.id);
        if (previous?.signature === item.signature) {
          previous.snapshot = item.snapshot;
          continue;
        }
        changed = true;
        if (previous) discardRow(item.id);
        collectedItems.set(item.id, item);
        if (!previous && selectAllMode && !savedIds.has(item.id)) selection.add(item.id);
      }
      if (collectedItems.size <= MAX_ITEMS) return changed;
      // 先淘汰最早的未勾选条目。
      for (const id of Array.from(collectedItems.keys())) {
        if (collectedItems.size <= MAX_ITEMS) break;
        if (selection.has(id)) continue;
        discardRow(id);
        collectedItems.delete(id);
        savedIds.delete(id);
      }
      // 仍然超限说明勾选的条目本身就超过上限，此时明确告知用户。
      while (collectedItems.size > MAX_ITEMS) {
        const oldest = collectedItems.keys().next().value;
        discardRow(oldest);
        collectedItems.delete(oldest);
        selection.delete(oldest);
        savedIds.delete(oldest);
        capacityDropped = true;
      }
      return true;
    };

    const resetForRoute = (nextRoute) => {
      routeKey = nextRoute;
      epoch += 1;
      probeQueue.clear();
      probeResults.clear();
      probeObserverRef?.disconnect();
      list.replaceChildren();
      collectedItems.clear();
      selection.clear();
      savedIds.clear();
      rowMap.clear();
      knownIds = new Set();
      items = [];
      hasScanned = false;
      selectAllMode = true;
      capacityDropped = false;
      activeLightbox?.close();
    };

    let latestScan = 0;
    const scan = async ({ automatic = false } = {}) => {
      if (activePanel !== panel) return;
      if (saving) {
        scheduleAutoScan();
        return;
      }
      // 页面在单页应用内跳转后，上一页的采集结果不再有效。
      const nextRoute = routeKeyOf(provider);
      const scanId = ++latestScan;
      const routeChanged = nextRoute !== routeKey;
      if (routeChanged) resetForRoute(nextRoute);
      if (!automatic) {
        refresh.disabled = true;
        refresh.classList.add("is-busy");
        setStatus(provider.scanStatus || "读取当前已加载区域");
      }
      try {
        const nextItems = normalizeItems(await provider.collect());
        if (activePanel !== panel || nextRoute !== routeKeyOf(provider) || scanId !== latestScan) return;
        const changed = rememberItems(nextItems);
        if (automatic && !routeChanged && !changed && hasScanned) return;
        items = Array.from(collectedItems.values());
        const previousScroll = list.scrollTop;
        render();
        hasScanned = true;
        list.scrollTop = previousScroll;
        const notes = [];
        if (routeChanged) notes.push("页面已切换，已清空上一页的采集结果");
        if (capacityDropped) {
          notes.push(`已达 ${MAX_ITEMS} 条上限，最早的记录被移除`);
          capacityDropped = false;
        }
        if (items.length) {
          notes.push(automatic ? `已自动累计 · ${items.length} 条内容` : "可筛选并批量加入保存队列");
        } else {
          notes.push("未找到媒体内容");
        }
        setStatus(notes.join(" · "));
      } finally {
        if (!automatic) {
          refresh.disabled = false;
          refresh.classList.remove("is-busy");
        }
      }
    };

    const scheduleAutoScan = () => {
      // 持续滚动时按窗口合并，不能每次 DOM 变化都把扫描无限向后推。
      if (activePanel !== panel || autoScanTimer !== null) return;
      autoScanTimer = setTimeout(() => {
        autoScanTimer = null;
        scan({ automatic: true }).catch(() => {});
      }, 520);
    };

    viewButton.addEventListener("click", (event) => {
      event.stopPropagation();
      setMenuOpen(menu.hidden);
    });
    menu.addEventListener("click", (event) => event.stopPropagation());
    refresh.addEventListener("click", () => scan().catch((error) => {
      setStatus(error.message || String(error));
    }));
    toggleAll.addEventListener("click", () => {
      const visible = visibleItems();
      if (!visible.length) return;
      const shouldSelect = visible.some((item) => !selection.has(item.id));
      visible.forEach((item) => {
        if (shouldSelect) selection.add(item.id);
        else selection.delete(item.id);
      });
      // 只有在"全部"筛选下全选，才把后续新增内容也视为默认选中。
      selectAllMode = shouldSelect && filterValue === "all";
      syncRows();
      updateSelection();
      activeLightbox?.refresh?.();
    });
    save.addEventListener("click", async () => {
      const selected = items.filter((item) => selection.has(item.id));
      const ids = selected.map((item) => item.id);
      if (!ids.length || saving) return;
      saving = true;
      save.classList.add("is-saving");
      save.style.setProperty("--collector-progress", "0%");
      updateSelection();
      let added = 0;
      const errors = [];
      for (let index = 0; index < ids.length; index += 1) {
        setStatus(`正在处理 ${index + 1}/${ids.length}`);
        try {
          const response = await provider.save(ids[index], { imageMode, snapshot: selected[index].snapshot });
          if (!response?.ok) throw new Error(response?.error || "加入队列失败");
          added += 1;
          // 成功入队的条目立刻取消勾选并标记，避免重复保存进 Eagle。
          selection.delete(ids[index]);
          savedIds.add(ids[index]);
          const row = rowMap.get(ids[index]);
          if (row) {
            row.classList.remove("is-selected");
            row.classList.add("is-saved");
            const input = row.querySelector('input[type="checkbox"]');
            if (input) input.checked = false;
          }
        } catch (error) {
          errors.push(error.message || String(error));
        }
        // 成功与失败都推进——进度条反映的是"处理到第几条"，不是"成功了几条"。
        save.style.setProperty(
          "--collector-progress",
          `${Math.round(((index + 1) / ids.length) * 100)}%`
        );
      }
      saving = false;
      save.classList.remove("is-saving");
      save.style.removeProperty("--collector-progress");
      updateSelection();
      activeLightbox?.refresh?.();
      if (added) queueUi()?.showFeedback?.(`已将 ${added} 条内容加入保存队列`);
      setStatus(errors.length
        ? `已加入 ${added} 条，失败 ${errors.length} 条：${errors[0]}`
        : `已加入 ${added} 条保存任务`);
    });
    close.addEventListener("click", closePanel);
    panel.addEventListener("click", (event) => {
      setMenuOpen(false);
      event.stopPropagation();
    });
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    // 只在焦点位于面板内或页面无焦点时接管 Esc，避免抢走宿主页面的弹层关闭。
    keydownHandler = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const active = document.activeElement;
      const insidePanel = Boolean(active && panel.contains(active));
      const idle = !active || active === document.body || active === document.documentElement;
      if (!insidePanel && !idle) return;
      event.preventDefault();
      if (!menu.hidden) {
        setMenuOpen(false);
        return;
      }
      closePanel();
    };
    document.addEventListener("keydown", keydownHandler);

    applyColumns();
    syncMenu();
    void panel.offsetWidth;
    panel.classList.add("is-open");
    // 让队列面板挪到另一侧，否则保存进度会被这个面板整个盖住。
    queueUi()?.setYielding?.(true);
    await scan();
    if (activePanel !== panel) return { ok: true, count: 0 };
    feedObserver = new MutationObserver((mutations) => {
      const feedChanged = mutations.some((mutation) => {
        if (panel.contains(mutation.target)) return false;
        if (typeof provider.isRelevantMutation === "function") {
          return provider.isRelevantMutation(mutation);
        }
        if (mutation.target?.closest?.("article")) return true;
        return Array.from(mutation.addedNodes).some((node) =>
          node.nodeType === Node.ELEMENT_NODE
          && (node.matches?.("article") || node.querySelector?.("article"))
        );
      });
      if (feedChanged || routeKeyOf(provider) !== routeKey) scheduleAutoScan();
    });
    feedObserver.observe(document.documentElement, provider.observerOptions || {
      childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset", "poster", "href"]
    });
    return { ok: true, count: items.length };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "OPEN_PAGE_MEDIA_COLLECTOR") return undefined;
    open()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  });

  globalThis.EaglePageCollector = Object.freeze({
    registerProvider(nextProvider) {
      registeredProvider = nextProvider;
    },
    open,
    close: closePanel
  });
})();
