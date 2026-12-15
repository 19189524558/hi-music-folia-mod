// 项目/hi-music-folia-mod/mod/client.mjs
// hi-music 音源（Folium 2）的 client 入口。
// 纯 ESM、自包含、无第三方依赖；不直接联网，所有网络请求都经 folium.rpc 交给 main。

const SOURCE_ID = 'main';
const PROVIDER_ID = 'folium.hi-music.main';
const PAGE_WINDOW = 50;
const ALBUM_SONG_LIMIT = 500;
const PLAYLIST_SONG_LIMIT = 1000;
// 详情只取一个小窗口：hi-music 的 album/playlist 接口每次从第一首开始返回，
// 窗口越小、越不容易触发上游翻页超时；拿到的条数少于窗口时说明已经拿到全部。
const CATALOG_DETAIL_WINDOW = 50;
const AUDIO_QUALITIES = ['standard', 'high', 'lossless'];

const ERROR_CODES = new Set([
  'auth-required',
  'unsupported',
  'not-public',
  'unavailable',
  'not-playable',
  'preview-only',
  'subscription-required',
  'region-restricted',
  'network',
  'invalid-response',
]);


/** 数据形状不对时抛的错（调用方再换成 folium.sources.error）。 */
class DataError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DataError';
    this.code = 'invalid-response';
  }
}

const record = (value) => (
  value && typeof value === 'object' && !Array.isArray(value) ? value : {}
);
const text = (value) => (value == null ? '' : String(value));
const cleanSongId = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const id = String(value).trim();
  return /^\d+$/.test(id) ? id : '';
};

