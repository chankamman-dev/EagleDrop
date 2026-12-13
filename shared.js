(() => {
  if (globalThis.EagleShared) return;

  function cleanFileName(value) {
    return value
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
  }

  // 依据页面实际背景色判断明暗,而不是跟随系统主题:
  // X/微博的夜间模式独立于操作系统设置。
  function isDarkPage() {
    for (const element of [document.body, document.documentElement]) {
      if (!element) continue;
      const background = getComputedStyle(element).backgroundColor || "";
      const match = background.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/);
      if (!match) continue;
      const alpha = match[4] === undefined ? 1 : Number(match[4]);
      if (alpha < 0.5) continue;
      const luminance = 0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3]);
      return luminance < 128;
    }
    return typeof matchMedia === "function"
      && matchMedia("(prefers-color-scheme: dark)").matches;
  }

  function themeClass() {
    const mode = globalThis.EagleSettings?.get?.().themeMode || "auto";
    if (mode === "dark") return "eagle-theme-dark";
    if (mode === "light") return "eagle-theme-light";
    return isDarkPage() ? "eagle-theme-dark" : "eagle-theme-light";
  }

  const SAVE_STATES = new Set(["idle", "busy", "success", "error"]);

  function safeIconClassName(className) {
    return String(className || "").replace(/[^a-zA-Z0-9_-]+/g, " ").trim();
  }

  function saveIconMarkup(className = "", state = "idle") {
    const safeState = SAVE_STATES.has(state) ? state : "idle";
    const safeClassName = safeIconClassName(className);
    return [
      `<svg class="eagle-save-mark${safeClassName ? ` ${safeClassName}` : ""}" viewBox="0 0 24 24" data-save-state="${safeState}" aria-hidden="true">`,
      '<g class="eagle-save-default">',
      '<path class="primary-drop" d="M12 3.5v10m0 0 4-4m-4 4-4-4"/>',
      '<path class="primary-tray" d="M5 16.5v2A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5v-2"/>',
      '</g>',
      '<path class="eagle-save-success" d="m5.5 12.5 4.1 4.1L18.8 7"/>',
      '<path class="eagle-save-error" d="m7 7 10 10M17 7 7 17"/>',
      '</svg>'
    ].join("");
  }

  function createSaveIcon(className = "", state = "idle") {
    const template = document.createElement("template");
    template.innerHTML = saveIconMarkup(className, state);
    return template.content.firstElementChild;
  }

  function statusMarkup(state = "idle", className = "") {
    const safeState = SAVE_STATES.has(state) ? state : "idle";
    const safeClassName = safeIconClassName(className);
    return [
      `<svg class="eagle-status-mark${safeClassName ? ` ${safeClassName}` : ""}" viewBox="0 0 24 24" data-status-state="${safeState}" aria-hidden="true">`,
      '<g class="eagle-status-idle"><path d="M12 4v10m0 0 4-4m-4 4-4-4"/><path d="M5 17v1.5A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V17"/></g>',
      '<g class="eagle-status-busy"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></g>',
      '<path class="eagle-status-success" d="m5.5 12.5 4.1 4.1L18.8 7"/>',
      '<path class="eagle-status-error" d="m7 7 10 10M17 7 7 17"/>',
      '</svg>'
    ].join("");
  }

  function createStatusMark(state = "idle", className = "") {
    const template = document.createElement("template");
    template.innerHTML = statusMarkup(state, className);
    return template.content.firstElementChild;
  }

  function buildStandardSaveOptions({
    imageUrls = [],
    previewUrl = (url) => url,
    hasVideo = false,
    hasGif = false,
    imageNoun = "图片"
  } = {}) {
    const images = imageUrls.map((url, index) => ({
      url,
      previewUrl: previewUrl(url, index) || url,
      label: `第 ${index + 1} 张${imageNoun}`
    }));
    const options = [];
    if (images.length) {
      options.push({
        id: "images",
        mode: "images",
        label: images.length > 1 ? `拼接全部 ${images.length} 张${imageNoun}` : `保存${imageNoun}`,
        description: images.length > 1 ? "按页面顺序合成为一张长图" : "保留原始格式与画质",
        icon: "stitch"
      });
    }
    if (images.length > 1) {
      options.push({
        id: "images-separate",
        mode: "images-separate",
        label: `分别保存每张${imageNoun}`,
        description: "逐张保留原始格式与画质",
        icon: "separate"
      });
      options.push({
        id: "images-select",
        mode: "images",
        label: `选择${imageNoun}拼接`,
        description: "勾选需要的图片，再按原顺序生成长图",
        icon: "select",
        requiresSelection: true
      });
    }
    if (hasVideo) {
      options.push({ id: "videos", mode: "videos", label: "保存视频", description: "保存当前内容中的最高质量视频", icon: "video" });
    }
    if (hasGif) {
      options.push({ id: "gifs", mode: "gifs", label: "保存 GIF（可播放）", description: "保存原始 GIF 或其循环 MP4", icon: "gif" });
    }
    const kindCount = [images.length > 0, hasVideo, hasGif].filter(Boolean).length;
    if (kindCount > 1) {
      options.push({ id: "all", mode: "all", label: "保存全部媒体", description: "图片、视频与 GIF 一次加入队列", icon: "bundle" });
    }
    return { options, images };
  }

  const SAVE_BURST_POINTS = [
    [0, -16], [12, -12], [17, 0], [12, 12],
    [0, 16], [-12, 12], [-17, 0], [-12, -12]
  ];

  function playSaveBurst(button) {
    if (!(button instanceof Element) || button.disabled) return;
    button.querySelector(":scope > .eagle-save-burst")?.remove();
    button.classList.remove("is-save-popping");
    void button.offsetWidth;

    const burst = document.createElement("span");
    burst.className = "eagle-save-burst";
    burst.setAttribute("aria-hidden", "true");
    const rect = button.getBoundingClientRect();
    const buttonStyle = getComputedStyle(button);
    burst.style.setProperty("--burst-ring-width", `${Math.max(24, Math.round(rect.width))}px`);
    burst.style.setProperty("--burst-ring-height", `${Math.max(24, Math.round(rect.height))}px`);
    burst.style.setProperty("--burst-ring-radius", buttonStyle.borderRadius || "999px");
    SAVE_BURST_POINTS.forEach(([x, y], index) => {
      const particle = document.createElement("i");
      particle.style.setProperty("--burst-x", `${x}px`);
      particle.style.setProperty("--burst-y", `${y}px`);
      particle.style.setProperty("--burst-delay", `${index % 2 === 0 ? 0 : 22}ms`);
      particle.style.setProperty("--burst-color", ["#7958ff", "#4d9cff", "#32c997", "#a66cff"][index % 4]);
      burst.append(particle);
    });
    button.append(burst);
    button.classList.add("is-save-popping");
    window.setTimeout(() => {
      burst.remove();
      button.classList.remove("is-save-popping");
    }, 600);
  }

  let feedbackAudioContext = null;

  function prepareFeedbackAudio() {
    if (globalThis.EagleSettings?.get?.().feedbackSound === false) return null;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!feedbackAudioContext) feedbackAudioContext = new AudioContextClass();
    if (feedbackAudioContext.state === "suspended") {
      feedbackAudioContext.resume().catch(() => {});
    }
    return feedbackAudioContext;
  }

  function playFeedbackSound(state) {
    if (globalThis.EagleSettings?.get?.().feedbackSound === false) return;
    const context = prepareFeedbackAudio();
    if (!context || context.state === "closed") return;
    const tones = state === "success"
      ? [{ frequency: 659.25, offset: 0 }, { frequency: 880, offset: 0.11 }]
      : [{ frequency: 329.63, offset: 0 }, { frequency: 220, offset: 0.13 }];
    const startAt = context.currentTime + 0.015;

    for (const tone of tones) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const toneStart = startAt + tone.offset;
      const toneEnd = toneStart + 0.16;
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(tone.frequency, toneStart);
      gain.gain.setValueAtTime(0.0001, toneStart);
      gain.gain.exponentialRampToValueAtTime(0.045, toneStart + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, toneEnd);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(toneStart);
      oscillator.stop(toneEnd + 0.02);
    }
  }

  function reportError(error) {
    globalThis.EagleMediaQueueUI?.showFeedback?.(error?.message || String(error), "error", 6000);
  }

  const MENU_ICONS = {
    stitch: '<path d="M5 4h14v6H5zM5 14h14v6H5z"/><path d="M9 10v4m6-4v4"/>',
    separate: '<path d="M8 4h11v14H8z"/><path d="M5 7v13h10"/>',
    select: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4z"/><path d="m14 17 2 2 4-5"/>',
    video: '<rect x="4" y="5" width="16" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>',
    gif: '<path d="M12 3v4m0 10v4M3 12h4m10 0h4M5.6 5.6l2.8 2.8m7.2 7.2 2.8 2.8m0-12.8-2.8 2.8m-7.2 7.2-2.8 2.8"/>',
    bundle: '<path d="M5 8h14v11H5zM8 5h8l2 3H6z"/><path d="M9 12h6"/>',
    image: '<rect x="4" y="5" width="16" height="14" rx="3"/><circle cx="9" cy="10" r="1.5"/><path d="m6 17 4-4 3 3 2-2 3 3"/>',
    share: '<rect x="4" y="5" width="16" height="14" rx="3"/><path d="m7 16 3.2-3.2 2.5 2.4 2.2-2.1L18 16"/><circle cx="9" cy="9.5" r="1.2"/><path d="M17.5 3.5v4m-2-2h4"/>',
    default: '<path d="M12 4v10m0 0 4-4m-4 4-4-4M5 18h14"/>'
  };

  function savesToBrowser() {
    return globalThis.EagleSettings?.get?.().saveDestination === "browser";
  }

  function saveTargetLabel() {
    return savesToBrowser() ? "浏览器下载目录" : "Eagle";
  }

  function saveActionLabel() {
    return savesToBrowser() ? "保存到下载目录" : "保存到 Eagle";
  }

  function menuPresentation(item, index) {
    const label = String(item.label || "保存");
    if (item.icon || item.description) {
      return { icon: item.icon || "default", description: item.description || saveActionLabel(), featured: Boolean(item.featured) };
    }
    if (/分别保存/.test(label)) return { icon: "separate", description: "逐张保留原始格式与画质", featured: false };
    if (/选择.*拼接/.test(label)) return { icon: "select", description: "勾选需要的图片再生成长图", featured: false };
    if (/拼接全部|全部.*拼接/.test(label)) return { icon: "stitch", description: "按页面顺序合成为一张长图", featured: index === 0 };
    if (/全部媒体/.test(label)) return { icon: "bundle", description: "图片、视频与 GIF 一次入队", featured: false };
    if (/分享图/.test(label)) return { icon: "share", description: "生成 PNG，可复制、下载或系统分享", featured: index === 0 };
    if (/GIF/.test(label)) return { icon: "gif", description: "保存可播放的循环媒体", featured: false };
    if (/封面/.test(label)) return { icon: "image", description: "保存当前视频的高清封面", featured: false };
    if (/视频/.test(label)) return { icon: "video", description: /·/.test(label) ? "以此清晰度保存视频与音频" : "保存当前内容中的视频", featured: index === 0 };
    return { icon: "default", description: saveActionLabel(), featured: index === 0 };
  }

  function createMenuIcon(name) {
    const wrap = document.createElement("span");
    wrap.className = "eagle-popover-icon";
    wrap.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.innerHTML = MENU_ICONS[name] || MENU_ICONS.default;
    wrap.append(svg);
    return wrap;
  }

  function closeMenus() {
    document.querySelectorAll(".eagle-popover-menu").forEach((menu) => {
      if (typeof menu.__eagleCleanup === "function") menu.__eagleCleanup();
      else menu.remove();
    });
  }

  // 统一的弹出菜单:挂 document.body + fixed 定位,不受宿主容器
  // overflow/stacking 影响;带视口翻转、键盘导航和外点关闭。
  function openMenu(button, items, options = {}) {
    const wasOpen = button.dataset.eagleMenuOpen === "true";
    closeMenus();
    if (wasOpen || !items.length) return;

    const menu = document.createElement("div");
    menu.className = `eagle-popover-menu ${options.menuClass || ""} ${themeClass()}`.trim();
    menu.setAttribute("role", "menu");
    ["pointerdown", "mousedown", "click"].forEach((type) =>
      menu.addEventListener(type, (event) => event.stopPropagation()));

    const heading = document.createElement("div");
    heading.className = "eagle-popover-heading";
    const brand = createMenuIcon("default");
    brand.classList.add("eagle-popover-brand");
    const headingCopy = document.createElement("span");
    const headingTitle = document.createElement("strong");
    headingTitle.textContent = options.title || saveActionLabel();
    const headingHint = document.createElement("small");
    headingHint.textContent = options.subtitle || "选择本次媒体的处理方式";
    headingCopy.append(headingTitle, headingHint);
    heading.append(brand, headingCopy);
    menu.append(heading);

    const optionButtons = items.map((item, index) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "eagle-popover-item";
      option.setAttribute("role", "menuitem");
      const presentation = menuPresentation(item, index);
      if (presentation.featured) option.dataset.featured = "true";
      const copy = document.createElement("span");
      copy.className = "eagle-popover-copy";
      const label = document.createElement("strong");
      label.textContent = item.label;
      const description = document.createElement("small");
      description.textContent = presentation.description;
      copy.append(label, description);
      const arrow = document.createElement("span");
      arrow.className = "eagle-popover-arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "›";
      option.append(createMenuIcon(presentation.icon), copy, arrow);
      option.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        cleanup();
        Promise.resolve().then(item.action).catch(reportError);
      });
      menu.append(option);
      return option;
    });

    const onOutside = () => cleanup();
    const onKeydown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        cleanup();
        button.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const index = optionButtons.indexOf(document.activeElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (index + step + optionButtons.length) % optionButtons.length;
      optionButtons[next].focus({ preventScroll: true });
    };

    let cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      menu.remove();
      button.setAttribute("aria-expanded", "false");
      delete button.dataset.eagleMenuOpen;
      document.removeEventListener("click", onOutside);
      window.removeEventListener("scroll", onOutside, true);
      window.removeEventListener("resize", onOutside);
    }
    menu.__eagleCleanup = cleanup;
    menu.addEventListener("keydown", onKeydown);

    document.body.append(menu);
    button.setAttribute("aria-expanded", "true");
    button.dataset.eagleMenuOpen = "true";

    const buttonRect = button.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(
      buttonRect.right - menuRect.width,
      window.innerWidth - menuRect.width - 8
    ));
    const below = buttonRect.bottom + 6;
    const opensDown = below + menuRect.height <= window.innerHeight - 8;
    const top = opensDown ? below : Math.max(8, buttonRect.top - menuRect.height - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    // 下方放不下时菜单会翻到触发器**上方**，但原点和位移方向原本是写死的
    // top right / 从上方落下，看起来像从触发器背后冒出来。让它跟随实际落点。
    menu.style.transformOrigin = opensDown ? "top right" : "bottom right";
    menu.dataset.eaglePlacement = opensDown ? "down" : "up";

    optionButtons[0]?.focus({ preventScroll: true });
    setTimeout(() => document.addEventListener("click", onOutside, { once: true }), 0);
    window.addEventListener("scroll", onOutside, { once: true, capture: true });
    window.addEventListener("resize", onOutside, { once: true });
  }

  // 统一的选图拼接面板。
  function openImagePicker({
    imageUrls,
    previewUrl = (url) => url,
    title = "选择要拼接的图片",
    subtitle = "拼接顺序与原帖一致",
    altPrefix = "图片",
    onSave
  }) {
    document.querySelectorAll(".eagle-image-picker").forEach((picker) => picker.remove());

    const overlay = document.createElement("div");
    overlay.className = `eagle-image-picker ${themeClass()}`;
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", title);

    const panel = document.createElement("div");
    panel.className = "eagle-image-picker-panel";
    const header = document.createElement("div");
    header.className = "eagle-image-picker-header";
    const heading = document.createElement("strong");
    heading.textContent = title;
    const hint = document.createElement("span");
    hint.textContent = subtitle;
    header.append(heading, hint);

    const grid = document.createElement("div");
    grid.className = "eagle-image-picker-grid";
    const checks = imageUrls.map((url, index) => {
      const item = document.createElement("label");
      item.className = "eagle-image-picker-item";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.value = url;
      checkbox.setAttribute("aria-label", `第 ${index + 1} 张${altPrefix}`);
      const img = document.createElement("img");
      img.src = previewUrl(url);
      img.alt = `第 ${index + 1} 张${altPrefix}`;
      img.loading = "lazy";
      const number = document.createElement("span");
      number.textContent = String(index + 1);
      item.append(checkbox, img, number);
      grid.append(item);
      return checkbox;
    });

    const footer = document.createElement("div");
    footer.className = "eagle-image-picker-footer";
    const selectAll = document.createElement("button");
    selectAll.type = "button";
    selectAll.className = "eagle-image-picker-secondary";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "eagle-image-picker-secondary";
    cancel.textContent = "取消";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "eagle-image-picker-primary";

    const update = () => {
      const count = checks.filter((checkbox) => checkbox.checked).length;
      save.textContent = `拼接并保存（${count}）`;
      save.disabled = count === 0;
      selectAll.textContent = count === checks.length ? "取消全选" : "全选";
    };
    checks.forEach((checkbox) => checkbox.addEventListener("change", update));
    selectAll.addEventListener("click", () => {
      const shouldSelect = checks.some((checkbox) => !checkbox.checked);
      checks.forEach((checkbox) => { checkbox.checked = shouldSelect; });
      update();
    });
    const close = () => overlay.remove();
    cancel.addEventListener("click", close);
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") close();
    });
    save.addEventListener("click", () => {
      const selected = checks.filter((checkbox) => checkbox.checked).map((checkbox) => checkbox.value);
      close();
      Promise.resolve().then(() => onSave(selected)).catch(reportError);
    });

    footer.append(selectAll, cancel, save);
    panel.append(header, grid, footer);
    overlay.append(panel);
    document.body.append(overlay);
    update();
    save.focus();
  }

  // motionMode 决定的是"整个扩展的动效强度"，不该依赖某个面板是否渲染过。
  // 1.39.0 之前这个属性由 queue-ui 的 renderQueue() 写：用户从未保存过任何内容时
  // 队列从不渲染，属性也就从没被设置，依赖它的那批规则（站点按钮 svg、保存爆裂、
  // 弹出菜单）静默失效——而弹出菜单恰恰是保存流程的第一步，等于"精简动效"
  // 在最需要它的那一刻还没生效。
  // shared.js 是所有内容脚本的公共依赖，在这里写一次，全部界面都能读到。
  async function applyMotionMode() {
    await globalThis.EagleSettings?.ready;
    document.documentElement.dataset.eagleMotion = globalThis.EagleSettings?.get?.().motionMode || "full";
  }
  applyMotionMode();
  // 订阅之后改设置无需刷新页面即可生效。
  globalThis.EagleSettings?.subscribe?.(() => { applyMotionMode(); });

  // 分享图按钮的图标。X 与微博用同一个——同一个功能在两个站点长得不一样
  // 本来就是设计事故，图标先统一在这里。
  function createShareCardIcon(className = "tweet-share-card-icon") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add(className);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = '<rect x="4" y="5" width="16" height="14" rx="3"/>'
      + '<path d="m7 16 3.2-3.2 2.5 2.4 2.2-2.1L18 16"/>'
      + '<circle cx="9" cy="9.5" r="1.2"/>'
      + '<path d="M17.5 3.5v4m-2-2h4"/>';
    return svg;
  }

  // ---- 页面元素勾选浮层（plan 018 / 微博扩展）------------------------------
  // 复选框与操作条一律挂 <body> 并用 position:fixed，**不注入进目标元素**：
  // 目标的任一祖先只要有 overflow:hidden，绝对定位的子元素就会被裁掉。
  // 代价是要自己逐帧跟随滚动，收益是在任何站点结构下都可见。
  //
  // 站点差异全部收在 collect() 里：它返回 [{ key, element, locked }]，
  // 由各自的适配器决定"什么算一条"。样式复用 content-share.css 的 .eagle-reply-*。
  //
  // ⚠️ **X 与微博都是虚拟列表**：滚出视口一段距离的条目会被移出 DOM，滚回来时
  // 重建成**新元素**。用户恰恰是往下翻着勾回复的，所以：
  //   - key 必须是稳定标识（statusId、评论 id、内容指纹），**不能用下标**；
  //   - 勾选状态与页面顺序按 key 记，元素没了也不丢（picker.order）；
  //   - 卡片数据要在**勾选当下**拍下来（options.snapshot），确认时原推文与先勾的回复
  //     多半已经不在 DOM 里了。1.47.0 之前就是确认后才回页面取数据，整个功能因此失效。
  // 传了 snapshot 时，返回的 Promise 兑现为快照数组（页面顺序，拍失败的跳过）；
  // 没传时兑现为 key 数组。取消一律兑现为 []。
  let activeNodePicker = null;

  // 没有稳定 id 的条目（微博评论）拿内容算一个指纹当 key。FNV-1a，够区分、不求防碰撞。
  function textFingerprint(value) {
    let hash = 0x811c9dc5;
    const text = String(value || "");
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function closeNodePicker(selectedKeys = null) {
    if (!activeNodePicker) return;
    const picker = activeNodePicker;
    activeNodePicker = null;
    cancelAnimationFrame(picker.frame);
    clearInterval(picker.rescan);
    picker.boxes.forEach((entry) => entry.button.remove());
    picker.bar.remove();
    document.removeEventListener("keydown", picker.onKeydown, true);
    if (picker.onPointerDown) window.removeEventListener("pointerdown", picker.onPointerDown, true);
    if (picker.onClickFallback) window.removeEventListener("click", picker.onClickFallback, true);
    // **一定要让等待方醒过来。** 调用方通常已经把自己的界面藏起来让开页面了，
    // 不 resolve 就是整个界面凭空消失。取消、Esc、外部主动关闭都走这里。
    picker.resolve?.(Array.isArray(selectedKeys) ? selectedKeys : []);
    picker.resolve = null;
  }

  function createNodePicker(options = {}) {
    closeNodePicker();
    const collect = typeof options.collect === "function" ? options.collect : () => [];
    const snapshotFn = typeof options.snapshot === "function" ? options.snapshot : null;
    const minimum = Number(options.minimum) || 2;
    const bar = document.createElement("div");
    bar.className = `eagle-reply-bar ${themeClass()}`.trim();
    const count = document.createElement("span");
    count.className = "eagle-reply-count";
    const loadMore = document.createElement("button");
    loadMore.type = "button";
    loadMore.className = "eagle-reply-action";
    loadMore.textContent = "向下多加载几条";
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "eagle-reply-action is-primary";
    confirm.textContent = options.confirmLabel || "生成长图";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "eagle-reply-action";
    cancel.textContent = "取消";
    bar.append(count, loadMore, confirm, cancel);
    document.body.append(bar);

    const picker = { bar, boxes: [], resolve: null, selected: new Set(), frame: 0, rescan: 0,
      order: [], snapshots: new Map(),
      actions: [], skipNextClick: false, onPointerDown: null, onClickFallback: null,
      onKeydown: (event) => {
        if (event.key === "Escape") { event.preventDefault(); closeNodePicker(); }
      } };
    activeNodePicker = picker;
    document.addEventListener("keydown", picker.onKeydown, true);

    function refreshCount() {
      count.textContent = `已选 ${picker.selected.size} 条`;
      confirm.disabled = picker.selected.size < minimum;
    }

    // 元素还在页面上时拍一次快照，每个 key 只拍一次（重建的元素不重拍）。
    // 拍失败的不留缓存：这条下次再出现在页面上时还有机会。
    function takeSnapshot(key, element) {
      if (!snapshotFn || picker.snapshots.has(key) || !element?.isConnected) return;
      let pending;
      try {
        pending = Promise.resolve(snapshotFn(key, element));
      } catch (error) {
        pending = Promise.reject(error);
      }
      picker.snapshots.set(key, pending);
      pending.catch(() => {
        if (picker.snapshots.get(key) === pending) picker.snapshots.delete(key);
      });
    }

    // 把这一轮在页面上看到的 key（页面顺序）并进累计顺序。新 key 插在它前一个已知 key
    // 之后；前面没有已知 key 时（往上翻加载出更早的条目）插在后面第一个已知 key 之前。
    function mergeOrder(keys) {
      let cursor = -1;
      keys.forEach((key, index) => {
        const known = picker.order.indexOf(key);
        if (known >= 0) { cursor = known; return; }
        let insertAt = cursor + 1;
        if (cursor < 0) {
          const nextKnown = keys.slice(index + 1)
            .map((later) => picker.order.indexOf(later))
            .find((position) => position >= 0);
          insertAt = nextKnown ?? picker.order.length;
        }
        picker.order.splice(insertAt, 0, key);
        cursor = insertAt;
      });
    }

    function scan() {
      // 先清掉被站点回收的元素对应的复选框，同一个 key 的新元素才能在本轮接上。
      // 勾选状态按 key 记在 picker.selected，不随元素走。
      const items = collect().filter((item) => item?.element?.isConnected && item.key != null);
      // 有些虚拟列表直接在原节点上换内容，不会触发断开连接。
      const currentKeys = new Map(items.map((item) => [item.element, item.key]));
      picker.boxes = picker.boxes.filter((entry) => {
        if (currentKeys.get(entry.element) === entry.key) return true;
        entry.button.remove();
        return false;
      });
      mergeOrder(items.map((item) => item.key));
      const seen = new Set(picker.boxes.map((entry) => entry.key));
      for (const item of items) {
        if (seen.has(item.key)) continue;
        if (item.locked) {
          picker.selected.add(item.key);
          takeSnapshot(item.key, item.element);
        }
        const button = document.createElement("button");
        button.type = "button";
        button.className = "eagle-reply-check";
        button.setAttribute("role", "checkbox");
        if (item.locked) {
          button.classList.add("is-locked");
          button.setAttribute("aria-disabled", "true");
          button.title = options.lockedTitle || "必选";
        } else {
          button.title = options.itemTitle || "加入长图";
        }
        const checked = picker.selected.has(item.key);
        button.setAttribute("aria-checked", String(checked));
        button.dataset.checked = String(checked);
        // ⚠️ **不要在这里 addEventListener("click")。** X 与微博都在
        // document/window 的 capture 阶段 stopPropagation（免得点到卡片空白处
        // 触发它们自己的路由跳转），站点脚本又先于扩展加载、监听器排在前面，
        // 于是事件走到一半就断了，按钮看得见却点不动。
        // 统一走下面那个 window capture 的命中派发，见 dispatchHit。
        // 键盘操作（Enter/Space 合成的 click）由 onClickFallback 兜底。
        document.body.append(button);
        picker.boxes.push({ key: item.key, element: item.element, button, locked: Boolean(item.locked) });
        seen.add(item.key);
      }
      refreshCount();
    }

    // 站点的 capture 拦截挡不住这里：stopPropagation 只阻止事件传到**下一个节点**，
    // 同一节点上的其它监听器照常执行，而 window 是 capture 链的第一站。
    // （真要挡住得用 stopImmediatePropagation，且必须比我们先在 window 上注册。）
    function toggleEntry(entry) {
      if (!entry || entry.locked) return;
      if (picker.selected.has(entry.key)) picker.selected.delete(entry.key);
      else picker.selected.add(entry.key);
      const now = picker.selected.has(entry.key);
      if (now) takeSnapshot(entry.key, entry.element);
      entry.button.dataset.checked = String(now);
      entry.button.setAttribute("aria-checked", String(now));
      refreshCount();
    }

    function dispatchHit(event) {
      const path = typeof event.composedPath === "function"
        ? event.composedPath()
        : [event.target];
      const hits = (element) => element && path.includes(element);
      const entry = picker.boxes.find((item) => hits(item.button));
      if (entry) {
        event.preventDefault();
        event.stopPropagation();
        toggleEntry(entry);
        return true;
      }
      // 操作条的按钮同样挂在 body 上，同样会被站点拦掉，一起走这条路。
      for (const [element, action] of picker.actions) {
        if (!hits(element) || element.disabled) continue;
        event.preventDefault();
        event.stopPropagation();
        action();
        return true;
      }
      return false;
    }

    picker.onPointerDown = (event) => {
      if (dispatchHit(event)) picker.skipNextClick = true;
    };
    // 键盘触发的 click 没有 pointerdown，兜一层。
    // 去重用**一次性标记**而不是时间窗：按时间窗写过一版，300ms 内的第二次
    // 真实点击会被当成同一次交互吃掉，连点两下只生效一下。
    picker.onClickFallback = (event) => {
      if (picker.skipNextClick) { picker.skipNextClick = false; return; }
      dispatchHit(event);
    };
    window.addEventListener("pointerdown", picker.onPointerDown, true);
    window.addEventListener("click", picker.onClickFallback, true);

    function follow() {
      for (const entry of picker.boxes) {
        const rect = entry.element.getBoundingClientRect();
        // 完全滚出视口就藏起来，省一次布局抖动，也避免糊在屏幕边缘。
        const visible = rect.bottom > 0 && rect.top < window.innerHeight && rect.width > 0;
        entry.button.style.display = visible ? "block" : "none";
        if (!visible) continue;
        entry.button.style.top = `${Math.round(Math.max(8, rect.top + 10))}px`;
        entry.button.style.left = `${Math.round(rect.right - 44)}px`;
      }
      picker.frame = requestAnimationFrame(follow);
    }

    const onLoadMore = async () => {
      // 显式的一次「滚到底再回来」，不做自动无限滚：自动滚会打乱阅读位置，
      // 也更容易撞上站点的限流。
      const from = window.scrollY;
      loadMore.disabled = true;
      loadMore.textContent = "正在加载…";
      window.scrollTo({ top: document.body.scrollHeight, behavior: "auto" });
      await new Promise((resolve) => setTimeout(resolve, 900));
      window.scrollTo({ top: from, behavior: "auto" });
      scan();
      loadMore.disabled = false;
      loadMore.textContent = "向下多加载几条";
    };

    const done = new Promise((resolve) => { picker.resolve = resolve; });
    picker.actions = [
      [loadMore, onLoadMore],
      [confirm, async () => {
        // 顺序**一律按页面顺序**，不按点击顺序——用户选的是"要哪几条"，
        // 不是"排成什么序"。用累计的 order 而不是当前的 boxes：已滚走的也要算上。
        const keys = picker.order.filter((key) => picker.selected.has(key));
        if (!snapshotFn) {
          closeNodePicker(keys);
          return;
        }
        // 还在页面上却没拍成的（拍失败过），确认前再补拍一次。
        picker.boxes.forEach((entry) => {
          if (picker.selected.has(entry.key)) takeSnapshot(entry.key, entry.element);
        });
        confirm.disabled = true;
        confirm.textContent = "正在整理…";
        const values = await Promise.all(keys.map((key) =>
          (picker.snapshots.get(key) || Promise.resolve(null)).catch(() => null)));
        // 整理期间用户按了取消 / Esc：那边已经兑现过 []，这里什么都别做。
        if (activeNodePicker !== picker) return;
        closeNodePicker(values.filter((value) => value != null));
      }],
      [cancel, () => closeNodePicker()]
    ];

    scan();
    picker.frame = requestAnimationFrame(follow);
    picker.rescan = setInterval(scan, 700);
    return done;
  }

  globalThis.EagleShared = {
    cleanFileName,
    saveIconMarkup,
    statusMarkup,
    buildStandardSaveOptions,
    createSaveIcon,
    createStatusMark,
    playSaveBurst,
    prepareFeedbackAudio,
    playFeedbackSound,
    themeClass,
    savesToBrowser,
    saveTargetLabel,
    saveActionLabel,
    openMenu,
    closeMenus,
    openImagePicker,
    createNodePicker,
    closeNodePicker,
    textFingerprint,
    createShareCardIcon
  };
})();
