// ==UserScript==
// @name         X 原图下载 (DOM 版)
// @name:en      X Original Media Downloader (DOM)
// @namespace    https://github.com/Giraffe224/x-original-downloader
// @version      1.0.0
// @description  在 X/Twitter 网页版每条含媒体的推文右上角加下载按钮，取 X 手上保真度最高的那一档（母版无损渲染 PNG），不依赖第三方解析站
// @homepageURL  https://github.com/Giraffe224/x-original-downloader
// @supportURL   https://github.com/Giraffe224/x-original-downloader/issues
// @updateURL    https://raw.githubusercontent.com/Giraffe224/x-original-downloader/main/userscripts/x-media-download.user.js
// @downloadURL  https://raw.githubusercontent.com/Giraffe224/x-original-downloader/main/userscripts/x-media-download.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        GM_xmlhttpRequest
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @connect      video-s.twimg.com
// @run-at       document-end
// ==/UserScript==

(function () {
  'use strict';

  // ================== 配置 ==================

  /** pbs.twimg.com 上「原档」只可能以这几种编码存在 */
  const ORIG_FORMATS = ['jpg', 'png', 'webp'];
  /** 尺寸阶梯，从大到小 */
  const SIZE_NAMES = ['orig', '4096x4096', 'large', 'medium'];
  /** 只用于“连原档都没有”时的降级，会明确告警 */
  const FALLBACK_NAMES = ['4096x4096', 'large'];
  /** 各尺寸档的长边上限，用来判断无损档会不会比原档小 */
  const NAME_MAX_SIDE = { orig: Infinity, '4096x4096': 4096, large: 2048, medium: 1200 };

  /**
   * 'lossless'（默认）：优先 X 的 png 渲染档 —— 它是对母版的无损编码，
   *   比同尺寸的 jpg 档细节多得多（实测 PSNR 差 38~49 dB），代价是体积大 3~5 倍。
   * 'compact'：只要 X 的直接原档（jpg/webp），体积小，但就是 X 自己压过的那份。
   */
  const QUALITY = 'lossless';

  const GAP_MS = 350;

  const log = (...a) => { if (window.__XMDL_DEBUG__) console.log('[xmdl]', ...a); };

  // ================== 网络层 ==================

  /** 优先 GM_xmlhttpRequest（绕开 X 的 CSP），没授权时退回 fetch */
  function gmRequest(o) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: o.method,
        url: o.url,
        headers: o.headers,
        responseType: o.responseType,
        timeout: o.timeout,
        onload: resolve,
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('超时')),
      });
    });
  }

  async function fetchRequest(o) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeout);
    try {
      const res = await fetch(o.url, { method: o.method, headers: o.headers, signal: ctl.signal });
      let payload = null;
      if (o.method !== 'HEAD') {
        payload = o.responseType === 'text' ? await res.text() : await res.blob();
      }
      return { status: res.status, response: payload, responseText: payload };
    } finally {
      clearTimeout(timer);
    }
  }

  const request = typeof GM_xmlhttpRequest === 'function' ? gmRequest : fetchRequest;

  /** 只问状态码：HEAD 不传正文，探测 404/200 很便宜 */
  async function headStatus(url) {
    try {
      const res = await request({ url, method: 'HEAD', responseType: 'text', timeout: 20000 });
      return res.status;
    } catch { return 0; }
  }

  async function getBlob(url) {
    const res = await request({ url, responseType: 'blob', timeout: 180000 });
    if (res.status !== 200 || !res.response) throw new Error('HTTP ' + res.status);
    return res.response;
  }

  async function getText(url) {
    const res = await request({ url, responseType: 'text', timeout: 30000 });
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    return res.responseText;
  }

  // ================== 图片：解析 pbs 地址 ==================

  /**
   * 吃掉 pbs.twimg.com 上三种历史写法：
   *   /media/ID?format=png&name=small
   *   /media/ID.png
   *   /media/ID.png:large
   * 返回 base（不带查询串）+ 声明编码，解析不了就返回 null。
   */
  function parseMedia(url) {
    let u;
    try { u = new URL(url, location.href); } catch { return null; }
    if (!/(^|\.)pbs\.twimg\.com$/i.test(u.hostname)) return null;

    let path = u.pathname;
    let legacyName = '';
    let legacyExt = '';

    const colon = /:([a-z0-9]{1,9})$/i.exec(path);
    if (colon) { legacyName = colon[1]; path = path.slice(0, colon.index); }
    const dot = /\.([a-z0-9]{2,5})$/i.exec(path);
    if (dot) { legacyExt = dot[1]; path = path.slice(0, dot.index); }

    if (!/^\/(media|card_img)\/[\w-]+(\/[\w-]+)?$/.test(path)) return null;

    const declared = String(u.searchParams.get('format') || legacyExt || '').toLowerCase();
    return {
      base: u.origin + path,
      fmt: ORIG_FORMATS.includes(declared) ? declared : 'jpg',
      name: u.searchParams.get('name') || legacyName || '',
    };
  }

  const mediaUrl = (m, fmt, name) => `${m.base}?format=${fmt}&name=${name}`;

  /** 按尺寸阶梯找一个编码下第一个存在的档 */
  async function firstAvailable(base, fmt, names = SIZE_NAMES) {
    for (const name of names) {
      const url = `${base}?format=${fmt}&name=${name}`;
      if (await headStatus(url) === 200) return { url, fmt, name };
    }
    return null;
  }

  /** 从字节头读宽高（PNG / JPEG / WebP），用于比“到底谁像素多” */
  function imageDims(buf) {
    const b = new Uint8Array(buf);
    const be16 = (i) => (b[i] << 8) | b[i + 1];
    const be32 = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

    if (b[0] === 0x89 && b[1] === 0x50) return { w: be32(16), h: be32(20) };      // PNG IHDR
    if (b[0] === 0xFF && b[1] === 0xD8) {                                          // JPEG
      let i = 2;
      while (i < b.length - 9) {
        if (b[i] !== 0xFF) { i++; continue; }
        const mk = b[i + 1];
        if (mk >= 0xC0 && mk <= 0xCF && mk !== 0xC4 && mk !== 0xC8 && mk !== 0xCC) {
          return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
        }
        i += 2 + be16(i + 2);
      }
      return null;
    }
    if (b[0] === 0x52 && b[8] === 0x57) {                                          // RIFF/WEBP
      const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (kind === 'VP8X') {
        return { w: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1, h: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1 };
      }
      if (kind === 'VP8 ') {
        return { w: ((b[26] | (b[27] << 8)) & 0x3FFF), h: ((b[28] | (b[29] << 8)) & 0x3FFF) };
      }
    }
    return null;
  }

  /** 只用 Range 取前 128KB 读宽高，不把 3MB 的 PNG 整个拉下来 */
  async function sniffDims(url) {
    try {
      const res = await request({
        url, responseType: 'blob', timeout: 30000,
        headers: { Range: 'bytes=0-131071' },
      });
      if ((res.status !== 200 && res.status !== 206) || !res.response) return null;
      const head = res.response.slice(0, 131072);
      return imageDims(await head.arrayBuffer());
    } catch { return null; }
  }

  /**
   * 取保真度最高的那一档。
   *
   * 2026-12 实测（以 /media/HZBKs5YacAAmj5E 为例，同一张画）：
   *   jpg + orig      710,294 字节  4096×3123  ← X 自己的有损编码（progressive, 4:2:0, q≈80）
   *   png + 4096x4096 3,146,941 字节  4096×3123  ← 母版的无损渲染（8bit RGB）
   *   两者 PSNR 只 48.8 dB：jpg 档确实丢了一堆细节，而“分辨率完全一样”，
   *   光看宽高永远看不出差别。所以规则是：
   *     1. 原档（name=orig）的编码 = X 实际存的编码，其它 format 的 orig 一律 404；
   *     2. png 档 = 母版无损，同尺寸下比 jpg 档强，优先；
   *     3. 只有“原档比 png 档像素还多”（例如 X 没把 orig 限到 4096）时才舍无损取像素。
   *
   * 返回 { url, fmt, name, tier }：tier = 'lossless' | 'orig' | 'recode'。
   */
  async function resolveImage(m) {
    const order = [m.fmt, ...ORIG_FORMATS.filter((f) => f !== m.fmt)];
    const codes = await Promise.all(order.map((f) => headStatus(mediaUrl(m, f, 'orig'))));
    const hit = codes.indexOf(200);
    const stored = hit >= 0
      ? { url: mediaUrl(m, order[hit], 'orig'), fmt: order[hit], name: 'orig', tier: 'orig' }
      : null;

    // HEAD 全都没回准（0 = 网络错/被拦），就别再猜格式了：直接按声明编码 GET
    // orig —— 它要么是真原档，要么 404 报错，不会静静给个有损副本。
    if (!stored && codes.every((c) => c === 0)) {
      return { url: mediaUrl(m, m.fmt, 'orig'), fmt: m.fmt, name: 'orig', tier: 'orig' };
    }

    // 原档本身就是 PNG，那就是无损档本身，没有更好的了
    if (stored && (QUALITY !== 'lossless' || stored.fmt === 'png')) {
      return { ...stored, tier: stored.fmt === 'png' ? 'lossless' : 'orig' };
    }

    const png = await firstAvailable(m.base, 'png', stored ? SIZE_NAMES.slice(1) : SIZE_NAMES);
    if (png) {
      if (!stored) return { ...png, tier: 'lossless' };
      const dims = await sniffDims(stored.url);
      const longSide = dims ? Math.max(dims.w, dims.h) : 0;
      const pngCap = NAME_MAX_SIDE[png.name] ?? Infinity;
      if (longSide <= pngCap) return { ...png, tier: 'lossless' };
    }
    if (stored) return stored;

    // X 连原档都没留（很旧的图 / 已被清理）—— 只能降级，且要如实汇报
    for (const fmt of order) {
      for (const name of FALLBACK_NAMES) {
        const url = mediaUrl(m, fmt, name);
        if (await headStatus(url) === 200) return { url, fmt, name, tier: 'recode' };
      }
    }
    return null;
  }

  // ================== 视频：找最高档 ==================

  const resOfUrl = (u) => {
    const m = /\/(\d{2,5})x(\d{2,5})\//.exec(u || '');
    return m ? { w: +m[1], h: +m[2], area: +m[1] * +m[2], text: `${m[1]}×${m[2]}` } : null;
  };

  /** 视频 id 从 video 地址里挖 */
  const videoIdOf = (u) => {
    const m = /\/(?:ext_tw_video|amplify_video)\/(\d{10,})\//.exec(u || '');
    return m ? m[1] : '';
  };

  /** 视频 id 从封面缩略图地址里挖（/ext_tw_video_thumb/<id>/pu/img/...） */
  const posterIdOf = (u) => {
    const m = /\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/(\d{10,})\//.exec(u || '');
    return m ? m[1] : '';
  };

  /** X 的播放器会去拉 m3u8 和分段，这些请求都算本页子资源，能从 Resource Timing 里捞到完整地址 */
  function perfVideoUrls(id) {
    const out = [];
    if (!id) return out;
    try {
      for (const e of performance.getEntriesByType('resource')) {
        const n = e.name || '';
        if (!/^https:\/\/video(-s)?\.twimg\.com\//.test(n)) continue;
        if (!n.includes(`/${id}/`)) continue;
        out.push(n);
      }
    } catch { /* 隐私模式可能没有 */ }
    return out;
  }

  /**
   * 从 master playlist 里挑档：先要有声（CODECS 里有 mp4a），再比分辨率，最后比码率。
   * X 的 m3u8 变体基本都指向完整 mp4（音画合一），但 HLS-only 的老片会拆音轨，
   * 那种情况宁可要 720p 有声，也不要 1080p 静音。
   */
  function pickBestVariant(text, baseUrl) {
    const lines = text.split('\n').map((s) => s.trim());
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
      const tag = lines[i];
      const res = /RESOLUTION=(\d+)x(\d+)/.exec(tag);
      const bw = /BANDWIDTH=(\d+)/.exec(tag);
      const codecs = /CODECS="([^"]*)"/.exec(tag);
      let uri = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j] || lines[j].startsWith('#')) continue;
        uri = lines[j];
        break;
      }
      if (!uri) continue;
      const cand = {
        url: new URL(uri, baseUrl).href,
        audio: codecs ? /mp4a|opus|ac-3|ec-3/i.test(codecs[1]) : true,
        area: res ? +res[1] * +res[2] : 0,
        bw: bw ? +bw[1] : 0,
        res: res ? `${res[1]}×${res[2]}` : '',
      };
      if (!best || better(cand, best)) best = cand;
    }
    return best;
  }

  const better = (a, b) =>
    (a.audio !== b.audio) ? a.audio :
    (a.area !== b.area) ? a.area > b.area :
    a.bw > b.bw;

  /**
   * DOM 里的 <video src> 只是当前播放中的一路（常常是 480p 甚至 blob:），
   * 真正的最高档得从 m3u8 里挑。拿不到 m3u8 就老实退回 DOM 那一路。
   */
  async function resolveVideo(src, posterId) {
    const id = videoIdOf(src) || posterId || '';
    const perf = perfVideoUrls(id);

    for (const pl of perf.filter((u) => /\.m3u8(\?|$)/i.test(u))) {
      try {
        const best = pickBestVariant(await getText(pl), pl);
        if (best) return { url: best.url, tier: 'hls', res: best.res };
      } catch (e) { log('m3u8 读取失败', pl, e); }
    }

    // 退而求其次：Resource Timing 里出现过的 mp4 挑分辨率最大的
    let bestUrl = src || '';
    let bestArea = resOfUrl(src)?.area || 0;
    for (const u of perf.filter((x) => /\.mp4(\?|$)/i.test(x))) {
      const r = resOfUrl(u);
      if (r && r.area > bestArea) { bestUrl = u; bestArea = r.area; }
    }
    if (!bestUrl) return null;
    return { url: bestUrl, tier: src ? 'dom' : 'perf', res: resOfUrl(bestUrl)?.text || '' };
  }

  // ================== 样式 ==================

  const style = document.createElement('style');
  style.textContent = `
    .xmdl-host { position: relative; }
    .xmdl-btn {
      position: absolute; top: 8px; right: 8px; z-index: 50;
      display: none; padding: 3px 9px; border: 0; border-radius: 999px;
      cursor: pointer; white-space: nowrap;
      font: 600 12px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #fff; background: rgba(29, 155, 240, .94);
      box-shadow: 0 1px 6px rgba(0, 0, 0, .4);
    }
    .xmdl-host:hover > .xmdl-btn { display: block; }
    .xmdl-btn:hover { background: #1d9bf0; }
    .xmdl-btn[disabled] { opacity: .55; cursor: default; }
    .xmdl-toast {
      position: fixed; left: 50%; bottom: 36px; transform: translateX(-50%);
      z-index: 2147483647; padding: 9px 16px; border-radius: 8px;
      background: rgba(0, 0, 0, .86); color: #fff; max-width: 70vw;
      white-space: pre-line;
      font: 13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
      pointer-events: none;
    }
  `;
  document.documentElement.appendChild(style);

  // ================== 小工具 ==================

  let toastEl = null;
  let toastTimer = 0;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'xmdl-toast';
    }
    toastEl.textContent = msg;
    document.body.appendChild(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.remove(), 7000);
  }

  function extOf(res, kind) {
    if (kind === 'video') return 'mp4';
    return res.fmt === 'jpeg' ? 'jpg' : res.fmt;
  }

  function download(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  }

  /** 图片取尺寸，用来在 toast 里报“到底拿到了多大” */
  async function sizeOf(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      const s = `${bmp.width}×${bmp.height}`;
      bmp.close();
      return s;
    } catch { return null; }
  }

  const kb = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.round(b / 1024)}KB`);

  // ================== 采集 ==================

  function meta(host) {
    const link = host.querySelector('a[href*="/status/"]');
    if (!link) return { handle: 'x', id: String(Date.now()) };
    const href = link.getAttribute('href') || '';
    const m = href.match(/^\/([^/]+)\/status\/(\d+)/u);
    return m ? { handle: m[1], id: m[2] } : { handle: 'x', id: String(Date.now()) };
  }

  /**
   * 从一条推文的容器里收集媒体。
   * 视频封面（ext_tw_video_thumb）本身不是图片，只拿来反查 media id ——
   * MSE 播放时 <video> 只剩 blob:，只能靠这个 id 去 Resource Timing 里找真地址。
   */
  function collect(host) {
    const images = [];
    const videos = [];
    const posters = [];
    const seen = new Set();

    host.querySelectorAll('img').forEach((img) => {
      const src = img.currentSrc || img.src || '';
      if (!src || /profile_images|\/emoji\/|abs\.twimg\.com/.test(src)) return;

      const posterId = posterIdOf(src);
      if (posterId) { posters.push(posterId); return; }

      const m = parseMedia(src);
      if (!m || seen.has(m.base)) return;
      seen.add(m.base);
      images.push(src);
    });

    host.querySelectorAll('video').forEach((v) => {
      let src = v.currentSrc || v.src || '';
      if (!src || src.startsWith('blob:')) {
        const s = v.querySelector('source');
        src = s ? (s.src || '') : src;
      }
      if (src.startsWith('blob:')) src = '';          // MSE 播放时拿不到真地址
      if (src && !/^https:\/\/video(-s)?\.twimg\.com\//.test(src)) src = '';

      const box = v.closest('[data-testid="videoComponent"], [data-testid="videoPlayer"]') || v.parentElement;
      const pImg = box ? box.querySelector('img') : null;
      const posterId = posterIdOf(pImg ? (pImg.currentSrc || pImg.src) : '') || videoIdOf(src);

      const key = src || 'poster:' + posterId;
      if (!src && !posterId) return;
      if (seen.has(key)) return;
      seen.add(key);
      videos.push({ src, posterId });
    });

    // 有封面但没有 <video>（还没挂载）的，只要页面已经请求过它，就还能救回来
    for (const id of [...new Set(posters)]) {
      const key = 'poster:' + id;
      if (seen.has(key) || videos.some((v) => v.posterId === id)) continue;
      if (!perfVideoUrls(id).length) continue;
      seen.add(key);
      videos.push({ src: '', posterId: id });
    }

    return { images, videos };
  }

  // ================== 给每条推文挂按钮 ==================

  /** 下一条（图片或视频），成功返回记录，失败抛错 */
  async function grabImage(job, base) {
    const pm = parseMedia(job.url);
    if (!pm) throw new Error('不是可解析的 pbs 地址');
    const res = await resolveImage(pm);
    if (!res) throw new Error('该图连降级档都取不到');
    const blob = await getBlob(res.url);
    download(blob, `${base}.${extOf(res, 'image')}`);
    return { kind: 'image', tier: res.tier, fmt: res.fmt, bytes: blob.size, dims: await sizeOf(blob) };
  }

  async function grabVideo(job, base) {
    const res = await resolveVideo(job.src, job.posterId);
    if (!res) throw new Error('没找到可用视频地址');
    const blob = await getBlob(res.url);
    download(blob, `${base}_v.mp4`);
    return { kind: 'video', tier: res.tier, res: res.res, bytes: blob.size };
  }

  function decorate(host) {
    if (host.querySelector(':scope > .xmdl-btn')) return;
    // cellInnerDiv 和它的 article 都会被扫到，只给最外层挂一个，免得两个按钮叠一起
    const owner = host.closest('.xmdl-host');
    if (owner && owner !== host) return;
    const { images, videos } = collect(host);
    const total = images.length + videos.length;
    if (!total) return;

    host.classList.add('xmdl-host');

    const btn = document.createElement('button');
    btn.className = 'xmdl-btn';
    btn.type = 'button';
    btn.textContent = '⤓ 下载 ' + total;
    btn.title = `原图 ${images.length} · 视频 ${videos.length}`;

    btn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();

      const media = collect(host);            // 点击时重采，避免懒加载漏图
      const { handle, id } = meta(host);
      const jobs = [
        ...media.images.map((u) => ({ kind: 'image', url: u })),
        ...media.videos.map((v) => ({ kind: 'video', src: v.src, posterId: v.posterId })),
      ];
      if (!jobs.length) { toast('这条推文里没找到可下载的媒体'); return; }

      btn.disabled = true;
      const done = [];

      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        btn.textContent = `下载中 ${i + 1}/${jobs.length}`;
        const base = `${handle}_${id}_${String(done.length + 1).padStart(2, '0')}`;
        try {
          done.push(job.kind === 'image' ? await grabImage(job, base) : await grabVideo(job, base));
          log('ok', job.url || job.src || job.posterId);
        } catch (e) {
          console.warn('[xmdl] 失败', job.url || job.src || job.posterId, e);
          done.push({ kind: job.kind, error: String((e && e.message) || e) });
        }
        await new Promise((r) => setTimeout(r, GAP_MS));
      }

      btn.disabled = false;
      btn.textContent = '⤓ 下载 ' + jobs.length;
      toast(summarize(done, jobs.length));
    });

    host.appendChild(btn);
  }

  function summarize(done, total) {
    const okItems = done.filter((d) => !d.error);
    const fail = done.length - okItems.length;
    const imgs = okItems.filter((d) => d.kind === 'image');
    const vids = okItems.filter((d) => d.kind === 'video');
    const count = (t) => imgs.filter((d) => d.tier === t).length;

    const lines = [`已保存 ${okItems.length}/${total} 个文件`];
    if (imgs.length) {
      const detail = imgs.slice(0, 3).map((d) =>
        `${d.dims || '?'} ${d.fmt.toUpperCase()} ${kb(d.bytes)}`).join(' / ');
      const more = imgs.length > 3 ? ` 等 ${imgs.length} 张` : '';
      lines.push(`图片 ${imgs.length}：${detail}${more}`);
      if (count('lossless')) lines.push(`· 无损档 ${count('lossless')} 张：母版无损编码，体积大是正常的`);
      if (count('orig')) lines.push(`· 原档 ${count('orig')} 张：X 直接存的那份（jpg/webp，已被 X 压过）`);
      if (count('recode')) lines.push('· ⚠️ 降级：X 连原档都没留，拿到的是更小的重编码档');
    }
    if (vids.length) {
      const detail = vids.map((d) => `${d.res || '?'} ${kb(d.bytes)}`).join(' / ');
      lines.push(`视频 ${vids.length}：${detail}${vids.some((d) => d.tier === 'hls') ? '（m3u8 最高档）' : ''}`);
    }
    if (fail) lines.push(`失败 ${fail} 个，原因见控制台`);
    return lines.join('\n');
  }

  // ================== 启动 ==================

  function scan() {
    document.querySelectorAll('[data-testid="cellInnerDiv"], article').forEach(decorate);
  }

  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(scan, 250);
  };

  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  setInterval(scan, 2000);   // 兜底：X 会复用 DOM 节点
  scan();

  // 供本地回归测试调用（浏览器里不影响正常使用）
  window.__XMDL__ = { parseMedia, resolveImage, resolveVideo, pickBestVariant, resOfUrl };
})();