function normalizeCoverUrl(value) {
  let url = text(value).trim();
  if (!url) return '';
  if (url.startsWith('//')) url = `https:${url}`;
  return url.replace(/^http:\/\//i, 'https://');
}

function durationMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : 0;
  }
  const raw = text(value).trim();
  if (!raw) return 0;
  const numeric = Number(raw);
  if (Number.isFinite(numeric)) return numeric > 0 ? Math.round(numeric * 1000) : 0;
  const match = /^(\d+):(\d{1,2})(?:\.(\d+))?$/.exec(raw);
  if (!match) return 0;
  const seconds = Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || '0'}`);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}

/** 从 raw.minfo / hasSQ / hasLossless 判断这首歌有没有 FLAC 资源。 */
function rawHasFlac(raw) {
  const item = record(raw);
  if (item.hasSQ === true || item.hasLossless === true) return true;
  if (Array.isArray(item.minfo)) {
    return item.minfo.some((entry) => entry && text(entry.format).toLowerCase() === 'flac');
  }
  if (typeof item.minfo === 'string') {
    return /(?:^|[;,])\s*format\s*:\s*flac\b/i.test(item.minfo);
  }
  return false;
}

/** 有 id 就能在 catalog 里打开；没 id 的 artist/album 标 ref:false。 */
function namedRef(id, name) {
  const refId = text(id).trim();
  const label = text(name).trim();
  return {
    id: refId,
    name: label,
    ...(refId ? {} : { ref: false }),
  };
}

function normalizeSong(raw) {
  const item = record(raw);
  const id = text(item.id ?? item.rid ?? item.musicrid).trim();
  if (!id) throw new DataError('hi-music 歌曲缺少 id');
  const title = text(item.name ?? item.title).trim() || '未知歌曲';
  const artistName = text(item.artist ?? item.aartist).trim() || '未知歌手';
  const albumName = text(item.album_name ?? item.album).trim();
  const albumId = text(item.album_id ?? item.albumid).trim();
  const coverUrl = normalizeCoverUrl(item.pic_url ?? item.pic);
  const duration = durationMs(item.duration);

  const song = {
    id,
    title,
    artists: [{ id: '', name: artistName, ref: false }],
    data: { hasFlac: rawHasFlac(item) },
  };
  if (albumName || albumId) {
    const album = namedRef(albumId, albumName || '未知专辑');
    if (coverUrl) album.coverUrl = coverUrl;
    song.album = album;
  }
  if (coverUrl) song.coverUrl = coverUrl;
  if (duration > 0) song.durationMs = duration;
  return song;
}

/** 列表里的坏条目跳过；整页都解析不了才算 invalid-response。 */
function normalizeSongs(rawList) {
  if (!Array.isArray(rawList)) throw new DataError('hi-music 歌曲列表格式不正确');
  const songs = [];
  for (const raw of rawList) {
    try {
      songs.push(normalizeSong(raw));
    } catch {
      // 跳过单条坏数据
    }
  }
  if (rawList.length > 0 && songs.length === 0) {
    throw new DataError('hi-music 歌曲列表无法解析');
  }
  return songs;
}

/** 把 Folia 的 limit/offset 落到一个已取回的全量列表上。 */
function slicePage(items, total, limit, offset) {
  const safeItems = Array.isArray(items) ? items : [];
  const numericTotal = Number(total);
  const knownTotal = Number.isFinite(numericTotal) && numericTotal >= 0;
  const safeLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 0;
  const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
  const pageItems = safeItems.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + pageItems.length;
  const hasMore = knownTotal
    ? nextOffset < Math.floor(numericTotal)
    : safeOffset + safeLimit < safeItems.length;
  return {
    items: pageItems,
    ...(knownTotal ? { total: Math.floor(numericTotal) } : {}),
    hasMore,
    nextOffset,
  };
}

/** 目录曲目分页：只向后端取到 offset+limit 的前缀，再切片；不拉整张歌单。 */
function normalizePageArgs(limit, offset) {
  const safeLimit = limit == null
    ? 50
    : (Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 50);
  const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
  return { safeLimit, safeOffset };
}

function prefixPage(songs, window, limit, offset, maxLimit) {
  const items = songs.slice(offset, offset + limit);
  const reachedEnd = songs.length < window;
  const atCap = window >= maxLimit;
  const page = {
    items,
    hasMore: !reachedEnd && !atCap,
    nextOffset: offset + items.length,
  };
  if (reachedEnd) page.total = songs.length;
  return page;
}

// 酷我图片 URL 的公开规律：https://img<n>.kuwo.cn/star/<kind>/<width>/<rest>，
// kind 为 albumcover 或 starheads。下面按主机标签与路径分段解析、独立实现尺寸改写。
const COVER_HOSTS = ['*.kuwo.cn'];

function digitsOnly(value) {
  if (!value) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function imageLabel(label) {
  if (!label.startsWith('img')) return false;
  const tail = label.slice(3);
  return tail === '' || digitsOnly(tail);
}

function imageHostOk(hostname) {
  const labels = String(hostname || '').toLowerCase().split('.');
  const count = labels.length;
  if (count < 3 || labels[count - 2] !== 'kuwo' || labels[count - 1] !== 'cn') return false;
  if (!imageLabel(labels[0])) return false;
  if (count === 3) return true;
  return count === 4 && (labels[1] === 'kwcdn' || labels[1] === 'sycdn');
}

function imagePathParts(pathname) {
  const pieces = String(pathname || '').split('/');
  if (pieces.length < 5) return null;
  if (pieces[0] !== '' || pieces[1] !== 'star') return null;
  if (pieces[2] !== 'albumcover' && pieces[2] !== 'starheads') return null;
  if (!digitsOnly(pieces[3])) return null;
  return { kind: pieces[2], widthText: pieces[3], rest: pieces.slice(4).join('/') };
}

function readImageUrl(url) {
  if (!(url instanceof URL) || !imageHostOk(url.hostname)) return null;
  const parts = imagePathParts(url.pathname);
  return parts ? { ...parts, source: url } : null;
}

function writeImageWidth(location, width) {
  const tail = location.rest ? `/${location.rest}` : '/';
  location.source.pathname = `/star/${location.kind}/${width}${tail}`;
  return location.source.toString();
}

function widthNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** covers@1：酷我封面尺寸规则（240 / 800 / 1200）的独立实现。 */
const covers = {
  hosts: COVER_HOSTS,
  sized(url, size) {
    const location = readImageUrl(url);
    if (!location) return null;
    const wanted = Number(size);
    if (!Number.isFinite(wanted) || wanted <= 0) return null;
    let width;
    if (wanted <= 256) width = 240;
    else if (wanted <= 800) width = 800;
    else width = Math.min(wanted, 1200);
    return writeImageWidth(location, width);
  },
  identity(url) {
    const location = readImageUrl(url);
    if (!location) return null;
    return `hi-music:cover:${location.kind}:${location.rest}`;
  },
  original(url) {
    const location = readImageUrl(url);
    if (!location) return null;
    const current = widthNumber(location.widthText);
    return writeImageWidth(location, Math.max(1200, current ?? 1200));
  },
  requestedSize(url) {
    const location = readImageUrl(url);
    return location ? widthNumber(location.widthText) : undefined;
  },
};

/** 以实际返回的 format/bitrate 判定音质；绝不把 128k 说成无损。 */
function audioQualityOf(format, bitrate) {
  const kind = text(format).toLowerCase();
  const rate = Number(bitrate);
  const knownRate = Number.isFinite(rate) ? rate : 0;
  if (kind === 'flac') return 'lossless';
  if (kind === 'mp3' && knownRate >= 256) return 'high';
  return 'standard';
}

function normalizeRequestedQuality(quality) {
  if (AUDIO_QUALITIES.includes(quality)) return quality;
  if (quality === 'ultra' || quality === 'hires') return 'lossless';
  return 'high';
}

/** 歌词字段兼容字符串与对象两种形态。 */
function lyricTextOf(data) {
  if (data == null) return null;
  if (typeof data === 'string') return data;
  if (typeof data === 'object' && !Array.isArray(data)) {
    for (const key of ['lrc', 'lyric', 'lyrics', 'text', 'content']) {
      if (typeof data[key] === 'string') return data[key];
    }
  }
  throw new DataError('hi-music 歌词格式不正确');
}

function parseReleaseDate(value) {
  const raw = text(value).trim();
  if (!raw) return null;
  let parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  const match = /^(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?/.exec(raw);
  if (!match) return null;
  parsed = Date.UTC(
    Number(match[1]),
    match[2] ? Number(match[2]) - 1 : 0,
    match[3] ? Number(match[3]) : 1,
  );
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeAlbumDetail(data, fallbackId, options = {}) {
  const payload = record(data);
  const info = record(payload.info);
  const list = Array.isArray(payload.list) ? payload.list : [];
  const first = record(list[0]);
  const name = text(info.name ?? first.album_name).trim() || '未知专辑';
  const artistName = text(info.artist ?? first.artist).trim();
  const coverUrl = normalizeCoverUrl(info.pic ?? first.pic_url);
  const collection = {
    id: text(fallbackId),
    type: 'album',
    name,
  };
  if (artistName) collection.artists = [{ id: '', name: artistName, ref: false }];
  if (coverUrl) collection.coverUrl = coverUrl;
  const description = text(info.desc).trim();
  if (description) collection.description = description;
  const publishedAt = parseReleaseDate(info.releaseDate);
  if (publishedAt != null) collection.publishedAt = publishedAt;
  const playCount = Number(info.playCnt);
  if (Number.isFinite(playCount) && playCount > 0) collection.playCount = Math.floor(playCount);
  if (options.complete !== false) {
    const count = Number(info.count);
    collection.trackCount = Number.isFinite(count) && count >= 0 ? Math.floor(count) : list.length;
  }
  return collection;
}

function normalizePlaylistDetail(data, fallbackId, options = {}) {
  const payload = record(data);
  const info = record(payload.info);
  const list = Array.isArray(payload.list) ? payload.list : [];
  const first = record(list[0]);
  const hostCollection = record(options.collection);
  const hostName = text(hostCollection.name).trim();
  const collection = {
    id: text(fallbackId),
    type: 'playlist',
    name: text(info.name).trim() || hostName || `酷我歌单 ${fallbackId}`,
  };
  const hostCover = normalizeCoverUrl(hostCollection.coverUrl);
  const hostDescription = text(hostCollection.description).trim();
  const coverUrl = normalizeCoverUrl(info.pic ?? info.cover) || hostCover || normalizeCoverUrl(first.pic_url);
  if (coverUrl) collection.coverUrl = coverUrl;
  const description = text(info.desc ?? info.description).trim() || hostDescription;
  if (description) collection.description = description;
  if (options.complete !== false) {
    const count = Number(info.count);
    collection.trackCount = Number.isFinite(count) && count >= 0 ? Math.floor(count) : list.length;
  }
  return collection;
}

function normalizePlaylistSummary(raw) {
  const item = record(raw);
  const id = text(item.id).trim();
  if (!id) return null;
  const name = text(item.name).trim() || `酷我歌单 ${id}`;
  const collection = { id, type: 'playlist', name };
  const coverUrl = normalizeCoverUrl(item.coverUrl ?? item.cover ?? item.pic);
  if (coverUrl) collection.coverUrl = coverUrl;
  const trackCount = Number(item.trackCount);
  if (Number.isFinite(trackCount) && trackCount >= 0) collection.trackCount = Math.floor(trackCount);
  const description = text(item.description).trim();
  if (description) collection.description = description;
  const creator = text(item.creator).trim();
  if (creator) collection.creator = { id: '', name: creator };
  return collection;
}

function normalizeAlbumSummary(raw) {
  const item = record(raw);
  const id = text(item.id).trim();
  if (!id) return null;
  const name = text(item.name).trim() || `酷我专辑 ${id}`;
  const collection = { id, type: 'album', name };
  const coverUrl = normalizeCoverUrl(item.coverUrl ?? item.cover ?? item.pic);
  if (coverUrl) collection.coverUrl = coverUrl;
  const trackCount = Number(item.trackCount);
  if (Number.isFinite(trackCount) && trackCount >= 0) collection.trackCount = Math.floor(trackCount);
  const artist = text(item.artist).trim();
  if (artist) collection.artists = [{ id: '', name: artist, ref: false }];
  return collection;
}

function mountHome(folium, container, ctx, rpc) {
  const doc = container.ownerDocument || document;
  const root = doc.createElement('div');
  root.className = 'hm-home';
  root.style.cssText = 'height:100%;overflow:auto;box-sizing:border-box;padding:26px 30px 40px;font-family:inherit;';
  const applyTheme = () => {
    const theme = (() => {
      try { return ctx && typeof ctx.getTheme === 'function' ? ctx.getTheme() : null; } catch { return null; }
    })() || {};
    root.style.setProperty('--hm-text', theme.primaryColor || '#f2f4f8');
    root.style.setProperty('--hm-dim', theme.secondaryColor || 'rgba(255,255,255,.62)');
    root.style.setProperty('--hm-accent', theme.accentColor || '#6aa8ff');
  };
  applyTheme();
  let stopTheme = null;
  try {
    if (ctx && typeof ctx.onChange === 'function') stopTheme = ctx.onChange(applyTheme);
  } catch { /* 主题变化监听失败不影响页面 */ }

  const style = doc.createElement('style');
  style.textContent = `
    .hm-home { color: var(--hm-text); }
    .hm-home * { box-sizing: border-box; }
    .hm-home .hm-head { display:flex; align-items:flex-end; gap:14px; flex-wrap:wrap; margin-bottom:6px; }
    .hm-home h1 { margin:0; font-size:28px; letter-spacing:.02em; font-weight:700; }
    .hm-home .hm-badge { color:var(--hm-accent); font-size:12px; padding:3px 8px; border:1px solid color-mix(in srgb, var(--hm-accent) 35%, transparent); border-radius:999px; margin-bottom:5px; }
    .hm-home .hm-sub { margin:0 0 18px; color:var(--hm-dim); font-size:13px; line-height:1.7; }
    .hm-home .hm-search { display:flex; gap:10px; max-width:820px; margin-bottom:12px; }
    .hm-home .hm-input { flex:1; min-width:0; height:42px; padding:0 14px; border-radius:10px; border:1px solid rgba(127,127,127,.3); background:rgba(127,127,127,.08); color:var(--hm-text); outline:none; font:inherit; font-size:14px; }
    .hm-home .hm-input:focus { border-color:var(--hm-accent); box-shadow:0 0 0 3px color-mix(in srgb, var(--hm-accent) 16%, transparent); }
    .hm-home .hm-btn { height:42px; padding:0 18px; border-radius:10px; border:1px solid transparent; background:var(--hm-accent); color:#061018; font:inherit; font-size:13px; font-weight:700; cursor:pointer; }
    .hm-home .hm-btn:disabled { opacity:.55; cursor:default; }
    .hm-home .hm-chips { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:20px; }
    .hm-home .hm-chip { height:29px; padding:0 11px; border-radius:999px; border:1px solid rgba(127,127,127,.25); background:rgba(127,127,127,.06); color:var(--hm-dim); font:inherit; font-size:12px; cursor:pointer; }
    .hm-home .hm-chip:hover { color:var(--hm-text); border-color:var(--hm-accent); }
    .hm-home .hm-section { display:flex; align-items:center; justify-content:space-between; gap:12px; margin:0 0 12px; max-width:1200px; }
    .hm-home .hm-section h2 { margin:0; font-size:17px; font-weight:700; }
    .hm-home .hm-reset { height:28px; padding:0 10px; border-radius:8px; border:1px solid rgba(127,127,127,.25); background:transparent; color:var(--hm-dim); font:inherit; font-size:11px; cursor:pointer; }
    .hm-home .hm-reset:hover { color:var(--hm-text); border-color:var(--hm-accent); }
    .hm-home .hm-status { min-height:20px; margin:0 0 8px; color:var(--hm-dim); font-size:12px; }
    .hm-home .hm-status.hm-err { color:#ff8a8a; }
    .hm-home .hm-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(180px,1fr)); gap:16px; max-width:1200px; }
    .hm-home .hm-card { display:flex; flex-direction:column; gap:8px; padding:0; border:0; background:transparent; color:var(--hm-text); text-align:left; cursor:pointer; font:inherit; }
    .hm-home .hm-card:hover .hm-card-cover { transform:translateY(-2px); }
    .hm-home .hm-card:hover .hm-card-title { color:var(--hm-accent); }
    .hm-home .hm-card-cover { position:relative; aspect-ratio:1/1; width:100%; overflow:hidden; border-radius:10px; background:rgba(127,127,127,.12); transition:transform .18s ease; }
    .hm-home .hm-card-cover img { width:100%; height:100%; object-fit:cover; display:block; }
    .hm-home .hm-card-cover .hm-cover-empty { width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:var(--hm-accent); font-size:28px; font-weight:700; }
    .hm-home .hm-count { position:absolute; left:8px; right:8px; bottom:8px; display:flex; align-items:center; justify-content:space-between; gap:6px; padding:4px 7px; border-radius:6px; background:rgba(0,0,0,.58); color:#fff; font-size:10px; line-height:1.2; }
    .hm-home .hm-card-title { font-size:13px; font-weight:600; line-height:1.45; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; min-height:37px; }
    .hm-home .hm-card-meta { color:var(--hm-dim); font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .hm-home .hm-detail { max-width:1200px; }
    .hm-home .hm-back { height:32px; padding:0 11px; border-radius:8px; border:1px solid rgba(127,127,127,.25); background:transparent; color:var(--hm-dim); font:inherit; font-size:12px; cursor:pointer; margin-bottom:18px; }
    .hm-home .hm-back:hover { color:var(--hm-text); border-color:var(--hm-accent); }
    .hm-home .hm-detail-head { display:flex; gap:20px; align-items:flex-start; margin-bottom:18px; }
    .hm-home .hm-detail-cover { width:170px; height:170px; flex:0 0 auto; border-radius:12px; object-fit:cover; background:rgba(127,127,127,.12); }
    .hm-home .hm-detail-cover.hm-cover-empty { display:flex; align-items:center; justify-content:center; color:var(--hm-accent); font-size:40px; font-weight:700; }
    .hm-home .hm-detail-info { min-width:0; padding-top:4px; }
    .hm-home .hm-detail-info h2 { margin:0 0 8px; font-size:22px; line-height:1.35; }
    .hm-home .hm-detail-meta { color:var(--hm-dim); font-size:12px; line-height:1.7; margin-bottom:8px; }
    .hm-home .hm-detail-desc { color:var(--hm-dim); font-size:12px; line-height:1.75; margin:0; max-width:680px; }
    .hm-home .hm-list { max-width:1200px; display:flex; flex-direction:column; }
    .hm-home .hm-row { display:flex; align-items:center; gap:12px; padding:8px 6px; border-bottom:1px solid rgba(127,127,127,.13); cursor:pointer; border-radius:7px; }
    .hm-home .hm-row:hover { background:rgba(127,127,127,.07); }
    .hm-home .hm-no { width:26px; text-align:right; color:var(--hm-dim); font-size:11px; font-variant-numeric:tabular-nums; }
    .hm-home .hm-cover { width:42px; height:42px; flex:0 0 auto; border-radius:6px; object-fit:cover; background:rgba(127,127,127,.12); }
    .hm-home .hm-cover.hm-empty { display:flex; align-items:center; justify-content:center; color:var(--hm-accent); font-weight:700; font-size:15px; }
    .hm-home .hm-main { min-width:0; flex:1; }
    .hm-home .hm-title { font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .hm-home .hm-meta { margin-top:3px; color:var(--hm-dim); font-size:11.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .hm-home .hm-dur { flex:0 0 auto; color:var(--hm-dim); font-size:11px; font-variant-numeric:tabular-nums; }
    .hm-home .hm-play { flex:0 0 auto; height:30px; padding:0 12px; border-radius:8px; border:1px solid rgba(127,127,127,.25); background:transparent; color:var(--hm-text); font:inherit; font-size:12px; cursor:pointer; }
    .hm-home .hm-play:hover { border-color:var(--hm-accent); color:var(--hm-accent); }
    @media (max-width: 720px) {
      .hm-home { padding:20px 18px 32px; }
      .hm-home .hm-grid { grid-template-columns:repeat(auto-fill,minmax(145px,1fr)); gap:12px; }
      .hm-home .hm-detail-head { flex-direction:column; }
      .hm-home .hm-detail-cover { width:140px; height:140px; }
    }
  `;
  root.appendChild(style);

  const head = doc.createElement('div');
  head.className = 'hm-head';
  const h1 = doc.createElement('h1');
  h1.textContent = 'hi-music';
  const badge = doc.createElement('span');
  badge.className = 'hm-badge';
  badge.textContent = '酷我曲库';
  head.append(h1, badge);
  const sub = doc.createElement('p');
  sub.className = 'hm-sub';
  sub.textContent = '推荐歌单、搜歌单、进歌单点歌；封面和歌曲都在这个页签里。';
  root.append(head, sub);

  const browse = doc.createElement('div');
  const form = doc.createElement('form');
  form.className = 'hm-search';
  const input = doc.createElement('input');
  input.className = 'hm-input';
  input.type = 'search';
  input.placeholder = '搜歌单，比如 周杰伦、华语、伤感…';
  input.setAttribute('aria-label', '搜索歌单');
  input.autocomplete = 'off';
  const searchBtn = doc.createElement('button');
  searchBtn.className = 'hm-btn';
  searchBtn.type = 'submit';
  searchBtn.textContent = '搜歌单';
  form.append(input, searchBtn);

  const chips = doc.createElement('div');
  chips.className = 'hm-chips';
  for (const word of ['周杰伦', '孙燕姿', '华语', '流行', '伤感']) {
    const chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = 'hm-chip';
    chip.textContent = word;
    chip.addEventListener('click', () => {
      input.value = word;
      void searchPlaylists(word);
    });
    chips.appendChild(chip);
  }

  const section = doc.createElement('div');
  section.className = 'hm-section';
  const sectionTitle = doc.createElement('h2');
  sectionTitle.textContent = '推荐歌单';
  const reset = doc.createElement('button');
  reset.type = 'button';
  reset.className = 'hm-reset';
  reset.textContent = '返回推荐';
  reset.hidden = true;
  reset.addEventListener('click', () => {
    input.value = '';
    void loadHome();
  });
  section.append(sectionTitle, reset);

  const browseStatus = doc.createElement('p');
  browseStatus.className = 'hm-status';
  browseStatus.textContent = '正在加载推荐歌单…';
  const grid = doc.createElement('div');
  grid.className = 'hm-grid';
  browse.append(form, chips, section, browseStatus, grid);

  const detail = doc.createElement('div');
  detail.className = 'hm-detail';
  detail.hidden = true;
  const back = doc.createElement('button');
  back.type = 'button';
  back.className = 'hm-back';
  back.textContent = '← 返回歌单';
  const detailHead = doc.createElement('div');
  detailHead.className = 'hm-detail-head';
  const detailCover = doc.createElement('div');
  detailCover.className = 'hm-detail-cover hm-cover-empty';
  detailCover.textContent = 'H';
  const detailInfo = doc.createElement('div');
  detailInfo.className = 'hm-detail-info';
  const detailTitle = doc.createElement('h2');
  detailTitle.textContent = '';
  const detailMeta = doc.createElement('div');
  detailMeta.className = 'hm-detail-meta';
  const detailDesc = doc.createElement('p');
  detailDesc.className = 'hm-detail-desc';
  detailInfo.append(detailTitle, detailMeta, detailDesc);
  detailHead.append(detailCover, detailInfo);
  const detailStatus = doc.createElement('p');
  detailStatus.className = 'hm-status';
  const detailList = doc.createElement('div');
  detailList.className = 'hm-list';
  detail.append(back, detailHead, detailStatus, detailList);
  root.append(browse, detail);

  const controller = new AbortController();
  let homeItems = [];
  let query = '';
  let searchSeq = 0;
  let detailSeq = 0;

  function setBrowseStatus(value, isError = false) {
    browseStatus.textContent = value;
    browseStatus.className = 'hm-status' + (isError ? ' hm-err' : '');
  }
  function setDetailStatus(value, isError = false) {
    detailStatus.textContent = value;
    detailStatus.className = 'hm-status' + (isError ? ' hm-err' : '');
  }
  function formatCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 10000) return (Math.round(n / 1000) / 10).toFixed(1).replace(/\.0$/, '') + '万';
    return String(Math.floor(n));
  }
  function fmtDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds)));
    const m = Math.floor(total / 60);
    const s = String(total % 60).padStart(2, '0');
    return m + ':' + s;
  }
  function makeCover(url, className) {
    if (url) {
      const img = doc.createElement('img');
      img.className = className;
      img.src = url;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        const empty = doc.createElement('span');
        empty.className = className + (className === 'hm-detail-cover' ? ' hm-cover-empty' : ' hm-cover-empty');
        empty.textContent = 'H';
        img.replaceWith(empty);
      });
      return img;
    }
    const empty = doc.createElement('span');
    empty.className = className + (className === 'hm-detail-cover' ? ' hm-cover-empty' : ' hm-cover-empty');
    empty.textContent = 'H';
    return empty;
  }

  function renderGrid(items) {
    grid.replaceChildren();
    for (const item of items) {
      const card = doc.createElement('button');
      card.type = 'button';
      card.className = 'hm-card';
      card.setAttribute('aria-label', item.name);
      const cover = doc.createElement('div');
      cover.className = 'hm-card-cover';
      cover.appendChild(makeCover(item.coverUrl, ''));
      const count = doc.createElement('span');
      count.className = 'hm-count';
      const countText = formatCount(item.playCount);
      count.textContent = (countText ? countText + ' 播放' : '') + (item.trackCount ? (countText ? ' · ' : '') + item.trackCount + ' 首' : '');
      if (count.textContent) cover.appendChild(count);
      const title = doc.createElement('div');
      title.className = 'hm-card-title';
      title.textContent = item.name;
      const meta = doc.createElement('div');
      meta.className = 'hm-card-meta';
      meta.textContent = item.creator || '酷我歌单';
      card.append(cover, title, meta);
      card.addEventListener('click', () => { void openDetail(item); });
      grid.appendChild(card);
    }
  }

  async function loadHome() {
    const my = ++searchSeq;
    query = '';
    homeItems = [];
    reset.hidden = true;
    input.value = '';
    sectionTitle.textContent = '推荐歌单';
    grid.replaceChildren();
    setBrowseStatus('正在加载推荐歌单…');
    try {
      const data = await rpc('homePlaylists', {});
      if (my !== searchSeq) return;
      const list = Array.isArray(data && data.list) ? data.list : [];
      homeItems = list;
      renderGrid(list);
      setBrowseStatus(list.length ? '点歌单封面进入歌单，再点歌曲播放。' : '暂时没有拿到推荐歌单，点上面的搜索词试试。');
    } catch (e) {
      if (my !== searchSeq) return;
      if (e && e.name === 'AbortError') return;
      setBrowseStatus('推荐歌单加载失败：' + (e && e.message ? e.message : e) + '。可以点上面的搜索词或再试一次。', true);
    }
  }

  async function searchPlaylists(textValue) {
    const keyword = String(textValue || '').trim();
    if (!keyword) {
      input.focus();
      return;
    }
    const my = ++searchSeq;
    query = keyword;
    reset.hidden = false;
    sectionTitle.textContent = '搜索「' + keyword + '」';
    grid.replaceChildren();
    searchBtn.disabled = true;
    setBrowseStatus('正在搜索歌单…');
    try {
      const data = await rpc('searchPlaylists', { keyword, page: 1, size: 30 });
      if (my !== searchSeq) return;
      const list = Array.isArray(data && data.list) ? data.list : [];
      renderGrid(list);
      setBrowseStatus(list.length ? '找到 ' + list.length + ' 个歌单，点封面进入。' : '没有找到相关歌单，换个词试试。');
    } catch (e) {
      if (my !== searchSeq) return;
      if (e && e.name === 'AbortError') return;
      setBrowseStatus('歌单搜索失败：' + (e && e.message ? e.message : e), true);
    } finally {
      if (my === searchSeq) searchBtn.disabled = false;
    }
  }

  function closeDetail() {
    detailSeq += 1;
    detail.hidden = true;
    browse.hidden = false;
  }

  async function playSong(song) {
    setDetailStatus('正在准备播放：' + song.name + '…');
    try {
      const resolved = await folium.omni.resolveSongs([{ source: PROVIDER_ID, id: song.id }], { signal: controller.signal });
      const hit = Array.isArray(resolved) ? resolved[0] : null;
      if (!hit || hit.status !== 'found') {
        setDetailStatus('这首歌暂时无法播放：' + (hit && hit.code ? hit.code : 'not-found'), true);
        return;
      }
      const ok = await folium.playback.playSong(hit.song);
      if (ok === false) setDetailStatus('这首歌现在播不了，可能需要在音源设置里重新启用 hi-music。', true);
      else setDetailStatus('正在播放：' + song.name);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      setDetailStatus('播放失败：' + (e && e.message ? e.message : e), true);
    }
  }

  function makeSongRow(song, index) {
    const row = doc.createElement('div');
    row.className = 'hm-row';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', '播放 ' + song.name);
    const no = doc.createElement('span');
    no.className = 'hm-no';
    no.textContent = String(index + 1).padStart(2, '0');
    const cover = makeCover(song.pic_url, 'hm-cover');
    const main = doc.createElement('div');
    main.className = 'hm-main';
    const title = doc.createElement('div');
    title.className = 'hm-title';
    title.textContent = song.name;
    const meta = doc.createElement('div');
    meta.className = 'hm-meta';
    meta.textContent = [song.artist, song.album_name].filter(Boolean).join(' · ');
    main.append(title, meta);
    const dur = doc.createElement('span');
    dur.className = 'hm-dur';
    dur.textContent = fmtDuration(song.duration);
    const play = doc.createElement('button');
    play.type = 'button';
    play.className = 'hm-play';
    play.textContent = '播放';
    const playIt = () => { void playSong(song); };
    play.addEventListener('click', (event) => { event.stopPropagation(); playIt(); });
    row.addEventListener('click', playIt);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); playIt(); }
    });
    row.append(no, cover, main, dur, play);
    return row;
  }

  async function openDetail(item) {
    const my = ++detailSeq;
    browse.hidden = true;
    detail.hidden = false;
    detailTitle.textContent = item.name;
    detailMeta.textContent = [item.creator, item.trackCount ? item.trackCount + ' 首' : ''].filter(Boolean).join(' · ');
    detailDesc.textContent = item.description || '点歌曲行或「播放」即可在 Folia 里播放。';
    detailList.replaceChildren();
    setDetailStatus('正在读取歌单…');
    const oldCover = detailHead.querySelector('.hm-detail-cover, .hm-cover-empty');
    if (oldCover) oldCover.replaceWith(makeCover(item.coverUrl, 'hm-detail-cover'));
    try {
      const data = await rpc('playlistFast', { id: item.id, song_num: 500 });
      if (my !== detailSeq) return;
      const info = (data && data.info) || {};
      const list = Array.isArray(data && data.list) ? data.list : [];
      if (info.name) detailTitle.textContent = info.name;
      if (info.coverUrl) {
        const current = detailHead.querySelector('.hm-detail-cover');
        const next = makeCover(info.coverUrl, 'hm-detail-cover');
        if (current) current.replaceWith(next);
      }
      detailMeta.textContent = [
        info.creator || item.creator,
        (info.trackCount || list.length) ? (info.trackCount || list.length) + ' 首' : '',
      ].filter(Boolean).join(' · ');
      if (info.description) detailDesc.textContent = info.description;
      if (!list.length) {
        setDetailStatus('这个歌单暂时没有可播放的歌曲。');
        return;
      }
      list.forEach((song, index) => detailList.appendChild(makeSongRow(song, index)));
      setDetailStatus('共 ' + list.length + ' 首；点歌曲行或「播放」，会先解析再播放。');
    } catch (e) {
      if (my !== detailSeq) return;
      if (e && e.name === 'AbortError') return;
      setDetailStatus('歌单读取失败：' + (e && e.message ? e.message : e), true);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void searchPlaylists(input.value);
  });
  back.addEventListener('click', closeDetail);

  container.replaceChildren(root);
  void loadHome();
  return () => {
    controller.abort();
    try { if (stopTheme) stopTheme(); } catch { /* 忽略 */ }
    try { container.replaceChildren(); } catch { /* 忽略 */ }
  };
}

/** 默认导出：在第一个 await 之前完成注册。 */
export default function activate(folium) {
  const sources = folium.sources;
  const shortName = folium.i18n ? folium.i18n.key('name.short') : 'hi-music';
  const displayName = folium.i18n ? folium.i18n.key('name.full') : 'hi-music';

  /** 用 folium.sources.error 造错，并标记避免被再次包装。 */
  function sourceError(code, message, details) {
    const error = sources.error(
      ERROR_CODES.has(code) ? code : 'invalid-response',
      message || 'hi-music 请求失败',
      details,
    );
    try {
      Object.defineProperty(error, '__hiSourceError', { value: true, enumerable: false });
    } catch {
      // 冻结的 Error 也不影响按 code 识别
    }
    return error;
  }

  function asSourceError(error) {
    if (error && error.__hiSourceError) return error;
    return sourceError('invalid-response', error?.message || 'hi-music 返回了无法识别的数据');
  }

  /** 调 main 入口；main 用 { ok, data } / { ok:false, error } 信封回话。 */
  async function rpc(action, params) {
    let result;
    try {
      result = await folium.rpc.call('request', action, params);
    } catch (error) {
      throw sourceError('network', 'hi-music 主进程没有响应', { cause: error });
    }
    if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
      throw sourceError('invalid-response', 'hi-music 主进程返回了无法识别的结果');
    }
    if (!result.ok) {
      const info = record(result.error);
      const code = ERROR_CODES.has(info.code) ? info.code : 'unavailable';
      const details = {};
      if (Number.isFinite(info.httpStatus)) details.httpStatus = info.httpStatus;
      if (Number.isFinite(info.retryAfterMs)) details.retryAfterMs = info.retryAfterMs;
      throw sourceError(code, text(info.message) || 'hi-music 请求失败', details);
    }
    return result.data;
  }

  async function searchSongs(query, limit, offset) {
    const keyword = text(query).trim();
    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 0;
    const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
    if (!keyword || safeLimit === 0) {
      return { items: [], total: 0, hasMore: false };
    }

    const firstPage = Math.floor(safeOffset / PAGE_WINDOW) + 1;
    let page = firstPage;
    let total;
    let more = true;
    let lastRawCount = 0;
    let leftoverInLastWindow = 0;
    const items = [];

    // 防御性上限：最多翻 60 个 50 条的窗口。
    while (more && items.length < safeLimit && page - firstPage < 60) {
      const data = await rpc('searchFast', { keyword, page, size: PAGE_WINDOW });
      const payload = record(data);
      if (!Array.isArray(payload.list)) {
        throw sourceError('invalid-response', 'hi-music 搜索返回格式不正确');
      }
      let songs;
      try {
        songs = normalizeSongs(payload.list);
      } catch (error) {
        throw asSourceError(error);
      }
      if (page === firstPage && Number.isFinite(Number(payload.total)) && Number(payload.total) >= 0) {
        total = Math.floor(Number(payload.total));
      }
      const start = page === firstPage ? safeOffset % PAGE_WINDOW : 0;
      const want = safeLimit - items.length;
      const picked = songs.slice(start, start + want);
      items.push(...picked);
      leftoverInLastWindow = Math.max(0, songs.length - (start + picked.length));
      lastRawCount = payload.list.length;
      more = total !== undefined
        ? lastRawCount > 0 && page * PAGE_WINDOW < total
        : lastRawCount >= PAGE_WINDOW;
      page += 1;
    }

    // 坏条目被跳过后，原始 total 与归一化后的条数不再一一对应：
    // hasMore 以“最后一窗是否还有没取的条目 / 上游是否还有窗口”为准；
    // 万一某次一条都没取到却仍说 hasMore，nextOffset 也至少前进 1，避免宿主原地重试。
    const hasMore = leftoverInLastWindow > 0 || more;
    const nextOffset = safeOffset + items.length + (items.length === 0 && hasMore ? 1 : 0);
    return {
      items,
      ...(total !== undefined ? { total } : {}),
      hasMore,
      nextOffset,
    };
  }

  async function searchPlaylists(query, limit, offset) {
    const keyword = text(query).trim();
    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 0;
    const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
    if (!keyword || safeLimit === 0) return { items: [], total: 0, hasMore: false };
    const page = Math.floor(safeOffset / safeLimit) + 1;
    let data;
    try {
      data = await rpc('searchPlaylists', { keyword, page, size: safeLimit });
    } catch (error) {
      throw asSourceError(error);
    }
    const payload = record(data);
    if (!Array.isArray(payload.list)) {
      throw sourceError('invalid-response', 'hi-music 歌单搜索返回格式不正确');
    }
    const items = payload.list.map(normalizePlaylistSummary).filter(Boolean);
    const total = Number.isFinite(Number(payload.total))
      ? Math.max(0, Math.floor(Number(payload.total)))
      : undefined;
    const hasMore = total !== undefined ? safeOffset + items.length < total : payload.list.length >= safeLimit;
    return {
      items,
      ...(total !== undefined ? { total } : {}),
      hasMore,
      nextOffset: safeOffset + items.length + (items.length === 0 && hasMore ? 1 : 0),
    };
  }

  async function searchAlbums(query, limit, offset) {
    const keyword = text(query).trim();
    const safeLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 0;
    const safeOffset = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
    if (!keyword || safeLimit === 0) return { items: [], total: 0, hasMore: false };
    const page = Math.floor(safeOffset / safeLimit) + 1;
    let data;
    try {
      data = await rpc('searchAlbums', { keyword, page, size: safeLimit });
    } catch (error) {
      throw asSourceError(error);
    }
    const payload = record(data);
    if (!Array.isArray(payload.list)) {
      throw sourceError('invalid-response', 'hi-music 专辑搜索返回格式不正确');
    }
    const items = payload.list.map(normalizeAlbumSummary).filter(Boolean);
    const total = Number.isFinite(Number(payload.total))
      ? Math.max(0, Math.floor(Number(payload.total)))
      : undefined;
    const hasMore = total !== undefined ? safeOffset + items.length < total : payload.list.length >= safeLimit;
    return {
      items,
      ...(total !== undefined ? { total } : {}),
      hasMore,
      nextOffset: safeOffset + items.length + (items.length === 0 && hasMore ? 1 : 0),
    };
  }

  async function getSong(id) {
    const songId = cleanSongId(id);
    if (!songId) return null;
    const data = await rpc('songinfoFast', { songid: songId });
    if (data == null) return null;
    const payload = record(data);
    if (!Array.isArray(payload.list)) {
      throw sourceError('invalid-response', 'hi-music 歌曲信息格式不正确');
    }
    if (payload.list.length === 0) return null;
    try {
      return normalizeSong(payload.list[0]);
    } catch (error) {
      throw asSourceError(error);
    }
  }

  function getAvailability() {
    // hi-music 没有下架/不可播信号；保守答 unknown，真到播放时才知道。
    return { state: 'unknown' };
  }

  async function getAudioSource(song, quality) {
    const item = record(song);
    const songId = cleanSongId(item.id);
    if (!songId) throw sourceError('not-playable', '这首歌缺少可播放的 id');
    const requested = normalizeRequestedQuality(quality);
    const params = { songid: songId, quality: requested };
    const flags = record(item.data);
    if (typeof flags.hasFlac === 'boolean') params.hasFlac = flags.hasFlac;
    if (text(item.title).trim()) params.name = text(item.title).trim();
    const artists = Array.isArray(item.artists)
      ? item.artists.map((artist) => text(record(artist).name)).filter(Boolean).join(' / ')
      : '';
    if (artists) params.artist = artists;

    const data = await rpc('getUrl', params);
    const result = record(data);
    const url = text(result.url).trim();
    if (!url) throw sourceError('not-playable', '暂无可用音源');
    if (!/^https?:\/\//i.test(url)) {
      throw sourceError('invalid-response', 'hi-music 返回的播放地址无效');
    }
    const actual = AUDIO_QUALITIES.includes(result.quality)
      ? result.quality
      : audioQualityOf(result.format, result.bitrate);
    return { url, quality: actual };
  }

  function pureMusic(textValue) {
    try {
      if (folium.lyrics && typeof folium.lyrics.isPureMusicText === 'function') {
        return Boolean(folium.lyrics.isPureMusicText(textValue));
      }
    } catch {
      // 宿主的判断不可用时用保守兜底
    }
    return !/\[\d{1,3}:\d{1,2}/.test(textValue) && /纯音乐|instrumental|请欣赏/i.test(textValue);
  }

  async function getLyrics(song) {
    const item = record(song);
    const songId = cleanSongId(item.id);
    if (!songId) return null;
    const data = await rpc('getLyric', { songid: songId });
    let lyric;
    try {
      lyric = lyricTextOf(data);
    } catch (error) {
      throw asSourceError(error);
    }
    if (lyric == null) return null;
    const body = lyric.trim();
    if (!body) return null;
    return {
      main: { format: 'lrc', text: body },
      isPureMusic: pureMusic(body),
    };
  }

  async function fetchCollection(action, id, songNum) {
    const data = await rpc(action, { id, song_num: songNum });
    if (data == null) return null;
    const payload = record(data);
    if (!Array.isArray(payload.list)) {
      throw sourceError('invalid-response', 'hi-music 目录数据格式不正确');
    }
    return payload;
  }

  async function getAlbumDetail(id) {
    const albumId = cleanSongId(id);
    if (!albumId) return null;
    const data = await fetchCollection('album', albumId, CATALOG_DETAIL_WINDOW);
    if (!data) return null;
    return normalizeAlbumDetail(data, albumId, {
      complete: data.list.length < CATALOG_DETAIL_WINDOW,
    });
  }

  async function getAlbumTracks(id, limit, offset) {
    const albumId = cleanSongId(id);
    if (!albumId) return { items: [], total: 0, hasMore: false };
    const { safeLimit, safeOffset } = normalizePageArgs(limit, offset);
    if (safeLimit === 0) return { items: [], total: 0, hasMore: false };
    const window = Math.min(ALBUM_SONG_LIMIT, safeOffset + safeLimit);
    const data = await fetchCollection('album', albumId, window);
    if (!data) return { items: [], total: 0, hasMore: false };
    let songs;
    try {
      songs = normalizeSongs(data.list);
    } catch (error) {
      throw asSourceError(error);
    }
    return prefixPage(songs, window, safeLimit, safeOffset, ALBUM_SONG_LIMIT);
  }

  async function getPlaylistDetail(id, collection) {
    const playlistId = cleanSongId(id);
    if (!playlistId) return null;
    const data = await fetchCollection('playlist', playlistId, CATALOG_DETAIL_WINDOW);
    if (!data) return null;
    return normalizePlaylistDetail(data, playlistId, {
      complete: data.list.length < CATALOG_DETAIL_WINDOW,
      collection,
    });
  }

  async function getPlaylistTracks(id, limit, offset, collection) {
    // collection 是宿主已持有的歌单条目；曲目页本身不携带名称/封面，
    // 保留该参数以对齐 catalog@1 的签名，名称回退在 getPlaylistDetail 里处理。
    void collection;
    const playlistId = cleanSongId(id);
    if (!playlistId) return { items: [], total: 0, hasMore: false };
    const { safeLimit, safeOffset } = normalizePageArgs(limit, offset);
    if (safeLimit === 0) return { items: [], total: 0, hasMore: false };
    const window = Math.min(PLAYLIST_SONG_LIMIT, safeOffset + safeLimit);
    const data = await fetchCollection('playlist', playlistId, window);
    if (!data) return { items: [], total: 0, hasMore: false };
    let songs;
    try {
      songs = normalizeSongs(data.list);
    } catch (error) {
      throw asSourceError(error);
    }
    return prefixPage(songs, window, safeLimit, safeOffset, PLAYLIST_SONG_LIMIT);
  }

  const lyricsCapability = {
    crossSource: { linesOnly: true, name: shortName },
    songIdOf(id) {
      if (typeof id !== 'string') return null;
      const value = id.trim();
      return /^\d+$/.test(value) ? value : null;
    },
    getLyrics,
  };

  const catalogCapability = {
    getAlbumDetail,
    getAlbumTracks,
    getPlaylistDetail,
    getPlaylistTracks,
  };

  const capabilities = {
    'search@1': { searchSongs, searchPlaylists, searchAlbums },
    'songs@1': {
      metadataMatch: true,
      getSong,
      getAvailability,
    },
    'playback.audio@1': {
      audioQualityLevels: [...AUDIO_QUALITIES],
      getAudioSource,
    },
    'lyrics@1': lyricsCapability,
    'catalog@1': catalogCapability,
    'covers@1': covers,
  };

  sources.register({
    id: SOURCE_ID,
    displayName,
    shortName,
    mark: { letter: 'H', color: '#6aa8ff' },
    capabilities,
  });

  // 首页单独入口：像内置在线音源一样在顶部导航里出现 hi-music 页签。
  // 普通音源只有搜索/歌曲能力，宿主不会自动给第三方音源一个首页；homeTabs 是稳定接口。
  try {
    const homeTabs = folium.registries && folium.registries.homeTabs;
    if (homeTabs && typeof homeTabs.register === 'function') {
      homeTabs.register({
        id: 'home',
        label: { 'zh-CN': 'hi-music', en: 'hi-music' },
        order: 400,
        mount: (container, ctx) => mountHome(folium, container, ctx, rpc),
      });
    }
  } catch {
    // 旧宿主没有 homeTabs 时，音源本身仍可正常搜索/播放。
  }
}

export {
  normalizeSong,
  normalizeSongs,
  normalizeCoverUrl,
  rawHasFlac,
  durationMs,
  slicePage,
  covers,
  audioQualityOf,
  lyricTextOf,
  parseReleaseDate,
  normalizeAlbumDetail,
  normalizePlaylistDetail,
  cleanSongId,
};
