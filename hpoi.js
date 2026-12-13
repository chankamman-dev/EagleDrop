(() => {
  if (globalThis.__hpoiMediaToEagleLoaded) return;
  globalThis.__hpoiMediaToEagleLoaded = true;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;

  function productId() {
    return location.pathname.match(/^\/hobby\/(\d+)/)?.[1] || null;
  }

  function normalizedText(element) {
    return (element?.innerText || element?.textContent || "")
      .replace(/\s+/g, " ").trim();
  }

  function toNormalImageUrl(rawUrl) {
    const url = new URL(rawUrl, location.href);
    url.pathname = url.pathname.replace(/\/pic\/(?:s|t|xs)\//i, "/pic/n/");
    url.search = "";
    return url.href;
  }

  function toPreviewImageUrl(rawUrl) {
    return rawUrl.replace("/pic/n/", "/pic/s/");
  }

  function getProductImages() {
    let images = Array.from(document.querySelectorAll(".av-masonry-image-container img"));
    if (!images.length) {
      images = Array.from(document.querySelectorAll('.swiper-slide img[src*="/pic/"]'));
    }
    return Array.from(new Set(images
      .map((img) => img.currentSrc || img.src)
      .filter((url) => /rfx\.hpoi\.net\/gk\/pic\//i.test(url || ""))
      .map(toNormalImageUrl)));
  }

  function getProductFields() {
    const fields = new Map();
    document.querySelectorAll(".hpoi-infoList-item").forEach((item) => {
      const label = normalizedText(item.querySelector(":scope > span"));
      const value = normalizedText(item.querySelector(":scope > p"));
      if (label && value) fields.set(label, value);
    });
    return fields;
  }

  function extractProduct(selectedImageUrls = null) {
    const id = productId();
    if (!id) throw new Error("当前页面不是 Hpoi 商品详情页。");
    const titleText = normalizedText(document.querySelector(".hpoi-ibox-title p"));
    const chineseName = titleText.replace(/^中文名称[：:]\s*/, "")
      || document.title.split("|")[0].trim();
    const fields = getProductFields();
    let imageUrls = getProductImages();
    if (Array.isArray(selectedImageUrls)) {
      const selected = new Set(selectedImageUrls);
      imageUrls = imageUrls.filter((url) => selected.has(url));
    }
    if (!imageUrls.length) throw new Error("没有找到可保存的 Hpoi 官图。");

    const fieldOrder = ["名称", "属性", "定价", "出货日", "比例", "制作", "系列", "角色", "作品"];
    const annotation = [`中文名称：${chineseName}`];
    fieldOrder.forEach((label) => {
      if (fields.has(label)) annotation.push(`${label}：${fields.get(label)}`);
    });
    const canonicalUrl = `https://www.hpoi.net/hobby/${id}`;
    annotation.push(`来源：${canonicalUrl}`);
    const tags = ["Hpoi", "手办"];
    ["制作", "系列", "角色", "作品"].forEach((label) => {
      const value = fields.get(label);
      if (value) tags.push(...value.split(/\s*、\s*/).filter(Boolean));
    });

    return {
      sourceKey: `hpoi:${id}`,
      site: "hpoi",
      statusId: id,
      name: shared.cleanFileName(`${chineseName} - Hpoi ${id}`),
      website: canonicalUrl,
      annotation: annotation.join("\n\n"),
      tags: Array.from(new Set(tags)),
      imageUrls,
      thumbnail: imageUrls[0] ? toPreviewImageUrl(imageUrls[0]) : "",
      media: []
    };
  }

  async function saveProduct(selectedImageUrls = null, notify = true, imageMode = "stitch") {
    const payload = { ...extractProduct(selectedImageUrls), imageMode };
    const response = await queueUi().enqueue(payload, { notify });
    if (!response?.ok) throw new Error(response?.error || "保存 Hpoi 商品图片失败。");
    return response;
  }

  function reportError(error) {
    queueUi().showFeedback(error.message || String(error), "error", 6000);
  }

  function openImagePicker() {
    const imageUrls = getProductImages();
    if (imageUrls.length < 2) return saveProduct();
    shared.openImagePicker({
      imageUrls,
      previewUrl: toPreviewImageUrl,
      title: "选择要拼接的官图",
      subtitle: "拼接顺序与页面一致",
      altPrefix: "官图",
      onSave: (selected) => saveProduct(selected)
    });
    return undefined;
  }

  function openMenu(button) {
    shared.openMenu(button, [
      { label: "拼接全部官图保存", action: () => saveProduct() },
      { label: "分别保存每张官图", action: () => saveProduct(null, true, "separate") },
      { label: "选择官图拼接…", action: () => openImagePicker() }
    ], { menuClass: "hpoi-eagle-menu", title: "保存 Hpoi 官图" });
  }

  function currentSaveOptions() {
    const standard = shared.buildStandardSaveOptions({
      imageUrls: getProductImages(),
      previewUrl: toPreviewImageUrl,
      imageNoun: "官图"
    });
    if (!standard.options.length) throw new Error("没有找到可保存的 Hpoi 官图。");
    return { ok: true, title: "选择 Hpoi 官图保存方式", ...standard };
  }

  function ensureButton() {
    const id = productId();
    if (!id || document.querySelector(".hpoi-eagle-slot")) return;
    const title = document.querySelector(".hpoi-ibox-title");
    if (!title || !getProductImages().length) return;
    const slot = document.createElement("span");
    slot.className = "hpoi-eagle-slot";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "hpoi-eagle-button";
    button.dataset.idleLabel = "存官图";
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-label", `保存 Hpoi 官图到${shared.saveTargetLabel()}`);
    button.title = `保存 Hpoi 官图到${shared.saveTargetLabel()}`;
    const label = document.createElement("span");
    label.className = "hpoi-eagle-label";
    label.textContent = "存官图";
    button.append(shared.createSaveIcon("hpoi-eagle-icon"), label);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      shared.prepareFeedbackAudio();
      if (getProductImages().length > 1) openMenu(button);
      else saveProduct().catch(reportError);
    });
    slot.append(button);
    (title.querySelector("p") || title).append(slot);
    queueUi().registerButton(button, `hpoi:${id}`);
  }

  let ensureScheduled = false;
  function scheduleEnsure() {
    if (ensureScheduled) return;
    ensureScheduled = true;
    setTimeout(() => {
      ensureScheduled = false;
      ensureButton();
    }, 250);
  }

  ensureButton();
  new MutationObserver(scheduleEnsure)
    .observe(document.documentElement, { childList: true, subtree: true });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_SAVE_OPTIONS") {
      try {
        sendResponse(currentSaveOptions());
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
      return undefined;
    }
    if (message?.type !== "EXPORT_CURRENT_POST") return undefined;
    saveProduct(
      message.selectedImageUrls || null,
      false,
      message.mode === "images-separate" ? "separate" : "stitch"
    )
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
