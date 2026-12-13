# tests/ — 测试页契约与分类

项目无构建步骤、无包管理，测试页一律是**纯静态 HTML**，
靠 `python -m http.server` + `tests/run-headless.js`（Edge headless + CDP）跑。

```bash
# 在仓库根目录起服务
python -m http.server 8899

# 跑单个页面
node tests/run-headless.js 8899 tests/share-card-body.html
```

## 自动化页的契约

驱动只认这四条（见 `run-headless.js` 的轮询逻辑）：

1. **结果文本写进 `#log`**——驱动读的是 `document.querySelector('#log').textContent`。
   写进 `#out`、`#result` 或 `console` 驱动都看不到。
2. **结束时 `window.__done = true`**——这是唯一的结束信号。不设置就一路超时到 75 秒。
3. **全部通过时输出「全部通过: true」**——驱动按这个字符串判退出码。
4. **`window.__failures` 记失败数**（可选，便于排查）。

出错分支也必须置 `__done`，否则异常会表现为「超时」而不是「失败」：

```js
run().catch((error) => {
  say("运行出错: " + (error?.stack || error), "fail");
  window.__done = true; window.__failures = 1;
});
```

## 三个必踩的坑

### chrome API 桩要在最前面

`settings.js` / `shared.js` **一加载就读 `chrome.storage`**，没有桩会直接抛，
整页停在半路——**表现为超时，而不是断言失败**，很容易误判成页面卡死。

桩必须写在第一个 `<script>` 里，早于任何产品脚本：

```html
<script>
  globalThis.chrome = {
    runtime: { id: "mock", getURL: (p) => "/" + p, sendMessage: async () => ({}),
      onMessage: { addListener: () => {} } },
    storage: {
      sync: { get: async () => ({}), set: async () => {} },
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} }
    }
  };
</script>
<script src="../settings.js"></script>
```

`tests/motion-polish.html` 是现成范例。

### background.js 顶层碰新的 chrome API 之前，先看桩里有没有

plan 019 在 `background.js` 顶层写了 `chrome.contextMenus.onClicked.addListener(...)`。
桩里没有 `contextMenus`，于是**整个 background.js 加载失败**——十几个测试页一起
变成「超时」，`render-sample.js` 也只报「60 秒内未产出样张」，从症状完全看不出原因，
最后是开浏览器读 console 才定位到。

产品代码那边已经整块包进 `if (chrome.contextMenus) { … }`。但根子上的规律是：
**顶层抛错 = 全体超时**，而超时最像的症状是「页面卡死」，最不像的才是「少了个 API」。
遇到一批测试页同时超时，先怀疑这个，别一个个去看断言。

### 浏览器有 HTTP 缓存（驱动已关掉，但要知道它长什么样）

改了源码直接重跑**有可能仍在跑上一版**。plan 024 出现过「源码已改、测试仍 PASS，
几分钟后同一条又变 FAIL」。

**plan 026 起，`run-headless.js` 会在导航前发一次 CDP `Network.setCacheDisabled`**，
正常情况下不需要再手动绕。之所以要专门修，是因为查询串这个老办法**只能绕开页面自己**：

```bash
node tests/run-headless.js 8899 "tests/share-card-body.html?b=$RANDOM"
```

`<link>` 引的 CSS 与 `<script src>` 引的 JS 仍会命中缓存。026 就栽在这里——
`content-motion.css` 在页面里少两条规则，而**页内 `fetch` 与外部 `curl` 取到的都是新内容**，
只有 `<link>` 是旧的。症状是「断言说没生效、手动打开一看又是好的」，
极容易误判成选择器写错。**再遇到这种"只有断言说不对"的情况，先怀疑加载路径，
别急着改被测代码。**

## 写断言的三条经验

这三条都是踩出来的，每一条都对应一次「断言明明通过、其实是空转」：

1. **判定依据不能与被测对象同源。** plan 017 用同样转置的坐标去读自己写的二维码，
   往返测试必然一致通过；plan 023 的扫描窗口从二维码位置推出来，码一移窗口跟着移。
   **窗口 / 参照必须独立于被测对象。**
2. **只检查前缀或结构会漏掉「形状对但内容错」。** plan 001 的圆角断言只判断值是否以
   `var(` 开头，没看出批量替换把 `None` 拼进了声明（`var(--eagle-radius-md)None`，
   无效声明、浏览器整条丢弃）。**校验整个值。**
3. **改完要做反证。** 把改动人为撤回或注入破坏，确认断言真的 FAIL。
   本仓库多条几何断言都是靠反证才发现是空转的。

## 与画布尺寸有关的一个反复踩的坑

分享卡的 `canvasHeight` 有 `Math.max(620, …)` 下限。**任何「改开关看高度差」或
「按几何反推卡片内部坐标」的断言，测试用的正文都必须长到让卡片自然高度越过 620px**，
否则高度差会被下限夹成 0、坐标整体偏掉。016、017、023、024 各栽过一次。

## 页面分类

### 自动化（29 个，`run-headless.js` 可跑）

