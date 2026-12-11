# XDownload

从 X / Twitter 下载**真原图**的两件套：浏览器里用的 Tampermonkey 脚本，和批量补档用的
gallery-dl 后处理器。

一句话结论，也是这个项目存在的理由：

> **`?name=orig` 不是原图。** 它只是「X 存的那份文件」，X 在上传时就把 JPEG 重压过一遍。
> 真正的母版只能通过 `?format=png&name=<尺寸>` 拿到 —— 无损渲染，体积大 3~9 倍，
> 但像素细节远多于 `orig`。

```text
XDownload/
├─ userscripts/
│  └─ x-media-download.user.js    浏览器「刷到就点一下」
├─ gallery-dl/
│  ├─ config.json                 挂了下面那个后处理器
│  └─ gdl.cmd                     一行启动器（Windows）
├─ tools/
│  ├─ best-rendition.py           gallery-dl 后处理器：把下到的图换成最高保真档
│  └─ verify-orig.mjs             回归测试：在 Node 里直接打真实 CDN
└─ downloads/                     批量下载落盘位置（git 忽略）
```

## 一、实测：X 上的「原图」有几层

以一张公开作品为例（media id `HZBKs5YacAAmj5E`），把每一档都下下来量：

| 请求 | 字节 | 尺寸 | 编码特征 |
| --- | --- | --- | --- |
| `?format=jpg&name=orig` | 710,294 | 4096×3123 | progressive、4:2:0、q≈80（**X 自己压过的**） |
| `?format=png&name=4096x4096` | **3,146,941** | 4096×3123 | 8bit RGB 无损，**母版渲染** |
| `?format=webp&name=4096x4096` | 280,068 | 4096×3123 | 有损 WebP |

两档**像素数完全一样**，PSNR 却差 **48.8 dB**。所以在分辨率上看不出任何区别，
只有体积和细节能证明谁是谁。

### 结论一：`name=orig` ≠ 原图

- `orig` = X 存储的那份文件，JPEG 上传的图在上传时就被重压过；
- `png` 档 = 对母版的无损编码，同尺寸下细节明显更多；
- 两者尺寸可能完全相同，因此「拿到 4096 宽了」不能当验收标准。

### 结论二：`orig` 只在 X 存储的那个编码下存在

换个 `format` 不是转码，是 404：

| 请求 | 结果 |
| --- | --- |
| `?name=orig`（不带 `format`） | **404**，`format=` 是必需参数 |
| `?format=jpg&name=orig`（该图实为 PNG） | **404** |
| `?format=png&name=orig` | 200，真原档 |
| `?format=jpg&name=4096x4096`（同一张 PNG 图） | 200，**尺寸一样**，只有 1/9 体积 |

于是 `orig` 的 200/404 本身就成了一枚**编码指纹**：哪个 format 返回 200，X 存的就是哪种。

### 结论三：无损档有上限

X 对外的无损档长边封顶 **4096**，`orig` 也常常被限到 4096。母版更宽时，公网拿不到更多像素。

## 二、浏览器：userscripts/x-media-download.user.js

装法：把文件拖进 Chrome 窗口 → Tampermonkey 提示安装。

用法：刷 X 时把鼠标停在带图/视频的推文上，右上角出现 `⤓ 下载 N`，点一下即存。

- 下载完 toast 会报**真实分辨率 + 编码 + 体积**，并说明这一张属于哪一档
- 文件名 `用户名_推文ID_01.png`（无损档就是 `.png`）/ `_v.mp4`
- 第一次多文件下载时 Chrome 会问「允许下载多个文件」，点允许

取档顺序：

1. 并行 `HEAD` 探 `orig` × {jpg, png, webp} —— 200 的那个就是 X 的存储编码；
2. 已经是 PNG → 本身就是无损档，直接用；
3. 不是 → 再探 `png` 档（`4096x4096` → `large` → `medium`），
   用 `Range` 只取 128KB 读宽高，确认它不比原档小，就取 PNG；
4. 连 `orig` 都没有（很旧的图 / 被清理）→ 退 `4096x4096` / `large`，
   toast 明写「⚠️ 降级」，不假装成功。

顶部 `const QUALITY = 'lossless'` 可改成 `'compact'`，退回只要 X 直接存的那份（体积小、有损）。

原理上只读 DOM + 走 `GM_xmlhttpRequest`，**不 hook 页面 XHR**，所以不受 X 的 CSP 影响。

### 视频

- X 把视频转成多条 progressive mp4，**每一路的文件名（hash）都不同**，
  所以「把 URL 里的 `480x270` 改成 `1280x720`」升档是错的（实测 404）；
- `<video src>` 只是当前正在播的那一路；MSE 播放时干脆是 `blob:`；
- 真正的档位表在 `.../pu/pl/<hash>.m3u8`。脚本从 **Resource Timing** 里捞本页已经
  请求过的 m3u8，挑**面积最大**的一路；`CODECS` 里没有 `mp4a` 的（拆了音轨的 HLS-only
  老片）会让位给低一档但有声的 —— 宁可 720p 有声，不要 1080p 静音。

