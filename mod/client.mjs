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

/** 首页单独入口：hi-music 页签（搜索 + 播放），像内置音源的首页一样从顶部导航进入。 */
function mountHome(folium, container, ctx) {
  const doc = container.ownerDocument || document;
  const root = doc.createElement('div');
  root.className = 'hm-home';
  root.style.cssText = 'height:100%;overflow:auto;box-sizing:border-box;padding:26px 30px 40px;font-family:inherit;';
  const theme = (() => {
    try { return ctx && typeof ctx.getTheme === 'function' ? ctx.getTheme() : null; } catch { return null; }
  })() || {};
  root.style.setProperty('--hm-text', theme.primaryColor || '#f2f4f8');
  root.style.setProperty('--hm-dim', theme.secondaryColor || 'rgba(255,255,255,.62)');
  root.style.setProperty('--hm-accent', theme.accentColor || '#6aa8ff');

  const style = doc.createElement('style');
  style.textContent = `
    .hm-home { color: var(--hm-text); }
    .hm-home * { box-sizing: border-box; }
    .hm-home .hm-head { display:flex; align-items:flex-end; gap:14px; flex-wrap:wrap; margin-bottom:6px; }
    .hm-home h1 { margin:0; font-size:28px; letter-spacing:.02em; font-weight:700; }
    .hm-home .hm-badge { color:var(--hm-accent); font-size:12px; padding:3px 8px; border:1px solid color-mix(in srgb, var(--hm-accent) 35%, transparent); border-radius:999px; margin-bottom:5px; }
    .hm-home .hm-sub { margin:0 0 20px; color:var(--hm-dim); font-size:13px; line-height:1.7; }
    .hm-home .hm-search { display:flex; gap:10px; max-width:820px; margin-bottom:12px; }
    .hm-home .hm-input { flex:1; min-width:0; height:42px; padding:0 14px; border-radius:10px; border:1px solid rgba(127,127,127,.3); background:rgba(127,127,127,.08); color:var(--hm-text); outline:none; font:inherit; font-size:14px; }
    .hm-home .hm-input:focus { border-color:var(--hm-accent); box-shadow:0 0 0 3px color-mix(in srgb, var(--hm-accent) 16%, transparent); }
    .hm-home .hm-btn { height:42px; padding:0 18px; border-radius:10px; border:1px solid transparent; background:var(--hm-accent); color:#061018; font:inherit; font-size:13px; font-weight:700; cursor:pointer; }
    .hm-home .hm-btn:disabled { opacity:.55; cursor:default; }
    .hm-home .hm-chips { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:18px; }
    .hm-home .hm-chip { height:29px; padding:0 11px; border-radius:999px; border:1px solid rgba(127,127,127,.25); background:rgba(127,127,127,.06); color:var(--hm-dim); font:inherit; font-size:12px; cursor:pointer; }
    .hm-home .hm-chip:hover { color:var(--hm-text); border-color:var(--hm-accent); }
    .hm-home .hm-status { min-height:20px; margin:0 0 6px; color:var(--hm-dim); font-size:12px; }
    .hm-home .hm-status.hm-err { color:#ff8a8a; }
    .hm-home .hm-list { max-width:1100px; display:flex; flex-direction:column; }
    .hm-home .hm-row { display:flex; align-items:center; gap:12px; padding:8px 6px; border-bottom:1px solid rgba(127,127,127,.13); cursor:pointer; border-radius:7px; }
    .hm-home .hm-row:hover { background:rgba(127,127,127,.07); }
    .hm-home .hm-no { width:24px; text-align:right; color:var(--hm-dim); font-size:11px; font-variant-numeric:tabular-nums; }
    .hm-home .hm-cover { width:44px; height:44px; flex:0 0 auto; border-radius:6px; object-fit:cover; background:rgba(127,127,127,.12); }
    .hm-home .hm-cover.hm-empty { display:flex; align-items:center; justify-content:center; color:var(--hm-accent); font-weight:700; font-size:16px; }
    .hm-home .hm-main { min-width:0; flex:1; }
    .hm-home .hm-title { font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .hm-home .hm-meta { margin-top:3px; color:var(--hm-dim); font-size:11.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .hm-home .hm-dur { flex:0 0 auto; color:var(--hm-dim); font-size:11px; font-variant-numeric:tabular-nums; }
    .hm-home .hm-play { flex:0 0 auto; height:30px; padding:0 12px; border-radius:8px; border:1px solid rgba(127,127,127,.25); background:transparent; color:var(--hm-text); font:inherit; font-size:12px; cursor:pointer; }
    .hm-home .hm-play:hover { border-color:var(--hm-accent); color:var(--hm-accent); }
    .hm-home .hm-more { margin:14px 0 0; height:36px; padding:0 16px; border-radius:9px; border:1px solid rgba(127,127,127,.25); background:rgba(127,127,127,.06); color:var(--hm-dim); font:inherit; font-size:12px; cursor:pointer; }
    .hm-home .hm-more:hover { color:var(--hm-text); border-color:var(--hm-accent); }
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
  root.appendChild(head);

  const sub = doc.createElement('p');
  sub.className = 'hm-sub';
  sub.textContent = '在 hi-music 里搜索歌曲，点一首就能在 Folia 里直接播放；歌词、封面和音质跟着 Folia 来。';
  root.appendChild(sub);

  const form = doc.createElement('form');
  form.className = 'hm-search';
  const input = doc.createElement('input');
  input.className = 'hm-input';
  input.type = 'search';
  input.placeholder = '搜歌名、歌手、专辑…';
  input.setAttribute('aria-label', '搜索 hi-music');
  input.autocomplete = 'off';
  const searchBtn = doc.createElement('button');
  searchBtn.className = 'hm-btn';
  searchBtn.type = 'submit';
  searchBtn.textContent = '搜索';
  form.append(input, searchBtn);
  root.appendChild(form);

  const chips = doc.createElement('div');
  chips.className = 'hm-chips';
  const quick = ['周杰伦', '孙燕姿', '告五人', '林俊杰', '邓紫棋'];
  for (const word of quick) {
    const chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = 'hm-chip';
    chip.textContent = word;
    chip.addEventListener('click', () => {
      input.value = word;
      void search(word);
    });
    chips.appendChild(chip);
  }
  root.appendChild(chips);

  const status = doc.createElement('p');
  status.className = 'hm-status';
  status.textContent = '搜索 hi-music 曲库。';
  root.appendChild(status);

  const list = doc.createElement('div');
  list.className = 'hm-list';
  root.appendChild(list);

  const more = doc.createElement('button');
  more.type = 'button';
  more.className = 'hm-more';
  more.textContent = '加载更多';
  more.hidden = true;
  root.appendChild(more);

  let query = '';
  let cursor = null;
  let seq = 0;
  const controller = new AbortController();

  function setStatus(text, isError = false) {
    status.textContent = text;
    status.className = 'hm-status' + (isError ? ' hm-err' : '');
  }

  function fmtDuration(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 1000));
    const m = Math.floor(total / 60);
    const s = String(total % 60).padStart(2, '0');
    return m + ':' + s;
  }

  function makeRow(song, index) {
    const details = (() => {
      try { return folium.omni.describeSong(song) || {}; } catch { return {}; }
    })();
    const row = doc.createElement('div');
    row.className = 'hm-row';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', '播放 ' + song.title);

    const no = doc.createElement('span');
    no.className = 'hm-no';
    no.textContent = String(index + 1).padStart(2, '0');

    let cover;
    if (details.coverUrl) {
      cover = doc.createElement('img');
      cover.className = 'hm-cover';
      cover.src = details.coverUrl;
      cover.alt = '';
      cover.loading = 'lazy';
      cover.addEventListener('error', () => {
        const empty = doc.createElement('span');
        empty.className = 'hm-cover hm-empty';
        empty.textContent = 'H';
        cover.replaceWith(empty);
      });
    } else {
      cover = doc.createElement('span');
      cover.className = 'hm-cover hm-empty';
      cover.textContent = 'H';
    }

    const main = doc.createElement('div');
    main.className = 'hm-main';
    const title = doc.createElement('div');
    title.className = 'hm-title';
    title.textContent = song.title;
    const meta = doc.createElement('div');
    meta.className = 'hm-meta';
    meta.textContent = [song.artist, song.album, song.source === 'local' ? '本地' : ''].filter(Boolean).join(' · ');
    main.append(title, meta);

    const dur = doc.createElement('span');
    dur.className = 'hm-dur';
    dur.textContent = details.durationMs ? fmtDuration(details.durationMs) : '';

    const play = doc.createElement('button');
    play.className = 'hm-play';
    play.type = 'button';
    play.textContent = '播放';
    const playIt = async () => {
      try {
        const ok = await folium.playback.playSong(song);
        if (ok === false) setStatus('这首歌现在播不了，可能需要在音源设置里重新启用 hi-music。', true);
        else setStatus('正在播放：' + song.title);
      } catch (e) {
        setStatus('播放失败：' + (e?.message || e), true);
      }
    };
    play.addEventListener('click', (e) => { e.stopPropagation(); void playIt(); });
    row.addEventListener('click', () => { void playIt(); });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void playIt(); }
    });

    row.append(no, cover, main, dur, play);
    return row;
  }

  async function search(nextQuery, append = false) {
    const q = String(nextQuery || '').trim();
    if (!q) {
      setStatus('先输入歌名、歌手或专辑。');
      input.focus();
      return;
    }
    if (!append) {
      query = q;
      cursor = null;
      list.replaceChildren();
      more.hidden = true;
    } else if (!cursor) {
      return;
    }
    const my = ++seq;
    const omni = folium.omni;
    if (!omni || !omni.searchSongs) {
      setStatus('当前 Folia 版本不支持在线搜索（需要 Folium 1.7 以上）。', true);
      return;
    }
    searchBtn.disabled = true;
    if (append) more.disabled = true;
    setStatus(append ? '正在加载更多…' : '正在搜索「' + q + '」…');
    try {
      const page = await omni.searchSongs(q, {
        providerId: PROVIDER_ID,
        limit: 30,
        ...(append && cursor ? { cursor } : {}),
        signal: controller.signal,
      });
      if (my !== seq) return;
      const items = Array.isArray(page.items) ? page.items : [];
      const start = list.children.length;
      items.forEach((song, i) => list.appendChild(makeRow(song, start + i)));
      cursor = page.nextCursor || null;
      more.hidden = !cursor;
      setStatus(items.length
        ? (append ? '已加载更多；点歌曲行或「播放」即可听。' : '找到 ' + items.length + ' 首；点歌曲行或「播放」即可听。')
        : '没有找到相关歌曲，换个关键词试试。');
    } catch (e) {
      if (my !== seq) return;
      if (e?.name === 'AbortError') return;
      const reason = e?.code === 'network' || e?.message === 'network'
        ? '网络没连上，稍后再点一次搜索试试。'
        : (e?.message || String(e));
      setStatus('搜索失败：' + reason, true);
    } finally {
      if (my === seq) {
        searchBtn.disabled = false;
        more.disabled = false;
      }
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void search(input.value);
  });
  more.addEventListener('click', () => { void search(query, true); });

  container.replaceChildren(root);
  return () => {
    controller.abort();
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
      const data = await rpc('search', { keyword, page, size: PAGE_WINDOW });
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

  async function getSong(id) {
    const songId = cleanSongId(id);
    if (!songId) return null;
    const data = await rpc('songinfo', { songid: songId });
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
    'search@1': { searchSongs },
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
        mount: (container, ctx) => mountHome(folium, container, ctx),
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
