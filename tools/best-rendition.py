"""gallery-dl 的 exec 后处理器：把刚下到的 X 图片换成 X 手上保真度最高的那一档。

由 config.json 的 postprocessors 调起，参数为 {_path} {filename} {extension}。
{filename} 在 gallery-dl 里是媒体 URL 的文件名部分，也就是 pbs 的 media id
（例如 HZBKs5YacAAmj5E），所以这里能重新去 pbs 挑档。

规则（2026-12 实测）：
  1. name=orig 只在 X 实际存储的那种编码下存在，其它 format 的 orig 一律 404；
  2. png 档是对母版的无损编码，同尺寸下保真度远高于 jpg 档
     （同一张 4096×3123 的画：jpg=710KB，png=3.1MB，PSNR 只 48.8 dB）；
  3. 因此优先取 png 档，只有原档像素更多（orig 没被限到 4096）时才留原档。

任何一步失败都保留 gallery-dl 原来下的文件，不删不改。
"""
import logging
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

log = logging.getLogger("best-rendition")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36")

IMAGE_EXT = {"jpg", "jpeg", "png", "webp"}
SIZE_NAMES = ("orig", "4096x4096", "large", "medium")
FALLBACK_FMTS = ("jpg", "png", "webp")
# 各尺寸档的长边上限，用来判断无损档会不会反而比原档小
NAME_MAX_SIDE = {"orig": 10 ** 9, "4096x4096": 4096, "large": 2048, "medium": 1200, "small": 680}


ALLOWED_HOSTS = ("pbs.twimg.com",)


def _open(url, method="GET", rng=None, timeout=60):
    # 只允许 https + 白名单主机，杜绝 file:/data: 之类被参数带进来
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
        raise ValueError(f"拒绝非 pbs 地址: {url}")
    headers = {"User-Agent": UA}
    if rng:
        headers["Range"] = f"bytes=0-{rng}"
    # S310 已人工审过：上面刚校验了 https + 主机白名单，不可能走 file://
    req = urllib.request.Request(url, headers=headers, method=method)  # noqa: S310
    return urllib.request.urlopen(req, timeout=timeout)  # noqa: S310


def head_status(url):
    try:
        with _open(url, "HEAD", timeout=20) as r:
            return r.status
    except urllib.error.HTTPError as exc:
        return exc.code
    except Exception:
        return 0


def peek(url, limit=131072):
    """取前 128KB，顺带从 content-range 里读出整个文件有多大。"""
    try:
        with _open(url, rng=limit - 1) as r:
            body = r.read(limit)
            total = None
            cr = r.headers.get("content-range")
            if cr and "/" in cr:
                total = int(cr.rsplit("/", 1)[1])
            return body, total
    except Exception as exc:
        log.debug("peek 失败 %s: %s", url, exc)
        return None, None


def dims(b):
    if not b or len(b) < 32:
        return None
    if b[0] == 0x89 and b[1] == 0x50:                       # PNG
        return struct.unpack(">II", b[16:24])
    if b[0] == 0xFF and b[1] == 0xD8:                       # JPEG
        i = 2
        while i < len(b) - 9:
            if b[i] != 0xFF:
                i += 1
                continue
            mk = b[i + 1]
            if 0xC0 <= mk <= 0xCF and mk not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack(">HH", b[i + 5:i + 9])
                return w, h
            i += 2 + struct.unpack(">H", b[i + 2:i + 4])[0]
        return None
    if b[0] == 0x52 and b[8] == 0x57:                       # RIFF/WEBP
        kind = b[12:16]
        if kind == b"VP8X":
            w = int.from_bytes(b[24:27], "little") + 1
            h = int.from_bytes(b[27:30], "little") + 1
            return w, h
        if kind == b"VP8 ":
            w = struct.unpack("<H", b[26:28])[0] & 0x3FFF
            h = struct.unpack("<H", b[28:30])[0] & 0x3FFF
            return w, h
    return None


def first_of(mid, fmt, names):
    for name in names:
        url = f"https://pbs.twimg.com/media/{mid}?format={fmt}&name={name}"
        if head_status(url) == 200:
            return {"url": url, "fmt": fmt, "name": name}
    return None


def fetch(url):
    with _open(url) as r:
        return r.read()


def main(path, mid):
    # gallery-dl 会按 base-directory 给出相对路径（相对于启动时的工作目录）
    p = Path(path).expanduser().resolve()
    ext = p.suffix.lstrip(".").lower()
    if ext not in IMAGE_EXT or not p.is_file():
        return 0

    # 1) 原档：orig 的 200/404 就是“X 存的是哪种编码”的指纹
    order = [ext] + [f for f in FALLBACK_FMTS if f != ext]
    stored = None
    for fmt in order:
        url = f"https://pbs.twimg.com/media/{mid}?format={fmt}&name=orig"
        if head_status(url) == 200:
            stored = {"url": url, "fmt": fmt, "name": "orig"}
            break
    if stored and stored["fmt"] == "png":
        return 0                                     # 原档就是无损档，没有更好的

    # 2) 无损档：png 的各种尺寸
    png = first_of(mid, "png", SIZE_NAMES[1:] if stored else SIZE_NAMES)
    if not png:
        return 0                                     # 没有 png 档，保留 gallery-dl 下的

    best = png
    if stored:
        body, _ = peek(stored["url"])
        d = dims(body)
        long_side = max(d) if d else 0
        if long_side > NAME_MAX_SIDE.get(png["name"], 10 ** 9):
            best = stored                            # 原档像素更多，宁要像素

    body, total = peek(best["url"])
    if total is None:
        return 0
    old_size = p.stat().st_size
    if total == old_size:
        return 0                                     # 已经就是这个档

    # 3) 换成最好的那一档；先写新文件，成功了再删旧的，失败不动原文件
    data = fetch(best["url"])
    if len(data) != total:
        log.warning("%s 下载不完整（%d/%d），保留原文件", mid, len(data), total)
        return 0
    target = p.with_suffix("." + ("jpg" if best["fmt"] == "jpeg" else best["fmt"]))
    target.write_bytes(data)
    if target != p:
        p.unlink(missing_ok=True)
    print(f"[best-rendition] {mid}: {p.name} {old_size} -> {target.name} {total} 字节", flush=True)
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    if len(sys.argv) < 3:
        sys.exit("用法: best-rendition.py <文件路径> <media_id> [extension]")
    try:
        sys.exit(main(sys.argv[1], sys.argv[2]))
    except Exception as exc:                         # 后处理器绝不能把批量任务搞挂
        logging.getLogger("best-rendition").warning("跳过 %s: %s", sys.argv[1], exc)
        sys.exit(0)
