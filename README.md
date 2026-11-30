# 听见乐谱 · 离线练习版（PWA）

一个**纯静态**的网页播放器：导入 MusicXML 乐谱，离线播放、变速、单小节循环、分手静音、逐音报读。
装到手机主屏幕后，**不依赖任何服务器，也不依赖你的电脑**。

## 它是怎么分工的

```
电脑（偶尔）                          手机（永久）
扫描 / OMR / 你核对错音               安装一次 PWA
导出 .musicxml  ──微信/邮件/AirDrop──▶ 导入 → 存在本机
                                      离线播放、慢速、循环、分手、报音
```

- OMR 仍然在电脑上做（`hear-score` 那套），因为手机浏览器跑不动模型。
- 练习端完全离线；加新谱时才需要电脑。
- 没有账号、没有云端、没有后端。

## 本地试运行

在本目录执行：

```powershell
python -m http.server 8792 --bind 127.0.0.1
```

打开 <http://127.0.0.1:8792/>。

自测：`http://127.0.0.1:8792/?selftest=1`（会在页面底部输出 JSON）。
示例乐谱：点“试用内置示例《小星星》”。

## 部署到免费静态托管

### 方案 1：GitHub Pages

1. 新建一个仓库，例如 `hear-score-pwa`。
2. 把本目录所有文件推上去（`index.html` 在仓库根目录）。
3. 仓库 Settings → Pages → Source 选 `Deploy from a branch`，分支 `main`，目录 `/ (root)`。
4. 等一两分钟，地址是 `https://<你的用户名>.github.io/hear-score-pwa/`。

### 方案 2：Cloudflare Pages / Netlify

把整个目录拖进控制台的“直接上传 / Deploy manually”即可，得到 `https://xxx.pages.dev` 或 `https://xxx.netlify.app`。

### 注意

- 必须是 **HTTPS**（Service Worker 和“添加到主屏幕”都要求安全上下文）。
- 更新文件后，把 `sw.js` 里的 `CACHE` 版本号加一（现在是 `hear-score-pwa-v2`），否则手机可能继续用旧缓存。
- `.webmanifest` 已改成 `manifest.json`，避免某些静态托管给错 MIME 类型。

## 手机上安装

- **iPhone**：Safari 打开地址 → 分享 → “添加到主屏幕”。
- **Android**：Chrome 打开地址 → 菜单 → “安装应用”。

装好后从主屏幕图标进入，断网也能用。

## 使用流程

### 你（明眼人）这边

1. 在电脑上打开 `hear-score`，上传清晰乐谱，完成 OMR。
2. 听一遍核对错音；有错就换版本/重扫，或在 MuseScore 里改好后导出 MusicXML。
3. 点“导出 MusicXML”，把文件发给朋友。

### 朋友那边

1. 从主屏幕打开“听见乐谱”。
2. 点“导入乐谱”，在“文件”里选刚收到的 `.musicxml`。
3. 点乐谱标题进入播放器：播放 / 慢一点 / 上一小节 / 循环本小节 / 声部开关 / 逐音。
4. 用 VoiceOver 或 TalkBack 的左右滑动在按钮间移动，双击激活。

## 限制（诚实版）

- 只支持 **MusicXML `score-partwise`**；`.mxl` 需要先解压或导出为 `.musicxml`。
- 连音线暂未合并，长音可能被重复弹奏。
- 不支持反复记号展开、渐强渐弱、装饰音。
- iOS 锁屏或切后台会暂停网页音频（练琴时保持屏幕常亮）。
- 手机存储可能被系统清理；原始 `.musicxml` 建议留在“文件”里，丢了重新导入。
- 没有 OMR：新谱子仍需电脑处理。

## 文件

```
index.html      页面骨架
app.css         样式（移动优先、大按钮、高对比）
app.js          导入、MusicXML 解析、播放器 UI
audio.js        播放引擎（复用 hear-score）
score-utils.js  工具函数
sw.js           Service Worker（离线缓存）
manifest.json   PWA 清单
icons/          主屏幕图标
samples/        内置示例
```