## 三、批量：gallery-dl + 后处理器

gallery-dl 自己是标准做法，但它只认 `name=orig`：

```python
# gallery_dl/extractor/twitter.py
base = f"{base}?format={fmt}&name="     # fmt 来自 API 的 media_url_https，即 X 存的编码
url  = base + "orig"                    # 优先 orig，其次 4096x4096 / large / medium / small
```

也就是说**单跑 gallery-dl 得到的就是那个 710KB 的 jpg 档**。所以 `config.json` 里挂了
一个 `exec` 后处理器，每下完一个文件就用它的 media id 重挑一次档：

```json
"postprocessors": [{
  "name": "exec",
  "command": ["python", "tools/best-rendition.py", "{_path}", "{filename}"],
  "output": true
}]
```

`{filename}` 在 gallery-dl 里是媒体 URL 的文件名部分，也就是 pbs 的 media id，
所以 `best-rendition.py` 能重新去挑档、把 `1.jpg` 换成 `1.png`（旧文件删掉），
规则和油猴脚本完全一致。下不到更好的一档就原样保留，任何异常都跳过、不动原文件。

实测：

```text
downloads/<user>/<tweet>/1.jpg
[best-rendition] HZBKs5YacAAmj5E: 1.jpg 710294 -> 1.png 3146941 字节
```

### 安装

```bash
git clone https://github.com/<you>/x-original-downloader.git
cd x-original-downloader

# gallery-dl（Python 3.8+，本机不需要装别的依赖；后处理器只用标准库）
python -m venv gallery-dl/.venv
gallery-dl/.venv/Scripts/pip install -U gallery-dl     # Windows
# gallery-dl/.venv/bin/pip install -U gallery-dl       # macOS / Linux
```

`gdl.cmd` 会自动找 `gallery-dl/.venv`，找不到就用 PATH 里的 `python`。
`config.json` 里的路径都相对于仓库根目录，`gdl.cmd` 会先 `cd` 到根目录。

### 用法

```text
gallery-dl\gdl.cmd "https://x.com/<user>/status/<id>"
gallery-dl\gdl.cmd "https://x.com/<user>/media"
gallery-dl\gdl.cmd -s "URL"                        # 只看会下什么
gallery-dl\gdl.cmd --filter "extension=='mp4'" "URL"
```

单条推文不用登录（走 guest token）；时间线类 URL（`/media`、`/with_replies`）**必须**
有 `auth_token`，否则报 `AuthRequired: authenticated cookies needed`。

### cookies

用扩展 [Get cookies.txt LOCALLY](https://chromewebstore.google.com/detail/get-cookiestxt-locally/cclelndahbckbenkjhflpdbgdldlbecc)
在 x.com 导出，存成 `gallery-dl/cookies.txt`（已在 `.gitignore` 里）。

`--cookies-from-browser chrome` 走不通：Chrome 运行时会锁 Cookies 库，且 127+ 引入
App-Bound Encryption，第三方解密拿不到。

> ⚠️ `cookies.txt` 等同于账号登录凭证，永远不要提交或外发。

## 四、回归测试

```bash
node tools/verify-orig.mjs
```

把脚本的核心逻辑（`parseMedia` / `resolveImage` / `pickBestVariant`）在 Node 里跑一遍，
直接打真实的 `pbs.twimg.com`，并把「同尺寸不同保真」量出来打印。
全绿退出码 0；X 改规则就会红。

不需要装依赖，Node 18+ 即可。

## 五、已知边界

- **JPEG 上传的图，X 在入库时就重压过**；`png` 档是「相对于 X 存储的内容」无损，
  不是摄影师手里的原始文件 —— 后者公网上不存在。
- **无损档长边封顶 4096**，母版更宽也拿不到更多。
- **视频**永远是有损的，能拿的是最高码率/分辨率那一路。
- 受保护账号 / 已删除推文：脚本和 gallery-dl 都无能为力。
- 油猴脚本从 Resource Timing 取 m3u8，依赖页面自己播放过该视频；没播过就退回 DOM 那一路。

## 许可

MIT，见 [LICENSE](LICENSE)。gallery-dl 是独立项目（GPL-3.0），本仓库只通过配置引用，
不包含它的代码。

---

### English summary

X's `?name=orig` is **not** the original: X re-encodes JPEG uploads on ingest. The lossless
master rendition lives at `?format=png&name=<size>` and is 3-9× larger at identical
dimensions (PSNR gap ≈ 49 dB). This repo ships a Tampermonkey userscript and a gallery-dl
`exec` postprocessor that both pick the highest-fidelity rendition actually available,
plus a dependency-free regression test that hits the real CDN.
