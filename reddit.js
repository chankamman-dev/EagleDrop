// reddit.js — Reddit（新版 shreddit）分享图适配器。
//
// 只做分享图，不做媒体保存队列——那是另一件事，需要时再单独加。
//
// ⚠️ **只支持新版**（www.reddit.com / sh.reddit.com 的 shreddit 前端）。
// old.reddit.com 是完全不同的一套 DOM（.thing / .entry），不在支持范围内。
//
// 好消息是新版把数据放在自定义元素的**属性**上而不是 class 里：
// <shreddit-post author subreddit-prefixed-name score comment-count
//                post-title permalink created-timestamp>
// 这些属性是它自己水合时要读的，比 class 稳定得多。即便如此仍留了诊断入口，
// 见文件末尾的 EagleRedditDebug。
(() => {
  if (globalThis.__redditShareToEagleLoaded) return;
  globalThis.__redditShareToEagleLoaded = true;

  const shared = globalThis.EagleShared;
  const queueUi = () => globalThis.EagleMediaQueueUI;

  const POST_TAG = "shreddit-post";
  const COMMENT_TAG = "shreddit-comment";

  function attr(element, name) {
    return (element?.getAttribute(name) || "").trim();
  }

  // permalink 形如 /r/programming/comments/abc123/some_title_slug/
  // 用 split 取段，不写正则——这份文件里能不用正则就不用，
  // 省得以后有人用 heredoc 改它时被反斜杠转义坑到（tests/README.md 记过）。
  function postIdFromPermalink(permalink) {
    const parts = String(permalink || "").split("/").filter(Boolean);
    const index = parts.indexOf("comments");
    return index >= 0 && parts[index + 1] ? parts[index + 1] : "";
  }

  function absoluteUrl(path) {
    if (!path) return location.href.split("?")[0];
    try {
      return new URL(path, "https://www.reddit.com").href;
    } catch (_error) {
      return location.href.split("?")[0];
    }
  }

  function findPosts() {
    return Array.from(document.querySelectorAll(POST_TAG));
  }

  function findPost(postId) {
    return findPosts()
      .find((post) => postIdFromPermalink(attr(post, "permalink")) === postId) || null;
  }

  function isDetailPage() {
    return location.pathname.includes("/comments/");
  }

  // 正文在 [slot="text-body"] 里。链接帖 / 图片帖没有正文，返回空串，
  // 卡片就只显示标题——那本来也是这类帖子的全部内容。
  function getPostBody(post) {
    const body = post.querySelector('[slot="text-body"]');
    return (body?.innerText || "").trim();
  }

  function getPostImages(post) {
    const urls = [];
    const seen = new Set();
    for (const img of post.querySelectorAll("img")) {
      const url = img.currentSrc || img.src || "";
      if (!url || seen.has(url)) continue;
      // 只要 Reddit 自己的图床，滤掉头像、图标与表情。
      let host = "";
      try {
        host = new URL(url, location.href).hostname;
      } catch (_error) {
        continue;
      }
      if (!host.endsWith("redd.it") && !host.endsWith("redditmedia.com")) continue;
      if (url.includes("/award") || url.includes("/emote")) continue;
      seen.add(url);
      urls.push(url);
    }
    return urls.slice(0, 4);
  }

  function buildShareCard(postId) {
    const post = findPost(postId);
    if (!post) throw new Error("找不到这个帖子，请刷新页面后重试。");
    const title = attr(post, "post-title");
    const body = getPostBody(post);
    const author = attr(post, "author");
    return {
      site: "reddit",
      statusId: postId,
      // 主行放 r/subreddit：它比用户名更能说明这条内容出自哪里，
      // 也是 Reddit 用户认路的方式。作者退到次行。
      authorName: attr(post, "subreddit-prefixed-name") || "Reddit",
      handle: author ? `u/${author}` : "",
      datetime: attr(post, "created-timestamp"),
      // Reddit 帖子列表不显示作者头像，卡片走首字母渐变兜底即可。
      avatarUrl: "",
      verified: false,
      // 标题是 Reddit 帖子的主体，正文是补充。两者之间空一行，
      // 标题因此自然落在卡片正文的第一段。
      text: [title, body].filter(Boolean).join("\n\n") || "（无正文）",
      website: absoluteUrl(attr(post, "permalink")),
      mediaUrls: getPostImages(post),
      mediaKinds: [],
      quotedTweet: null,
      // Reddit 只有分数与评论数：分数映射到「赞」，评论数映射到「回复」。
      metrics: { likes: attr(post, "score"), replies: attr(post, "comment-count") }
    };
  }

  // ---- 评论 ----------------------------------------------------------------
  // <shreddit-comment> 同样把数据挂在属性上：author / score / thingid / depth。
  // 正文在 [slot="comment"] 里。**只取顶层评论**（depth="0"）——
  // 楼中楼嵌套进长图会丢掉缩进关系，读起来反而乱。
  function findCommentNodes() {
    return Array.from(document.querySelectorAll(COMMENT_TAG))
      .filter((node) => !node.hasAttribute("depth") || attr(node, "depth") === "0");
  }

  function commentCardFrom(node, index) {
    const author = attr(node, "author");
    const body = node.querySelector('[slot="comment"]');
    return {
      site: "reddit",
      statusId: attr(node, "thingid") || `c-${index}`,
      authorName: author ? `u/${author}` : `评论 ${index + 1}`,
      handle: "",
      datetime: "",
      avatarUrl: "",
      verified: false,
      text: (body?.innerText || "").trim() || "（无文字内容）",
      // 评论卡不带来源链接：每张卡都画一个指向同一主贴的二维码没有意义。
      website: "",
      mediaUrls: [],
      mediaKinds: [],
      quotedTweet: null,
      metrics: { likes: attr(node, "score") }
    };
  }

  // 勾选浮层的 key 必须稳定（见 shared.js createNodePicker 的说明）：
  // 以前用「本轮第几条」当 key，评论一加载、一回收，勾选就错位到别的评论上。
  function commentKey(node) {
    return attr(node, "thingid")
      || `fp-${shared.textFingerprint(`${attr(node, "author")}|${node.querySelector('[slot="comment"]')?.textContent || ""}`)}`;
  }

  // 兑现为卡片数组（页面顺序），取消为 []。mainCard 是分享弹窗已生成的那张。
  function openCommentPicker(postId, mainCard) {
    if (!isDetailPage()) throw new Error("请在帖子详情页使用「挑几条评论一起拼」。");
    let picked = 0;
    return shared.createNodePicker({
      collect: () => {
        const post = findPost(postId);
        const items = [];
        // 主贴恒选中且不可取消——没有它，评论就没了上下文。
        if (post) items.push({ key: "main", element: post, locked: true });
        findCommentNodes().forEach((node) => items.push({ key: commentKey(node), element: node }));
        return items;
      },
      // 勾选当下就把卡片拍下来：确认时这条可能已被移出 DOM。
      snapshot: (key, element) => (key === "main"
        ? mainCard || buildShareCard(postId)
        : commentCardFrom(element, picked++)),
      lockedTitle: "原帖，必选",
      itemTitle: "加入长图"
    });
  }

  async function exportShareCard(postId) {
    const card = buildShareCard(postId);
    if (!globalThis.EagleTweetShareUI?.open) {
      throw new Error("分享图组件尚未加载，请刷新页面后重试。");
    }
    await globalThis.EagleSettings?.ready;
    return globalThis.EagleTweetShareUI.open(card, {
      expandGroup: {
        // Reddit 没有「同作者连续帖子」这种线程结构，只给挑选评论。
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

  // ---- 页面按钮 ------------------------------------------------------------
  async function handleShareCard(button, postId) {
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const label = button.querySelector(".reddit-share-card-label");
    if (label) label.textContent = "生成中";
    try {
      await exportShareCard(postId);
    } catch (error) {
      queueUi()?.showFeedback?.(error.message || String(error), "error", 6000);
    } finally {
      button.disabled = false;
      button.setAttribute("aria-busy", "false");
      if (label) label.textContent = "分享图";
    }
  }

  function ensureButton(post) {
    const postId = postIdFromPermalink(attr(post, "permalink"));
    if (!postId) return;
    const existing = post.querySelector("[data-reddit-eagle-slot]");
    if (existing) {
      if (existing.dataset.redditEagleSlot === postId) return;
      existing.remove();
    }
    const slot = document.createElement("div");
    slot.className = "reddit-eagle-slot";
    slot.dataset.redditEagleSlot = postId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "reddit-share-card-button";
    button.setAttribute("title", "导出 Reddit 分享图");
    button.setAttribute("aria-label", "导出 Reddit 分享图");
    button.append(shared.createShareCardIcon("reddit-share-card-icon"));
    const label = document.createElement("span");
    label.className = "reddit-share-card-label";
    label.textContent = "分享图";
    button.append(label);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      shared.prepareFeedbackAudio();
      handleShareCard(button, postId);
    });
    slot.append(button);
    // 优先塞进帖子底部那条操作栏（点赞 / 评论 / 分享所在的行）。
    // 找不到就挂到 shreddit-post 末尾：位置未必完美，但**一定看得见**，
    // 比因为选择器没命中而整个按钮消失要好。
    const bar = post.querySelector('shreddit-post-overflow-menu')?.parentElement;
    (bar || post).append(slot);
  }

  let scanScheduled = false;
  function scanPosts() {
    scanScheduled = false;
    findPosts().forEach(ensureButton);
  }
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => requestAnimationFrame(scanPosts), 250);
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scheduleScan();

  function currentPostId() {
    const posts = findPosts();
    return posts[0] ? postIdFromPermalink(attr(posts[0], "permalink")) : "";
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_SAVE_OPTIONS") {
      const postId = currentPostId();
      sendResponse({
        ok: true,
        title: "选择 Reddit 处理方式",
        images: [],
        options: postId
          ? [{
            id: "share-card",
            mode: "share-card",
            label: "导出 Reddit 分享图",
            description: "生成 PNG，可复制、下载或调用系统分享",
            icon: "share",
            featured: true
          }]
          : []
      });
      return true;
    }
    if (!["EXPORT_CURRENT_POST", "EXPORT_CURRENT_TWEET"].includes(message?.type)) return undefined;
    const postId = currentPostId();
    if (!postId) {
      sendResponse({ ok: false, error: "这个页面上没有找到 Reddit 帖子。" });
      return true;
    }
    exportShareCard(postId)
      .then((result) => sendResponse(result || { ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  });

  // 诊断入口：属性名对不上时在控制台跑 EagleRedditDebug.dump()，
  // 把输出发回来照真实结构改。同时给 tests/reddit-share.html 当测试口子。
  globalThis.EagleRedditDebug = {
    buildShareCard,
    commentKey,
    commentCardFrom,
    findCommentNodes,
    findPosts,
    postIdFromPermalink,
    dump() {
      const posts = findPosts();
      const first = posts[0];
      return {
        postCount: posts.length,
        commentCount: findCommentNodes().length,
        firstPost: first ? {
          permalink: attr(first, "permalink"),
          author: attr(first, "author"),
          subreddit: attr(first, "subreddit-prefixed-name"),
          score: attr(first, "score"),
          comments: attr(first, "comment-count"),
          title: attr(first, "post-title").slice(0, 60),
          hasBody: Boolean(first.querySelector('[slot="text-body"]'))
        } : null
      };
    }
  };
})();
