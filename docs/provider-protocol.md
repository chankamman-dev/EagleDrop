# 页面采集 provider 协议

> 基线：manifest **1.48.0** · 2026-12-13。
> 本文只记录 `collector-ui.js` **真实读取**的字段——没有发明协议里不存在的东西。
> 改动协议时请同步本文，否则下一个写站点适配器的人只能靠对照现有实现猜。

采集面板（`collector-ui.js`）本身不认识任何站点。它通过一个 provider 对象拿数据：

```js
globalThis.EaglePageCollector.registerProvider({ /* 见下表 */ });
```

现有三个实现：

| provider | 文件 | 适用范围 |
| --- | --- | --- |
| X | `content.js` | `x.com` / `twitter.com` |
| 微博 | `weibo.js` | `weibo.com` |
| 通用网页 | `generic-page.js` | 由 popup 的「采集当前网页媒体」按需注入 |

> `xiaohongshu.js` / `bilibili.js` / `hpoi.js` **不注册 provider**——
> 它们只做页内按钮与单条保存，不接入采集面板。

## 字段总表

必需的只有两个。其余都有默认行为，不实现就是不实现。

| 字段 | 类型 | 必需 | 默认 | X | 微博 | 通用 |
| --- | --- | --- | --- | :-: | :-: | :-: |
| `collect()` | `() => Item[] \| Promise<Item[]>` | **是** | — | ✅ | ✅ | ✅ |
| `save(id, options)` | `(string, {imageMode, snapshot}) => Promise<{ok, error?}>` | **是** | — | ✅ | ✅ | ✅ |
| `siteLabel` | `string` | 否 | `"当前页面"` | ✅ | ✅ | ✅ |
| `supportsImageMode` | `boolean` | 否 | `false` | ✅ | ✅ | ❌ |
| `mediaKinds` | `string[]` | 否 | 全部四类 | ✅ | ✅ | ❌ |
| `preview(id, snapshot)` | `(string, snapshot) => PreviewData \| null` | 否 | 用 `item.thumbnail` 兜底 | ✅ | ✅ | ✅ |
| `probeUrls(id, snapshot)` | `(string, snapshot) => string[]` | 否 | 不探测体积 | ✅ | ✅ | ✅ |
| `routeKey()` | `() => string` | 否 | `location.pathname` | ✅ | ❌ | ❌ |
| `isRelevantMutation(m)` | `(MutationRecord) => boolean` | 否 | 文章节点的插入和内部变更 | ❌ | ❌ | ✅ |
| `observerOptions` | `MutationObserverInit` | 否 | 见下文 | ❌ | ❌ | ✅ |
| `loadingText` | `string` | 否 | `"正在扫描当前页面已加载的媒体…"` | ❌ | ❌ | ✅ |
| `emptyText` | `string` | 否 | `"当前已加载区域没有找到可保存媒体。…"` | ❌ | ❌ | ✅ |
| `scanStatus` | `string` | 否 | `"读取当前已加载区域"` | ❌ | ❌ | ✅ |

写新适配器时**对照本表**，不要只参考单个现有实现。

---

## `collect()` — 必需

返回当前页面已加载的条目数组。可以是同步数组，也可以返回 Promise。

面板每次扫描都会整表重取，并按 `id` 去重（`normalizeItems`）。
**没有任何一类媒体计数的条目会被直接丢弃**，不会出现在列表里。

### Item 结构

```js
{
  id: "1234567890",            // 必需，去重键；重复的 id 只保留第一个
  title: "作者名或标题",         // 缺省 "媒体帖子"；空白会被压成单空格
  subtitle: "正文摘要",          // 可空
  thumbnail: "https://…",       // 列表缩略图；provider 未实现 preview 时也用它兜底大图
  website: "https://…",         // 条目来源页，供"打开原页"

  // 四类计数，至少有一类 > 0 这条才会被保留
  imageCount: 4,
  videoCount: 0,
  gifCount: 0,
  audioCount: 0,

  snapshot: { /* 纯数据，不持有 DOM 节点 */ },

  // 以下全部可选——能免费拿到多少就给多少，拿不到就别填
  format: "JPEG",               // 会被转大写并截到 5 字符
  sizeBytes: 123456,            // 已知体积；未知时留 0，由 probeUrls 异步补
  width: 1920,                  // 原始像素宽高
  height: 1080,
  duration: 12.5                // 秒
}
```

