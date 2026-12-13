(() => {
  if (globalThis.__xiaohongshuMediaToEagleLoaded) return;
  globalThis.__xiaohongshuMediaToEagleLoaded = true;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;

  function noteIdFromUrl(rawUrl = location.href) {
    try {
      const url = new URL(rawUrl, location.href);
      if (!/(^|\.)xiaohongshu\.com$/i.test(url.hostname)) return null;
      return url.pathname.match(/^\/(?:explore|discovery\/item)\/([A-Za-z0-9]+)/)?.[1] || null;
    } catch (_error) {
      return null;
    }
  }

  function canonicalUrl(noteId) {
    return `https://www.xiaohongshu.com/explore/${noteId}`;
  }

  function normalizedText(element) {
    return (element?.innerText || element?.textContent || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function findNoteRoot(noteId = noteIdFromUrl()) {
    if (!noteId) return null;
    const roots = Array.from(document.querySelectorAll(".note-container"));
    return roots.find((root) => root.closest(".note-detail-mask"))
      || roots.find((root) => root.querySelector(".media-container, .note-content"))
      || null;
  }

  function normalizeMediaUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, location.href);
      if (url.protocol === "http:") url.protocol = "https:";
      return url.href;
    } catch (_error) {
      return "";
    }
  }

  function isXhsImageUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, location.href);
      return /(^|\.)xhscdn\.com$/i.test(url.hostname)
        && /(?:webpic|notes?|spectrum|image)/i.test(`${url.hostname}${url.pathname}`);
    } catch (_error) {
      return false;
    }
  }

  function getImageUrls(root) {
    const seen = new Set();
    return Array.from(root.querySelectorAll(
      ".media-container .note-slider img, .media-container .xhs-webplayer img, .media-container img"
    ))
      .map((img) => normalizeMediaUrl(img.currentSrc || img.src || img.getAttribute("src") || ""))
      .filter((url) => isXhsImageUrl(url))
      .filter((url) => {
        if (seen.has(url)) return false;
        seen.add(url);
        return true;
      });
  }

  function directVideoUrls(root) {
    const urls = [];
    root.querySelectorAll(".media-container video").forEach((video) => {
      urls.push(video.currentSrc || video.src || "");
      video.querySelectorAll("source[src]").forEach((source) => urls.push(source.src));
    });
    try {
      performance.getEntriesByType("resource").forEach((entry) => {
        if (/(?:^|\.)xhscdn\.com\//i.test(entry.name || "")
          && /(?:\.mp4|\.m3u8)(?:\?|$)/i.test(entry.name || "")) {
          urls.push(entry.name);
        }
      });
    } catch (_error) {
      // 部分浏览器会限制性能记录，继续使用 video/source 地址。
    }
    return Array.from(new Set(urls.map(normalizeMediaUrl).filter((url) => /^https?:\/\//i.test(url))));
  }

  async function getVideoMedia(root, website) {
    let urls = directVideoUrls(root);
    if (!urls.length && root.querySelector("video")) {
      try {
        const response = await chrome.runtime.sendMessage({ type: "GET_OBSERVED_VIDEO_URLS" });
        urls = (response?.urls || [])
          .filter((url) => /(?:^|\.)xhscdn\.com\//i.test(url || ""))
          .filter((url) => /(?:\.mp4|\.m3u8)(?:\?|$)/i.test(url || ""));
      } catch (_error) {
        // 没有网络观察记录时在下面给出明确错误。
      }
    }
    if (!urls.length) return [];

    const hls = urls.filter((url) => /\.m3u8(?:\?|$)/i.test(url));
    const mp4 = urls.filter((url) => /\.mp4(?:\?|$)/i.test(url));
    const selected = hls[hls.length - 1] || mp4[mp4.length - 1] || urls[urls.length - 1];
    const poster = normalizeMediaUrl(
      root.querySelector(".media-container video")?.poster
      || root.querySelector(".media-container img")?.currentSrc
      || root.querySelector(".media-container img")?.src
      || ""
    );
    return [{
      kind: "video",
      sourceType: /\.m3u8(?:\?|$)/i.test(selected) ? "hls" : "mp4",
      url: selected,
      poster,
      referer: website
    }];
  }

  function noteText(root) {
    return normalizedText(root.querySelector(".note-content .note-text"));
  }

  function noteTitle(root) {
    return normalizedText(root.querySelector(".note-content .title, .note-content [class~='title']"))
      || document.title.replace(/\s*-\s*小红书\s*$/, "").trim()
      || "小红书笔记";
  }

  function authorName(root) {
    const text = normalizedText(root.querySelector(":scope > .author .author-container, :scope > .author .author-wrapper"));
    const firstLine = text.split("\n").map((part) => part.trim()).find(Boolean) || "";
    return firstLine.replace(/\s*(?:互相关注|已关注|回关|关注)\s*$/, "").trim() || "小红书用户";
  }

  function publishedText(root) {
    const text = normalizedText(root.querySelector(".note-content .bottom-container, .note-content .date"));
    if (text) return text;
    const lines = normalizedText(root.querySelector(".note-content")).split("\n");
    return lines.find((line) => /(?:编辑于|发布于|\d{1,2}[-/.月]\d{1,2}|昨天|今天)/.test(line)) || "";
  }

  async function extractNote() {
    const noteId = noteIdFromUrl();
    if (!noteId) throw new Error("请先打开一篇小红书笔记详情页。");
    const root = findNoteRoot(noteId);
    if (!root) throw new Error("没有找到小红书笔记内容，请等待详情加载后重试。");

    const website = canonicalUrl(noteId);
    const imageUrls = getImageUrls(root);
    const media = await getVideoMedia(root, website);
    if (!imageUrls.length && !media.length) {
      throw new Error("这篇小红书笔记中没有找到可保存的图片或视频。");
    }

    const title = noteTitle(root);
    const author = authorName(root);
    const text = noteText(root);
    const published = publishedText(root);
    const hashtags = Array.from(new Set((`${title}\n${text}`.match(/#[^#\s]+/g) || [])));
    const annotation = [title];
    if (text && text !== title) annotation.push(text);
    annotation.push(`作者：${author}`);
    if (published) annotation.push(`发布时间：${published}`);
    annotation.push(`来源：${website}`);

    return {
      sourceKey: `xiaohongshu:${noteId}`,
      site: "xiaohongshu",
      statusId: noteId,
      name: shared.cleanFileName(`${author} - ${title} - ${noteId}`),
      website,
      annotation: annotation.join("\n\n"),
      tags: Array.from(new Set(["小红书", "Xiaohongshu", ...hashtags])),
      imageUrls,
      thumbnail: imageUrls[0] || media[0]?.poster || "",
      media
    };
  }

  async function exportByMode(mode, notify = true, selectedImageUrls = null) {
    const note = await extractNote();
    if (Array.isArray(selectedImageUrls)) {
      const selected = new Set(selectedImageUrls);
      note.imageUrls = note.imageUrls.filter((url) => selected.has(url));
    }
    if (mode === "images" || mode === "images-separate") note.media = [];
    if (mode === "videos") note.imageUrls = [];
    if (mode === "images-separate") note.imageMode = "separate";
    if (!note.imageUrls.length && !note.media.length) throw new Error("当前选择没有可保存的媒体。");
    const response = await queueUi().enqueue(note, { notify });
    if (!response?.ok) throw new Error(response?.error || "保存小红书媒体失败。");
    return response;
  }

  function reportError(error) {
    queueUi().showFeedback(error.message || String(error), "error", 6000);
  }

  async function openImagePicker() {
    const note = await extractNote();
    if (note.imageUrls.length < 2) return exportByMode("images");
    shared.openImagePicker({
      imageUrls: note.imageUrls,
      title: "选择要拼接的小红书图片",
      subtitle: "拼接顺序与笔记一致",
      onSave: (selected) => exportByMode("images", true, selected)
    });
    return undefined;
  }

  async function openMenu(button) {
    const note = await extractNote();
    const items = [];
    if (note.imageUrls.length) {
      items.push({
        label: note.imageUrls.length > 1 ? "拼接全部图片保存" : "保存图片",
        action: () => exportByMode("images")
      });
    }
    if (note.imageUrls.length > 1) {
      items.push({ label: "分别保存每张图片", action: () => exportByMode("images-separate") });
      items.push({ label: "选择图片拼接…", action: () => openImagePicker() });
    }
    if (note.media.length) items.push({ label: "保存视频", action: () => exportByMode("videos") });
    if (note.imageUrls.length && note.media.length) {
      items.push({ label: "全部媒体一起保存", action: () => exportByMode("all") });
    }
    shared.openMenu(button, items, { menuClass: "xiaohongshu-eagle-menu" });
  }

  async function currentSaveOptions() {
    const note = await extractNote();
    const standard = shared.buildStandardSaveOptions({
      imageUrls: note.imageUrls,
      hasVideo: note.media.some((item) => item.kind === "video")
    });
    return { ok: true, title: "选择小红书保存方式", ...standard };
  }

  async function handleSave(button) {
    shared.prepareFeedbackAudio();
    const note = await extractNote();
    if (note.imageUrls.length > 1 || (note.imageUrls.length && note.media.length)) {
      return openMenu(button);
    }
    return exportByMode(note.media.length ? "videos" : "images");
  }

  function ensureButton() {
    const noteId = noteIdFromUrl();
    const root = findNoteRoot(noteId);
    if (!noteId || !root) return;
    root.querySelectorAll("[data-xhs-eagle-slot]").forEach((slot) => {
      if (slot.dataset.xhsEagleSlot !== noteId) slot.remove();
    });
    if (root.querySelector(`[data-xhs-eagle-slot="${noteId}"]`)) return;
    if (!getImageUrls(root).length && !root.querySelector("video")) return;

    const host = root.querySelector(":scope > .author") || root.querySelector(".author");
    if (!host) return;
    const slot = document.createElement("span");
    slot.className = "xiaohongshu-eagle-slot";
    slot.dataset.xhsEagleSlot = noteId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "xiaohongshu-eagle-button";
    button.dataset.idleLabel = "存媒体";
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-label", `保存小红书媒体到${shared.saveTargetLabel()}`);
    button.title = `保存小红书媒体到${shared.saveTargetLabel()}`;
    const label = document.createElement("span");
    label.className = "xiaohongshu-eagle-label";
    label.textContent = "存媒体";
    button.append(shared.createSaveIcon("xiaohongshu-eagle-icon"), label);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      handleSave(button).catch(reportError);
    });
    slot.append(button);
    host.append(slot);
    queueUi().registerButton(button, `xiaohongshu:${noteId}`);
  }

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      ensureButton();
    }, 250);
  }

  new MutationObserver(scheduleScan)
    .observe(document.documentElement, { childList: true, subtree: true });
  scheduleScan();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_SAVE_OPTIONS") {
      currentSaveOptions()
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (message?.type !== "EXPORT_CURRENT_POST") return undefined;
    exportByMode(message.mode || "all", false, message.selectedImageUrls || null)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
