(() => {
  if (globalThis.__tweetStitchToEagleLoaded) return;
  globalThis.__tweetStitchToEagleLoaded = true;

  const shared = globalThis.EagleShared;
  const settings = globalThis.EagleSettings;
  const queueUi = () => globalThis.EagleMediaQueueUI;

  const ORIGINAL_BUTTON_LABELS = new Set([
    "显示原文",
    "顯示原文",
    "Show original",
    "原文を表示",
    "원문 보기"
  ]);

  const TRANSLATION_BUTTON_LABELS = new Set([
    "显示翻译",
    "顯示翻譯",
    "翻译帖子",
    "翻譯貼文",
    "Show translation",
    "Translate post",
    "翻訳を表示",
    "ポストを翻訳",
    "번역 보기",
    "게시물 번역"
  ]);

  const STATUS_LABELS = {
    busy: "保存中",
    success: "已保存",
    error: "失败"
  };

  const buttonStates = new Map();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    performance.setResourceTimingBufferSize(5000);
  } catch (_error) {
    // 某些页面环境不允许调整资源记录容量，忽略即可。
  }

  function getStatusId() {
    return location.pathname.match(/\/status\/(\d+)/)?.[1] || null;
  }

  function isOwnedByArticle(element, article) {
    return element?.closest("article") === article;
  }

  function getOwnedElements(article, selector) {
    return Array.from(article.querySelectorAll(selector))
      .filter((element) => isOwnedByArticle(element, article));
  }

  function getOwnedElement(article, selector) {
    return getOwnedElements(article, selector)[0] || null;
  }

  function parseStatusHref(href) {
    const match = href.match(/\/([^/?#]+)\/status\/(\d+)(?:[/?#]|$)/);
    if (!match) return null;
    return { account: match[1], statusId: match[2] };
  }

  function parsePhotoHref(href) {
    const status = parseStatusHref(href);
    const photo = href.match(/\/photo\/(\d+)/);
    if (!status || !photo) return null;
    return {
      ...status,
      photoIndex: Number.parseInt(photo[1], 10)
    };
  }

  function getPhotoAnchors(article, statusId = null) {
    return getOwnedElements(article, 'a[href*="/status/"][href*="/photo/"]')
      .filter((anchor) => {
        const info = parsePhotoHref(anchor.getAttribute("href") || "");
        return info && (!statusId || info.statusId === statusId);
      });
  }

  function getOwnedVideos(article, statusId) {
    if (!article.querySelector("video")) return [];
    return getMainTweetElements(article, "video", statusId);
  }

  function getArticleStatusInfo(article) {
    const timeStatus = getOwnedElements(article, "time")
      .map((time) => parseStatusHref(time.closest("a")?.getAttribute("href") || ""))
      .find(Boolean);
    if (timeStatus) return timeStatus;

    const statusLink = getOwnedElements(article, 'a[href*="/status/"]')
      .find((anchor) => parseStatusHref(anchor.getAttribute("href") || ""));
    if (statusLink) return parseStatusHref(statusLink.getAttribute("href") || "");

    const photo = getPhotoAnchors(article)[0];
    return photo ? parsePhotoHref(photo.getAttribute("href") || "") : null;
  }

  function findQuotedTweetContext(article, outerStatusId) {
    if (!article) return null;
    const candidates = getOwnedElements(article, '[role="link"]')
      .map((container) => {
        const userNameBlock = container.querySelector('[data-testid="User-Name"]');
        if (!userNameBlock) return null;
        const statusAnchor = Array.from(container.querySelectorAll('a[href*="/status/"]'))
          .map((anchor) => ({
            anchor,
            info: parseStatusHref(anchor.getAttribute("href") || "")
          }))
          .find((entry) => entry.info && entry.info.statusId !== outerStatusId);
        const hasQuotedContent = Boolean(
          container.querySelector('[data-testid="tweetText"], time, video, a[href*="/photo/"]')
        );
        if (!hasQuotedContent) return null;
        return {
          container,
          statusInfo: statusAnchor?.info || null
        };
      })
      .filter(Boolean);

    if (candidates.length < 2) return candidates[0] || null;
    return candidates.find((candidate) => !candidates.some(
      (other) => other !== candidate && candidate.container.contains(other.container)
    )) || candidates[0];
  }

  function getMainTweetElements(article, selector, statusId) {
    const quote = findQuotedTweetContext(article, statusId);
    return getOwnedElements(article, selector)
      .filter((element) => !quote?.container.contains(element));
  }

  function getMainTweetElement(article, selector, statusId) {
    return getMainTweetElements(article, selector, statusId)[0] || null;
  }

  function parseVideoDescriptor(video) {
    const poster = video.poster || video.getAttribute("poster") || "";
    const videoMatch = poster.match(/\/(amplify_video_thumb|ext_tw_video_thumb)\/(\d+)\//);
    if (videoMatch) {
      return {
        video,
        poster,
        family: videoMatch[1],
        mediaKey: videoMatch[2],
        kind: "video"
      };
    }
    // GIF 的缩略图是 /tweet_video_thumb/<字母数字ID>.jpg（非纯数字、无尾斜杠），
    // 实际播放文件是 video.twimg.com/tweet_video/<同一ID>.mp4。
    const gifMatch = poster.match(/\/tweet_video_thumb\/([\w-]+)\./);
    if (gifMatch) {
      return {
        video,
        poster,
        family: "tweet_video_thumb",
        mediaKey: gifMatch[1],
        kind: "gif"
      };
    }
    // 兜底：poster 缺失或格式变化时，从直链 mp4 地址识别 GIF。
    const gifSrc = (video.currentSrc || video.src || "").match(/\/tweet_video\/([\w-]+)\.mp4/);
    if (gifSrc) {
      return {
        video,
        poster,
        family: "tweet_video",
        mediaKey: gifSrc[1],
        kind: "gif"
      };
    }
    return null;
  }

  function getArticleMediaInfo(article, statusId) {
    const photos = getPhotoAnchors(article, statusId);
    const videos = getOwnedVideos(article, statusId).map(parseVideoDescriptor).filter(Boolean);
    if (photos.length === 0 && videos.length === 0) return null;

    const videoKinds = new Set(videos.map((item) => item.kind));
    let mode = "images";
    let idleLabel = "存图片";

    if (photos.length > 0 && videos.length > 0) {
      mode = "mixed";
      idleLabel = "存媒体";
    } else if (videos.length > 0 && videoKinds.size > 1) {
      mode = "mixed";
      idleLabel = "存媒体";
    } else if (videos.length > 0 && videoKinds.has("gif")) {
      mode = "gifs";
      idleLabel = "存 GIF";
    } else if (videos.length > 0) {
      mode = "videos";
      idleLabel = "存视频";
    }

    return { photos, videos, mode, idleLabel };
  }

  function findTweetArticle(statusId) {
    return Array.from(document.querySelectorAll("article"))
      .find((article) => articleOwnStatusInfo(article)?.statusId === statusId) || null;
  }

  function findButtonByLabels(article, labels, statusId) {
    return getMainTweetElements(article, "button, [role='button']", statusId)
      .find((element) => labels.has(element.textContent?.trim()));
  }

  function readableTweetText(element) {
    return String(element?.textContent || "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\u00a0\u200b]/g, " ")
      .split("\n")
      .map((line) => line.replace(/[ \t]+$/g, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function currentTweetText(statusId) {
    const article = findTweetArticle(statusId);
    return readableTweetText(
      getMainTweetElement(article, '[data-testid="tweetText"]', statusId)
    );
  }

  function extractTranslationLabel(article, statusId) {
    if (!article) return "";
    const candidates = getMainTweetElements(
      article,
      "span, div",
      statusId
    )
      .map((element) => String(element.textContent || "").replace(/\s+/g, " ").trim())
      .map((text) => text.replace(
        /(?:显示原文|顯示原文|Show original|原文を表示|원문 보기).*$/iu,
        ""
      ).trim())
      .filter((text) => text.length >= 4 && text.length <= 80);
    const patterns = [
      /^翻译自\s*.+$/u,
      /^翻譯自\s*.+$/u,
      /^Translated from\s+.+$/iu,
      /^翻訳元[:：]?\s*.+$/u,
      /^번역(?:됨| 출처)?[:：]?\s*.+$/u
    ];
    return candidates.find((text) => patterns.some((pattern) => pattern.test(text))) || "";
  }

  async function switchTweetText(statusId, target) {
    let article = findTweetArticle(statusId);
    if (!article) return "";
    const labels = target === "original" ? ORIGINAL_BUTTON_LABELS : TRANSLATION_BUTTON_LABELS;
    const button = findButtonByLabels(article, labels, statusId);
    const oldText = currentTweetText(statusId);
    if (!button) return oldText;

    button.click();

    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleep(100);
      article = findTweetArticle(statusId);
      const newText = article ? currentTweetText(statusId) : "";
      if (newText && newText !== oldText) return newText;
    }
    return currentTweetText(statusId) || oldText;
  }

  // 按指定语言模式取正文。分享弹窗的「正文」切换会直接调它，
  // 所以不能再从设置里读——模式必须由调用方给。
  async function tweetTextForMode(statusId, mode) {
    if (mode === "original") return switchTweetText(statusId, "original");
    if (mode === "translated") return switchTweetText(statusId, "translated");
    const original = await switchTweetText(statusId, "original");
    const translated = await switchTweetText(statusId, "translated");
    if (!translated || translated === original) return original;
    return `原文：\n${original}\n\n译文：\n${translated}`;
  }

  async function preferredTweetText(statusId) {
    await globalThis.EagleSettings?.ready;
    return tweetTextForMode(statusId, globalThis.EagleSettings?.get?.().xTextMode || "translated");
  }

  function getLargestSrc(img) {
    const candidates = (img.getAttribute("srcset") || "")
      .split(",")
      .map((part) => {
        const [url, descriptor = ""] = part.trim().split(/\s+/);
        const score = Number.parseFloat(descriptor) || 0;
        return { url, score };
      })
      .filter((candidate) => candidate.url)
      .sort((a, b) => b.score - a.score);

    return candidates[0]?.url || img.currentSrc || img.src;
  }

  function toOriginalImageUrl(rawUrl) {
    const url = new URL(rawUrl, location.href);
    if (url.hostname === "pbs.twimg.com" && url.pathname.startsWith("/media/")) {
      url.searchParams.set("name", "orig");
    }
    return url.href;
  }

  function extractTweet(statusId, textOverride = null, article = findTweetArticle(statusId)) {
    if (!article) {
      throw new Error("找不到这条推文。信息流刷新后请重新点击对应按钮。");
    }

    // 取到的 id 对不上，说明拿成了排在时间戳之前的引用卡——账号也会错成被引用者的。
    const firstInfo = getArticleStatusInfo(article);
    const statusInfo = firstInfo?.statusId === statusId
      ? firstInfo
      : articleOwnStatusInfo(article) || firstInfo;
    const photoEntries = getPhotoAnchors(article, statusId)
      .map((anchor) => {
        const img = anchor.querySelector("img");
        const info = parsePhotoHref(anchor.getAttribute("href") || "");
        if (!img || !info) return null;
        return {
          index: info.photoIndex,
          url: toOriginalImageUrl(getLargestSrc(img))
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);

    const imageUrls = Array.from(new Set(photoEntries.map((entry) => entry.url)));
    const tweetText = textOverride === null
      ? readableTweetText(getMainTweetElement(article, '[data-testid="tweetText"]', statusId))
      : textOverride;
    const userNameBlock = getMainTweetElement(article, '[data-testid="User-Name"]', statusId);
    const userLines = (userNameBlock?.innerText || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const detectedHandle = userLines.find((line) => line.startsWith("@")) || "";
    const account = statusInfo?.account || detectedHandle.replace(/^@/, "") || "unknown";
    const handle = detectedHandle || `@${account}`;
    const authorName = userLines.find((line) => !line.startsWith("@") && line !== "·") || handle;
    const datetime = getMainTweetElement(article, "time[datetime]", statusId)?.getAttribute("datetime") || "";
    const avatarImage = getMainTweetElement(article, '[data-testid="Tweet-User-Avatar"] img', statusId);
    const avatarUrl = avatarImage ? getLargestSrc(avatarImage) : "";
    const verifiedBadge = extractVerifiedBadge(userNameBlock);
    const verified = Boolean(verifiedBadge);
    const canonicalUrl = `https://x.com/${account}/status/${statusId}`;
    const hashtags = getMainTweetElements(article, 'a[href^="/hashtag/"]', statusId)
      .map((anchor) => anchor.textContent?.trim())
      .filter((tag) => tag?.startsWith("#"));

    const annotationParts = [tweetText || "（推文无文字内容）"];
    annotationParts.push(`作者：${authorName} (${handle})`);
    if (datetime) annotationParts.push(`发布时间：${datetime}`);
    annotationParts.push(`来源：${canonicalUrl}`);

    const snippet = (tweetText || "媒体推文").replace(/\s+/g, " ").slice(0, 50);
    const name = shared.cleanFileName(`${handle} - ${snippet} - ${statusId}`);

    return {
      sourceKey: `x:${statusId}`,
      site: "x",
      statusId,
      authorName,
      handle,
      datetime,
      avatarUrl,
      verified,
      verifiedBadge,
      imageUrls,
      thumbnail: imageUrls.length ? toImagePreviewUrl(imageUrls[0]) : "",
      name,
      website: canonicalUrl,
      annotation: annotationParts.join("\n\n"),
      tags: Array.from(new Set(["X", "Twitter", ...hashtags]))
    };
  }

  function getObservedMediaUrls(mediaKey) {
    try {
      return performance.getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((url) => url.includes("video.twimg.com") && url.includes(mediaKey));
    } catch (_error) {
      return [];
    }
  }

  function getResolutionScore(url) {
    const match = url.match(/\/(\d+)x(\d+)\//);
    return match ? Number(match[1]) * Number(match[2]) : 0;
  }

  function pickObservedMediaUrl(descriptor, additionalUrls = []) {
    const urls = [...getObservedMediaUrls(descriptor.mediaKey), ...additionalUrls];
    const currentSrc = descriptor.currentSrc || descriptor.video?.currentSrc || descriptor.video?.src || "";
    const directCurrent = /^https?:\/\//.test(currentSrc)
      ? currentSrc
      : null;
    if (directCurrent) urls.push(directCurrent);

    const unique = Array.from(new Set(urls));
    const directMp4 = unique
      .filter((url) => /\.mp4(?:\?|$)/i.test(url))
      .filter((url) => !/\/aud\//i.test(url))
      .sort((a, b) => getResolutionScore(b) - getResolutionScore(a));

    if (descriptor.kind === "gif") {
      const gifMp4 = directMp4.find((url) => /\/tweet_video\//i.test(url));
      if (gifMp4) return { url: gifMp4, sourceType: "mp4" };
    }

    const masterHls = unique
      .filter((url) => /\.m3u8(?:\?|$)/i.test(url))
      .filter((url) => !/\/(?:avc1|mp4a)\//i.test(url))
      .filter((url) => /\/(?:pu\/)?pl\/[^/]+\.m3u8/i.test(new URL(url).pathname));
    if (masterHls.length > 0) {
      return { url: masterHls[masterHls.length - 1], sourceType: "hls" };
    }

    if (directMp4.length > 0) {
      return { url: directMp4[0], sourceType: "mp4" };
    }
    return null;
  }

  async function getBackgroundMediaUrls(mediaKey) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "GET_OBSERVED_VIDEO_URLS",
        mediaKey
      });
      return Array.isArray(response?.urls) ? response.urls : [];
    } catch (_error) {
      return [];
    }
  }

  async function resolveVideoSource(descriptor, selectedQuality = null) {
    if (selectedQuality?.url) {
      return {
        url: selectedQuality.url,
        sourceType: selectedQuality.sourceType || (/\.m3u8(?:\?|$)/i.test(selectedQuality.url) ? "hls" : "mp4"),
        qualityLabel: selectedQuality.label || ""
      };
    }
    let backgroundUrls = await getBackgroundMediaUrls(descriptor.mediaKey);
    let source = pickObservedMediaUrl(descriptor, backgroundUrls);
    if (source) return source;

    const video = descriptor.video || null;
    const wasPaused = video?.paused;
    const wasMuted = video?.muted;
    if (video && wasPaused) {
      video.muted = true;
      await video.play().catch(() => undefined);
    }

    for (let attempt = 0; attempt < 15 && !source; attempt += 1) {
      await sleep(200);
      if (attempt % 3 === 2) backgroundUrls = await getBackgroundMediaUrls(descriptor.mediaKey);
      source = pickObservedMediaUrl(descriptor, backgroundUrls);
    }

    if (video && wasPaused) {
      video.pause();
      video.muted = wasMuted;
    }

    if (!source) {
      throw new Error("未能取得视频源。请让视频在信息流中加载或播放一瞬后重试。");
    }
    return source;
  }

  async function getVideoQualityOptions(statusId) {
    const article = findTweetArticle(statusId);
    const descriptor = article && getOwnedVideos(article, statusId)
      .map(parseVideoDescriptor)
      .find((item) => item?.kind === "video");
    if (!descriptor) return [];
    const source = await resolveVideoSource(descriptor);
    const response = await chrome.runtime.sendMessage({
      type: "GET_X_VIDEO_VARIANTS",
      mediaKey: descriptor.mediaKey,
      masterUrl: source.sourceType === "hls" ? source.url : ""
    }).catch(() => null);
    return Array.isArray(response?.variants) ? response.variants : [];
  }

  async function resolveVideoMedia(statusId, kinds = null, selectedQuality = null, descriptorOverride = null) {
    const article = descriptorOverride ? null : findTweetArticle(statusId);
    if (!article && !descriptorOverride) throw new Error("找不到需要保存的视频推文。");

    const descriptors = (descriptorOverride || getOwnedVideos(article, statusId).map(parseVideoDescriptor))
      .filter((item) => item && (!kinds || kinds.includes(item.kind)));
    if (descriptors.length === 0) {
      throw new Error("这条推文中没有找到可保存的视频或 GIF。");
    }

    const media = [];
    const seen = new Set();
    for (const descriptor of descriptors) {
      if (seen.has(descriptor.mediaKey)) continue;
      seen.add(descriptor.mediaKey);
      const source = await resolveVideoSource(descriptor, descriptor.kind === "video" ? selectedQuality : null);
      media.push({
        kind: descriptor.kind,
        poster: descriptor.poster,
        qualityLabel: source.qualityLabel || selectedQuality?.label || "",
        ...source
      });
    }
    return media;
  }

  function cloneTweetPayload(tweet) {
    return {
      ...tweet,
      imageUrls: [...(tweet.imageUrls || [])],
      tags: [...(tweet.tags || [])]
    };
  }

  function snapshotVideoDescriptor(descriptor) {
    return {
      poster: descriptor.poster,
      family: descriptor.family,
      mediaKey: descriptor.mediaKey,
      kind: descriptor.kind,
      currentSrc: descriptor.video?.currentSrc || descriptor.video?.src || ""
    };
  }

  async function exportImages(statusId, notify = true, selectedImageUrls = null, imageMode = "stitch", textOverride = null, enqueueOptions = {}, snapshot = null) {
    const tweet = snapshot ? cloneTweetPayload(snapshot.tweet) : extractTweet(statusId, textOverride);
    if (Array.isArray(selectedImageUrls)) {
      const selected = new Set(selectedImageUrls);
      tweet.imageUrls = tweet.imageUrls.filter((url) => selected.has(url));
    }
    if (tweet.imageUrls.length === 0) {
      throw new Error("这条推文中没有找到可拼接的图片。");
    }
    const response = await queueUi().enqueue({ ...tweet, media: [], imageMode }, { notify, ...enqueueOptions });
    if (!response?.ok) throw new Error(response?.error || "保存图片失败。");
    return response;
  }

  async function exportVideos(statusId, kinds = null, notify = true, textOverride = null, selectedQuality = null, enqueueOptions = {}, snapshot = null) {
    const tweet = snapshot ? cloneTweetPayload(snapshot.tweet) : extractTweet(statusId, textOverride);
    const media = await resolveVideoMedia(statusId, kinds, selectedQuality, snapshot?.descriptors || null);
    const response = await queueUi().enqueue({ ...tweet, imageUrls: [], media }, { notify, ...enqueueOptions });
    if (!response?.ok) throw new Error(response?.error || "保存视频失败。");
    return response;
  }

  async function exportByMode(statusId, mode, notify = true, selectedImageUrls = null, selectedQuality = null, enqueueOptions = {}, snapshot = null, imageModeOverride = null) {
    const textOverride = snapshot ? null : await preferredTweetText(statusId);

    if (mode === "images") {
      return exportImages(statusId, notify, selectedImageUrls,
        imageModeOverride === "separate" ? "separate" : "stitch", textOverride, enqueueOptions, snapshot);
    }
    if (mode === "images-separate") return exportImages(statusId, notify, null, "separate", textOverride, enqueueOptions, snapshot);
    if (mode === "gifs") return exportVideos(statusId, ["gif"], notify, textOverride, null, enqueueOptions, snapshot);
    if (mode === "videos") return exportVideos(statusId, ["video"], notify, textOverride, selectedQuality, enqueueOptions, snapshot);

    const article = snapshot ? null : findTweetArticle(statusId);
    const info = snapshot?.info || (article ? getArticleMediaInfo(article, statusId) : null);
    const tweet = snapshot ? cloneTweetPayload(snapshot.tweet) : extractTweet(statusId, textOverride);
    const media = info?.videos.length
      ? await resolveVideoMedia(statusId, null, null, snapshot?.descriptors || null)
      : [];
    const payload = { ...tweet, media };
    // 混合媒体走这条分支，多图是否拼接由调用方决定（采集面板的“多图保存”开关）。
    if (imageModeOverride) payload.imageMode = imageModeOverride;
    return queueUi().enqueue(payload, { notify, ...enqueueOptions });
  }

  function currentTweetContext() {
    const statusId = getStatusId();
    if (!statusId) {
      throw new Error("请打开推文详情页，或直接点击信息流推文上的保存按钮。");
    }
    const article = findTweetArticle(statusId);
    if (!article) throw new Error("找不到当前推文，请刷新页面后重试。");
    const info = getArticleMediaInfo(article, statusId);
    return { statusId, info };
  }

  function tweetMetricValue(element) {
    if (!element) return "";
    const visibleLines = String(element.innerText || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of visibleLines) {
      const match = line.match(/[\d,.]+(?:[万萬亿億KMB])?/i);
      if (match) return match[0];
    }
    const label = element.getAttribute("aria-label") || "";
    const match = label.match(/[\d,.]+(?:[万萬亿億KMB])?/i);
    return match ? match[0] : "";
  }

  function tweetMetricIcon(element) {
    const path = element?.querySelector("svg path")?.getAttribute("d") || "";
    return path.length <= 4000 ? path : "";
  }

  // 读取页面真实认证徽章的 SVG path 与颜色，与 extractTweetMetrics 的
  // 图标提取同一模式（读页面真实 SVG，后台按 path 绘制），避免手画正圆
  // 与实际的扇贝形徽章不一致。scope 传 userNameBlock，天然排除引用推文区域。
  function extractVerifiedBadge(scope) {
    const badge = scope?.querySelector(
      'svg[data-testid="icon-verified"], svg[aria-label*="Verified"], svg[aria-label*="认证"]'
    );
    if (!badge) return null;
    const path = badge.querySelector("path");
    return {
      path: String(path?.getAttribute("d") || "").slice(0, 4000),
      color: getComputedStyle(badge).color || ""
    };
  }

  function extractTweetMetrics(article, statusId) {
    const metricElement = (selector) => getMainTweetElement(article, selector, statusId);
    const reply = metricElement(
      'button[data-testid="reply"], [role="button"][data-testid="reply"]'
    );
    const repost = metricElement(
      'button[data-testid="retweet"], button[data-testid="unretweet"], [role="button"][data-testid="retweet"], [role="button"][data-testid="unretweet"]'
    );
    const like = metricElement(
      'button[data-testid="like"], button[data-testid="unlike"], [role="button"][data-testid="like"], [role="button"][data-testid="unlike"]'
    );
    const bookmark = metricElement(
      'button[data-testid="bookmark"], button[data-testid="removeBookmark"], [role="button"][data-testid="bookmark"], [role="button"][data-testid="removeBookmark"]'
    );
    const viewLink = getMainTweetElements(article, 'a[href*="/analytics"]', statusId)
      .find((anchor) => {
        const info = parseStatusHref(anchor.getAttribute("href") || "");
        return info?.statusId === statusId;
      });
    return {
      replies: tweetMetricValue(reply),
      reposts: tweetMetricValue(repost),
      likes: tweetMetricValue(like),
      bookmarks: tweetMetricValue(bookmark),
      views: tweetMetricValue(viewLink),
      icons: {
        replies: tweetMetricIcon(reply),
        reposts: tweetMetricIcon(repost),
        likes: tweetMetricIcon(like),
        bookmarks: tweetMetricIcon(bookmark),
        views: tweetMetricIcon(viewLink)
      }
    };
  }

  // 分享卡的媒体列表：mediaUrls 是老字段（纯字符串数组，语义不变），
  // mediaKinds 是 025 新增的类型标记，与它**同序同长**——background.js 按下标
  // 取类型给视频 / GIF 画角标。去重与截断必须在这里一起做，分开做两个数组会错位。
  function shareCardMedia(entries) {
    const seen = new Set();
    const urls = [];
    const kinds = [];
    for (const entry of entries) {
      const url = String(entry?.url || "");
      if (!url || seen.has(url)) continue;
      seen.add(url);
      urls.push(url);
      kinds.push(entry.kind === "video" || entry.kind === "gif" ? entry.kind : "image");
      if (urls.length >= 4) break;
    }
    return { urls, kinds };
  }

  function extractQuotedTweet(article, outerStatusId) {
    const quote = findQuotedTweetContext(article, outerStatusId);
    if (!quote) return null;

    const { container, statusInfo } = quote;
    const userNameBlock = container.querySelector('[data-testid="User-Name"]');
    const userLines = (userNameBlock?.innerText || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const detectedHandle = userLines.find((line) => line.startsWith("@")) || "";
    const account = statusInfo?.account || detectedHandle.replace(/^@/, "") || "unknown";
    const handle = detectedHandle || `@${account}`;
    const authorName = userLines.find((line) => !line.startsWith("@") && line !== "·") || handle;
    const text = readableTweetText(container.querySelector('[data-testid="tweetText"]'));
    const datetime = container.querySelector("time[datetime]")?.getAttribute("datetime") || "";
    const avatarImage = container.querySelector(
      '[data-testid="Tweet-User-Avatar"] img, img[src*="profile_images"]'
    );
    const avatarUrl = avatarImage ? getLargestSrc(avatarImage) : "";
    const verifiedBadge = extractVerifiedBadge(userNameBlock);
    const verified = Boolean(verifiedBadge);
    const quotedPhotoAnchors = statusInfo?.statusId
      ? getPhotoAnchors(article, statusInfo.statusId).filter((anchor) => container.contains(anchor))
      : Array.from(container.querySelectorAll('a[href*="/status/"][href*="/photo/"]'));
    const quotedMediaImages = [
      ...quotedPhotoAnchors.map((anchor) => anchor.querySelector("img")),
      ...Array.from(container.querySelectorAll('[data-testid="tweetPhoto"] img'))
    ].filter(Boolean);
    const imageUrls = quotedMediaImages
      .map((img) => toOriginalImageUrl(getLargestSrc(img)))
      .filter(Boolean);
    const videoDescriptors = Array.from(container.querySelectorAll("video"))
      .map(parseVideoDescriptor)
      .filter((item) => item?.poster);
    const media = shareCardMedia([
      ...imageUrls.map((url) => ({ url, kind: "image" })),
      ...videoDescriptors.map((item) => ({ url: item.poster, kind: item.kind }))
    ]);

    return {
      statusId: statusInfo?.statusId || "",
      authorName,
      handle,
      datetime,
      avatarUrl,
      verified,
      verifiedBadge,
      text: text || "（引用推文无文字内容）",
      website: statusInfo?.statusId
        ? `https://x.com/${account}/status/${statusInfo.statusId}`
        : "",
      mediaUrls: media.urls,
      mediaKinds: media.kinds
    };
  }

  async function buildTweetShareCard(statusId) {
    return composeTweetShareCard(statusId, await preferredTweetText(statusId));
  }

  // 同步部分单拎出来：勾选回复时要在元素还在页面上的这一刻立即拍下一份。
  function composeTweetShareCard(statusId, text) {
    const tweet = extractTweet(statusId, text);
    const article = findTweetArticle(statusId);
    const videoDescriptors = article
      ? getOwnedVideos(article, statusId)
        .map(parseVideoDescriptor)
        .filter((item) => item?.poster)
      : [];
    const media = shareCardMedia([
      ...tweet.imageUrls.map((url) => ({ url, kind: "image" })),
      ...videoDescriptors.map((item) => ({ url: item.poster, kind: item.kind }))
    ]);
    return {
      statusId,
      authorName: tweet.authorName,
      handle: tweet.handle,
      datetime: tweet.datetime,
      avatarUrl: tweet.avatarUrl,
      verified: tweet.verified,
      verifiedBadge: tweet.verifiedBadge,
      text: text || "（推文无文字内容）",
      translationLabel: extractTranslationLabel(article, statusId),
      website: tweet.website,
      mediaUrls: media.urls,
      mediaKinds: media.kinds,
      quotedTweet: article ? extractQuotedTweet(article, statusId) : null,
      metrics: article ? extractTweetMetrics(article, statusId) : {}
    };
  }

  // ⚠️ `getArticleStatusInfo` 只靠 `closest("article")` 排除嵌套 article，而 X 的**引用推文
  // 不是 article**，是 `[role="link"]` 容器——它内部的 time 与 status 链接在 closest 看来
  // 同样属于外层 article。详情页的焦点推文里引用卡排在时间戳之前时，取到的就会是
  // 被引用那条的 statusId。线程识别按 statusId 串联，取错一次整条线程就串到别人那儿。
  //
  // 页面按钮、采集和回复选择都必须使用本条自己的 id。
  function articleOwnStatusInfo(article) {
    const info = getArticleStatusInfo(article);
    const quoteContainers = getOwnedElements(article, '[role="link"]')
      .filter((container) => container.querySelector('[data-testid="User-Name"]'));
    if (!quoteContainers.length) return info;
    const outsideQuote = (element) =>
      !quoteContainers.some((container) => container.contains(element));
    if (info) {
      // 指向这个 id 的链接只要有一条在引用卡之外（作者行、时间戳），info 就是本条的。
      // 不用"引用卡里有没有别的 id"来反推：引用的是已删除推文时容器里一条链接都没有，
      // 那样会把正常推文一起误伤掉。
      const anchors = getOwnedElements(article, `a[href*="/status/${info.statusId}"]`);
      if (anchors.some((a) => outsideQuote(a)
        && parseStatusHref(a.getAttribute("href") || "")?.statusId === info.statusId)) return info;
    }
    // 走到这里说明 info 取的是被引用那条。**不要直接放弃**——那会让带引用卡的推文
    // 变成线程里的一个洞，整条线程在此断开。改为在引用卡之外重新找本条自己的链接。
    return getOwnedElements(article, 'a[href*="/status/"]')
      .filter(outsideQuote)
      .map((anchor) => parseStatusHref(anchor.getAttribute("href") || ""))
      .find(Boolean) || null;
  }

  // X 详情页把同一作者的连续推文渲染成相邻 article。
  // 从焦点推文出发向前后扩展，遇到不同作者即停止。
  function collectThreadStatusIds(statusId, limit = 25) {
    const infos = Array.from(document.querySelectorAll("article"))
      .map((article) => ({ article, info: articleOwnStatusInfo(article) }));
    const index = infos.findIndex((entry) => entry.info?.statusId === statusId);
    if (index < 0) return [statusId];
    const account = infos[index].info.account;
    const ids = [];
    for (let i = index; i >= 0; i -= 1) {
      if (infos[i].info?.account !== account) break;
      ids.unshift(infos[i].info.statusId);
    }
    for (let i = index + 1; i < infos.length; i += 1) {
      if (infos[i].info?.account !== account) break;
      ids.push(infos[i].info.statusId);
    }
    return Array.from(new Set(ids)).slice(0, limit);
  }

  // 勾选回复时的快照。先同步拍一份兜底：X 的列表是虚拟的，勾完往下翻，这条很快
  // 就被移出 DOM，异步那份（要切换译文、等页面重绘）可能就拿不到了。
  // 异步的排成串行：buildTweetShareCard 会点「翻译 / 显示原文」，并发等于同时改多处 DOM。
  let replySnapshotChain = Promise.resolve();
  function snapshotReplyCard(statusId) {
    const fallback = composeTweetShareCard(statusId, currentTweetText(statusId));
    const task = replySnapshotChain
      .then(() => buildTweetShareCard(statusId))
      .catch(() => fallback);
    replySnapshotChain = task;
    return task;
  }

  // 把一批 statusId 变成一批卡片。分享弹窗的「整条线程 / 加入回复」拿到它之后
  // **原地**把自己换成长图，不再重开一个弹窗——重开会丢掉已调好的外观草稿。
  async function buildTweetGroupCards(statusIds) {
    const ids = Array.from(new Set((statusIds || []).filter(Boolean))).slice(0, 25);
    if (ids.length < 2) return [];
    const cards = [];
    // 串行：buildTweetShareCard 会回页面上取正文与译文，并发跑等于同时改多处 DOM。
    for (const id of ids) cards.push(await buildTweetShareCard(id));
    return cards;
  }

  // ---- 挑选回复导出（018 入口 B）------------------------------------------
  // 原本这里有一整套独立实现，与 shared.js 的 createNodePicker 是同一件东西的
  // 两份代码。**它们同时患有同一个 bug**：复选框的 click 监听挂在按钮自己身上，
  // 而 X 与微博都在 document/window 的 capture 阶段 stopPropagation，
  // 站点脚本又先于扩展加载——事件走到一半就断了，按钮看得见、点不动。
  // 修的时候一并合并到 shared 那份，避免下次再各修一遍（或只修一边）。
  //
  // 站点差异全部收在 collect() 里：X 这边"一条"就是一个 article，
  // key 用 statusId；焦点推文恒选中且不可取消。
  function closeReplyPicker(selectedIds = null) {
    globalThis.EagleShared.closeNodePicker(selectedIds);
  }

  // focusCard 是分享弹窗已经生成好的那张——原推文不必再拍，翻到回复区时它多半已被回收。
  // 兑现为卡片数组（页面顺序），取消为 []。
  function openReplyPicker(focusCard = null) {
    const focusId = getStatusId();
    if (!focusId) throw new Error("请在推文详情页使用「加入回复」。");
    return globalThis.EagleShared.createNodePicker({
      snapshot: (statusId) => (statusId === focusId && focusCard
        ? focusCard
        : snapshotReplyCard(statusId)),
      collect: () => Array.from(document.querySelectorAll("article"))
        .map((article) => {
          const info = articleOwnStatusInfo(article);
          if (!info) return null;
          return {
            key: info.statusId,
            element: article,
            // 焦点推文恒选中且不可取消：长图的第一条必须是它，
            // 否则"回复合集"就没有了上下文。
            locked: info.statusId === focusId
          };
        })
        .filter(Boolean),
      lockedTitle: "原推文，必选",
      itemTitle: "加入长图"
    });
  }


  async function exportTweetShareCard(statusId) {
    const card = await buildTweetShareCard(statusId);
    if (!globalThis.EagleTweetShareUI?.open) throw new Error("推文分享图组件尚未加载，请刷新页面后重试。");
    // ⚠️ **只在详情页做线程识别。** collectThreadStatusIds 的判据是"相邻 + 同作者"，
    // 在时间线上这个判据几乎必然误判：同一个人的多条互不相关的推文碰巧排在一起，
    // 就会被当成一条串推。详情页里相邻同作者才真的意味着回复链。
    const threadIds = getStatusId() ? collectThreadStatusIds(statusId) : [statusId];
    return globalThis.EagleTweetShareUI.open(card, {
      // 018 的两个长图入口都挂在这里：用户是**看着已生成的这张图**才决定要不要
      // 带上线程或回复的。挂在工具栏弹窗那种"生成之前先选"的位置，
      // 等于要求他提前想清楚；何况勾选模式要在页面上点，popup 一失焦就关，
      // 而它还 await 着 content 的响应——通道一断就报错。
      expandGroup: {
        threadCount: threadIds.length,
        expandThread: () => buildTweetGroupCards(threadIds),
        // 详情页才有回复可挑；时间线上不给这个按钮。
        pickReplies: getStatusId()
          ? async () => {
            const cards = await openReplyPicker(card);
            return cards.length >= 2 ? cards : [];
          }
          : undefined
      },
      // 语言切换**懒执行**：真要切的时候才回到页面上点「翻译推文 / 显示原文」。
      // 一上来就把三种都取回来，等于在用户没提出要求的情况下改动两次页面 DOM，
      // 而且双语模式本来就要点两次，代价会翻倍。
      resolveText: (mode) => tweetTextForMode(statusId, mode),
      // 没有译文时这个切换没有意义，控件直接不出现。
      hasTranslation: Boolean(card.translationLabel)
    });
  }

  async function currentSaveOptions() {
    const { statusId, info } = currentTweetContext();
    const tweet = extractTweet(statusId);
    const standard = info
      ? shared.buildStandardSaveOptions({
        imageUrls: tweet.imageUrls,
        previewUrl: toImagePreviewUrl,
        hasVideo: info.videos.some((item) => item.kind === "video"),
        hasGif: info.videos.some((item) => item.kind === "gif")
      })
      : { options: [], images: [] };
    if (info?.videos.some((item) => item.kind === "video")) {
      const variants = await getVideoQualityOptions(statusId).catch(() => []);
      if (variants.length) {
        const index = standard.options.findIndex((option) => option.id === "videos");
        const qualityOptions = variants.map((variant, qualityIndex) => ({
          id: `video-${variant.width}x${variant.height}`,
          mode: "videos",
          label: `保存视频 · ${variant.label}`,
          description: `${variant.width} × ${variant.height}${variant.bandwidth ? ` · ${Math.round(variant.bandwidth / 1000)} kbps` : ""}`,
          icon: "video",
          featured: qualityIndex === 0,
          videoQuality: variant
        }));
        if (index >= 0) standard.options.splice(index, 1, ...qualityOptions);
      }
    }
    standard.options.push({
      id: "share-card",
      mode: "share-card",
      label: "导出推文分享图",
      description: "生成 PNG，可复制、下载或调用系统分享",
      icon: "share",
      featured: standard.options.length === 0
    });
    // 线程与「加入回复」**不在这里**，它们是分享图弹窗底部的两个按钮。
    // 理由见 exportTweetShareCard 里 expandGroup 的注释。
    return { ok: true, title: "选择推文处理方式", ...standard };
  }

  async function exportCurrentTweet(message = {}) {
    const { statusId, info } = currentTweetContext();
    if (message.mode === "share-card" || !info) return exportTweetShareCard(statusId);
    const mode = message.mode || (info.mode === "mixed" ? "all" : info.mode);
    return exportByMode(statusId, mode, false, message.selectedImageUrls || null, message.videoQuality || null);
  }

  function findCommonAncestor(first, second, stopAt) {
    if (!first || !second) return null;
    const ancestors = new Set();
    let current = first;
    while (current && current !== stopAt) {
      ancestors.add(current);
      current = current.parentElement;
    }

    current = second;
    while (current && current !== stopAt) {
      if (ancestors.has(current)) return current;
      current = current.parentElement;
    }
    return null;
  }

  function directChildUnder(container, element) {
    let current = element;
    while (current?.parentElement && current.parentElement !== container) {
      current = current.parentElement;
    }
    return current?.parentElement === container ? current : null;
  }

  function findHeaderActionContainer(article) {
    const buttons = getOwnedElements(article, "button");
    const caret = buttons.find((button) => button.dataset.testid === "caret") || null;
    const grok = buttons.find((button) =>
      (button.getAttribute("aria-label") || "").toLowerCase().includes("grok")
    ) || null;
    if (!caret) return null;

    const common = grok ? findCommonAncestor(grok, caret, article) : null;
    if (common) {
      const rect = common.getBoundingClientRect();
      // X 会分阶段渲染标题栏。操作组尚未收拢时，公共祖先可能是整条标题栏；
      // 此时先不插入，等下一次扫描取得右上角的小型操作组。
      if (rect.width > 220) return null;
      return {
        container: common,
        reference: directChildUnder(common, grok) || directChildUnder(common, caret)
      };
    }

    let current = caret.parentElement;
    while (current && current !== article) {
      if (current.children.length > 1) {
        return { container: current, reference: directChildUnder(current, caret) };
      }
      current = current.parentElement;
    }
    return null;
  }

  function getState(statusId) {
    return buttonStates.get(statusId) || { state: "idle", message: shared.saveActionLabel() };
  }

  function applyButtonState(button, statusId) {
    const { state, message } = getState(statusId);
    button.dataset.state = state;
    button.disabled = state === "busy";
    button.setAttribute("aria-busy", state === "busy" ? "true" : "false");
    button.setAttribute("title", message);
    button.setAttribute("aria-label", message);
    const label = button.querySelector(".tweet-eagle-label");
    if (label) label.textContent = state === "idle"
      ? button.dataset.idleLabel
      : STATUS_LABELS[state];
  }

  function applyStateToAllButtons(statusId) {
    document.querySelectorAll(`[data-tweet-eagle-status="${statusId}"]`)
      .forEach((button) => applyButtonState(button, statusId));
  }

  function scheduleStateReset(statusId, expectedState, delay) {
    setTimeout(() => {
      if (getState(statusId).state !== expectedState) return;
      buttonStates.delete(statusId);
      applyStateToAllButtons(statusId);
    }, delay);
  }

  function describeSaveResult(result, mode) {
    if (result.resultMessage) return result.resultMessage;
    const imageCount = result.imageCount || 0;
    const mediaCount = result.mediaCount || 0;
    const imageLabel = imageCount === 1 && !result.width
      ? "原图"
      : `图片长图（由 ${imageCount} 张拼接）`;
    if (imageCount && mediaCount) {
      return `已保存${imageLabel}和 ${mediaCount} 个视频/GIF 到${shared.saveTargetLabel()}`;
    }
    if (imageCount) return `已保存${imageLabel}到${shared.saveTargetLabel()}`;

    const kind = mode === "gifs" ? "GIF" : mode === "videos" ? "视频" : "视频/GIF";
    return `已保存 ${mediaCount || 1} 个${kind}到${shared.saveTargetLabel()}`;
  }

  async function handleInlineSave(statusId, mode, selectedImageUrls = null, selectedQuality = null) {
    if (getState(statusId).state === "busy") return;

    shared.prepareFeedbackAudio();
    buttonStates.set(statusId, { state: "busy", message: `正在处理媒体并${shared.saveActionLabel()}…` });
    applyStateToAllButtons(statusId);

    try {
      const result = await exportByMode(statusId, mode, true, selectedImageUrls, selectedQuality);
      const message = describeSaveResult(result, mode);
      buttonStates.set(statusId, {
        state: "success",
        message
      });
      applyStateToAllButtons(statusId);
      scheduleStateReset(statusId, "success", 3000);
    } catch (error) {
      const message = error.message || String(error);
      buttonStates.set(statusId, {
        state: "error",
        message
      });
      applyStateToAllButtons(statusId);
      if (!error.queueNotified) {
        queueUi().showFeedback(`保存失败：${message}`, "error", 6000);
        shared.playFeedbackSound("error");
      }
      scheduleStateReset(statusId, "error", 6000);
    }
  }

  async function handleShareCard(button, statusId) {
    if (button.disabled) return;
    shared.prepareFeedbackAudio();
    button.disabled = true;
    button.classList.add("is-busy");
    button.setAttribute("aria-busy", "true");
    button.setAttribute("title", "正在生成推文分享图");
    const label = button.querySelector(".tweet-share-card-label");
    if (label) label.textContent = "生成中";
    try {
      await exportTweetShareCard(statusId);
    } catch (error) {
      if (!error.shareNotified) {
        queueUi().showFeedback(error.message || String(error), "error", 6000);
        shared.playFeedbackSound("error");
      }
    } finally {
      button.disabled = false;
      button.classList.remove("is-busy");
      button.setAttribute("aria-busy", "false");
      button.setAttribute("title", "导出推文分享图");
      if (label) label.textContent = "分享图";
    }
  }

  // 图标搬到 shared.js，与微博共用同一个——同一个功能在两个站点长得不一样
  // 本来就是设计事故。
  const createShareCardIcon = () => shared.createShareCardIcon("tweet-share-card-icon");

  function toImagePreviewUrl(rawUrl) {
    const url = new URL(rawUrl, location.href);
    if (url.hostname === "pbs.twimg.com") url.searchParams.set("name", "small");
    return url.href;
  }

  function openImagePicker(statusId) {
    const imageUrls = extractTweet(statusId).imageUrls;
    if (imageUrls.length < 2) {
      handleInlineSave(statusId, "images");
      return;
    }
    shared.openImagePicker({
      imageUrls,
      previewUrl: toImagePreviewUrl,
      subtitle: "拼接顺序与原帖一致",
      onSave: (selected) => handleInlineSave(statusId, "images", selected)
    });
  }

  async function videoQualityMenuItems(statusId) {
    const variants = await getVideoQualityOptions(statusId).catch(() => []);
    if (!variants.length) {
      return [{ label: "保存视频 · 最高可用画质", description: "未读取到独立档位，将自动选择最高画质", icon: "video", featured: true, action: () => handleInlineSave(statusId, "videos") }];
    }
    return variants.map((variant, index) => ({
      label: `保存视频 · ${variant.label}`,
      description: `${variant.width} × ${variant.height}${variant.bandwidth ? ` · ${Math.round(variant.bandwidth / 1000)} kbps` : ""}`,
      icon: "video",
      featured: index === 0,
      action: () => handleInlineSave(statusId, "videos", null, variant)
    }));
  }

  async function openVideoQualityMenu(button, statusId) {
    if (button.disabled) return;
    button.disabled = true;
    button.dataset.loading = "true";
    try {
      const items = await videoQualityMenuItems(statusId);
      button.disabled = false;
      delete button.dataset.loading;
      shared.openMenu(button, items, {
        menuClass: "tweet-eagle-menu",
        title: "选择视频清晰度",
        subtitle: "只显示当前视频真实可用的画质"
      });
    } catch (error) {
      button.disabled = false;
      delete button.dataset.loading;
      throw error;
    }
  }

  async function openChoiceMenu(button, statusId, info) {
    const items = [];
    const hasVideo = info.videos.some((item) => item.kind === "video");
    const hasGif = info.videos.some((item) => item.kind === "gif");
    const kindCount = [info.photos.length > 0, hasVideo, hasGif].filter(Boolean).length;

    if (info.photos.length) {
      items.push({
        label: info.photos.length > 1 ? "拼接全部图片保存" : "保存图片",
        action: () => handleInlineSave(statusId, "images")
      });
    }
    if (info.photos.length > 1) {
      items.push({ label: "分别保存每张图片", action: () => handleInlineSave(statusId, "images-separate") });
      items.push({ label: "选择图片拼接…", action: () => openImagePicker(statusId) });
    }
    if (hasVideo) items.push(...await videoQualityMenuItems(statusId));
    if (hasGif) items.push({ label: "保存 GIF（MP4）", action: () => handleInlineSave(statusId, "gifs") });
    if (kindCount > 1) {
      items.push({ label: "全部媒体一起保存", action: () => handleInlineSave(statusId, "all") });
    }
    shared.openMenu(button, items, { menuClass: "tweet-eagle-menu" });
  }

  function needsChoiceMenu(info) {
    const mediaKinds = [
      info.photos.length > 0,
      info.videos.some((item) => item.kind === "video"),
      info.videos.some((item) => item.kind === "gif")
    ].filter(Boolean).length;
    return info.photos.length > 1 || mediaKinds > 1;
  }

  function createInlineButton(statusId, info) {
    const slot = document.createElement("div");
    slot.className = "tweet-eagle-slot";
    slot.dataset.tweetEagleSlot = statusId;

    if (info) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tweet-eagle-button";
      button.dataset.tweetEagleStatus = statusId;
      button.dataset.idleLabel = info.idleLabel;
      const opensVideoQualityMenu = info.mode === "videos" && settings.get().showVideoQualityMenu;
      if (needsChoiceMenu(info) || opensVideoQualityMenu) button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.append(shared.createSaveIcon("tweet-eagle-icon"));

      const label = document.createElement("span");
      label.className = "tweet-eagle-label";
      button.append(label);
      applyButtonState(button, statusId);
      queueUi().registerButton(button, `x:${statusId}`);

      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        // 点击时重新读取媒体信息：懒加载可能让创建按钮时的快照过期。
        const article = findTweetArticle(statusId);
        const current = (article && getArticleMediaInfo(article, statusId)) || info;
        if (needsChoiceMenu(current)) {
          openChoiceMenu(button, statusId, current).catch((error) => queueUi().showFeedback(error.message || String(error), "error", 6000));
        } else if (current.mode === "videos" && settings.get().showVideoQualityMenu) {
          openVideoQualityMenu(button, statusId).catch((error) => queueUi().showFeedback(error.message || String(error), "error", 6000));
        } else {
          handleInlineSave(statusId, current.mode);
        }
      });
      slot.append(button);
    }

    const shareButton = document.createElement("button");
    shareButton.type = "button";
    shareButton.className = "tweet-share-card-button";
    shareButton.dataset.tweetShareStatus = statusId;
    shareButton.setAttribute("title", "导出推文分享图");
    shareButton.setAttribute("aria-label", "导出推文分享图");
    shareButton.append(createShareCardIcon());
    const shareLabel = document.createElement("span");
    shareLabel.className = "tweet-share-card-label";
    shareLabel.textContent = "分享图";
    shareButton.append(shareLabel);
    shareButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      handleShareCard(shareButton, statusId);
    });
    slot.append(shareButton);
    return slot;
  }

  function ensureInlineButton(article) {
    const statusInfo = articleOwnStatusInfo(article);
    if (!statusInfo) return;
    const mediaInfo = getArticleMediaInfo(article, statusInfo.statusId);

    // X 虚拟列表会复用 article 节点：清掉属于其他推文的残留按钮。
    getOwnedElements(article, "[data-tweet-eagle-slot]").forEach((slot) => {
      if (slot.dataset.tweetEagleSlot !== statusInfo.statusId) slot.remove();
    });

    const target = findHeaderActionContainer(article);
    if (!target?.container || !target.reference) return;
    const existing = article.querySelector(`[data-tweet-eagle-slot="${statusInfo.statusId}"]`);
    if (existing) {
      const mainButton = existing.querySelector(".tweet-eagle-button");
      const shouldHaveSaveButton = Boolean(mediaInfo);
      const shouldOpenMenu = Boolean(mediaInfo && (needsChoiceMenu(mediaInfo)
        || (mediaInfo.mode === "videos" && settings.get().showVideoQualityMenu)));
      const hasMenuSemantics = mainButton?.getAttribute("aria-haspopup") === "menu";
      // 清理 1.11.2/1.11.3 的旧分离按钮，并在设置切换后同步菜单语义。
      if (existing.classList.contains("has-quality-menu")
        || Boolean(mainButton) !== shouldHaveSaveButton
        || !existing.querySelector(".tweet-share-card-button")
        || (mainButton && hasMenuSemantics !== shouldOpenMenu)) {
        existing.replaceWith(createInlineButton(statusInfo.statusId, mediaInfo));
        return;
      }
      if (existing.parentElement !== target.container
        || existing.nextElementSibling !== target.reference) {
        target.container.insertBefore(existing, target.reference);
      }
      if (mainButton) applyButtonState(mainButton, statusInfo.statusId);
      return;
    }
    target.container.insertBefore(createInlineButton(statusInfo.statusId, mediaInfo), target.reference);
  }

  let scanScheduled = false;
  function scanTimeline() {
    scanScheduled = false;
    document.querySelectorAll("article").forEach(ensureInlineButton);
  }

  globalThis.EaglePageCollector?.registerProvider({
    siteLabel: "X / Twitter",
    // 打开图片/视频灯箱只是给当前路径追加 /photo/1，不算离开这条时间线。
    routeKey() {
      return location.pathname.replace(/\/(?:photo|video)\/\d+\/?$/, "");
    },
    collect() {
      const output = [];
      const seen = new Set();
      for (const article of document.querySelectorAll("article")) {
        const status = articleOwnStatusInfo(article);
        if (!status || seen.has(status.statusId)) continue;
        const info = getArticleMediaInfo(article, status.statusId);
        if (!info) continue;
        seen.add(status.statusId);
        try {
          const tweet = extractTweet(status.statusId, null, article);
          const descriptors = info.videos.map(snapshotVideoDescriptor);
          const cachedTweet = cloneTweetPayload(tweet);
          if (!cachedTweet.thumbnail) cachedTweet.thumbnail = descriptors[0]?.poster || "";
          const firstLine = tweet.annotation.split("\n")[0] || tweet.name;
          output.push({
            id: status.statusId,
            snapshot: { tweet: cachedTweet, mode: info.mode, info: { videos: descriptors }, descriptors },
            title: firstLine.slice(0, 120),
            subtitle: tweet.name.split(" - ")[0] || "X",
            thumbnail: tweet.thumbnail || info.videos[0]?.poster || "",
            imageCount: info.photos.length,
            videoCount: info.videos.filter((item) => item.kind === "video").length,
            gifCount: info.videos.filter((item) => item.kind === "gif").length,
            website: tweet.website
          });
        } catch (_error) {
          // 虚拟列表切换节点时跳过已失效的 article。
        }
      }
      return output;
    },
    supportsImageMode: true,
    // X 不产出音频条目，声明后采集面板会隐藏"音频"筛选。
    mediaKinds: ["images", "videos"],
    // 只探测图片：X 视频要先解析清晰度变体，拿不到稳定的直链。
    probeUrls(statusId, snapshot) {
      return [...(snapshot?.tweet?.imageUrls || [])];
    },
    preview(statusId, snapshot) {
      if (!snapshot) return null;
      const tweet = snapshot.tweet || {};
      return {
        // imageUrls 已经是 name=orig 的原图地址，直接用于大图预览。
        images: [...(tweet.imageUrls || [])],
        videos: (snapshot.descriptors || [])
          .filter((descriptor) => descriptor?.poster)
          .map((descriptor) => ({ poster: descriptor.poster, kind: descriptor.kind || "video" })),
        title: String(tweet.annotation || "").split("\n")[0] || tweet.name || "",
        subtitle: String(tweet.name || "").split(" - ")[0] || "",
        website: tweet.website || ""
      };
    },
    save(statusId, options = {}) {
      const article = findTweetArticle(statusId);
      const info = article && getArticleMediaInfo(article, statusId);
      const snapshot = options.snapshot;
      if (!info && !snapshot) throw new Error("这条推文缺少可保存的采集快照。");
      const separate = options.imageMode === "separate";
      const sourceMode = info?.mode || snapshot.mode;
      const mode = sourceMode === "mixed" ? "all" : sourceMode;
      return exportByMode(statusId, mode, false, null, null, {
        skipConfirm: true,
        waitForCompletion: false
      }, info ? null : snapshot, separate ? "separate" : null);
    }
  });

  // 节流 250ms：X 的 DOM 变化非常频繁，逐帧全量扫描开销大。
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => requestAnimationFrame(scanTimeline), 250);
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  settings.subscribe(scheduleScan);
  scheduleScan();

  // 线程识别是纯 DOM 逻辑，错了会把长图串到别人的推文上，值得单独钉住。
  // 按 shared.js 的惯例挂全局，只暴露这两个纯函数；产品代码一律走闭包内的引用，
  // 不读这里。断言见 tests/thread-detect.html。
  globalThis.EagleXThread = { collectThreadStatusIds, articleOwnStatusInfo, openReplyPicker, closeReplyPicker };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_SAVE_OPTIONS") {
      Promise.resolve()
        .then(currentSaveOptions)
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (!["EXPORT_CURRENT_POST", "EXPORT_CURRENT_TWEET"].includes(message?.type)) return undefined;

    exportCurrentTweet(message)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
