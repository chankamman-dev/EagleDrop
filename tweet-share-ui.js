(() => {
  if (globalThis.EagleTweetShareUI) return;

  const queueUi = () => globalThis.EagleMediaQueueUI;
  let activeOverlay = null;

  // 弹窗里可直接调的外观项。与 background.js 的 SHARE_OVERRIDE_RULES 一一对应——
  // 改这里要同步改那边，否则改了没反应。
  const EDITOR_KEYS = Object.freeze([
    "shareTheme", "shareBackground", "shareBackgroundColor", "shareBodyFontSize", "shareAspect",
    "shareFormat", "shareExportScale",
    "showShareMetrics", "showShareTranslationLabel", "showShareWatermark", "showShareQrCode"
  ]);

  // 「正文」不是渲染参数，而是**内容**层的切换：改它要回到页面上重新取一次正文。
  // 只在这条推文确实有译文时才出现，由 open() 的 options.hasTranslation 决定。
  const TEXT_MODE_SEGMENT = Object.freeze({
    key: "xTextMode",
    label: "正文",
    options: [["original", "原文"], ["translated", "译文"], ["bilingual", "双语"]]
  });

  const SEGMENTS = Object.freeze([
    { key: "shareTheme", label: "主题", options: [["light", "浅色"], ["dark", "深色"], ["auto", "跟随"]] },
    { key: "shareBackground", label: "背景", options: [["gradient", "渐变"], ["solid", "纯色"], ["transparent", "透明"], ["none", "无"]] },
    { key: "shareBodyFontSize", label: "字号", options: [[30, "小"], [36, "标准"], [42, "大"], [48, "特大"]] },
    { key: "shareAspect", label: "画幅", options: [["auto", "自动"], ["1:1", "1:1"], ["4:5", "4:5"]] },
    { key: "shareFormat", label: "格式", options: [["png", "PNG"], ["webp", "WebP"], ["jpeg", "JPEG"]] },
    { key: "shareExportScale", label: "倍率", options: [[1, "1×"], [2, "2×"]] }
  ]);

  const TOGGLES = Object.freeze([
    ["showShareMetrics", "互动数据"],
    ["showShareTranslationLabel", "译文标签"],
    ["showShareWatermark", "水印"],
    ["showShareQrCode", "二维码"]
  ]);

  function close() {
    if (!activeOverlay) return;
    const overlay = activeOverlay;
    activeOverlay = null;
    overlay.__eagleShareCleanup?.();
    overlay.classList.remove("is-open");
    setTimeout(() => overlay.remove(), 180);
  }

  async function dataUrlBlob(dataUrl) {
    const response = await fetch(dataUrl);
    return response.blob();
  }

  // 剪贴板写入只保证支持 image/png；WebP/JPEG 需要先转码再写入。
  async function reencodeToPng(dataUrl) {
    const response = await fetch(dataUrl);
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return canvas.convertToBlob({ type: "image/png" });
  }

  function actionButton(label, className = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `eagle-share-action ${className}`.trim();
    button.textContent = label;
    return button;
  }

  function shareCardAnnotation(card) {
    const parts = [String(card.text || "（推文无文字内容）")];
    if (card.translationLabel) parts.push(String(card.translationLabel));
    if (card.authorName || card.handle) {
      parts.push(`作者：${card.authorName || card.handle}${card.handle ? ` (${card.handle})` : ""}`);
    }
    if (card.datetime) parts.push(`发布时间：${card.datetime}`);
    const metrics = card.metrics && typeof card.metrics === "object" ? card.metrics : {};
    const metricText = [
      ["回复", metrics.replies],
      ["转发", metrics.reposts],
      ["喜欢", metrics.likes],
      ["收藏", metrics.bookmarks],
      ["浏览", metrics.views]
    ]
      .filter(([, value]) => String(value || ""))
      .map(([label, value]) => `${label} ${value}`)
      .join(" · ");
    if (metricText) parts.push(`推文数据：${metricText}`);
    if (card.quotedTweet) {
      const quote = card.quotedTweet;
      parts.push([
        "引用推文：",
        quote.authorName || quote.handle
          ? `作者：${quote.authorName || quote.handle}${quote.handle ? ` (${quote.handle})` : ""}`
          : "",
        quote.datetime ? `发布时间：${quote.datetime}` : "",
        String(quote.text || "（引用推文无文字内容）")
      ].filter(Boolean).join("\n"));
    }
    if (card.website) parts.push(`来源：${card.website}`);
    return parts.join("\n\n");
  }

  // 面向机器可读场景的引用格式：写笔记/发 issue 时比图片更有用。
  // 日期直接用 card.datetime 的 ISO 原值，不做本地化格式化。
  function shareCardMarkdown(card) {
    const quote = (value) => String(value || "").split("\n").map((line) => `> ${line}`.trimEnd()).join("\n");
    const parts = [quote(card.text || "（推文无文字内容）")];
    if (card.quotedTweet) {
      const q = card.quotedTweet;
      const who = [q.authorName, q.handle].filter(Boolean).join(" ");
      parts.push(`> \n> > ${String(q.text || "").split("\n").join("\n> > ")}\n> > \n> > —— ${who}`);
    }
    const who = card.authorName ? `${card.authorName}${card.handle ? ` (${card.handle})` : ""}` : card.handle || "";
    const meta = [who, card.datetime || ""].filter(Boolean).join(" · ");
    parts.push(card.website ? `—— [${meta}](${card.website})` : `—— ${meta}`);
    return parts.join("\n\n");
  }

  // 长图的注释/Markdown = 每条按顺序拼起来，之间用分隔线断开。
  // 只留首条的元信息会让后面几条在 Eagle 里查无出处。
  function groupAnnotation(cards) {
    return cards.map(shareCardAnnotation).join("\n\n———\n\n");
  }
  function groupMarkdown(cards) {
    return cards.map(shareCardMarkdown).join("\n\n---\n\n");
  }

  function extLabel(mimeType) {
    return String(mimeType || "image/png").split("/")[1].toUpperCase();
  }

  // 018 起 card 可以是数组：>1 条走长图（RENDER_TWEET_GROUP_CARD），
  // 其余一切——编辑外观、保存、复制、下载——两条路完全共用。
  async function open(card, options = {}) {
    close();
    // 这四个都会被「加入回复 / 整条线程」就地改写——弹窗不重开，原地换成长图。
    let cards = (Array.isArray(card) ? card : [card]).filter(Boolean);
    let head = cards[0] || {};
    let isGroup = cards.length > 1;
    let groupKind = options.group === "replies" ? "replies" : "thread";
    // expandGroup 由 content.js 注入，闭包里带着 statusId 与 X 的 DOM 逻辑。
    // 弹窗只认「调用它会拿回一批新卡片」，不关心线程是怎么识别、回复是怎么勾的——
    // 这层隔离让 tweet-share-ui.js 不必依赖任何 X 特有的东西。
    const expandGroup = options.expandGroup && typeof options.expandGroup === "object"
      ? options.expandGroup
      : null;
    // resolveText(mode) 由调用方（content.js）提供，闭包里带着 statusId。
    // 其它站点不提供，语言切换就整块不出现。
    const resolveText = typeof options.resolveText === "function" ? options.resolveText : null;
    const canSwitchText = Boolean(resolveText && options.hasTranslation);
    const overlay = document.createElement("div");
    overlay.className = `eagle-share-overlay ${globalThis.EagleShared?.themeClass?.() || ""}`.trim();
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "eagle-share-title");

    const panel = document.createElement("section");
    panel.className = "eagle-share-panel";
    const header = document.createElement("header");
    const heading = document.createElement("div");
    const eyebrow = document.createElement("span");
    eyebrow.textContent = isGroup
      ? `${groupKind === "replies" ? "回复合集" : "线程分享图"} · ${cards.length} 条`
      : "推文分享图";
    const title = document.createElement("h2");
    title.id = "eagle-share-title";
    title.textContent = "正在生成图片…";
    heading.append(eyebrow, title);
    const closeButton = actionButton("", "eagle-share-close");
    closeButton.setAttribute("aria-label", "关闭推文分享图");
    const closeIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    closeIcon.setAttribute("viewBox", "0 0 24 24");
    closeIcon.setAttribute("aria-hidden", "true");
    const closePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    closePath.setAttribute("d", "M5 5l14 14M19 5L5 19");
    closePath.setAttribute("fill", "none");
    closePath.setAttribute("stroke", "currentColor");
    closePath.setAttribute("stroke-width", "2.5");
    closePath.setAttribute("stroke-linecap", "round");
    closeIcon.append(closePath);
    closeButton.append(closeIcon);
    header.append(heading, closeButton);

    const preview = document.createElement("div");
    preview.className = "eagle-share-preview is-loading";
    const loader = document.createElement("span");
    loader.className = "eagle-share-loader";
    const loadingText = document.createElement("strong");
    loadingText.textContent = "正在排版正文与媒体…";
    preview.append(loader, loadingText);

    const editor = document.createElement("div");
    editor.className = "eagle-share-editor";
    editor.hidden = true;

    const status = document.createElement("p");
    status.className = "eagle-share-status";
    status.textContent = "生成后可以保存到 Eagle、复制、下载，或使用系统分享。";
    const footer = document.createElement("footer");
    panel.append(header, preview, editor, status, footer);
    overlay.append(panel);
    document.body.append(overlay);
    activeOverlay = overlay;
    void overlay.offsetWidth;
    overlay.classList.add("is-open");

    closeButton.addEventListener("click", close);
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
    overlay.addEventListener("pointerdown", (event) => event.stopPropagation());
    overlay.addEventListener("click", (event) => event.stopPropagation());
    const onKeydown = (event) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeydown, true);

    // ---- 外观草稿 ----------------------------------------------------------
    // draft 既是渲染用的 overrides，也是控件的显示状态。改动同时写回设置，
    // 让这次的选择成为下次的默认——设置页里的同名项是同一份数据。
    await globalThis.EagleSettings?.ready;
    const stored = globalThis.EagleSettings?.get?.() || {};
    const draft = {};
    EDITOR_KEYS.forEach((key) => { draft[key] = stored[key]; });
    // xTextMode 也放进 draft，控件状态与写回设置才能走同一套逻辑。
    // 它会被一并塞进 overrides，但后台的白名单不认这个键，会原样忽略。
    if (canSwitchText) draft.xTextMode = stored.xTextMode || "translated";
    // 传进来的 card.text 已经是按当前设置取好的，先入缓存，来回切不必重复点页面。
    let appliedTextMode = draft.xTextMode || "";
    let activeText = String(head.text || "");
    const textCache = new Map();
    if (appliedTextMode) textCache.set(appliedTextMode, activeText);

    let renderToken = 0;
    let persistTimer = 0;
    let renderTimer = 0;
    // 每次渲染的结果都放这里；按钮回调一律读它，不要捕获某一次的 response。
    let current = null;
    // 实际送去渲染的那批卡片（首条的正文语言可能已被换过）。注释与 Markdown 都用它，
    // 否则导出的文字会和图上的对不上。单卡时就是只有一个元素的数组。
    let activeCards = cards;

    overlay.__eagleShareCleanup = () => {
      document.removeEventListener("keydown", onKeydown, true);
      clearTimeout(persistTimer);
      clearTimeout(renderTimer);
      renderToken += 1;
    };

    function persistDraft() {
      clearTimeout(persistTimer);
      // 拖色板会连续触发，攒一下再写 storage。写失败不影响本次渲染（渲染走 overrides）。
      persistTimer = setTimeout(() => {
        globalThis.EagleSettings?.update?.({ ...draft })?.catch?.(() => {});
      }, 400);
    }

    // ---- 控件 --------------------------------------------------------------
    const controls = [];

    function syncControls() {
      controls.forEach((sync) => sync());
      editor.dataset.background = String(draft.shareBackground || "gradient");
    }

    function setValue(key, value) {
      if (draft[key] === value) return;
      draft[key] = value;
      syncControls();
      persistDraft();
      scheduleRender();
    }

    function buildField(labelText, control) {
      const row = document.createElement("div");
      row.className = "eagle-share-field";
      const label = document.createElement("span");
      label.textContent = labelText;
      row.append(label, control);
      return row;
    }

    function buildSegment(spec) {
      const group = document.createElement("div");
      group.className = "eagle-share-seg";
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", spec.label);
      const buttons = spec.options.map(([value, text]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "eagle-share-seg-item";
        button.textContent = text;
        button.addEventListener("click", () => setValue(spec.key, value));
        group.append(button);
        return [value, button];
      });
      controls.push(() => {
        buttons.forEach(([value, button]) => {
          const on = draft[spec.key] === value;
          button.classList.toggle("is-active", on);
          button.setAttribute("aria-pressed", on ? "true" : "false");
        });
      });
      return buildField(spec.label, group);
    }

    function buildToggles() {
      const group = document.createElement("div");
      group.className = "eagle-share-chips";
      const chips = TOGGLES.map(([key, text]) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "eagle-share-chip";
        chip.textContent = text;
        chip.addEventListener("click", () => setValue(key, draft[key] === false ? true : !draft[key]));
        group.append(chip);
        return [key, chip];
      });
      controls.push(() => {
        chips.forEach(([key, chip]) => {
          const on = draft[key] !== false;
          chip.classList.toggle("is-active", on);
          chip.setAttribute("aria-pressed", on ? "true" : "false");
        });
      });
      const row = buildField("显示", group);
      row.classList.add("eagle-share-field-toggles");
      return row;
    }

    function buildColorField() {
      const input = document.createElement("input");
      input.type = "color";
      input.className = "eagle-share-color";
      input.addEventListener("input", () => setValue("shareBackgroundColor", input.value));
      controls.push(() => { input.value = draft.shareBackgroundColor || "#f2f3f7"; });
      const row = buildField("底色", input);
      row.classList.add("eagle-share-field-color");
      return row;
    }

    // 折叠壳 + 内容层两层：折叠动画过渡的是外层 grid 的行高，内层必须是**单个**
    // 子元素，否则 grid-template-rows: 0fr 只压住第一行，剩下的走隐式 auto 行，
    // 收不起来。内层自己是流式换行的，控件够短就并排。
    const editorBody = document.createElement("div");
    editorBody.className = "eagle-share-editor-body";
    // 裁剪层不带内边距：0fr 轨道把网格项的**内容**压到 0，但它自身的 padding
    // 仍会计入轨道最小尺寸，折叠后残留一条 14px 的空条。内边距因此下放一层。
    const editorClip = document.createElement("div");
    editorClip.className = "eagle-share-editor-clip";
    const editorGrid = document.createElement("div");
    editorGrid.className = "eagle-share-editor-grid";
    // 正文语言排在最前：它改的是卡片装什么，比外观更靠前。
    if (canSwitchText) editorGrid.append(buildSegment(TEXT_MODE_SEGMENT));
    SEGMENTS.slice(0, 2).forEach((spec) => editorGrid.append(buildSegment(spec)));
    editorGrid.append(buildColorField());
    SEGMENTS.slice(2).forEach((spec) => editorGrid.append(buildSegment(spec)));
    editorGrid.append(buildToggles());
    editorClip.append(editorGrid);
    editorBody.append(editorClip);

    const editorToggle = document.createElement("button");
    editorToggle.type = "button";
    editorToggle.className = "eagle-share-editor-toggle";
    editorToggle.setAttribute("aria-expanded", "false");
    const editorToggleLabel = document.createElement("span");
    editorToggleLabel.textContent = "编辑外观";
    const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevron.setAttribute("viewBox", "0 0 24 24");
    chevron.setAttribute("aria-hidden", "true");
    const chevronPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    chevronPath.setAttribute("d", "M6 9l6 6 6-6");
    chevronPath.setAttribute("fill", "none");
    chevronPath.setAttribute("stroke", "currentColor");
    chevronPath.setAttribute("stroke-width", "2.2");
    chevronPath.setAttribute("stroke-linecap", "round");
    chevronPath.setAttribute("stroke-linejoin", "round");
    chevron.append(chevronPath);
    editorToggle.append(editorToggleLabel, chevron);
    editorToggle.addEventListener("click", () => {
      const expanded = editor.dataset.open !== "true";
      editor.dataset.open = expanded ? "true" : "false";
      editorToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    });
    editor.dataset.open = "false";
    editor.append(editorToggle, editorBody);
    syncControls();

    // ---- 渲染 --------------------------------------------------------------
    const image = document.createElement("img");
    image.alt = `${head.authorName || head.handle || "推文"}的${isGroup ? "长图" : "分享图"}预览`;

    const saveToEagle = actionButton("保存到 Eagle", "is-primary");
    const copy = actionButton("复制图片");
    const copyMarkdown = actionButton("复制 Markdown");
    const download = actionButton("下载 PNG");
    let shareButton = null;

    function resetActionLabels() {
      saveToEagle.disabled = false;
      saveToEagle.textContent = "保存到 Eagle";
      copy.disabled = false;
      copy.textContent = "复制图片";
      copyMarkdown.textContent = "复制 Markdown";
      download.disabled = false;
      download.textContent = `下载 ${extLabel(current?.mimeType)}`;
    }

    function scheduleRender() {
      clearTimeout(renderTimer);
      // 连点分段控件时只渲染最后一次；渲染一次要跑整套排版，不该每点一下都跑。
      renderTimer = setTimeout(() => {
        renderCard().catch((error) => {
          // 重排失败不关弹窗——上一版图还在，把原因写进状态行让用户能改回去。
          if (activeOverlay !== overlay) return;
          preview.classList.remove("is-busy");
          status.textContent = error.message || String(error);
          queueUi()?.showFeedback?.(status.textContent, "error", 5000);
        });
      }, 140);
    }

    async function renderCard() {
      renderToken += 1;
      const token = renderToken;
      preview.classList.add("is-busy");
      // 换语言要回页面上点按钮再等回填，比纯重排慢得多，值得单独提示。
      const switchingText = canSwitchText && draft.xTextMode !== appliedTextMode;
      status.textContent = switchingText ? "正在切换正文语言…" : "正在重新排版…";
      if (switchingText) {
        const mode = draft.xTextMode;
        if (!textCache.has(mode)) textCache.set(mode, await resolveText(mode));
        if (token !== renderToken || activeOverlay !== overlay) return;
        activeText = textCache.get(mode) || activeText;
        appliedTextMode = mode;
      }
      // 显示原文时「翻译自 日语」这行标签是错的，直接不给。
      // 长图下语言切换只作用于首条（见 content.js 的 exportTweetGroupCard），
      // 所以只重建第一张，其余原样传回去。
      activeCards = cards.map((item, index) => (index === 0
        ? {
          ...item,
          text: activeText,
          translationLabel: draft.xTextMode === "original" ? "" : item.translationLabel
        }
        : item));
      const response = await chrome.runtime.sendMessage(isGroup
        ? {
          type: "RENDER_TWEET_GROUP_CARD",
          cards: activeCards,
          group: groupKind,
          overrides: { ...draft },
          historyId: current?.response?.historyId || ""
        }
        : {
          type: "RENDER_TWEET_SHARE_CARD",
          card: activeCards[0],
          overrides: { ...draft },
          // 首次渲染为空；之后带上上一次拿到的 id，让后台回填同一条剪藏记录。
          // 不带的话，在「编辑外观」里每点一下就会多出一条重复历史。
          historyId: current?.response?.historyId || ""
        });
      // 弹窗已关闭或又有新的一次渲染：这批结果作废，别覆盖界面。
      if (token !== renderToken || activeOverlay !== overlay) return;
      if (!response?.ok || !response.dataUrl) throw new Error(response?.error || "分享图生成失败。");

      const mimeType = response.mimeType || "image/png";
      const blob = await dataUrlBlob(response.dataUrl);
      if (token !== renderToken || activeOverlay !== overlay) return;
      current = {
        response,
        blob,
        mimeType,
        file: new File([blob], response.filename || "推文分享图.png", { type: mimeType })
      };

      image.src = response.dataUrl;
      preview.classList.remove("is-loading", "is-busy");
      if (image.parentNode !== preview) preview.replaceChildren(image);
      title.textContent = "分享图已生成";
      editor.hidden = false;
      status.textContent = response.scaleLimited
        // 选了 2× 却拿到 1890px 宽，不说一声会以为倍率没生效。
        ? `${response.width} × ${response.height} · 内容过长，已降低倍率以免超出画布上限`
        : response.aspectIgnored
          // 长图本来就是超高比例，套画幅预设只会加一堆无意义留白，直接忽略并说明。
          ? `${response.width} × ${response.height} · 长图不套用画幅预设`
          : response.aspectFallback
            ? `${response.width} × ${response.height} · 内容超出所选画幅，已按实际高度输出`
            : `${response.width} × ${response.height} ${extLabel(mimeType)}`;
      resetActionLabels();
      if (shareButton) {
        shareButton.hidden = !(typeof navigator.share === "function"
          && navigator.canShare?.({ files: [current.file] }));
      }
    }

    // 收起弹窗 → 让调用方去页面上拿 statusId（线程是直接算，回复要用户勾）
    // → 拿回新卡片后原地重渲成长图 → 弹窗回来。
    // **不关闭弹窗**：关掉再开会丢掉用户已经调好的外观草稿，也会新起一条剪藏记录。
    async function expandInto(kind, button) {
      if (!expandGroup) return;
      const previousLabel = button.textContent;
      button.disabled = true;
      try {
        // 勾选模式要在页面上点，弹窗必须让开。用 hidden 而不是 remove——
        // 保留 DOM 才能把外观草稿、historyId、已生成的图原样接回来。
        overlay.classList.remove("is-open");
        overlay.style.display = "none";
        const next = kind === "thread"
          ? await expandGroup.expandThread?.()
          : await expandGroup.pickReplies?.();
        overlay.style.display = "";
        void overlay.offsetWidth;
        overlay.classList.add("is-open");
        // 用户在勾选模式里点了取消，或只剩一条：什么都不做，维持现状。
        if (!Array.isArray(next) || next.length < 2) {
          button.disabled = false;
          button.textContent = previousLabel;
          return;
        }
        cards = next;
        head = cards[0] || {};
        isGroup = true;
        groupKind = kind;
        eyebrow.textContent = `${kind === "replies" ? "回复合集" : "线程分享图"} · ${cards.length} 条`;
        // 换成长图后这两个按钮就没有意义了（长图里再加长图没有定义）。
        groupButtons.forEach((item) => item.remove());
        // historyId 一并丢掉：长图与单卡在剪藏历史里是**两条独立记录**
        // （sourceKey 命名空间不同），沿用会把单卡那条覆盖掉。
        current = null;
        // 直接调 renderCard 而不是 scheduleRender：后者是 debounce 的、不返回
        // Promise，await 它会立刻往下走，错误也落不进这里的 catch。
        await renderCard();
      } catch (error) {
        overlay.style.display = "";
        overlay.classList.add("is-open");
        button.disabled = false;
        button.textContent = previousLabel;
        status.textContent = error?.message || String(error);
      }
    }

    saveToEagle.addEventListener("click", async () => {
      if (!current) return;
      const snapshot = current;
      saveToEagle.disabled = true;
      saveToEagle.textContent = "正在保存…";
      try {
        const saved = await chrome.runtime.sendMessage({
          type: "SAVE_GENERATED_TO_EAGLE",
          dataUrl: snapshot.response.dataUrl,
          // 带回生成时的历史记录 ID，让后台回填同一条而不是新增一条。
          historyId: snapshot.response.historyId || "",
          item: {
            name: (snapshot.response.filename || "推文分享图.png").replace(/\.(?:png|webp|jpe?g)$/i, ""),
            website: head.website || "",
            annotation: isGroup ? groupAnnotation(activeCards) : shareCardAnnotation(activeCards[0]),
            // 不再在这里写死标签：插件自带标签按站点由后台给（以前微博 / Reddit 的图也被标成 X），
            // 设置页的标签模板也在后台套用。
            site: head.site || "x",
            kind: head.kind || "",
            group: isGroup,
            author: head.authorName || ""
          }
        });
        if (!saved?.ok) throw new Error(saved?.error || "Eagle 没有完成导入。");
        saveToEagle.textContent = "已保存";
        status.textContent = `${extLabel(snapshot.mimeType)} 已保存到 Eagle。`;
        queueUi()?.showFeedback?.("推文分享图已保存到 Eagle", "success");
        globalThis.EagleShared?.playFeedbackSound?.("success");
      } catch (error) {
        saveToEagle.disabled = false;
        saveToEagle.textContent = "保存到 Eagle";
        status.textContent = error.message || String(error);
        queueUi()?.showFeedback?.(status.textContent, "error", 5000);
      }
    });

    copy.addEventListener("click", async () => {
      if (!current) return;
      const snapshot = current;
      copy.disabled = true;
      try {
        if (!navigator.clipboard?.write || typeof ClipboardItem !== "function") {
          throw new Error("当前浏览器不支持复制图片，请使用下载按钮。");
        }
        const clipboardBlob = snapshot.mimeType === "image/png"
          ? snapshot.blob
          : await reencodeToPng(snapshot.response.dataUrl);
        await navigator.clipboard.write([new ClipboardItem({ "image/png": clipboardBlob })]);
        copy.textContent = "已复制";
        status.textContent = "图片已复制，可直接粘贴到聊天或社交应用。";
        queueUi()?.showFeedback?.("推文分享图已复制", "success");
        globalThis.EagleShared?.playFeedbackSound?.("success");
      } catch (error) {
        copy.disabled = false;
        status.textContent = error.message || String(error);
        queueUi()?.showFeedback?.(status.textContent, "error", 5000);
      }
    });

    copyMarkdown.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(isGroup ? groupMarkdown(activeCards) : shareCardMarkdown(activeCards[0]));
        copyMarkdown.textContent = "已复制";
        status.textContent = "Markdown 引用已复制，可直接粘贴到笔记。";
        queueUi()?.showFeedback?.("Markdown 已复制", "success");
      } catch (error) {
        status.textContent = error.message || String(error);
        queueUi()?.showFeedback?.(status.textContent, "error", 5000);
      }
    });

    download.addEventListener("click", async () => {
      if (!current) return;
      const snapshot = current;
      download.disabled = true;
      try {
        const saved = await chrome.runtime.sendMessage({
          type: "DOWNLOAD_GENERATED_FILE",
          dataUrl: snapshot.response.dataUrl,
          filename: snapshot.response.filename || "推文分享图.png"
        });
        if (!saved?.ok) throw new Error(saved?.error || "浏览器没有创建下载任务。");
        download.textContent = "已下载";
        status.textContent = `${extLabel(snapshot.mimeType)} 已保存到浏览器下载目录。`;
        queueUi()?.showFeedback?.("推文分享图已下载", "success");
        globalThis.EagleShared?.playFeedbackSound?.("success");
      } catch (error) {
        download.disabled = false;
        status.textContent = error.message || String(error);
        queueUi()?.showFeedback?.(status.textContent, "error", 5000);
      }
    });

    // ---- 加入更多推文（018 的两个入口，019 之后从工具栏弹窗挪到这里）----------
    // 放在分享图弹窗里，是因为用户是在「看着这张图」的时候才想到要不要带上回复；
    // 挂在工具栏弹窗那种"生成之前先选"的位置，等于要求用户提前想清楚。
    const groupButtons = [];
    if (expandGroup && !isGroup) {
      if (expandGroup.threadCount > 1) {
        // 文案要说清**点了会发生什么**。第一版写「整条线程 · 7 条」，
        // 用户直接问"这是什么意思"——"线程"是开发者词汇，而且它没说出结果。
        const threadButton = actionButton(`把 ${expandGroup.threadCount} 条拼成长图`);
        threadButton.title = `这条推文和同一作者紧接着发的共 ${expandGroup.threadCount} 条，`
          + "竖排拼成一张长图（发推串的场景）。";
        threadButton.addEventListener("click", () => expandInto("thread", threadButton));
        groupButtons.push(threadButton);
      }
      if (typeof expandGroup.pickReplies === "function") {
        const repliesButton = actionButton("挑几条回复一起拼");
        repliesButton.title = "在页面上勾选要保留的回复，连同原文拼成一张长图。";
        repliesButton.addEventListener("click", () => expandInto("replies", repliesButton));
        groupButtons.push(repliesButton);
      }
    }

    footer.append(saveToEagle, copy, copyMarkdown, download, ...groupButtons);
    if (typeof navigator.share === "function") {
      shareButton = actionButton("系统分享");
      shareButton.hidden = true;
      shareButton.addEventListener("click", async () => {
        if (!current) return;
        try {
          await navigator.share({
            files: [current.file],
            title: head.authorName ? `${head.authorName} 的推文` : "推文分享图",
            text: head.website || ""
          });
        } catch (error) {
          if (error?.name !== "AbortError") {
            status.textContent = error.message || "系统分享失败，请改用复制或下载。";
          }
        }
      });
      footer.append(shareButton);
    }

    try {
      await renderCard();
      if (activeOverlay !== overlay) return { ok: true, cancelled: true };
      saveToEagle.focus();
      return { ok: true, shareCard: true, resultMessage: "推文分享图已生成。" };
    } catch (error) {
      if (activeOverlay === overlay) close();
      queueUi()?.showFeedback?.(error.message || String(error), "error", 6000);
      if (error && typeof error === "object") error.shareNotified = true;
      throw error;
    }
  }

  globalThis.EagleTweetShareUI = Object.freeze({ open, close });
})();
