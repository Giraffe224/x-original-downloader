/**
 * 原图判定回归测试：在 Node 里跑 userscript 的核心逻辑，直接打真实的 pbs.twimg.com。
 *
 *   node tools\verify-orig.mjs
 *
 * 全 ✅ 退出码 0；任何一项变了（X 改规则）退出码 1。
 * 三条长期存在的公开图片：
 *   HUwcJO6WgAAfBCd  X 存的是 jpg，1200×630
 *   HQHf51pW0AEIWOI  X 存的是 png（DOM 里却写成 jpg，最常见的坑）
 *   HZBKs5YacAAmj5E  X 存的是 jpg，4096×3123（实测 jpg 档 710KB / png 档 3.1MB，同尺寸）
 */
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../userscripts/x-media-download.user.js', import.meta.url);
const code = fs.readFileSync(SRC, 'utf8');

// ---- 最小 DOM/GM 桩：只为让 IIFE 跑通并导出 API ----
const noopEl = () => ({
  style: {}, textContent: '', className: '',
  appendChild() {}, remove() {}, addEventListener() {}, querySelector() { return null; },
  querySelectorAll() { return []; }, setAttribute() {}, classList: { add() {} },
});

const sandbox = {
  console,
  URL, Blob, setTimeout, clearTimeout, Promise, Uint8Array,
  performance: { getEntriesByType: () => [] },
  location: { href: 'https://x.com/home' },
  MutationObserver: class { observe() {} },
  setInterval: () => 0,
  document: {
    documentElement: noopEl(),
    body: noopEl(),
    createElement: noopEl,
    querySelectorAll: () => [],
  },
  GM_xmlhttpRequest: (opts) => {
    const t = setTimeout(() => opts.ontimeout && opts.ontimeout(), opts.timeout || 30000);
    fetch(opts.url, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 Chrome/141.0.0.0' }, opts.headers || {}),
    }).then(async (r) => {
      clearTimeout(t);
      if (opts.method === 'HEAD') { opts.onload({ status: r.status }); return; }
      if (opts.responseType === 'text') {
        const txt = await r.text();
        opts.onload({ status: r.status, responseText: txt, response: txt });
      } else {
        opts.onload({ status: r.status, response: new Blob([Buffer.from(await r.arrayBuffer())]) });
      }
    }).catch((e) => { clearTimeout(t); opts.onerror && opts.onerror(e); });
  },
  window: {},
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

const API = sandbox.__XMDL__;
if (!API) { console.error('❌ 脚本没有导出 __XMDL__'); process.exit(1); }

let bad = 0;
const check = (ok, label, extra = '') => {
  if (!ok) bad++;
  console.log(`${ok ? '✅' : '❌'} ${label}${extra ? `\n   ${extra}` : ''}`);
};

const CASES = [
  // [说明, DOM 里能拿到的 URL, 期望编码, 期望 tier]
  ['jpg 存储 → 该拿母版无损 PNG', 'https://pbs.twimg.com/media/HUwcJO6WgAAfBCd?format=jpg&name=small', 'png', 'lossless'],
  ['png 存储（DOM 写成 jpg 也无所谓）', 'https://pbs.twimg.com/media/HQHf51pW0AEIWOI?format=jpg&name=small', 'png', 'lossless'],
  ['png 存储 · legacy .png 写法', 'https://pbs.twimg.com/media/HQHf51pW0AEIWOI.png', 'png', 'lossless'],
  ['png 存储 · legacy .png:large 写法', 'https://pbs.twimg.com/media/HQHf51pW0AEIWOI.png:large', 'png', 'lossless'],
  ['大图 4096×3123 → 不能退回 jpg 档', 'https://pbs.twimg.com/media/HZBKs5YacAAmj5E?format=jpg&name=large', 'png', 'lossless'],
];

for (const [label, url, wantFmt, wantTier] of CASES) {
  const m = API.parseMedia(url);
  const r = m && await API.resolveImage(m);
  check(r && r.fmt === wantFmt && r.tier === wantTier, label,
    `${url}\n   → ${r ? `${r.fmt} / ${r.tier} / ${r.url}` : 'null'}`);
}

