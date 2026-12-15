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

/** covers@1：酷我封面尺寸规则。800/1200 经常 404，回退会落到 120；稳定用 240 / 500。 */
const covers = {
  hosts: COVER_HOSTS,
  sized(url, size) {
    const location = readImageUrl(url);
    if (!location) return null;
    const wanted = Number(size);
    if (!Number.isFinite(wanted) || wanted <= 0) return null;
    const current = widthNumber(location.widthText);
    // 原图已经大于 500（少数新专辑有 800/1200）时保留，否则统一取稳定的 500。
    const width = wanted <= 256 ? 240 : (current && current > 500 ? current : 500);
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
    return writeImageWidth(location, Math.max(500, current ?? 500));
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
    const data = await fetchCollection('playlistFast', playlistId, CATALOG_DETAIL_WINDOW);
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
    const data = await fetchCollection('playlistFast', playlistId, window);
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

  // hi-music 没有真实账号；这里只给 Folia 一个本地占位身份。
  // Folia 的在线音源首页只在 authenticated 时显示「推荐/探索」原生画布，
  // 没有 auth@1 的源一律是 accountless，宿主会把这两页判为不可用。
  const authCapability = {
    async getLoginStatus() {
      return { id: 'hi-music', nickname: 'hi-music', avatarUrl: '' };
    },
    async logout() {
      // 不退出本地占位身份；源头本身仍是无账号服务。
    },
  };

  const recommendationsCapability = {
    async getRecommendedCollections(limit) {
      const data = await rpc('homePlaylists', {});
      const payload = record(data);
      const raw = Array.isArray(payload.list) ? payload.list : [];
      const max = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : raw.length;
      return raw.map(normalizePlaylistSummary).filter(Boolean).slice(0, max);
    },
  };

  const exploreCapability = {
    async getFeed() {
      const data = await rpc('homePlaylists', {});
      const payload = record(data);
      const raw = Array.isArray(payload.list) ? payload.list : [];
      const items = raw.map((entry) => {
        const collection = normalizePlaylistSummary(entry);
        return collection ? { kind: 'collection', collection } : null;
      }).filter(Boolean);
      return {
        sections: [{
          id: 'recommended',
          title: { 'zh-CN': '推荐歌单', en: 'Recommended playlists' },
          items,
        }],
        refreshReadsAnew: true,
      };
    },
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
    'auth@1': authCapability,
    'catalog@1': catalogCapability,
    'recommendations@1': recommendationsCapability,
    'explore@1': exploreCapability,
    'covers@1': covers,
  };

  sources.register({
    id: SOURCE_ID,
    displayName,
    shortName,
    mark: { letter: 'H', color: '#6aa8ff' },
    capabilities,
  });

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
