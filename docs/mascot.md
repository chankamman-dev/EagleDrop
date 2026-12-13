# EagleDrop · 小鹰

![小鹰](../icons/mascot.webp)

小鹰把刚找到的照片抱回来了。雪白的头、靛蓝翅膀和薄荷色照片延续原来图标的颜色，金色鹰喙向下，呼应下载箭头。队列和记录为空时显示插画；有内容后把位置留给素材。

## 资源

- [透明原画](mascot.png)：内置 imagegen 生成。参考[枯白的公开设计分享](https://offmedian.com/zh/kol/kubai087)中关于拟人化、简化光影的思路，独立设计角色。
- [界面用图](../icons/mascot.webp)：320 × 320，保留透明通道。
- [矢量图标](../icons/icon-source.svg)：单独绘制近景，保留头羽、眼睛、箭头形喙和照片一角。生成 [1024 px PNG](../icons/icon-source.png) 及 128、48、32、16 px 扩展图标。16 px 版去掉眼睛高光，眼睛半径从 9 × 16 调整为 10 × 17。
- 分享图水印读取 128 px 图标，仍可在「设置 → 图片与长图」关闭。

## 原画生成提示词

```text
Use case: logo-brand
Asset type: one original cutout mascot illustration for the empty queue of EagleDrop, a desktop web media clipper.
Primary request: A charming young white-headed eagle peeking inquisitively from behind a single slightly tilted mint-green photo print, holding that photo with two small indigo wings curled over its side edges. The large round snow-white head tips a little counterclockwise and has two distinctive swept-back white feathers flicking to the top right. Two vertical very dark navy oval eyes with tiny white glints, extremely simple and expressive. In the middle, one golden mango yellow short chunky hooked raptor beak has a downward-pointing rounded chevron silhouette like a download arrow. Curious, content, endearing, confident. White head framed below by a small periwinkle-indigo body. The pale mint instant photo has a thick off-white rounded rim, a simple solid deep teal mountain silhouette and one white sun. The photo is held close to its chest and turned slightly clockwise. Big face, small print. Single compact iconic silhouette, head from front, subtle asymmetry.
Style: beautiful polished designer app illustration, precise 2D vector-like clean shapes and smooth edges, minimal subtle cool linear gradients within large shapes, restrained lavender-blue contact shadows, crisp high contrast. Simple and bold enough to be legible at 90px. No strong outlines or 3D modeling, no fuzz, no extra highlights. No lettering, no text, no watermarks, no badge, no rounded-square app tile, no backdrop, no floating objects, no ground or shadow. Genuinely transparent background, square composition, tightly centered with all parts fully visible inside canvas.
```