// ---- 把“同尺寸不同保真”这件事量化出来 ----
async function grab(u) {
  const res = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const b = Buffer.from(await res.arrayBuffer());
  let dim = '?';
  if (b[0] === 0x89 && b[1] === 0x50) dim = `${b.readUInt32BE(16)}×${b.readUInt32BE(20)}`;
  else if (b[0] === 0xFF && b[1] === 0xD8) {
    let i = 2;
    while (i < b.length - 9) {
      if (b[i] !== 0xFF) { i++; continue; }
      const mk = b[i + 1];
      if (mk >= 0xC0 && mk <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(mk)) {
        dim = `${b.readUInt16BE(i + 7)}×${b.readUInt16BE(i + 5)}`;
        break;
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  } else dim = 'WEBP';
  return { dim, bytes: b.length };
}

const rows = {};
for (const q of ['format=jpg&name=orig', 'format=png&name=4096x4096', 'format=webp&name=4096x4096']) {
  rows[q] = await grab(`https://pbs.twimg.com/media/HZBKs5YacAAmj5E?${q}`);
}
console.log('\n同一张画 HZBKs5YacAAmj5E 的各档（尺寸相同，保真度天差地别）:');
for (const [k, v] of Object.entries(rows)) {
  console.log(`  ${k.padEnd(30)} ${v.dim}  ${(v.bytes / 1024).toFixed(0)} KB`);
}
check(rows['format=jpg&name=orig'].dim === rows['format=png&name=4096x4096'].dim,
  '同尺寸：jpg 原档与 png 母版档像素数一致（所以看分辨率验不出好坏）');
check(rows['format=png&name=4096x4096'].bytes > rows['format=jpg&name=orig'].bytes * 2,
  'png 母版档体积远大于 jpg 档（多出来的就是被 X 丢掉的那部分细节）');

// ---- 视频档位选择 ----
const PLAYLIST_MUXED = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=256000,CODECS="avc1.4d0015,mp4a.40.2",RESOLUTION=480x270
https://video.twimg.com/ext_tw_video/1822871529920614400/pu/vid/avc1/480x270/low.mp4?tag=12
#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=2176000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720
https://video.twimg.com/ext_tw_video/1822871529920614400/pu/vid/avc1/1280x720/high.mp4?tag=12
`;
// HLS-only 老片：1080p 拆掉了音轨，720p 才音画合一
const PLAYLIST_SPLIT = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="avc1.640028",RESOLUTION=1920x1080,AUDIO="aud"
https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/silent.mp4
#EXT-X-STREAM-INF:BANDWIDTH=2176000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720
https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/muxed.mp4
`;

for (const [label, txt, want] of [
  ['m3u8 取最高分辨率', PLAYLIST_MUXED, 'high.mp4'],
  ['1080p 静音 vs 720p 有声', PLAYLIST_SPLIT, 'muxed.mp4'],
  ['媒体分片列表（无 STREAM-INF）', '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\nseg1.m4s\n', null],
]) {
  const r = API.pickBestVariant(txt, 'https://x/pl.m3u8');
  const got = r ? r.url.split('/').pop().split('?')[0] : null;
  check(got === want, label, `→ ${r ? `${r.res} ${r.url}` : 'null'}`);
}

// 无 m3u8 时回退到 DOM 那一路
const v = await API.resolveVideo(
  'https://video.twimg.com/ext_tw_video/1822871529920614400/pu/vid/avc1/720x1280/9lpfvum_FOU0rwEA.mp4?tag=12',
  '1822871529920614400');
check(v && v.tier === 'dom' && v.res === '720×1280', '无 m3u8 时回退 DOM 档', v && v.url);

// 非 pbs 地址不应被当成图片解析
for (const u of [
  'https://pbs.twimg.com/profile_images/1/x.jpg',
  'https://example.com/media/AB',
  'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/x.jpg',
]) {
  check(API.parseMedia(u) === null, `忽略非媒体地址 ${u}`);
}

console.log(bad ? `\n❌ ${bad} 项不符` : '\n✅ 全部通过');
process.exit(bad ? 1 : 0);
