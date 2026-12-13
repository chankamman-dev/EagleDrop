(() => {
  if (globalThis.__weiboMediaToEagleLoaded) return;
  globalThis.__weiboMediaToEagleLoaded = true;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function parseStatusHref(rawHref) {
    try {
      const url = new URL(rawHref, location.href);
      if (!/(^|\.)weibo\.com$/i.test(url.hostname)) return null;
      const match = url.pathname.match(/^\/(\d+)\/([A-Za-z0-9]+)\/?$/);
      if (!match) return null;
      return {
        uid: match[1],
        postId: match[2],
        url: `https://weibo.com/${match[1]}/${match[2]}`
      };
    } catch (_error) {
      return null;
    }
  }

  function getStatusInfo(article) {
    const links = Array.from(article.querySelectorAll("a[href]"));
    for (const link of links) {
      const status = parseStatusHref(link.href || link.getAttribute("href") || "");
      if (status) return { ...status, link };
    }
    return null;
  }

  function isContentImage(img) {
    if (img.closest("header")) return false;
    if (img.closest('a[href*="video.weibo.com/show"]')) return false;
    if (/avatar|icon|emoji/i.test(img.className || "")) return false;
    try {
      const url = new URL(img.currentSrc || img.src, location.href);
      return /(^|\.)sinaimg\.cn$/i.test(url.hostname)
        && /^\/(?:orj\d+|mw\d+|bmiddle|large|thumb\d+)\//i.test(url.pathname);
    } catch (_error) {
      return false;
    }
  }

  function toOriginalImageUrl(rawUrl) {
    const url = new URL(rawUrl, location.href);
    const parts = url.pathname.split("/");
    if (parts.length > 2) parts[1] = "large";
    url.pathname = parts.join("/");
    return url.href;
  }

  function getImageEntries(article) {
    const scope = article.querySelector(".wbpro-feed-content") || article;
    const seen = new Set();
    return Array.from(scope.querySelectorAll("img"))
      .filter(isContentImage)
      .map((img) => toOriginalImageUrl(img.currentSrc || img.src))
      .filter((url) => {
        if (seen.has(url)) return false;
        seen.add(url);
        return true;
      })
      .map((url) => ({ url, kind: /\.gif(?:\?|$)/i.test(url) ? "gif" : "image" }));
  }

  function getVideoDescriptors(article) {
    const descriptors = [];
    const seen = new Set();

    for (const video of article.querySelectorAll("video")) {
      const url = video.currentSrc || video.src;
      if (!/^https?:\/\//i.test(url || "")) continue;
      const mediaId = new URL(url).searchParams.get("media_id") || url;
      if (seen.has(mediaId)) continue;
      seen.add(mediaId);
      descriptors.push({
        kind: "video",
        sourceType: "mp4",
        url,
        poster: video.poster || "",
        referer: "https://weibo.com/"
      });
    }

    for (const link of article.querySelectorAll('a[href*="video.weibo.com/show"]')) {
      const url = new URL(link.href, location.href);
      const fid = url.searchParams.get("fid");
      if (!fid || seen.has(fid.replace(/^1034:/, ""))) continue;
      seen.add(fid.replace(/^1034:/, ""));
      const poster = Array.from(link.querySelectorAll("img"))
        .map((img) => img.currentSrc || img.src)
        .find((src) => /sinaimg\.cn/i.test(src || "")) || "";
      descriptors.push({
        kind: "video",
        sourceType: "weibo-page",
        url: url.href,
        fid,
        poster,
        referer: url.href
      });
    }
    return descriptors;
  }

  function getMediaInfo(article) {
    const imageEntries = getImageEntries(article);
    const photos = imageEntries.filter((item) => item.kind === "image");
    const gifs = imageEntries
      .filter((item) => item.kind === "gif")
      .map((item) => ({
        kind: "gif",
        sourceType: "direct",
        url: item.url,
        referer: "https://weibo.com/"
      }));
    const videos = getVideoDescriptors(article);
    if (photos.length === 0 && gifs.length === 0 && videos.length === 0) return null;

    const kinds = [photos.length > 0, videos.length > 0, gifs.length > 0].filter(Boolean).length;
    const base = { photos, videos, gifs, hasMedia: true };
    if (kinds > 1) return { ...base, mode: "mixed", idleLabel: "存媒体" };
    if (photos.length) return { ...base, mode: "images", idleLabel: "存图片" };
    if (gifs.length) return { ...base, mode: "gifs", idleLabel: "存 GIF" };
    return { ...base, mode: "videos", idleLabel: "存视频" };
  }

  function findArticle(postId) {
    return Array.from(document.querySelectorAll("article"))
      .find((article) => getStatusInfo(article)?.postId === postId) || null;
  }

  async function expandFullText(postId) {
    let article = findArticle(postId);
    if (!article) return;
    const scope = article.querySelector(".wbpro-feed-ogText") || article;
    const expand = Array.from(scope.querySelectorAll("button, a, span, div"))
      .find((element) => /^(?:\.\.\.)?展开$/.test(element.textContent?.trim() || ""));
    if (!expand) return;
    const before = scope.innerText;
    expand.click();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleep(100);
      article = findArticle(postId);
      const after = article?.querySelector(".wbpro-feed-ogText")?.innerText || "";
      if (after && after !== before) return;
    }
  }

  // ==== 分享图（微博）====================================================
  // ⚠️ 下面这几个选择器是**按微博现行 DOM 推测**的，`wbpro-*` 是构建产物、会随
  // 前端发版变化。已有的媒体提取本来就依赖同一套，这里沿用并各留一层回退；
  // 取不到就让对应字段留空，卡片会自然少画一块，**不要抛错**——
  // 一个少了互动数据的分享图仍然可用，报错则整条路走不通。
  const WEIBO_SHARE_SELECTORS = Object.freeze({
    // 头像：在 header 里，且是 sinaimg 的图。isContentImage 明确排除了 header，
    // 所以这里不会和正文配图抢。
    avatar: 'header img',
    // 正文：与 extractPost 用的是同一组，保持"图上的字"和"注释里的字"一致。
    text: ['.wbpro-feed-ogText', '.wbpro-feed-content']
  });

  function getPostText(article) {
    const element = WEIBO_SHARE_SELECTORS.text
      .map((selector) => article.querySelector(selector))
      .find(Boolean);
    return (element?.innerText || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s*(?:\.\.\.)?展开\s*$/, "")
      .replace(/\s*收起\s*$/, "")
      .trim();
  }

  function getAvatarUrl(article) {
    const img = Array.from(article.querySelectorAll(WEIBO_SHARE_SELECTORS.avatar))
      .map((element) => element.currentSrc || element.src || "")
      .find((url) => /(^|\.)sinaimg\.cn$/i.test((() => {
        try { return new URL(url, location.href).hostname; } catch (_e) { return ""; }
      })()));
    return img || "";
  }

  // 互动数据按**中文标签文本**解析，不认 class——标签比 class 稳定得多。
  // 微博底部那一行通常是「转发 123 评论 45 赞 678」，没数据时只有标签没数字，
  // 正则匹配不到就留空，统计栏自然不画。
  function getPostMetrics(article) {
    const scope = article.querySelector("footer") || article;
    const text = (scope.innerText || "").replace(/\s+/g, " ");
    const pick = (label) => {
      const match = text.match(new RegExp(`${label}\\s*([\\d.,]+\\s*[万亿]?)`));
      const value = match?.[1]?.trim() || "";
      // "转发" 后面跟的可能是下一段无关数字，做个长度兜底。
      return value.length <= 10 ? value : "";
    };
    return { reposts: pick("转发"), replies: pick("评论"), likes: pick("赞") };
  }

  async function buildShareCard(postId) {
    // 折叠的长微博先展开，否则卡片上是半截话。
    await expandFullText(postId).catch(() => {});
    const article = findArticle(postId);
    if (!article) throw new Error("找不到这条微博，请刷新后重试。");
    const status = getStatusInfo(article);
    if (!status) throw new Error("无法读取微博链接。");
    const authorLink = Array.from(article.querySelectorAll('header a[href*="/u/"]'))
      .find((link) => link.textContent?.trim())
      || article.querySelector('header a[href*="/u/"]');
    const mediaInfo = getMediaInfo(article);
    // 分享图**不要求有媒体**：纯文字微博正是最该做成图分享的那一类。
    // （extractPost 那条路是为"保存媒体"服务的，没媒体就该报错，两者目的不同。）
    const photos = (mediaInfo?.photos || []).map((item) => item.url);
    const gifPosters = (mediaInfo?.gifs || []).map((item) => item.url);
    const videoPosters = (mediaInfo?.videos || []).map((item) => item.poster).filter(Boolean);
    return {
      site: "weibo",
      statusId: postId,
      authorName: authorLink?.textContent?.trim() || `微博用户 ${status.uid}`,
      // 微博没有 @handle 这个概念，用主页地址的 uid 顶上，卡片次行才不会空着。
      handle: `weibo.com/u/${status.uid}`,
      datetime: status.link?.getAttribute("title")?.trim()
        || status.link?.textContent?.trim() || "",
      avatarUrl: getAvatarUrl(article),
      verified: false,
      text: getPostText(article) || "（微博无文字内容）",
      website: status.url,
      mediaUrls: [...photos, ...gifPosters, ...videoPosters],
      mediaKinds: [
        ...photos.map(() => "image"),
        ...gifPosters.map(() => "gif"),
        ...videoPosters.map(() => "video")
      ],
      quotedTweet: null,
      metrics: getPostMetrics(article)
    };
  }

  async function exportShareCard(postId) {
    const card = await buildShareCard(postId);
    if (!globalThis.EagleTweetShareUI?.open) {
      throw new Error("分享图组件尚未加载，请刷新页面后重试。");
    }
    return globalThis.EagleTweetShareUI.open(card, {
      expandGroup: {
        // 微博没有"同作者连续推文"这种线程结构，只给挑选评论。
        threadCount: 1,
        pickReplies: isDetailPage()
          ? async () => {
            const cards = await openCommentPicker(postId, card);
            return cards.length >= 2 ? cards : [];
          }
          : undefined
      }
    });
  }

  // ==== 评论识别（挑选评论长图）==========================================
  // ⚠️ **这一段是全项目最不确定的地方。** 微博详情页的评论区结构我没有可靠依据，
  // 所以不去猜某个 class，而是按几条**结构特征**找：一条评论必然
  //   ① 有一个指向用户主页的链接 a[href*="/u/"]
  //   ② 不在主微博的 article 里
  //   ③ 除了作者名之外还有正文文字
  // 三条都靠语义而不是 class，前端改版时活下来的概率高一些。
  //
  // 校正办法：在微博详情页的控制台执行 `EagleWeiboDebug.dumpComments()`，
  // 它会把识别到的条数、每条的标签名/class/文本前 40 字打出来。
  // 识别不对就把输出发回来，按真实结构改这里——**不要靠猜反复试**。
  function isDetailPage() {
    return /^\/(\d+)\/([A-Za-z0-9]+)\/?$/.test(location.pathname);
  }

  function findCommentNodes(postId) {
    const main = findArticle(postId);
    const nodes = [];
    const seen = new Set();
    for (const link of document.querySelectorAll('a[href*="/u/"]')) {
      if (main && main.contains(link)) continue;
      const author = link.textContent?.trim() || "";
      if (!author || author.length > 30) continue;
      // 从作者链接往上找"一条评论"的边界：第一个文字明显多于作者名本身的祖先。
      // 爬 6 层封顶——再往上就会撞到整个评论列表，把所有评论并成一条。
      let node = link.parentElement;
      let found = null;
      for (let hop = 0; hop < 6 && node && node !== document.body; hop += 1) {
        const text = (node.innerText || "").trim();
        if (text.length > author.length + 4) { found = node; break; }
        node = node.parentElement;
      }
      if (!found || seen.has(found)) continue;
      // 已经收过的某条的祖先/后代都跳过，避免同一条评论被算两次。
      if (nodes.some((item) => item.contains(found) || found.contains(item))) continue;
      seen.add(found);
      nodes.push(found);
    }
    return nodes;
  }

  function commentCardFrom(node, index) {
    const link = node.querySelector('a[href*="/u/"]');
    const authorName = link?.textContent?.trim() || `评论 ${index + 1}`;
    const uid = (link?.getAttribute("href") || "").match(/\/u\/(\d+)/)?.[1] || "";
    const avatar = Array.from(node.querySelectorAll("img"))
      .map((img) => img.currentSrc || img.src || "")
      .find((url) => /sinaimg\.cn/i.test(url)) || "";
    // 正文 = 整块文字去掉开头的作者名，再去掉尾部的"回复/赞/时间"一类操作文案。
    let text = (node.innerText || "").trim();
    if (text.startsWith(authorName)) text = text.slice(authorName.length).replace(/^[:：\s]+/, "");
    text = text.replace(/\s*(?:回复|赞|举报|查看更多)\s*$/g, "").trim();
    return {
      site: "weibo",
      statusId: `${uid || "c"}-${index}`,
      authorName,
      handle: uid ? `weibo.com/u/${uid}` : "",
      datetime: "",
      avatarUrl: avatar,
      verified: false,
      text: text || "（无文字内容）",
      // 评论卡不带来源链接：微博评论没有独立的可访问地址，
      // 硬塞一个指向主贴的链接会让每张卡都画出同一个二维码。
      website: "",
      mediaUrls: [],
      mediaKinds: [],
      quotedTweet: null,
      metrics: {}
    };
  }

  // 兑现为卡片数组（页面顺序），取消为 []。mainCard 是分享弹窗已生成的那张。
  function openCommentPicker(postId, mainCard) {
    if (!isDetailPage()) throw new Error("请在单条微博详情页使用「加入评论」。");
    let picked = 0;
    return globalThis.EagleShared.createNodePicker({
      collect: () => {
        const main = findArticle(postId);
        const items = [];
        // 主微博恒选中且不可取消——它是长图的第一条，没有它评论就没了上下文。
        if (main) items.push({ key: "main", element: main, locked: true });
        // 同一人发了两条一模一样的评论时，靠出现次序区分。
        const repeats = new Map();
        findCommentNodes(postId).forEach((node) => {
          const base = commentKey(node);
          const nth = (repeats.get(base) || 0) + 1;
          repeats.set(base, nth);
          items.push({ key: nth > 1 ? `${base}#${nth}` : base, element: node });
        });
        return items;
      },
      // 勾选当下就把卡片拍下来：微博评论区是虚拟列表，确认时这条可能已被移出 DOM。
      snapshot: (key, element) => (key === "main"
        ? mainCard || buildShareCard(postId)
        : commentCardFrom(element, picked++)),
      lockedTitle: "原微博，必选",
      itemTitle: "加入长图"
    });
  }

  // 勾选浮层的 key 必须稳定（见 shared.js createNodePicker 的说明）：
  // 以前用「本轮第几条」当 key，评论一加载、一回收，勾选就错位到别的评论上。
  // 微博评论没有可用的 id，拿作者 uid + 正文算指纹。数字一律剔掉：
  // 整块文字里带着「3分钟前」和点赞数，重建时变了，同一条评论就会变成另一个 key。
  function commentKey(node) {
    const uid = (node.querySelector('a[href*="/u/"]')?.getAttribute("href") || "").match(/\/u\/(\d+)/)?.[1] || "";
    const text = String(node.textContent || "").replace(/\d+|刚刚/g, "").replace(/\s+/g, " ").trim();
    return `fp-${globalThis.EagleShared.textFingerprint(`${uid}|${text}`)}`;
  }

  // 诊断入口：识别不准时在控制台跑它，把输出发回来按真实结构校正。
  // 同时给 tests/weibo-share.html 当测试口子（按 content.js 的 EagleXThread 先例）。
  globalThis.EagleWeiboDebug = {
    buildShareCard,
    findCommentNodes,
    commentCardFrom,
    commentKey,
    getPostMetrics,
    getPostText,
    getAvatarUrl,
    dumpComments() {
      const pathMatch = location.pathname.match(/^\/(\d+)\/([A-Za-z0-9]+)\/?$/);
      if (!pathMatch) return "不是微博详情页";
      const nodes = findCommentNodes(pathMatch[2]);
      return {
        count: nodes.length,
        items: nodes.slice(0, 12).map((node) => ({
          tag: node.tagName,
          className: String(node.className || "").slice(0, 80),
          text: (node.innerText || "").replace(/\s+/g, " ").slice(0, 40)
        }))
      };
    }
  };

  function extractPost(postId, article = findArticle(postId)) {
    if (!article) throw new Error("找不到这条微博，请刷新信息流后重试。");
    const status = getStatusInfo(article);
    if (!status) throw new Error("无法读取微博链接。");
    const mediaInfo = getMediaInfo(article);
    if (!mediaInfo) throw new Error("这条微博中没有可保存的图片或视频。");

    const textElement = article.querySelector(".wbpro-feed-ogText")
      || article.querySelector(".wbpro-feed-content");
    const postText = (textElement?.innerText || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s*(?:\.\.\.)?展开\s*$/, "")
      .replace(/\s*收起\s*$/, "")
      .trim();
    const authorLink = Array.from(article.querySelectorAll('header a[href*="/u/"]'))
      .find((link) => link.textContent?.trim())
      || article.querySelector('header a[href*="/u/"]');
    const authorName = authorLink?.textContent?.trim() || `微博用户 ${status.uid}`;
    const published = status.link.textContent?.trim() || "";
    const hashtags = Array.from(article.querySelectorAll('a[href*="s.weibo.com/weibo?q="]'))
      .map((link) => link.textContent?.trim())
      .filter((tag) => tag?.startsWith("#"));
    const annotation = [postText || "（微博无文字内容）", `作者：${authorName}`];
    if (published) annotation.push(`发布时间：${published}`);
    annotation.push(`来源：${status.url}`);
    const snippet = (postText || "媒体微博").replace(/\s+/g, " ").slice(0, 50);

    return {
      sourceKey: `weibo:${postId}`,
      site: "weibo",
      statusId: postId,
      name: shared.cleanFileName(`${authorName} - ${snippet} - ${postId}`),
      website: status.url,
      annotation: annotation.join("\n\n"),
      tags: Array.from(new Set(["微博", "Weibo", ...hashtags])),
      imageUrls: mediaInfo.photos.map((item) => item.url),
      thumbnail: mediaInfo.photos[0]
        ? toImagePreviewUrl(mediaInfo.photos[0].url)
        : (mediaInfo.videos[0]?.poster || mediaInfo.gifs[0]?.url || ""),
      media: [...mediaInfo.videos, ...mediaInfo.gifs],
      mediaInfo
    };
  }

  function clonePostPayload(post) {
    return {
      ...post,
      imageUrls: [...(post.imageUrls || [])],
      tags: [...(post.tags || [])],
      media: (post.media || []).map((item) => ({ ...item })),
      mediaInfo: post.mediaInfo ? { ...post.mediaInfo } : null
    };
  }

  async function exportByMode(postId, mode, notify = true, selectedImageUrls = null, enqueueOptions = {}, snapshot = null, imageModeOverride = null) {
    if (!snapshot) await expandFullText(postId);
    const post = snapshot ? clonePostPayload(snapshot.post) : extractPost(postId);
    if (mode === "images" && Array.isArray(selectedImageUrls)) {
      const selected = new Set(selectedImageUrls);
      post.imageUrls = post.imageUrls.filter((url) => selected.has(url));
    }
    if (["images", "images-separate"].includes(mode)) post.media = [];
    if (mode === "images-separate") post.imageMode = "separate";
    // 采集面板的“多图保存”开关：对图片和混合媒体都生效。
    if (imageModeOverride) post.imageMode = imageModeOverride;
    if (mode === "videos") {
      post.imageUrls = [];
      post.media = post.media.filter((item) => item.kind === "video");
    }
    if (mode === "gifs") {
      post.imageUrls = [];
      post.media = post.media.filter((item) => item.kind === "gif");
    }
    delete post.mediaInfo;
    if (!post.imageUrls.length && !post.media.length) {
      throw new Error("当前选择没有可保存的媒体。");
    }
    return queueUi().enqueue(post, { notify, ...enqueueOptions });
  }

  function reportError(error) {
    queueUi().showFeedback(error.message || String(error), "error", 6000);
  }

  function toImagePreviewUrl(rawUrl) {
    const url = new URL(rawUrl, location.href);
    const parts = url.pathname.split("/");
    if (parts.length > 2) parts[1] = "orj360";
    url.pathname = parts.join("/");
    return url.href;
  }

  function openImagePicker(postId) {
    const imageUrls = extractPost(postId).imageUrls;
    if (imageUrls.length < 2) return exportByMode(postId, "images");
    shared.openImagePicker({
      imageUrls,
      previewUrl: toImagePreviewUrl,
      subtitle: "拼接顺序与原帖一致",
      onSave: (selected) => exportByMode(postId, "images", true, selected)
    });
    return undefined;
  }

  function openMenu(button, postId, info) {
    const items = [];
    const kindCount = [info.photos.length > 0, info.videos.length > 0, info.gifs.length > 0]
      .filter(Boolean).length;
    if (info.photos.length) {
      items.push({
        label: info.photos.length > 1 ? "拼接全部图片保存" : "保存图片",
        action: () => exportByMode(postId, "images")
      });
    }
    if (info.photos.length > 1) {
      items.push({ label: "分别保存每张图片", action: () => exportByMode(postId, "images-separate") });
      items.push({ label: "选择图片拼接…", action: () => openImagePicker(postId) });
    }
    if (info.videos.length) items.push({ label: "保存视频", action: () => exportByMode(postId, "videos") });
    if (info.gifs.length) items.push({ label: "保存 GIF", action: () => exportByMode(postId, "gifs") });
    if (kindCount > 1) items.push({ label: "全部媒体一起保存", action: () => exportByMode(postId, "all") });
    shared.openMenu(button, items, { menuClass: "weibo-eagle-menu" });
  }

  function needsChoiceMenu(info) {
    // 没有任何媒体时按钮只有"分享图"一条路，直接走，不必弹菜单。
    if (!info.hasMedia) return false;
    const mediaKinds = [info.photos.length > 0, info.videos.length > 0, info.gifs.length > 0]
      .filter(Boolean).length;
    return info.photos.length > 1 || mediaKinds > 1;
  }

  // 纯文字微博的占位信息：getMediaInfo 对它返回 null，但分享图不需要媒体。
  const TEXT_ONLY_INFO = Object.freeze({
    photos: [], videos: [], gifs: [], hasMedia: false,
    mode: "share-card", idleLabel: "分享图"
  });

  function createInlineButton(postId, info) {
    const slot = document.createElement("div");
    slot.className = "weibo-eagle-slot";
    slot.dataset.weiboEagleSlot = postId;

    // 有媒体才建保存按钮——与 X 那边同一个规则。
    if (info.hasMedia) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "weibo-eagle-button";
      button.dataset.idleLabel = info.idleLabel;
      if (needsChoiceMenu(info)) button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-label", `${shared.saveActionLabel()}：${info.idleLabel}`);
      button.setAttribute("title", `${shared.saveActionLabel()}：${info.idleLabel}`);
      button.append(shared.createSaveIcon("weibo-eagle-icon"));
      const label = document.createElement("span");
      label.className = "weibo-eagle-label";
      label.textContent = info.idleLabel;
      button.append(label);
      queueUi().registerButton(button, `weibo:${postId}`);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        shared.prepareFeedbackAudio();
        // 点击时重新读取媒体信息，避免懒加载让创建时的快照过期。
        const article = findArticle(postId);
        const current = (article && getMediaInfo(article)) || TEXT_ONLY_INFO;
        if (!current.hasMedia) return;
        if (needsChoiceMenu(current)) openMenu(button, postId, current);
        else exportByMode(postId, current.mode).catch(reportError);
      });
      slot.append(button);
    }

    // 分享图是**独立按钮**，不藏进保存菜单里——X 那边就是这么做的，
    // 同一个功能在两个站点长得不一样是设计事故。纯文字微博只有这一个按钮。
    const shareButton = document.createElement("button");
    shareButton.type = "button";
    shareButton.className = "weibo-share-card-button";
    shareButton.dataset.weiboShareStatus = postId;
    shareButton.setAttribute("title", "导出微博分享图");
    shareButton.setAttribute("aria-label", "导出微博分享图");
    shareButton.append(shared.createShareCardIcon("weibo-share-card-icon"));
    const shareLabel = document.createElement("span");
    shareLabel.className = "weibo-share-card-label";
    shareLabel.textContent = "分享图";
    shareButton.append(shareLabel);
    shareButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      shared.prepareFeedbackAudio();
      handleShareCard(shareButton, postId);
    });
    slot.append(shareButton);
    return slot;
  }

  // 与 X 的 handleShareCard 对齐：按钮进忙碌态，出错时把原因说出来。
  async function handleShareCard(button, postId) {
    if (button.disabled) return;
    button.disabled = true;
    button.classList.add("is-busy");
    button.setAttribute("aria-busy", "true");
    const label = button.querySelector(".weibo-share-card-label");
    if (label) label.textContent = "生成中";
    try {
      await exportShareCard(postId);
    } catch (error) {
      reportError(error);
    } finally {
      button.disabled = false;
      button.classList.remove("is-busy");
      button.setAttribute("aria-busy", "false");
      if (label) label.textContent = "分享图";
    }
  }

  function ensureInlineButton(article) {
    const status = getStatusInfo(article);
    // 没有媒体也要挂按钮：分享图对纯文字微博同样成立，而那恰恰是最需要
    // 做成图来分享的一类。此前这里直接 return，纯文字微博连按钮都没有。
    const info = getMediaInfo(article) || TEXT_ONLY_INFO;
    if (!status) return;
    // 信息流复用 article 节点时清掉属于其他微博的残留按钮。
    article.querySelectorAll("[data-weibo-eagle-slot]").forEach((slot) => {
      if (slot.dataset.weiboEagleSlot !== status.postId) slot.remove();
    });
    const existing = article.querySelector(`[data-weibo-eagle-slot="${status.postId}"]`);
    if (existing) {
      // 1.44.2 之前没有独立的分享图按钮，信息流里复用的旧 slot 要整个换掉，
      // 否则老节点会一直停在"只有保存按钮"的状态。
      const hasShare = existing.querySelector(".weibo-share-card-button");
      const hasSave = Boolean(existing.querySelector(".weibo-eagle-button"));
      if (!hasShare || hasSave !== info.hasMedia) {
        existing.replaceWith(createInlineButton(status.postId, info));
        return;
      }
      const button = existing.querySelector(".weibo-eagle-button");
      button?.setAttribute("aria-label", `${shared.saveActionLabel()}：${info.idleLabel}`);
      button?.setAttribute("title", `${shared.saveActionLabel()}：${info.idleLabel}`);
      return;
    }
    const header = article.querySelector("header");
    if (!header) return;
    const more = header.querySelector('[title="更多"]');
    let reference = more;
    while (reference?.parentElement && reference.parentElement !== header) {
      reference = reference.parentElement;
    }
    const slot = createInlineButton(status.postId, info);
    if (reference?.parentElement === header) header.insertBefore(slot, reference);
    else header.append(slot);
  }

  function currentPostContext() {
    const pathMatch = location.pathname.match(/^\/(\d+)\/([A-Za-z0-9]+)\/?$/);
    if (!pathMatch) {
      throw new Error("请打开单条微博详情页，或直接点击信息流微博上的保存按钮。");
    }
    const postId = pathMatch[2];
    const article = findArticle(postId);
    const info = article ? getMediaInfo(article) : null;
    if (!info) throw new Error("这条微博中没有找到图片、视频或 GIF。");
    return { postId, info };
  }

  function currentSaveOptions() {
    // 分享图**不要求有媒体**，所以这里不能再走 currentPostContext 的"没媒体就抛错"。
    const pathMatch = location.pathname.match(/^\/(\d+)\/([A-Za-z0-9]+)\/?$/);
    if (!pathMatch) {
      throw new Error("请打开单条微博详情页，或直接点击信息流微博上的保存按钮。");
    }
    const postId = pathMatch[2];
    const article = findArticle(postId);
    const info = article ? getMediaInfo(article) : null;
    const standard = info
      ? shared.buildStandardSaveOptions({
        imageUrls: extractPost(postId).imageUrls,
        previewUrl: toImagePreviewUrl,
        hasVideo: info.videos.length > 0,
        hasGif: info.gifs.length > 0
      })
      : { options: [], images: [] };
    standard.options.push({
      id: "share-card",
      mode: "share-card",
      label: "导出微博分享图",
      description: "生成 PNG，可复制、下载或调用系统分享",
      icon: "share",
      featured: standard.options.length === 0
    });
    return { ok: true, title: "选择微博处理方式", ...standard };
  }

  async function exportCurrentPost(message = {}) {
    const pathMatch = location.pathname.match(/^\/(\d+)\/([A-Za-z0-9]+)\/?$/);
    if (message.mode === "share-card" && pathMatch) return exportShareCard(pathMatch[2]);
    const { postId, info } = currentPostContext();
    const mode = message.mode || (info.mode === "mixed" ? "all" : info.mode);
    return exportByMode(postId, mode, false, message.selectedImageUrls || null);
  }

  let scanScheduled = false;
  function scanTimeline() {
    scanScheduled = false;
    document.querySelectorAll("article").forEach(ensureInlineButton);
  }

  globalThis.EaglePageCollector?.registerProvider({
    siteLabel: "微博",
    collect() {
      const output = [];
      const seen = new Set();
      for (const article of document.querySelectorAll("article")) {
        const status = getStatusInfo(article);
        const info = getMediaInfo(article);
        if (!status || !info || seen.has(status.postId)) continue;
        seen.add(status.postId);
        try {
          const post = extractPost(status.postId, article);
          const firstLine = post.annotation.split("\n")[0] || post.name;
          output.push({
            id: status.postId,
            snapshot: { post: clonePostPayload(post), mode: info.mode },
            title: firstLine.slice(0, 120),
            subtitle: post.name.split(" - ")[0] || "微博",
            thumbnail: post.thumbnail,
            imageCount: info.photos.length,
            videoCount: info.videos.length,
            gifCount: info.gifs.length,
            website: post.website
          });
        } catch (_error) {
          // 信息流虚拟节点切换期间跳过失效项。
        }
      }
      return output;
    },
    supportsImageMode: true,
    // 微博不产出音频条目，声明后采集面板会隐藏"音频"筛选。
    mediaKinds: ["images", "videos"],
    probeUrls(postId, snapshot) {
      const post = snapshot?.post;
      if (!post) return [];
      return [
        ...(post.imageUrls || []),
        ...(post.media || []).map((item) => item.url).filter((url) => /^https?:/i.test(url || ""))
      ].filter(Boolean);
    },
    preview(postId, snapshot) {
      if (!snapshot) return null;
      const post = snapshot.post || {};
      return {
        images: [...(post.imageUrls || [])],
        videos: (post.media || [])
          .filter((item) => item?.poster)
          .map((item) => ({ poster: item.poster, kind: item.kind || "video" })),
        title: String(post.annotation || "").split("\n")[0] || post.name || "",
        subtitle: String(post.name || "").split(" - ")[0] || "",
        website: post.website || ""
      };
    },
    save(postId, options = {}) {
      const article = findArticle(postId);
      const info = article && getMediaInfo(article);
      const snapshot = options.snapshot;
      if (!info && !snapshot) throw new Error("这条微博缺少可保存的采集快照。");
      const sourceMode = info?.mode || snapshot.mode;
      const mode = sourceMode === "mixed" ? "all" : sourceMode;
      return exportByMode(postId, mode, false, null, {
        skipConfirm: true,
        waitForCompletion: false
      }, info ? null : snapshot, options.imageMode === "separate" ? "separate" : null);
    }
  });

  // 节流 250ms，避免信息流频繁 DOM 变化触发逐帧全量扫描。
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => requestAnimationFrame(scanTimeline), 250);
  }

  new MutationObserver(scheduleScan)
    .observe(document.documentElement, { childList: true, subtree: true });
  scheduleScan();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_SAVE_OPTIONS") {
      try {
        sendResponse(currentSaveOptions());
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
      return undefined;
    }
    if (!["EXPORT_CURRENT_POST", "EXPORT_CURRENT_TWEET"].includes(message?.type)) return undefined;
    exportCurrentPost(message)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
