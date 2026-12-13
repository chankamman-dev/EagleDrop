(() => {
  if (globalThis.__bilibiliMediaToEagleLoaded) return;
  globalThis.__bilibiliMediaToEagleLoaded = true;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;

  function currentBvid() {
    return location.pathname.match(/^\/video\/(BV[A-Za-z0-9]+)/)?.[1] || null;
  }

  function currentPageNumber() {
    const value = Number(new URL(location.href).searchParams.get("p") || 1);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
  }

  function canonicalUrl(bvid, page = 1) {
    return `https://www.bilibili.com/video/${bvid}${page > 1 ? `?p=${page}` : ""}`;
  }

  function secureUrl(rawUrl) {
    if (!rawUrl) return "";
    if (rawUrl.startsWith("//")) return `https:${rawUrl}`;
    return rawUrl.replace(/^http:/i, "https:");
  }

  function qualityLabelMap(play) {
    const qualities = Array.isArray(play?.accept_quality) ? play.accept_quality : [];
    const descriptions = Array.isArray(play?.accept_description) ? play.accept_description : [];
    const defaults = {
      127: "超高清 8K", 126: "杜比视界", 125: "HDR 真彩", 120: "超清 4K",
      116: "高清 1080P60", 112: "高清 1080P+", 80: "高清 1080P",
      74: "高清 720P60", 64: "高清 720P", 32: "清晰 480P", 16: "流畅 360P"
    };
    const map = new Map(qualities.map((quality, index) => [
      Number(quality),
      descriptions[index] || defaults[quality] || `${quality}P`
    ]));
    if (!map.size && play?.quality) {
      map.set(Number(play.quality), defaults[play.quality] || `${play.quality}P`);
    }
    return map;
  }

  async function getInfo(quality = 127) {
    const bvid = currentBvid();
    if (!bvid) throw new Error("请打开 Bilibili 视频播放页。");
    const page = currentPageNumber();
    try {
      const viewResponse = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
        credentials: "include"
      });
      const viewResult = await viewResponse.json();
      if (!viewResponse.ok || viewResult?.code !== 0) throw new Error(viewResult?.message || "稿件接口失败");
      const pages = Array.isArray(viewResult.data?.pages) ? viewResult.data.pages : [];
      const selectedPage = pages[Math.max(0, page - 1)] || pages[0];
      if (!selectedPage?.cid) throw new Error("没有找到分 P 信息");
      const query = new URLSearchParams({
        bvid,
        cid: String(selectedPage.cid),
        qn: String(quality),
        fnval: "4048",
        fnver: "0",
        fourk: "1"
      });
      const playResponse = await fetch(`https://api.bilibili.com/x/player/playurl?${query}`, {
        credentials: "include"
      });
      const playResult = await playResponse.json();
      if (!playResponse.ok || playResult?.code !== 0) throw new Error(playResult?.message || "播放接口失败");
      return { view: viewResult.data, page: selectedPage, play: playResult.data };
    } catch (_directError) {
      // 页面上下文请求被 CORS 或登录策略限制时，交给扩展后台重试。
    }
    const response = await chrome.runtime.sendMessage({
      type: "GET_BILIBILI_INFO",
      bvid,
      page,
      quality
    });
    if (!response?.ok) throw new Error(response?.error || "读取 Bilibili 视频信息失败。");
    return response.data;
  }

  function basePayload(info) {
    const view = info.view || {};
    const page = currentPageNumber();
    const bvid = view.bvid || currentBvid();
    const title = page > 1 && info.page?.part
      ? `${view.title} - P${page} ${info.page.part}`
      : view.title || document.title.replace(/_哔哩哔哩.*$/i, "").trim() || "Bilibili 视频";
    const author = view.owner?.name || "Bilibili UP 主";
    const website = canonicalUrl(bvid, page);
    const annotation = [view.desc || title, `UP主：${author}`];
    if (view.pubdate) annotation.push(`发布时间：${new Date(view.pubdate * 1000).toISOString()}`);
    annotation.push(`来源：${website}`);
    return {
      bvid,
      page,
      title,
      author,
      website,
      annotation: annotation.join("\n\n"),
      tags: ["Bilibili", "哔哩哔哩", author],
      thumbnail: secureUrl(view.pic || "")
    };
  }

  function dashUrl(item) {
    return secureUrl(item?.baseUrl || item?.base_url || item?.backupUrl?.[0] || item?.backup_url?.[0] || "");
  }

  function availableDashQualities(play) {
    return Array.from(new Set((play?.dash?.video || [])
      .map((item) => Number(item.id))
      .filter((quality) => Number.isFinite(quality))))
      .sort((a, b) => b - a);
  }

  function pickDashVideo(play, requestedQuality = null) {
    const qualities = availableDashQualities(play);
    const quality = requestedQuality == null ? qualities[0] : Number(requestedQuality);
    const candidates = (play?.dash?.video || []).filter((item) => Number(item.id) === quality);
    if (!candidates.length) {
      throw new Error(`当前账号没有返回 ${qualityLabelMap(play).get(quality) || `${quality}P`} 的可下载高画质流。`);
    }
    const codecRank = (item) => {
      const codec = String(item.codecs || "").toLowerCase();
      if (Number(item.codecid) === 7 || codec.startsWith("avc")) return 0;
      if (Number(item.codecid) === 12 || /^(?:hev|hvc)/.test(codec)) return 1;
      if (Number(item.codecid) === 13 || codec.startsWith("av01")) return 2;
      return 3;
    };
    return candidates.sort((a, b) => codecRank(a) - codecRank(b)
      || Number(b.bandwidth || 0) - Number(a.bandwidth || 0))[0];
  }

  function pickDashAudio(play) {
    return (play?.dash?.audio || [])
      .filter((item) => /^https?:\/\//i.test(dashUrl(item)))
      .sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0))[0] || null;
  }

  async function saveVideo(quality = null, notify = true) {
    const info = await getInfo(quality ?? 127);
    const base = basePayload(info);
    const play = info.play || {};
    const video = pickDashVideo(play, quality);
    const audio = pickDashAudio(play);
    const videoUrl = dashUrl(video);
    const audioUrl = dashUrl(audio);
    if (!videoUrl || !audioUrl) throw new Error("Bilibili 没有返回可合并的 DASH 视频轨和音频轨。");
    const labels = qualityLabelMap(play);
    const actualQuality = Number(video.id);
    const qualityLabel = labels.get(actualQuality) || `${actualQuality}P`;
    const payload = {
      sourceKey: `bilibili:${base.bvid}:${base.page}:q${actualQuality}`,
      site: "bilibili",
      statusId: `${base.bvid}:${base.page}`,
      name: shared.cleanFileName(`${base.author} - ${base.title} - ${base.bvid}`),
      website: base.website,
      annotation: base.annotation,
      tags: Array.from(new Set([...base.tags, qualityLabel, "视频"])),
      imageUrls: [],
      thumbnail: base.thumbnail,
      media: [{
        kind: "video",
        sourceType: "bilibili-dash",
        videoUrl,
        audioUrl,
        expectedWidth: Number(video.width || 0),
        expectedHeight: Number(video.height || 0),
        frameRate: video.frameRate || video.frame_rate || "",
        codec: video.codecs || "",
        poster: base.thumbnail,
        referer: base.website,
        qualityLabel
      }]
    };
    const response = await queueUi().enqueue(payload, { notify });
    if (!response?.ok) throw new Error(response?.error || "保存 Bilibili 视频失败。");
    return response;
  }

  async function saveCover(notify = true) {
    const info = await getInfo(127);
    const base = basePayload(info);
    if (!base.thumbnail) throw new Error("没有找到 Bilibili 视频封面。");
    const response = await queueUi().enqueue({
      sourceKey: `bilibili:${base.bvid}:${base.page}:cover`,
      site: "bilibili",
      statusId: `${base.bvid}:${base.page}`,
      name: shared.cleanFileName(`${base.author} - ${base.title} - 封面 - ${base.bvid}`),
      website: base.website,
      annotation: base.annotation,
      tags: Array.from(new Set([...base.tags, "视频封面"])),
      imageUrls: [base.thumbnail],
      thumbnail: base.thumbnail,
      media: []
    }, { notify });
    if (!response?.ok) throw new Error(response?.error || "保存 Bilibili 封面失败。");
    return response;
  }

  function reportError(error) {
    queueUi().showFeedback(error.message || String(error), "error", 7000);
  }

  async function openMenu(button) {
    const info = await getInfo(127);
    const play = info.play || {};
    const labels = qualityLabelMap(play);
    const qualities = availableDashQualities(play);
    if (!qualities.length) throw new Error("当前登录状态没有返回可下载的 Bilibili DASH 清晰度。");
    const items = qualities.map((quality) => ({
      label: `保存视频 · ${labels.get(quality)}`,
      action: () => saveVideo(quality)
    }));
    items.push({ label: "保存视频封面", action: () => saveCover() });
    shared.openMenu(button, items, {
      menuClass: "bilibili-eagle-menu",
      title: "选择视频清晰度",
      subtitle: "仅显示当前账号可用的真实画质"
    });
  }

  async function currentSaveOptions() {
    const info = await getInfo(127);
    const play = info.play || {};
    const labels = qualityLabelMap(play);
    const qualities = availableDashQualities(play);
    if (!qualities.length) throw new Error("当前登录状态没有返回可下载的 Bilibili DASH 清晰度。");
    const options = qualities.map((quality, index) => {
      const video = (play.dash?.video || []).find((item) => Number(item.id) === quality);
      const size = video?.width && video?.height ? `${video.width} × ${video.height}` : "当前账号可用画质";
      return {
        id: `video-${quality}`,
        mode: "videos",
        quality,
        label: labels.get(quality) || `${quality}P`,
        description: `${size} · 视频与音频无损封装`,
        icon: "video",
        featured: index === 0
      };
    });
    options.push({ id: "cover", mode: "cover", label: "保存视频封面", description: "保存当前稿件的高清封面", icon: "image" });
    return { ok: true, title: "选择视频清晰度", options, images: [] };
  }

  let positionFrame = null;

  function positionPortal(slot, host) {
    if (positionFrame) cancelAnimationFrame(positionFrame);
    positionFrame = requestAnimationFrame(() => {
      positionFrame = null;
      const anchor = host?.querySelector(".video-tool-more") || host;
      const rect = anchor?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0
        || rect.bottom < 0 || rect.top > window.innerHeight) {
        slot.hidden = true;
        return;
      }
      slot.hidden = false;
      // 右边缘固定在“更多”按钮左侧；文字在 hover 时向左展开，不覆盖站点按钮。
      slot.style.right = `${Math.max(8, window.innerWidth - rect.left + 8)}px`;
      slot.style.top = `${Math.max(8, rect.top + (rect.height - 30) / 2)}px`;
    });
  }

  function schedulePortalPosition() {
    const slot = document.querySelector("body > .bilibili-eagle-portal");
    const host = document.querySelector(".video-toolbar-right");
    if (slot && host) positionPortal(slot, host);
  }

  function ensureButton() {
    const bvid = currentBvid();
    const host = document.querySelector(".video-toolbar-right");
    let slot = document.querySelector("body > .bilibili-eagle-portal");
    if (!bvid || !host) {
      if (slot) slot.hidden = true;
      return;
    }

    // 清理 1.11.4 及更早版本直接插入 Vue 管理节点的旧入口。
    host.querySelectorAll("[data-bilibili-eagle-slot]").forEach((legacySlot) => legacySlot.remove());
    const key = `${bvid}:${currentPageNumber()}`;
    if (!slot) {
      slot = document.createElement("div");
      slot.className = "bilibili-eagle-slot bilibili-eagle-portal";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "bilibili-eagle-button";
      button.dataset.idleLabel = "存视频";
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-label", `选择分辨率并${shared.saveActionLabel()}`);
      button.title = `选择分辨率并${shared.saveActionLabel()}`;
      const label = document.createElement("span");
      label.className = "bilibili-eagle-label";
      label.textContent = "存视频";
      button.append(shared.createSaveIcon("bilibili-eagle-icon"), label);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        shared.prepareFeedbackAudio();
        openMenu(button).catch(reportError);
      });
      slot.append(button);
      document.body.append(slot);
    }
    if (slot.dataset.bilibiliEagleSlot !== key) {
      slot.dataset.bilibiliEagleSlot = key;
      queueUi().registerButton(slot.querySelector(".bilibili-eagle-button"), `bilibili:${key}:*`);
    }
    positionPortal(slot, host);
  }

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      ensureButton();
    }, 300);
  }
  new MutationObserver(scheduleScan)
    .observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("resize", schedulePortalPosition, { passive: true });
  window.addEventListener("scroll", schedulePortalPosition, { passive: true, capture: true });
  scheduleScan();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_SAVE_OPTIONS") {
      currentSaveOptions()
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (message?.type !== "EXPORT_CURRENT_POST") return undefined;
    const action = message.mode === "cover"
      ? saveCover(false)
      : saveVideo(message.quality ?? null, false);
    action
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