| 文件 | 覆盖 |
| --- | --- |
| `css-split.html` | CSS 分片完整性；manifest / popup.js / background.js 三处注入表同表同序（plan 009 / 019） |
| `design-tokens.html` | 设计 token 一致性（plan 001） |
| `motion-polish.html` | 按压反馈 / 指针门控 / 高频动效 / 退场方向 / 队列性能 / 缺失反馈（plan 002–007）、精简动效的覆盖面与写入时机（plan 026） |
| `history-db.html` | IndexedDB 数据层（plan 020） |
| `history-integration.html` | 剪藏历史写入点与去重（plan 020 / 021） |
| `history-page.html` | 独立历史页的筛选与分页（plan 021） |
| `popup-regression.html` | popup 页签与快捷偏好（plan 012 / 021） |
| `settings-migration.html` | schema 5 → 6 迁移（plan 014）、6 → 7 分享图默认倍率与 `schemaVersion` 落库往返（plan 028） |
| `excerpt-card.html` | 网页划词引用卡与围栏代码块排版（plan 019） |
| `picker-click.html` | 勾选浮层能否穿过站点 capture 阶段的 stopPropagation（1.44.1 的线上 bug） |
| `reddit-share.html` | Reddit 分享图：属性提取 / 站点标识 / 顶层评论识别。**只覆盖假 DOM，真实页面需实测** |
| `weibo-share.html` | 微博分享图：提取 / 站点标识 / 评论识别。**评论识别只覆盖假 DOM，真实结构需实测** |
| `group-share.html` | 多推文长图：拼接顺序 / 页脚只在末张 / 背景连续 / 画幅失效（plan 018） |
| `thread-detect.html` | 线程识别与引用推文污染（plan 018）。靠 `content.js` 末尾的 `globalThis.EagleXThread` 取函数 |
| `share-card-body.html` | 正文固定字号 / 长度上限 / 互动数据入页脚（plan 023 / 1.41.0 改为固定字号） |
| `share-card-editor.html` | 分享弹窗「编辑外观」与正文语言切换（plan 022 / 023） |
| `share-card-markdown.html` | Markdown 导出（plan 014） |
| `share-card-media.html` | 媒体槽比例 / 主题底色 / 引用正文封顶 / 视频与 GIF 角标（plan 025） |
| `share-card-options.html` | 内容开关与画幅预设（plan 016） |
| `share-card-output.html` | 导出倍率与图片格式（plan 014）、默认 2× 与超采样降档阶梯（plan 028） |
| `share-card-qrcode.html` | 二维码与页脚几何（plan 017 / 022） |
| `share-card-render.html` | 分享图渲染保真（plan 013） |
| `share-card-theme.html` | 主题与背景，含「无背景」（plan 015 / 022） |
| `generic-collector.html` | 通用网页采集的条目识别（provider 协议） |
| `picker-recycle.html` | 勾选浮层在虚拟列表回收、原节点换内容时的勾选 / 顺序 / 快照 |
| `collector-stability.html` | 模拟 X 信息流 520 条内容、持续变化、引用与主帖隔离、离屏保存、容量和分批探测 |
| `x-reply-picker.html` | X 挑回复端到端：原推文与已勾回复被移出 DOM 后仍能导出；引用卡在时间戳前时账号不串（1.47.0） |
| `save-retry.html` | 保存任务自动重试：错误分类 / 抖一次后成功 / 404 不重试 / 用完报错 / 等待中取消（1.47.0） |
| `save-tags.html` | 按站点自动标签：模板解析与变量、队列与分享图两条保存链路发给 Eagle 的标签（1.47.0） |
| `qr-*`（`.mjs`，node 直跑） | 二维码编码与解码，见 `plans/017` |

### 手工（5 个，驱动不跑）

需要人眼看交互或视觉效果，硬塞断言只会得到一堆脆测试。

| 文件 | 用途 |
| --- | --- |
| `collector-panel.html` | 采集面板的交互手感 |
| `image-picker.html` | 统一选图面板 |
| `lightbox-fit.html` | 大图预览的尺寸适配 |
| `popup-shell.html` | popup 结构 |
| `tweet-share-ui.html` | 分享弹窗的视觉预览——**零断言**，断言由 `share-card-editor.html` 的 39 项负责 |
| （无测试页）`openReplyPicker` | plan 018 的评论勾选模式依赖真实 X DOM 与滚动，只能在 X 详情页人工验收，清单见 `plans/018` 的 Verification |

### 工具（2 个）

| 文件 | 用途 |
| --- | --- |
| `render-sample.html` + `render-sample.js` | 把分享卡渲染成真实 PNG 落盘，供肉眼比对排版。**调排版先出图再改。** 第 4 个参数传 `2` 出 2× 样张；缺省固定 1×，与历史样张逐字节可比。 |
| `make-fixtures.js` | 生成 `fixtures/` 下不同比例的纯色测试位图（node 内置 zlib 手写 PNG，不引依赖）。产物已入库，改尺寸或配色才需重跑。 |

### 为什么测试素材是本地图片文件

分享卡的取图走 `loadShareCardBitmap` → `fetchImageBlob`，**只认 http(s) 地址**，
data URL 进不去；headless 又拉不到 `pbs.twimg.com`。于是把 `fixtures/` 下的纯色位图
经 `python -m http.server` 喂进真实取图管线——媒体相关的断言因此测的是完整路径，
而不是绕过取图直接构造 bitmap。

**注意取图管线按 URL 去重**：两个槽喂同一个地址会被合成一张图（`portrait-9x16-b.png`
就是为此存在的换色副本）。

## 新增测试页时

1. 从 `tests/motion-polish.html` 复制头部（chrome 桩 + `say` / `check` 样板）。
2. 手工页请在 `<title>` 里注明「手工测试」，并补进上面的分类表。
3. 断言写完做一次反证。
