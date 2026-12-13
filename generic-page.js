(() => {
  if (globalThis.__EagleDropGenericPageLoaded) return;
  globalThis.__EagleDropGenericPageLoaded = true;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;
  const MAX_ASSETS = 400;
  const MEDIA_SELECTOR = "img, picture, video, audio, source, a[href], [style*='background']";
  const IMAGE_EXTENSIONS = /\.(?:avif|bmp|gif|jpe?g|png|tiff?|webp)(?:$|[?#])/i;
  const VIDEO_EXTENSIONS = /\.(?:m3u8|m4v|mkv|mov|mp4|ogv|webm)(?:$|[?#])/i;
  const AUDIO_EXTENSIONS = /\.(?:aac|flac|m4a|mp3|oga|ogg|opus|wav)(?:$|[?#])/i;
  const DECORATIVE_TOKENS = /(?:^|[-_\s])(avatar|badge|emoji|favicon|icon|logo|pixel|qrcode|qr-code|sprite|tracker|tracking)(?:$|[-_\s])/i;

  function hash(value) {
    let output = 2166136261;
    const text = String(value || "");
    for (let index = 0; index < text.length; index += 1) {
      output ^= text.charCodeAt(index);
      output = Math.imul(output, 16777619);
    }
    return (output >>> 0).toString(36);
  }

  function metaContent(selectors) {
    for (const selector of selectors) {
      const value = document.querySelector(selector)?.content?.trim();
      if (value) return value;
    }
    return "";
  }

  function pageMetadata() {
    const hostname = location.hostname.replace(/^www\./i, "") || "当前网页";
    const siteName = metaContent([
      'meta[property="og:site_name"]',
      'meta[name="application-name"]'
    ]) || hostname;
    const title = metaContent([
      'meta[property="og:title"]',
      'meta[name="twitter:title"]'
    ]) || document.title?.trim() || hostname;
    const description = metaContent([
      'meta[property="og:description"]',
      'meta[name="description"]',
      'meta[name="twitter:description"]'
    ]);
    const author = metaContent([
      'meta[name="author"]',
      'meta[property="article:author"]',
      'meta[name="byl"]'
    ]);
    return { hostname, siteName, title, description, author, website: location.href };
  }

  function absoluteMediaUrl(value) {
    const raw = String(value || "").trim();
    if (!raw || /^(?:about:|blob:|chrome:|data:|edge:|javascript:|mailto:)/i.test(raw)) return "";
    try {
      const url = new URL(raw, document.baseURI);
      if (!/^https?:$/i.test(url.protocol)) return "";
      url.hash = "";
      return url.href;
    } catch (_error) {
      return "";
    }
  }

  function largestSrcset(value) {
    const candidates = String(value || "").split(",")
      .map((part) => {
        const match = part.trim().match(/^(\S+)(?:\s+([\d.]+)(w|x))?$/);
        if (!match) return null;
        const weight = Number(match[2] || 1) * (match[3] === "w" ? 1 : 10000);
        return { url: match[1], weight };
      })
      .filter(Boolean)
      .sort((a, b) => b.weight - a.weight);
    return candidates[0]?.url || "";
  }

  function isRendered(element) {
    if (!element?.isConnected) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) > 0.02;
  }

  function contextLabel(element, fallback = "") {
    const values = [];
    const figure = element.closest?.("figure");
    values.push(
      element.getAttribute?.("alt"),
      element.getAttribute?.("title"),
      element.getAttribute?.("aria-label"),
      figure?.querySelector?.("figcaption")?.textContent
    );
    const container = element.closest?.("article, [role='article'], figure, section, li");
    values.push(container?.querySelector?.("h1, h2, h3, h4, h5, h6")?.textContent);
    const link = element.closest?.("a[href]");
    if (link?.textContent?.trim()?.length <= 160) values.push(link.textContent);
    const useful = values
      .map((value) => String(value || "").replace(/\s+/g, " ").trim())
      .find((value) => value.length >= 2 && value.length <= 220);
    return useful || fallback;
  }

  function imageIsUseful(image) {
    if (!isRendered(image) || image.closest(".eagle-collector-panel, .eagle-queue-panel")) return false;
    const rect = image.getBoundingClientRect();
    const width = Math.max(Number(image.naturalWidth || 0), Number(rect.width || 0));
    const height = Math.max(Number(image.naturalHeight || 0), Number(rect.height || 0));
    if (width < 96 || height < 72 || width * height < 24000) return false;
    const tokens = [image.className, image.id, image.alt, image.src].join(" ");
    if (DECORATIVE_TOKENS.test(tokens) && (width < 640 || height < 320)) return false;
    return true;
  }

  // 文件名往往是同一页面里区分媒体的唯一线索；playlist.m3u8 这类通名再带上一级目录。
  function fileNameOf(url) {
    try {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      let name = decodeURIComponent(parts.pop() || "");
      if (/^(?:index|master|playlist|video|media|audio)\.\w+$/i.test(name) && parts.length) {
        name = `${decodeURIComponent(parts.pop())}/${name}`;
      }
      return name.slice(0, 48);
    } catch (_error) {
      return "";
    }
  }

  function formatOf(url, kind) {
    const match = String(url || "").split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i);
    if (!match) return kind === "gif" ? "GIF" : "";
    const extension = match[1].toUpperCase();
    return extension === "JPEG" ? "JPG" : extension;
  }

  function directKind(url) {
    if (IMAGE_EXTENSIONS.test(url)) return /\.gif(?:$|[?#])/i.test(url) ? "gif" : "image";
    if (VIDEO_EXTENSIONS.test(url)) return "video";
    if (AUDIO_EXTENSIONS.test(url)) return "audio";
    return "";
  }

  function addAsset(store, candidate) {
    const url = absoluteMediaUrl(candidate.url);
    if (!url || /\.svg(?:$|[?#])/i.test(url)) return;
    const kind = candidate.kind === "image" && /\.gif(?:$|[?#])/i.test(url) ? "gif" : candidate.kind;
    const id = `web:${hash(location.href)}:${hash(`${kind}:${url}`)}`;
    const current = store.get(id);
    const asset = {
      id,
      kind,
      url,
      poster: absoluteMediaUrl(candidate.poster),
      title: String(candidate.title || "").replace(/\s+/g, " ").trim().slice(0, 220),
      origin: candidate.origin || "页面媒体",
      // 以下几项能从 DOM / Performance 条目里直接读到，不需要额外网络请求。
      width: Math.max(0, Math.round(Number(candidate.width) || 0)),
      height: Math.max(0, Math.round(Number(candidate.height) || 0)),
      duration: Number.isFinite(candidate.duration) && candidate.duration > 0 ? candidate.duration : 0,
      bytes: Math.max(0, Math.round(Number(candidate.bytes) || 0))
    };
    if (!current) store.set(id, asset);
    else {
      if (!current.title && asset.title) current.title = asset.title;
      if (!current.poster && asset.poster) current.poster = asset.poster;
      if (!current.width && asset.width) { current.width = asset.width; current.height = asset.height; }
      if (!current.duration && asset.duration) current.duration = asset.duration;
      if (!current.bytes && asset.bytes) current.bytes = asset.bytes;
    }
  }

  function collectImages(store) {
    document.querySelectorAll("img").forEach((image) => {
      if (!imageIsUseful(image)) return;
      const pictureSrcset = image.closest("picture")?.querySelector("source[srcset]")?.srcset || "";
      const url = [
        image.currentSrc,
        largestSrcset(image.srcset),
        largestSrcset(pictureSrcset),
        image.src,
        image.dataset.src,
        image.dataset.original,
        image.dataset.lazySrc,
        image.dataset.url
      ].map(absoluteMediaUrl).find(Boolean);
      if (!url) return;
      addAsset(store, {
        kind: /\.gif(?:$|[?#])/i.test(url) ? "gif" : "image",
        url,
        poster: url,
        title: contextLabel(image),
        origin: "页面图片",
        width: image.naturalWidth,
        height: image.naturalHeight
      });
    });
  }

  function collectPlayers(store) {
    document.querySelectorAll("video").forEach((video) => {
      if (!isRendered(video) || video.closest(".eagle-collector-panel, .eagle-queue-panel")) return;
      const sources = [video.currentSrc, video.src, ...Array.from(video.querySelectorAll("source"), (source) => source.src)];
      const url = sources.map(absoluteMediaUrl).find(Boolean);
      if (!url) return;
      addAsset(store, {
        kind: "video",
        url,
        poster: video.poster,
        title: contextLabel(video),
        origin: "页面视频",
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration
      });
    });
    document.querySelectorAll("audio").forEach((audio) => {
      if (!isRendered(audio) || audio.closest(".eagle-collector-panel, .eagle-queue-panel")) return;
      const sources = [audio.currentSrc, audio.src, ...Array.from(audio.querySelectorAll("source"), (source) => source.src)];
      const url = sources.map(absoluteMediaUrl).find(Boolean);
      if (!url) return;
      addAsset(store, {
        kind: "audio",
        url,
        title: contextLabel(audio),
        origin: "页面音频",
        duration: audio.duration
      });
    });
  }

  function collectDirectLinks(store) {
    document.querySelectorAll("a[href]").forEach((link) => {
      const url = absoluteMediaUrl(link.href);
      const kind = directKind(url);
      if (!kind || !isRendered(link)) return;
      addAsset(store, {
        kind,
        url,
        title: contextLabel(link),
        origin: "媒体链接"
      });
    });
  }

  function collectBackgrounds(store) {
    const nodes = Array.from(document.querySelectorAll("main *, article *, [role='main'] *, body > *")).slice(0, 2200);
    nodes.forEach((element) => {
      if (!isRendered(element) || element.closest(".eagle-collector-panel, .eagle-queue-panel")) return;
      const rect = element.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 100 || rect.width * rect.height < 24000) return;
      const background = getComputedStyle(element).backgroundImage;
      if (!background || background === "none" || /gradient\(/i.test(background)) return;
      for (const match of background.matchAll(/url\((['"]?)(.*?)\1\)/gi)) {
        addAsset(store, {
          kind: "image",
          url: match[2],
          poster: match[2],
          title: contextLabel(element),
          origin: "背景图片"
        });
      }
    });
  }

  function collectMetadata(store) {
    [
      ['meta[property="og:image"]', "image"],
      ['meta[name="twitter:image"]', "image"],
      ['link[rel="image_src"]', "image"],
      ['meta[property="og:video"]', "video"],
      ['meta[property="og:video:url"]', "video"],
      ['meta[property="og:audio"]', "audio"]
    ].forEach(([selector, kind]) => {
      document.querySelectorAll(selector).forEach((element) => {
        addAsset(store, {
          kind,
          url: element.content || element.href,
          poster: kind === "image" ? element.content || element.href : "",
          title: pageMetadata().title,
          origin: "页面元数据"
        });
      });
    });
  }

  function collectPerformanceMedia(store) {
    try {
      performance.getEntriesByType("resource").slice(-800).forEach((entry) => {
        const url = absoluteMediaUrl(entry.name);
        const kind = directKind(url);
        if (!["video", "audio"].includes(kind)) return;
        addAsset(store, {
          kind,
          url,
          title: pageMetadata().title,
          origin: "已加载媒体",
          // 同源或带 Timing-Allow-Origin 的资源可以直接拿到体积，省一次探测。
          bytes: Number(entry.encodedBodySize) || Number(entry.transferSize) || 0
        });
      });
    } catch (_error) {
      // 某些页面禁用 Performance API 时保留 DOM 扫描结果。
    }
  }

  function typeLabel(kind) {
    if (kind === "image") return "图片";
    if (kind === "gif") return "GIF";
    if (kind === "audio") return "音频";
    return "视频";
  }

  function payloadFor(asset, index, metadata) {
    const label = asset.title || `${metadata.title} · ${typeLabel(asset.kind)} ${index + 1}`;
    const annotation = [label];
    if (metadata.description && metadata.description !== label) annotation.push(metadata.description);
    if (metadata.author) annotation.push(`作者：${metadata.author}`);
    annotation.push(`网站：${metadata.siteName}`, `来源：${metadata.website}`, `媒体地址：${asset.url}`);
    const base = {
      sourceKey: asset.id,
      site: "web",
      statusId: asset.id,
      name: shared.cleanFileName(`${metadata.siteName} - ${label}`),
      website: metadata.website,
      annotation: annotation.join("\n\n"),
      tags: Array.from(new Set(["网页采集", metadata.siteName, metadata.hostname, typeLabel(asset.kind)])),
      thumbnail: asset.poster || (asset.kind === "image" ? asset.url : ""),
      imageUrls: [],
      media: []
    };
    if (asset.kind === "image") {
      base.imageUrls = [asset.url];
    } else {
      base.media = [{
        kind: asset.kind,
        url: asset.url,
        poster: asset.poster,
        sourceType: /\.m3u8(?:$|[?#])/i.test(asset.url) ? "hls" : "url",
        referer: metadata.website
      }];
    }
    return base;
  }

  function collect() {
    const store = new Map();
    const metadata = pageMetadata();
    collectImages(store);
    collectPlayers(store);
    collectDirectLinks(store);
    collectBackgrounds(store);
    collectMetadata(store);
    collectPerformanceMedia(store);
    const assets = Array.from(store.values()).slice(0, MAX_ASSETS);
    const items = assets.map((asset, index) => {
      const payload = payloadFor(asset, index, metadata);
      const filename = fileNameOf(asset.url);
      return {
        id: asset.id,
        snapshot: payload,
        title: asset.title || filename || `${metadata.title} · ${typeLabel(asset.kind)} ${index + 1}`,
        // 同一页面里多条"已加载媒体"只靠站点名无法区分，优先显示文件名。
        subtitle: filename ? `${filename} · ${asset.origin}` : `${metadata.siteName} · ${asset.origin}`,
        format: formatOf(asset.url, asset.kind),
        sizeBytes: asset.bytes,
        width: asset.width,
        height: asset.height,
        duration: asset.duration,
        thumbnail: payload.thumbnail,
        imageCount: asset.kind === "image" ? 1 : 0,
        videoCount: asset.kind === "video" ? 1 : 0,
        gifCount: asset.kind === "gif" ? 1 : 0,
        audioCount: asset.kind === "audio" ? 1 : 0,
        website: metadata.website
      };
    });
    return items;
  }

  globalThis.EaglePageCollector?.registerProvider({
    siteLabel: pageMetadata().siteName,
    loadingText: "正在识别当前网页的图片、视频、GIF 与音频…",
    scanStatus: "读取当前网页已加载媒体",
    emptyText: "当前已加载区域没有找到可保存的大图或媒体。滚动页面触发懒加载后会自动继续采集。",
    observerOptions: {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "poster", "style", "href", "data-src", "data-original", "data-lazy-src", "data-url"]
    },
    isRelevantMutation(mutation) {
      if (mutation.type === "attributes") return mutation.target?.matches?.(MEDIA_SELECTOR) || false;
      return Array.from(mutation.addedNodes).some((node) =>
        node.nodeType === Node.ELEMENT_NODE
        && (node.matches?.(MEDIA_SELECTOR) || node.querySelector?.(MEDIA_SELECTOR))
      );
    },
    collect,
    probeUrls(id, payload) {
      if (!payload) return [];
      return [...(payload.imageUrls || []), ...(payload.media || []).map((item) => item.url)].filter(Boolean);
    },
    // 通用采集里一条就是一个媒体，不存在多图拼接选项。
    preview(id, payload) {
      if (!payload) return null;
      return {
        images: [...(payload.imageUrls || [])],
        videos: (payload.media || [])
          .filter((item) => item?.poster || item?.kind === "image")
          .map((item) => ({ poster: item.poster, kind: item.kind || "video" })),
        title: payload.name || "",
        subtitle: "",
        website: payload.website || ""
      };
    },
    save(id, { snapshot: payload } = {}) {
      if (!payload) throw new Error("这项媒体已离开页面且没有保留采集快照，请重新扫描。 ");
      return queueUi().enqueue(payload, {
        notify: false,
        skipConfirm: true,
        waitForCompletion: false
      });
    }
  });
})();
