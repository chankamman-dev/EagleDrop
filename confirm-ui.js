(() => {
  if (globalThis.EagleSaveConfirm) return;

  const settings = globalThis.EagleSettings;
  const FOLDER_MEMORY_KEY = "confirmationFolderBySite";
  const PRESETS = {
    compact: { gap: 0, padding: 0, background: "transparent", radius: 0 },
    card: { gap: 24, padding: 32, background: "#f5f6fa", radius: 12 },
    dark: { gap: 24, padding: 32, background: "#15171c", radius: 12 }
  };
  let activeFinish = null;

  function clamp(value, min, max, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(Math.max(min, Math.min(max, number))) : fallback;
  }

  function globalStitchOptions() {
    const value = settings.get();
    return {
      preset: value.stitchPreset,
      width: value.stitchWidth,
      customWidth: value.stitchCustomWidth,
      gap: value.stitchGap,
      padding: value.stitchPadding,
      background: value.stitchBackground,
      format: value.stitchFormat,
      overflow: value.stitchOverflow,
      splitHeight: value.stitchSplitHeight,
      radius: value.stitchRadius
    };
  }

  function flattenFolders(folders, depth = 0, parentPath = "", output = []) {
    for (const folder of folders || []) {
      if (!folder?.id) continue;
      const name = String(folder.name || "未命名文件夹");
      const path = parentPath ? `${parentPath} / ${name}` : name;
      output.push({ id: folder.id, name, path, depth });
      flattenFolders(folder.children, depth + 1, path, output);
    }
    return output;
  }

  function inputField(label, input, hint = "") {
    const field = document.createElement("label");
    field.className = "eagle-confirm-field";
    const heading = document.createElement("span");
    heading.className = "eagle-confirm-label";
    heading.textContent = label;
    field.append(heading, input);
    if (hint) {
      const help = document.createElement("small");
      help.textContent = hint;
      field.append(help);
    }
    return field;
  }

  function createInput(type, value, attributes = {}) {
    const input = document.createElement("input");
    input.type = type;
    input.value = value ?? "";
    for (const [key, item] of Object.entries(attributes)) input.setAttribute(key, String(item));
    return input;
  }

  function createSelect(options, value) {
    const select = document.createElement("select");
    for (const [optionValue, label] of options) {
      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = label;
      select.append(option);
    }
    select.value = value;
    return select;
  }

  function tagList(value) {
    return Array.from(new Set(String(value || "")
      .split(/[,，\n]/)
      .map((tag) => tag.trim())
      .filter(Boolean)));
  }

  async function rememberedFolder(site) {
    try {
      const stored = await chrome.storage.local.get(FOLDER_MEMORY_KEY);
      return stored[FOLDER_MEMORY_KEY]?.[site] || "";
    } catch (_error) {
      return "";
    }
  }

  async function rememberFolder(site, folderId) {
    const stored = await chrome.storage.local.get(FOLDER_MEMORY_KEY);
    await chrome.storage.local.set({
      [FOLDER_MEMORY_KEY]: { ...(stored[FOLDER_MEMORY_KEY] || {}), [site]: folderId }
    });
  }

  function open(sourcePayload) {
    return new Promise(async (resolve) => {
      activeFinish?.(null);
      await settings.ready;
      const payload = structuredClone(sourcePayload);
      const savesToBrowser = payload.destination === "browser";
      const overlay = document.createElement("div");
      overlay.className = "eagle-confirm-overlay";
      overlay.classList.toggle("eagle-confirm-dark", globalThis.EagleShared?.themeClass?.() === "eagle-theme-dark");
      overlay.setAttribute("role", "presentation");
      const panel = document.createElement("section");
      panel.className = "eagle-confirm-panel";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute("aria-labelledby", "eagle-confirm-title");
      const form = document.createElement("form");

      const header = document.createElement("header");
      const headerCopy = document.createElement("div");
      const eyebrow = document.createElement("span");
      eyebrow.textContent = savesToBrowser ? "浏览器下载" : "保存到 Eagle";
      const title = document.createElement("h2");
      title.id = "eagle-confirm-title";
      title.textContent = savesToBrowser ? "确认下载文件" : "确认并整理素材";
      headerCopy.append(eyebrow, title);
      const close = document.createElement("button");
      close.type = "button";
      close.className = "eagle-confirm-close";
      close.setAttribute("aria-label", "取消保存");
      close.textContent = "×";
      header.append(headerCopy, close);

      const summary = document.createElement("div");
      summary.className = "eagle-confirm-summary";
      const thumbnail = document.createElement("span");
      thumbnail.className = "eagle-confirm-thumb";
      const thumbnailUrl = payload.thumbnail || payload.imageUrls?.[0] || payload.media?.[0]?.poster || "";
      if (thumbnailUrl) {
        const image = document.createElement("img");
        image.src = thumbnailUrl;
        image.alt = "";
        image.addEventListener("error", () => {
          image.remove();
          thumbnail.textContent = "↓";
        });
        thumbnail.append(image);
      } else {
        thumbnail.textContent = "↓";
      }
      const summaryCopy = document.createElement("span");
      const summaryName = document.createElement("strong");
      summaryName.textContent = payload.name || "媒体素材";
      const imageCount = payload.imageUrls?.length || 0;
      const mediaCount = payload.media?.length || 0;
      const summaryMeta = document.createElement("small");
      summaryMeta.textContent = `${imageCount ? `${imageCount} 张图片` : ""}${imageCount && mediaCount ? " · " : ""}${mediaCount ? `${mediaCount} 个视频/GIF` : ""}` || "媒体素材";
      summaryCopy.append(summaryName, summaryMeta);
      summary.append(thumbnail, summaryCopy);

      const body = document.createElement("div");
      body.className = "eagle-confirm-body";
      const nameInput = createInput("text", payload.name || "", { maxlength: 180, required: true });
      const tagsInput = createInput("text", (payload.tags || []).join(", "), { maxlength: 500, placeholder: "标签之间用逗号分隔" });
      const folderSelect = createSelect([["", "未指定（Eagle 当前目录）"]], payload.folderId || "");
      folderSelect.disabled = true;
      const folderField = inputField("Eagle 文件夹", folderSelect, "正在读取文件夹…");
      const rememberLabel = document.createElement("label");
      rememberLabel.className = "eagle-confirm-check";
      const rememberInput = document.createElement("input");
      rememberInput.type = "checkbox";
      const rememberText = document.createElement("span");
      rememberText.textContent = "记住此网站使用的文件夹";
      rememberLabel.append(rememberInput, rememberText);
      folderField.append(rememberLabel);
      body.append(inputField("标题", nameInput));
      if (!savesToBrowser) body.append(inputField("标签", tagsInput), folderField);

      const shouldStitch = imageCount > 1 && payload.imageMode !== "separate";
      const stitchInputs = {};
      if (shouldStitch) {
        const stitch = { ...globalStitchOptions(), ...(payload.stitchOptions || {}) };
        const details = document.createElement("details");
        details.className = "eagle-confirm-stitch";
        const detailsTitle = document.createElement("summary");
        detailsTitle.textContent = "本次长图样式";
        const grid = document.createElement("div");
        grid.className = "eagle-confirm-grid";
        stitchInputs.preset = createSelect([["compact", "紧凑"], ["card", "卡片"], ["dark", "深色"], ["custom", "自定义"]], stitch.preset);
        stitchInputs.width = createSelect([["auto", "宽度：自动"], ["1080", "宽度：1080 px"], ["1440", "宽度：1440 px"], ["2160", "宽度：2160 px"], ["custom", "宽度：自定义"]], stitch.width);
        stitchInputs.customWidth = createInput("number", stitch.customWidth, { min: 480, max: 4096, step: 10, "aria-label": "自定义宽度" });
        stitchInputs.gap = createInput("number", stitch.gap, { min: 0, max: 64, step: 1 });
        stitchInputs.padding = createInput("number", stitch.padding, { min: 0, max: 96, step: 1 });
        stitchInputs.background = createInput("text", stitch.background, { maxlength: 24 });
        stitchInputs.radius = createInput("number", stitch.radius, { min: 0, max: 48, step: 1 });
        stitchInputs.format = createSelect([["auto", "格式：自动"], ["jpeg", "格式：JPEG"], ["png", "格式：PNG"]], stitch.format);
        stitchInputs.overflow = createSelect([["scale", "超长：整体缩小"], ["split", "超长：自动分段"], ["error", "超长：停止并提示"]], stitch.overflow);
        stitchInputs.splitHeight = createInput("number", stitch.splitHeight, { min: 5000, max: 30000, step: 1000 });
        grid.append(
          inputField("样式", stitchInputs.preset), inputField("输出宽度", stitchInputs.width),
          inputField("自定义宽度", stitchInputs.customWidth), inputField("图片间距", stitchInputs.gap),
          inputField("四周留白", stitchInputs.padding), inputField("背景颜色", stitchInputs.background),
          inputField("图片圆角", stitchInputs.radius), inputField("输出格式", stitchInputs.format),
          inputField("超长图处理", stitchInputs.overflow), inputField("分段高度", stitchInputs.splitHeight)
        );
        const updateStitchVisibility = () => {
          stitchInputs.customWidth.closest("label").hidden = stitchInputs.width.value !== "custom";
          stitchInputs.splitHeight.closest("label").hidden = stitchInputs.overflow.value !== "split";
        };
        stitchInputs.width.addEventListener("change", updateStitchVisibility);
        stitchInputs.overflow.addEventListener("change", updateStitchVisibility);
        stitchInputs.preset.addEventListener("change", () => {
          const preset = PRESETS[stitchInputs.preset.value];
          if (!preset) return;
          stitchInputs.gap.value = preset.gap;
          stitchInputs.padding.value = preset.padding;
          stitchInputs.background.value = preset.background;
          stitchInputs.radius.value = preset.radius;
        });
        [stitchInputs.gap, stitchInputs.padding, stitchInputs.background, stitchInputs.radius].forEach((input) => {
          input.addEventListener("input", () => { stitchInputs.preset.value = "custom"; });
        });
        updateStitchVisibility();
        details.append(detailsTitle, grid);
        body.append(details);
      }

      const footer = document.createElement("footer");
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "eagle-confirm-secondary";
      cancel.textContent = "取消";
      const submit = document.createElement("button");
      submit.type = "submit";
      submit.className = "eagle-confirm-primary";
      submit.textContent = savesToBrowser ? "确认下载" : "确认保存";
      footer.append(cancel, submit);
      form.append(header, summary, body, footer);
      panel.append(form);
      overlay.append(panel);
      document.body.append(overlay);

      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (activeFinish === finish) activeFinish = null;
        document.removeEventListener("keydown", onKeyDown, true);
        overlay.classList.remove("is-open");
        setTimeout(() => overlay.remove(), 180);
        resolve(value);
      };
      activeFinish = finish;
      const onKeyDown = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      };
      document.addEventListener("keydown", onKeyDown, true);
      close.addEventListener("click", () => finish(null));
      cancel.addEventListener("click", () => finish(null));
      overlay.addEventListener("mousedown", (event) => {
        if (event.target === overlay) finish(null);
      });
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        nameInput.setCustomValidity(nameInput.value.trim() ? "" : "标题不能为空。");
        if (!nameInput.reportValidity()) return;
        const background = stitchInputs.background?.value.trim() || "transparent";
        if (shouldStitch && background !== "transparent" && !CSS.supports("color", background)) {
          stitchInputs.background.setCustomValidity("请输入有效的 CSS 颜色，例如 #ffffff。");
          stitchInputs.background.reportValidity();
          return;
        }
        stitchInputs.background?.setCustomValidity("");
        payload.name = nameInput.value.trim();
        if (!savesToBrowser) payload.tags = tagList(tagsInput.value);
        if (!savesToBrowser && folderSelect.value) payload.folderId = folderSelect.value;
        else delete payload.folderId;
        if (!savesToBrowser && rememberInput.checked) rememberFolder(payload.site || "default", folderSelect.value).catch(() => {});
        if (shouldStitch) {
          payload.stitchOptions = {
            preset: stitchInputs.preset.value,
            width: stitchInputs.width.value,
            customWidth: clamp(stitchInputs.customWidth.value, 480, 4096, 1080),
            gap: clamp(stitchInputs.gap.value, 0, 64, 0),
            padding: clamp(stitchInputs.padding.value, 0, 96, 0),
            background,
            radius: clamp(stitchInputs.radius.value, 0, 48, 0),
            format: stitchInputs.format.value,
            overflow: stitchInputs.overflow.value,
            splitHeight: clamp(stitchInputs.splitHeight.value, 5000, 30000, 24000)
          };
        }
        finish(payload);
      });

      requestAnimationFrame(() => {
        overlay.classList.add("is-open");
        nameInput.focus();
        nameInput.select();
      });

      if (savesToBrowser) return;
      const fallbackFolder = payload.folderId || await rememberedFolder(payload.site || "default");
      try {
        const response = await chrome.runtime.sendMessage({ type: "GET_EAGLE_FOLDERS" });
        if (!response?.ok) throw new Error(response?.error || "无法读取 Eagle 文件夹");
        for (const folder of flattenFolders(response.folders)) {
          const option = document.createElement("option");
          option.value = folder.id;
          option.textContent = `${"　".repeat(folder.depth)}${folder.name}`;
          option.title = folder.path;
          folderSelect.append(option);
        }
        folderSelect.disabled = false;
        folderSelect.value = Array.from(folderSelect.options).some((item) => item.value === fallbackFolder) ? fallbackFolder : "";
        folderField.querySelector("small").textContent = "未指定时由 Eagle 使用当前目录。";
      } catch (error) {
        folderField.querySelector("small").textContent = `${error.message || error}；仍可保存到当前目录。`;
      }
    });
  }

  globalThis.EagleSaveConfirm = Object.freeze({ open, globalStitchOptions });
})();
