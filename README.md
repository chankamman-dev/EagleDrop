<p align="center">
  <img src="docs/cover.png" width="100%" alt="EagleDrop · 把网页上的灵感，收进 Eagle 或本地。">
</p>

<p align="center">
  <strong><a href="https://github.com/chankamman-dev/EagleDrop/releases/download/v1.48.0/EagleDrop-v1.48.0.zip">下载 EagleDrop v1.48.0（ZIP）</a></strong>
  &nbsp; · &nbsp; <a href="#安装">安装</a>
  &nbsp; · &nbsp; <a href="docs/guide.md">使用指南</a>
  &nbsp; · &nbsp; <a href="https://github.com/chankamman-dev/EagleDrop/issues">反馈问题</a>
</p>

EagleDrop 是一款 **Chrome / Edge 网页媒体采集扩展**。边滚动边挑选图片、视频、GIF 和音频，批量存入 Eagle 资源库，也可以直接下载到电脑。没有安装 Eagle 也能用。

## 安装

1. [下载安装包](https://github.com/chankamman-dev/EagleDrop/releases/download/v1.48.0/EagleDrop-v1.48.0.zip)，解压到一个可以长期保留的文件夹。
2. 打开 `chrome://extensions` 或 `edge://extensions`，开启「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择包含 `manifest.json` 的文件夹。固定小鹰图标，刷新要采集的网页。

默认保存到 Eagle，使用前请打开资源库。只想下载文件？在「快捷偏好」里点击「保存到 Eagle」即可切换到浏览器下载目录。

## 从网页到素材库

<p align="center">
  <img src="docs/popup.png" alt="小鹰工具栏弹窗：挑选页面媒体、查看队列和切换保存位置" width="43%">&nbsp;&nbsp;&nbsp;
  <img src="docs/collector.png" alt="采集面板：按媒体类型筛选并勾选风景插画示例" width="45%">
</p>

**滚动采集**　点击「挑选页面媒体」，再继续浏览。面板会累积本次打开后发现的素材，即使旧帖子滚出屏幕，已经勾选的内容也会保留。

**生成分享图**　在 X、微博或新版 Reddit 把帖子导出为 PNG。X 支持保留引用推文、译文来源和互动数据，也可以选几条回复一起分享。只想摘一句话？在普通网页选中文字，右键「生成引用卡片」。

**按站点保存**　小红书支持保存笔记媒体，Bilibili 可选封面与可用画质，Hpoi 可采集商品图。其他普通网页可以按需扫描已加载的媒体。[查看各站点用法与限制 →](docs/guide.md#使用)

## 按你的习惯设置

选择保存位置、自动标签、长图样式和动效，也能单独关闭分享图水印。设置会自动保存。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/settings-dark.png">
  <img src="docs/settings.png" width="100%" alt="EagleDrop 设置页：保存目标、确认选项、正文语言和自动标签">
</picture>

## 权限与数据

- **网页访问**：扩展需要 HTTP / HTTPS 站点权限来读取页面和跨域媒体，使用网络请求监听识别部分视频地址。通用采集面板由你主动打开。浏览器内部页、扩展商店和受保护的流媒体不适用。
- **保存与同步**：浏览器下载使用默认下载目录，Eagle 模式连接本机服务（默认端口 `41595`）。剪藏记录保存在本机，部分偏好可以随浏览器账号同步。
- **更新**：将新版文件覆盖到原扩展目录，回到扩展管理页点击「重新加载」，再刷新网页。

---

基于 Manifest V3，源码可直接加载，无需构建。EagleDrop 是独立开发的非官方扩展，与 Eagle 官方无隶属关系。

[版本记录](https://github.com/chankamman-dev/EagleDrop/releases) · [认识小鹰](docs/mascot.md) · [站点适配](docs/provider-protocol.md) · [运行测试](tests/README.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