> `width` / `height` **只在数值可靠时才填**。X 与微博的缩略图尺寸不等于原图尺寸，
> 填了会显示错误的比例，所以这两个 provider 有意留空。

## `save(id, options)` — 必需

把该条目加入保存队列。返回 `{ ok: true }` 或 `{ ok: false, error: "原因" }`；
抛异常也会被捕获并计入失败。

- `options.snapshot`：面板按条目保存并回传 `item.snapshot`，与预览、探测共用。单次最多保留 400 条；换页、关闭或淘汰后不再保留，已提交的批次使用提交时选中的条目。不要再维护第二份站点缓存。
- `options.imageMode`：`"stitch"`（拼长图）或 `"separate"`（分开存）。
  **只有 `supportsImageMode === true` 的 provider 才会收到有意义的值**，
  其余情况面板不显示该开关，传什么都一样。
- 面板**逐条串行 await**，不做并发——并发会打乱队列顺序。
- 成功入队的条目会立刻取消勾选并标记为已保存，避免重复存进 Eagle。

## `siteLabel`

面板标题旁的站点名。缺省 `"当前页面"`。

## `supportsImageMode`

严格判等 `=== true`。为真时面板显示「多图保存方式」开关（拼长图 / 分开存），
并把选择通过 `save()` 的 `options.imageMode` 传下去。

X 和微博都支持。

## `mediaKinds`

限制筛选栏出现哪几类 chip，取值是 `"images"` / `"videos"`（含 GIF） / `"audio"` 的子集。
不提供则显示全部类型。

作用是**不给出永远为 0 的死按钮**：微博只产出图片与视频，就没必要显示音频筛选。

## `preview(id, snapshot)`

返回大图预览所需的数据；**同步函数**，异常会被捕获并当作 `null`。

```js
{
  images: ["https://…", …],                    // 原图地址，按展示顺序
  videos: [{ poster: "https://…", … }, …],     // 只有带 poster 的才会被采用
  title: "覆盖 item.title",                     // 可选
  subtitle: "覆盖 item.subtitle",               // 可选
  website: "覆盖 item.website"                  // 可选
}
```

不实现、或返回空数据时，面板退回用 `item.thumbnail` 生成一条单图预览。

预览序列是**跨条目**摊平的：当前筛选下所有条目的媒体串成一条序列，方向键可连续翻看。

## `probeUrls(id, snapshot)`

返回该条目的真实媒体地址，供面板异步探测文件体积（走 `PROBE_MEDIA_SIZE` 消息）。
只保留字符串项。不实现则不探测——信息行里不会出现体积。

探测是**懒执行**的：首批 8 条直接探测，其余条目接近视口才探。每次请求最多 16 个 URL。

## `routeKey()`

返回一个代表"当前在哪个页面"的字符串。单页应用换页时该值变化，面板据此重扫。
不实现时使用 `location.pathname`。

目前只有 X 实现——微博与通用网页靠 MutationObserver 就够了。

## `isRelevantMutation(mutation)` 与 `observerOptions`

面板用 MutationObserver 监听页面变化来触发自动重扫。

- `observerOptions` 直接传给 `observer.observe(document.documentElement, …)`，
  默认监听子树增删和 src、srcset、poster、href 属性变化。
- `isRelevantMutation` 用来过滤噪声；不实现则只响应 article 插入和内部变更。

通用网页 provider 两个都实现了——任意站点的 DOM 抖动远多于 X/微博这类结构可预期的页面，
不过滤会导致扫描停不下来。

## `loadingText` / `emptyText` / `scanStatus`

三处文案，各有缺省值（见总表）。通用网页 provider 全部覆写，
因为"当前页面"这种泛指在通用场景下需要更具体的引导。

---

## 加一个新站点适配器

1. 在 `manifest.json` 的 `content_scripts` 里加一条，`js` 里包含
   `settings.js` / `shared.js` / `confirm-ui.js` / `queue-ui.js` /
   `collector-ui.js` 与你的适配器，`css` 数组**与其它条目完全一致**
   （顺序即层叠顺序，见 `tests/css-split.html`）。
2. 实现 `collect()` 与 `save()`，先跑通最小闭环。
3. 按本表逐个考虑可选字段——尤其是 `probeUrls`（体积）与 `preview`（大图），
   这两个对使用体验的影响最大。
4. `width` / `height` 只在拿得到**原始**尺寸时才填。
