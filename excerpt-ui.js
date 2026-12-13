// excerpt-ui.js — 网页划词引用卡片（plan 019）。
//
// 职责只有一件：把选区文本 + 页面元数据组装成卡片 payload，交给已有的
// EagleTweetShareUI.open()。**渲染、编辑外观、保存、复制、下载全部复用分享图那一套**，
// 这里不重新实现任何一样。
//
// 由 background.js 的右键菜单按需注入，不常驻——普通网页没有常驻内容脚本，
// 为划词功能给全网加一个会推翻那个设计决策。
(() => {
  if (globalThis.__eagleExcerptLoaded) return;
  globalThis.__eagleExcerptLoaded = true;

  function meta(...names) {
    for (const name of names) {
      const node = document.querySelector(
        `meta[property="og:${name}"], meta[name="og:${name}"], meta[name="${name}"]`
      );
      const value = node?.getAttribute("content");
      if (value && value.trim()) return value.trim();
    }
    return "";
  }

  function siteName() {
    return meta("site_name", "application-name")
      || location.hostname.replace(/^www\./, "");
  }

  function buildExcerptCard(text) {
    return {
      // 渲染侧靠这个字段切到"无头像 + 标题/站点两行"的头部。
      // 推文路径不带 kind，缺省即推文——不要让缺省落到 excerpt 分支。
      kind: "excerpt",
      text,
      // authorName / handle 复用推文卡的两行头部位置：主行放页面标题，
      // 次行放站点名。渲染侧不需要为 excerpt 另造一套字段。
      authorName: String(document.title || siteName()).slice(0, 120),
      handle: siteName().slice(0, 60),
      datetime: new Date().toISOString(),
      avatarUrl: "",
      verified: false,
      // 去掉 query 与 hash：跟踪参数没必要印在卡片上，也会把二维码撑到更高的版本。
      website: location.href.replace(/[?#].*$/, ""),
      mediaUrls: [],
      mediaKinds: [],
      quotedTweet: null,
      // 网页没有互动数据，给空对象让统计栏自然消失。
      metrics: {}
    };
  }

  async function exportExcerptCard(text) {
    const clean = String(text || "").replace(/\r\n?/g, "\n").trim();
    if (!clean) throw new Error("没有选中任何文字。");
    if (!globalThis.EagleTweetShareUI?.open) {
      throw new Error("分享图组件尚未加载，请重试一次。");
    }
    await globalThis.EagleSettings?.ready;
    // 不传 resolveText / hasTranslation：网页没有"原文 / 译文"这层切换，
    // 正文语言控件因此整块不出现。
    return globalThis.EagleTweetShareUI.open(buildExcerptCard(clean.slice(0, 4000)));
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "EXPORT_EXCERPT_CARD") return undefined;
    exportExcerptCard(message.text)
      .then((result) => sendResponse(result || { ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  });

  // 供 tests/excerpt-card.html 断言 payload 组装；产品路径走上面的消息。
  globalThis.EagleExcerpt = { buildExcerptCard };
})();
