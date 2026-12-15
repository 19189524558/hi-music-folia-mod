// 项目/hi-music-folia-mod/mod/index.cjs
// hi-music 音源（Folium 2）的 main 入口。
// 负责：api.rpc 白名单请求、hi-music API 调用、mobi.s 直连取链、媒体跨域规则。
// 不缓存播放地址；每次 getUrl 都重新取链。

'use strict';

// 公开站点使用的 API key（来自 hi-music-site/src/services/config.js）。
// 只允许出现在这个常量和请求 URL 里，不写日志、不回传客户端。
const API_BASE = 'https://api.hi-music.ltd/api/kuwo';
const API_KEY = 'mN3XGs93lmot_-q6XV6301uj';
const KUWO_SEARCH_BASE = 'https://search.kuwo.cn/r.s';
const KUWO_WAPI_BASE = 'https://wapi.kuwo.cn/api/www';
const KUWO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Referer: 'https://www.kuwo.cn/',
  Accept: '*/*',
};
const KUWO_COVER_BASE = 'https://img1.kuwo.cn/star/albumcover';
const MOBI_BASE = 'https://mobi.kuwo.cn/mobi.s';
const MOBI_SOURCE = 'kwplayerhd_ar_4.3.0.8_tianbao_T1A_qirui.apk';

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_DIRECT_TIMEOUT_MS = 10000;
const ISSUED_URL_TTL_MS = 2 * 60 * 60 * 1000;
const ALBUM_SONG_LIMIT = 500;
const PLAYLIST_SONG_LIMIT = 1000;

const ACTIONS = new Set([
  'search', 'songinfo', 'getUrl', 'getLyric', 'album', 'playlist',
  'searchFast', 'songinfoFast', 'homePlaylists', 'searchPlaylists', 'searchAlbums', 'playlistFast',
]);

const API_HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
  Accept: 'application/json',
};
// 直连 mobi.s 只需要一个 UA（hi-music-v2 的 mobiDirect 也只带 UA，本机实测可拿 FLAC）。
// 不再附加 plat/channel 等自定义头，减少在 Electron net.fetch 下的变量。
const MOBI_HEADERS = {
  'User-Agent': 'Dart/2.19 (dart:io)',
  Accept: '*/*',
};

const QUALITY_TARGETS = {
  standard: { br: '128kmp3', format: 'mp3', bitrate: '128' },
  high: { br: '320kmp3', format: 'mp3', bitrate: '320' },
  lossless: { br: '2000kflac', format: 'flac', bitrate: '2000' },
};

class HiError extends Error {
  constructor(code, message, details = {}) {
    super(message || 'hi-music 请求失败');
    this.name = 'HiError';
    this.code = code;
    if (Number.isFinite(details.httpStatus)) this.httpStatus = details.httpStatus;
    if (Number.isFinite(details.retryAfterMs)) this.retryAfterMs = details.retryAfterMs;
  }
}

const toInt = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const positiveInt = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
};
const digitId = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const id = String(value).trim();
  return /^\d+$/.test(id) ? id : '';
};
const text = (value) => (value == null ? '' : String(value));

function parseRetryAfter(value) {
  const raw = text(value).trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, at - Date.now());
}

function audioQualityOf(format, bitrate) {
  const kind = text(format).toLowerCase();
  const rate = Number(bitrate);
  const knownRate = Number.isFinite(rate) ? rate : 0;
  if (kind === 'flac') return 'lossless';
  if (kind === 'mp3' && knownRate >= 256) return 'high';
  return 'standard';
}

function qualityRank(quality) {
  if (quality === 'lossless') return 2;
  if (quality === 'high') return 1;
  return 0;
}

function normalizeQuality(quality) {
  if (quality === 'standard' || quality === 'high' || quality === 'lossless') return quality;
  if (quality === 'ultra' || quality === 'hires') return 'lossless';
  return 'high';
}

/** http → https，并校验是带 host 的 http(s) 地址；不合法返回 ''。 */
function normalizeAudioUrl(value) {
  const raw = text(value).trim();
  if (!raw) return '';
  const upgraded = raw.replace(/^http:\/\//i, 'https://');
  try {
    const parsed = new URL(upgraded);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname || parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/** 发一次带超时的文本请求；失败抛 HiError（绝不把带 key 的 URL 放进 message）。 */
async function fetchText(api, url, init, timeoutMs) {
  const controller = new AbortController();
  let timer;
  let timedOut = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // 忽略 abort 自身错误
      }
      reject(new HiError('network', '请求超时'));
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      api.net.fetch(url, { ...init, signal: controller.signal }),
      deadline,
    ]);
    if (!response || typeof response.status !== 'number') {
      throw new HiError('network', '网络请求没有返回有效响应');
    }
    const ok = typeof response.ok === 'boolean'
      ? response.ok
      : response.status >= 200 && response.status < 300;
    if (!ok) {
      const retryAfter = parseRetryAfter(
        typeof response.headers?.get === 'function' ? response.headers.get('retry-after') : undefined,
      );
      throw new HiError('network', `hi-music 接口返回 HTTP ${response.status}`, {
        httpStatus: response.status,
        ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
      });
    }
    const body = await Promise.race([response.text(), deadline]);
    return { status: response.status, text: text(body) };
  } catch (error) {
    if (error instanceof HiError) throw error;
    if (timedOut || controller.signal.aborted) throw new HiError('network', '请求超时');
    throw new HiError('network', '网络请求失败');
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonBody(body) {
  try {
    return JSON.parse(body);
  } catch {
    throw new HiError('invalid-response', 'hi-music 返回的不是合法 JSON');
  }
}

/** 酷我 search.kuwo.cn 返回单引号伪 JSON（不是标准 JSON），做一次容错解析。 */
function parseLooseJson(body) {
  try {
    return JSON.parse(body);
  } catch { /* 继续 */ }
  let next = text(body)
    .replace(/\\'/g, '\u0001')
    .replace(/'/g, '"')
    .replace(/\u0001/g, "'");
  try {
    return JSON.parse(next);
  } catch { /* 继续 */ }
  next = next.replace(/:\s*undefined/g, ':null').replace(/:\s*NaN/g, ':null');
  try {
    return JSON.parse(next);
  } catch {
    throw new HiError('invalid-response', '酷我搜索返回的不是合法数据');
  }
}

/** 把接口 code:-1 的 msg 归类；只有确实没有的情况才是 not-found。 */
function classifyApiMessage(action, message) {
  const msg = text(message);
  if (/不支持的动作|unsupported/i.test(msg)) return 'unsupported';
  if (/暂无可用音源|没有可用音源|无可用音源|无法取链/i.test(msg)) return 'not-playable';
  if (/不存在|已下架|没有找到|未找到|没有歌词|暂无歌词|无歌词/i.test(msg)) return 'not-found';
  if (/搜索关键词不能为空|缺少|不能为空|无效的.*id/i.test(msg)) return 'invalid-response';
  if (/key\s*无效|密钥|鉴权|未授权|无权/i.test(msg)) return 'unavailable';
  return 'unavailable';
}

/** 调 hi-music API。POST 表单，key/act 在查询串里，业务参数在正文里。 */
async function apiCall(api, action, params, timeoutMs) {
  if (!ACTIONS.has(action)) throw new HiError('unsupported', '不支持的请求动作');
  const query = new URLSearchParams();
  query.set('key', API_KEY);
  query.set('act', action);
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    body.append(name, text(value));
  }
  const response = await fetchText(
    api,
    `${API_BASE}?${query.toString()}`,
    { method: 'POST', headers: API_HEADERS, body: body.toString() },
    timeoutMs,
  );
  const payload = parseJsonBody(response.text);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HiError('invalid-response', 'hi-music 返回的数据格式不正确');
  }
  const code = Number(payload.code);
  if (code === 0) return payload.data;
  if (code === -1) {
    const message = text(payload.msg).trim() || 'hi-music 接口返回错误';
    throw new HiError(classifyApiMessage(action, message), message);
  }
  throw new HiError('invalid-response', 'hi-music 返回了无法识别的错误码');
}

/** 酷我直连工具：搜索、歌单、歌曲信息都先走这条，失败再由调用方回退 hi-music API。 */
function decodeKuwoText(value) {
  return text(value)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function normalizeKuwoCover(value) {
  let raw = decodeKuwoText(value);
  if (!raw) return '';
  if (raw.startsWith('//')) raw = `https:${raw}`;
  raw = raw.replace(/^http:\/\//i, 'https://');
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${KUWO_COVER_BASE}/${raw.replace(/^\/+/, '')}`;
}

/** 播放页/队列只认歌曲封面；酷我 120/240/300 常见，但 800/1200 经常没有。统一升到稳定可用的 500。 */
function upgradeAlbumCover(url) {
  return text(url).replace(/\/star\/albumcover\/(?:120|240|300)\//, '/star/albumcover/500/');
}

function hasKuwoFlac(minfo) {
  if (Array.isArray(minfo)) {
    return minfo.some((item) => text(item && item.format).toLowerCase() === 'flac');
  }
  return /(?:^|[;, ])\s*format\s*:\s*flac\b/i.test(text(minfo));
}

function normalizeKuwoSong(t) {
  const id = text(t && (t.DC_TARGETID || t.MUSICRID)).replace(/\D/g, '');
  const name = decodeKuwoText(t && (t.SONGNAME || t.NAME));
  if (!id || !name) return null;
  return {
    id,
    name,
    artist: decodeKuwoText(t.ARTIST || t.AARTIST).replace(/\\/g, '') || '未知歌手',
    album_name: decodeKuwoText(t.ALBUM),
    album_id: text(t.ALBUMID),
    pic_url: upgradeAlbumCover(normalizeKuwoCover(t.web_albumpic_short || t.pic)),
    duration: Number(t.DURATION) || 0,
    platform: 'kuwo',
    minfo: [],
    hasSQ: hasKuwoFlac(t.MINFO || t.FORMATS),
    hasHQ: true,
    fileSize: 0,
  };
}

async function kuwoJson(api, url, timeoutMs) {
  const response = await fetchText(api, url, { headers: KUWO_HEADERS }, timeoutMs);
  return parseLooseJson(response.text);
}

async function directSearchSongs(api, keyword, page, size, timeoutMs) {
  const pn = Math.max(0, page - 1);
  const url = `${KUWO_SEARCH_BASE}?all=${encodeURIComponent(keyword)}&ft=music&rformat=json&encoding=utf8&rn=${size}&pn=${pn}&vipver=1`;
  const payload = await kuwoJson(api, url, timeoutMs);
  const raw = Array.isArray(payload.abslist) ? payload.abslist : [];
  const list = raw.map(normalizeKuwoSong).filter(Boolean);
  return { total: Number(payload.TOTAL) || list.length, list };
}

async function directSearchPlaylists(api, keyword, page, size, timeoutMs) {
  const pn = Math.max(0, page - 1);
  const url = `${KUWO_SEARCH_BASE}?all=${encodeURIComponent(keyword)}&ft=playlist&rformat=json&encoding=utf8&rn=${size}&pn=${pn}&vipver=1`;
  const payload = await kuwoJson(api, url, timeoutMs);
  const raw = Array.isArray(payload.abslist) ? payload.abslist : [];
  const list = raw.map((t) => {
    const id = text(t && (t.playlistid || t.DC_TARGETID)).replace(/\D/g, '');
    if (!id) return null;
    return {
      id,
      name: decodeKuwoText(t.name) || `酷我歌单 ${id}`,
      coverUrl: normalizeKuwoCover(t.hts_pic || t.pic),
      trackCount: Number(t.songnum) || 0,
      playCount: Number(t.playcnt) || 0,
      creator: decodeKuwoText(t.nickname),
      description: decodeKuwoText(t.intro),
    };
  }).filter(Boolean);
  return { total: Number(payload.TOTAL) || list.length, list };
}

async function directSearchAlbums(api, keyword, page, size, timeoutMs) {
  const pn = Math.max(0, page - 1);
  const url = `${KUWO_SEARCH_BASE}?all=${encodeURIComponent(keyword)}&ft=album&rformat=json&encoding=utf8&rn=${size}&pn=${pn}&vipver=1`;
  const payload = await kuwoJson(api, url, timeoutMs);
  const raw = Array.isArray(payload.albumlist) ? payload.albumlist : [];
  const list = raw.map((t) => {
    const id = text(t && (t.albumid || t.id)).replace(/\D/g, '');
    if (!id) return null;
    return {
      id,
      name: decodeKuwoText(t.name),
      artist: decodeKuwoText(t.artist || t.aartist) || '未知歌手',
      coverUrl: normalizeKuwoCover(t.img || t.hts_img || t.pic),
      trackCount: Number(t.musiccnt) || 0,
      publishDate: decodeKuwoText(t.pub),
    };
  }).filter(Boolean);
  return { total: Number(payload.TOTAL) || list.length, list };
}

async function directHomePlaylists(api, timeoutMs) {
  const payload = await kuwoJson(
    api,
    `${KUWO_WAPI_BASE}/rcm/index/playlist?loginUid=0&loginSid=`,
    timeoutMs,
  );
  if (!payload || Number(payload.code) !== 200 || !payload.data) {
    throw new HiError('unavailable', '酷我推荐歌单读取失败');
  }
  const raw = Array.isArray(payload.data.list) ? payload.data.list : [];
  const list = raw.map((t) => {
    const id = text(t && t.id).replace(/\D/g, '');
    if (!id) return null;
    return {
      id,
      name: decodeKuwoText(t.name) || `酷我歌单 ${id}`,
      coverUrl: normalizeKuwoCover(t.img || t.img500 || t.img300),
      trackCount: Number(t.total) || 0,
      playCount: Number(t.listencnt) || 0,
      creator: decodeKuwoText(t.uname || t.userName),
      description: decodeKuwoText(t.info || t.desc),
    };
  }).filter(Boolean);
  return { list };
}

async function directPlaylist(api, playlistId, songNum, timeoutMs) {
  const all = [];
  let info = null;
  let total = 0;
  // wapi 单页最多 100 首；歌单最多取 1000 首。
  for (let pn = 1; pn <= 10 && all.length < songNum; pn += 1) {
    const rn = Math.min(100, songNum - all.length);
    const url = `${KUWO_WAPI_BASE}/playlist/playListInfo?pid=${playlistId}&pn=${pn}&rn=${rn}`;
    const payload = await kuwoJson(api, url, timeoutMs);
    if (!payload || Number(payload.code) !== 200 || !payload.data) {
      if (all.length) break;
      throw new HiError('not-found', '歌单不存在或无法读取');
    }
    if (!info) {
      const rawInfo = payload.data.info || {};
      const count = Number(rawInfo.total) || Number(payload.data.total) || 0;
      total = count;
      info = {
        name: decodeKuwoText(rawInfo.name),
        coverUrl: normalizeKuwoCover(rawInfo.pic || rawInfo.img),
        description: decodeKuwoText(rawInfo.desc || rawInfo.info),
        creator: decodeKuwoText(rawInfo.uname || rawInfo.nickname),
        trackCount: count,
      };
    }
    const songs = Array.isArray(payload.data.musicList) ? payload.data.musicList : [];
    if (!songs.length) break;
    for (const s of songs) {
      const id = text(s.rid || s.musicrid).replace(/\D/g, '');
      const name = decodeKuwoText(s.name);
      if (!id || !name) continue;
      const minfo = Array.isArray(s.minfo) ? s.minfo : [];
      all.push({
        id,
        name,
        artist: decodeKuwoText(s.artist) || '未知歌手',
        album_name: decodeKuwoText(s.album),
        album_id: text(s.albumid),
        pic_url: upgradeAlbumCover(normalizeKuwoCover(s.pic)),
        duration: Number(s.duration) || 0,
        platform: 'kuwo',
        minfo,
        hasSQ: hasKuwoFlac(minfo),
        hasHQ: minfo.some((x) => Number(x.bitrate) >= 320 || text(x.format) === 'flac'),
        fileSize: 0,
      });
    }
    if (all.length >= (Number(payload.data.total) || 0)) break;
  }
  const list = all.slice(0, songNum);
  if (!info) info = {};
  if (!info.trackCount) info.trackCount = total || list.length;
  if (!info.name) info.name = '';
  return { info, list };
}

async function directSongInfo(api, songId, timeoutMs) {
  let name = '';
  let artist = '';
  let album = '';
  let pic = '';
  try {
    const payload = await kuwoJson(
      api,
      `${KUWO_WAPI_BASE}/music/musicInfo?mid=${songId}`,
      timeoutMs,
    );
    if (payload && Number(payload.code) === 200 && payload.data) {
      name = decodeKuwoText(payload.data.name);
      artist = decodeKuwoText(payload.data.artist);
      album = decodeKuwoText(payload.data.album);
      pic = normalizeKuwoCover(payload.data.pic);
    }
  } catch {
    // 页面兜底交给 hi-music API
  }
  if (!name) throw new HiError('not-found', '歌曲不存在或已下架');

  const found = await directSearchSongs(api, `${name} ${artist}`.trim(), 1, 10, timeoutMs);
  const flat = (value) => text(value).replace(/\s+/g, '');
  const hit = found.list.find((song) => song.id === songId)
    || found.list.find((song) => flat(song.name) === flat(name) && (!artist || song.artist.includes(artist)))
    || found.list.find((song) => flat(song.name) === flat(name))
    || found.list[0];
  if (!hit) throw new HiError('not-found', '歌曲不存在或已下架');
  return {
    info: { name, artist: artist || hit.artist, count: 1 },
    total: 1,
    list: [{
      ...hit,
      id: songId,
      album_name: hit.album_name || album,
      pic_url: upgradeAlbumCover(hit.pic_url || pic),
    }],
  };
}

/** 直连 mobi.s（用户本机 IP）。失败返回 null，由调用方回退 API。 */
async function directAudio(api, songId, br, timeoutMs) {
  const user = String(Math.floor(Math.random() * 9e9) + 1e9);
  const query = new URLSearchParams({
    f: 'web',
    user,
    source: MOBI_SOURCE,
    type: 'convert_url_with_sign',
    br,
    rid: songId,
  });
  let payload;
  try {
    const response = await fetchText(
      api,
      `${MOBI_BASE}?${query.toString()}`,
      { method: 'GET', headers: MOBI_HEADERS },
      timeoutMs,
    );
    payload = parseJsonBody(response.text);
  } catch {
    return null;
  }
  if (!payload || Number(payload.code) !== 200 || !payload.data || typeof payload.data !== 'object') {
    return null;
  }
  const url = normalizeAudioUrl(payload.data.url);
  if (!url) return null;
  return {
    url,
    format: text(payload.data.format || 'mp3').toLowerCase(),
    bitrate: Number(payload.data.bitrate) || 128,
  };
}

function finalizeAudio(result, requestedQuality, via, config) {
  const url = normalizeAudioUrl(result.url);
  if (!url) throw new HiError('not-playable', '暂无可用音源');
  const actual = audioQualityOf(result.format, result.bitrate);
  config.onAudioUrl(url);
  return {
    url,
    format: text(result.format).toLowerCase(),
    bitrate: Number(result.bitrate) || 0,
    quality: actual,
    via,
    downgraded: qualityRank(actual) < qualityRank(requestedQuality),
  };
}

/** 取播放地址：lossless 先直连 mobi.s 拿 FLAC，直连失败才回退 hi-music API。 */
async function resolveAudio(api, params, config) {
  const songId = digitId(params.songid ?? params.id);
  if (!songId) throw new HiError('not-playable', '歌曲缺少有效 id');

  const requested = normalizeQuality(params.quality);
  let effective = requested;
  if (effective === 'lossless' && params.hasFlac === false) effective = 'high';
  const target = QUALITY_TARGETS[effective];

  // 第一步：直连 mobi.s（本机 IP），三档都先走这里。
  const direct = await directAudio(api, songId, target.br, config.directTimeoutMs);
  if (direct) {
    return finalizeAudio(direct, requested, 'direct', config);
  }

  // 第二步：回退 hi-music API 的 getUrl（可能被上游出口降档，按实际标注）。
  let data;
  try {
    data = await apiCall(
      api,
      'getUrl',
      { songid: songId, format: target.format, bitrate: target.bitrate },
      config.timeoutMs,
    );
  } catch (error) {
    if (error instanceof HiError && error.code === 'not-found') {
      throw new HiError('not-playable', error.message || '该歌曲暂无可用音源');
    }
    throw error;
  }
  if (!data || typeof data !== 'object') {
    throw new HiError('invalid-response', 'hi-music 取链返回格式不正确');
  }
  if (!normalizeAudioUrl(data.url)) throw new HiError('not-playable', '暂无可用音源');
  return finalizeAudio(
    {
      url: data.url,
      format: data.format,
      bitrate: data.bitrate,
      downgraded: Boolean(data.downgraded),
    },
    requested,
    'api',
    config,
  );
}

/** 白名单动作分发。参数一律重新校验/夹紧，不接受前端传任意 URL。 */
async function handleAction(api, action, params, config) {
  switch (action) {
    case 'search': {
      const keyword = text(params.keyword).trim();
      if (!keyword) throw new HiError('invalid-response', '搜索关键词为空');
      const page = Math.max(1, toInt(params.page, 1));
      const size = clamp(toInt(params.size, 20), 1, 50);
      return apiCall(
        api,
        'search',
        { platform: 'kuwo', keyword, page, size },
        config.timeoutMs,
      );
    }
    case 'searchFast': {
      const keyword = text(params.keyword).trim();
      if (!keyword) throw new HiError('invalid-response', '搜索关键词为空');
      const page = Math.max(1, toInt(params.page, 1));
      const size = clamp(toInt(params.size, 20), 1, 50);
      try {
        return await directSearchSongs(api, keyword, page, size, config.timeoutMs);
      } catch (directError) {
        // 直连失败才回退慢接口；用户仍能搜到。
        try {
          return await apiCall(api, 'search', { platform: 'kuwo', keyword, page, size }, config.timeoutMs);
        } catch (apiError) {
          throw directError instanceof HiError ? apiError : directError;
        }
      }
    }
    case 'searchPlaylists': {
      const keyword = text(params.keyword).trim();
      if (!keyword) throw new HiError('invalid-response', '搜索关键词为空');
      const page = Math.max(1, toInt(params.page, 1));
      const size = clamp(toInt(params.size, 20), 1, 50);
      return directSearchPlaylists(api, keyword, page, size, config.timeoutMs);
    }
    case 'searchAlbums': {
      const keyword = text(params.keyword).trim();
      if (!keyword) throw new HiError('invalid-response', '搜索关键词为空');
      const page = Math.max(1, toInt(params.page, 1));
      const size = clamp(toInt(params.size, 20), 1, 50);
      return directSearchAlbums(api, keyword, page, size, config.timeoutMs);
    }
    case 'homePlaylists':
      return directHomePlaylists(api, config.timeoutMs);
    case 'playlistFast': {
      const playlistId = digitId(params.id ?? params.playlistid);
      if (!playlistId) return null;
      const songNum = clamp(toInt(params.song_num, PLAYLIST_SONG_LIMIT), 1, PLAYLIST_SONG_LIMIT);
      try {
        return await directPlaylist(api, playlistId, songNum, config.timeoutMs);
      } catch (directError) {
        try {
          return await apiCall(api, 'playlist', { id: playlistId, song_num: songNum }, config.timeoutMs);
        } catch (apiError) {
          throw directError instanceof HiError ? apiError : directError;
        }
      }
    }
    case 'songinfo': {
      const songId = digitId(params.songid ?? params.id);
      if (!songId) return null;
      try {
        return await apiCall(api, 'songinfo', { songid: songId }, config.timeoutMs);
      } catch (error) {
        if (error instanceof HiError && error.code === 'not-found') return null;
        throw error;
      }
    }
    case 'songinfoFast': {
      const songId = digitId(params.songid ?? params.id);
      if (!songId) return null;
      try {
        return await directSongInfo(api, songId, config.timeoutMs);
      } catch (directError) {
        try {
          return await apiCall(api, 'songinfo', { songid: songId }, config.timeoutMs);
        } catch (apiError) {
          if (apiError instanceof HiError && apiError.code === 'not-found') return null;
          throw directError instanceof HiError ? apiError : directError;
        }
      }
    }
    case 'getLyric': {
      const songId = digitId(params.songid ?? params.id);
      if (!songId) return null;
      try {
        return await apiCall(api, 'getLyric', { songid: songId }, config.timeoutMs);
      } catch (error) {
        if (error instanceof HiError && error.code === 'not-found') return null;
        throw error;
      }
    }
    case 'album': {
      const albumId = digitId(params.id ?? params.albumid);
      if (!albumId) return null;
      const songNum = clamp(toInt(params.song_num, ALBUM_SONG_LIMIT), 1, ALBUM_SONG_LIMIT);
      try {
        return await apiCall(
          api,
          'album',
          { id: albumId, song_num: songNum },
          config.timeoutMs,
        );
      } catch (error) {
        if (error instanceof HiError && error.code === 'not-found') return null;
        throw error;
      }
    }
    case 'playlist': {
      const playlistId = digitId(params.id ?? params.playlistid);
      if (!playlistId) return null;
      const songNum = clamp(toInt(params.song_num, PLAYLIST_SONG_LIMIT), 1, PLAYLIST_SONG_LIMIT);
      try {
        return await apiCall(
          api,
          'playlist',
          { id: playlistId, song_num: songNum },
          config.timeoutMs,
        );
      } catch (error) {
        if (error instanceof HiError && error.code === 'not-found') return null;
        throw error;
      }
    }
    case 'getUrl':
      return resolveAudio(api, params, config);
    default:
      throw new HiError('unsupported', '不支持的请求动作');
  }
}

/** api.media.allow 的 test：只放行酷我的音频与封面图片。 */
function mediaTest(request) {
  try {
    const method = String(request?.method || 'GET').toUpperCase();
    if (!MEDIA_METHODS.has(method)) return false;
    const resourceType = String(request?.resourceType || '');
    if (!MEDIA_RESOURCE_TYPES.has(resourceType)) return false;
    const url = new URL(String(request?.url || ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const hostname = url.hostname.toLowerCase();
    if (!mediaHostInKuwoFamily(hostname)) return false;
    const contentType = mediaResponseHeader(request?.responseHeaders, 'content-type').toLowerCase();
    const suffix = mediaPathSuffix(url.pathname);
    const picture = mediaHostIsPictureCdn(hostname)
      && (resourceType === 'image' || resourceType === 'xhr')
      && (IMAGE_SUFFIXES.has(suffix) || contentType.startsWith('image/'));
    if (picture) return true;
    if (resourceType === 'image') return false;
    return AUDIO_SUFFIXES.has(suffix) || contentType.startsWith('audio/');
  } catch {
    return false;
  }
}

const MEDIA_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MEDIA_RESOURCE_TYPES = new Set(['media', 'xhr', 'image']);
const IMAGE_SUFFIXES = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);
const AUDIO_SUFFIXES = new Set(['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav']);

function mediaResponseHeader(headers, wanted) {
  try {
    if (!headers || typeof headers !== 'object') return '';
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== wanted) continue;
      const value = headers[key];
      if (Array.isArray(value)) return String(value[0] ?? '');
      return String(value ?? '');
    }
  } catch {
    // 响应头读不到时按没有处理
  }
  return '';
}

function mediaPathSuffix(pathname) {
  const clean = String(pathname || '');
  const last = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = last.lastIndexOf('.');
  return dot < 0 ? '' : last.slice(dot + 1).toLowerCase();
}

function mediaHostLabels(hostname) {
  return String(hostname || '').toLowerCase().split('.');
}

function mediaHostInKuwoFamily(hostname) {
  const labels = mediaHostLabels(hostname);
  return labels.length >= 2
    && labels[labels.length - 2] === 'kuwo'
    && labels[labels.length - 1] === 'cn';
}

function mediaHostIsPictureCdn(hostname) {
  const labels = mediaHostLabels(hostname);
  if (labels.length !== 3 && labels.length !== 4) return false;
  if (labels[labels.length - 2] !== 'kuwo' || labels[labels.length - 1] !== 'cn') return false;
  const head = labels[0];
  if (!head.startsWith('img')) return false;
  const digits = head.slice(3);
  for (let index = 0; index < digits.length; index += 1) {
    const code = digits.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return labels.length === 3 || labels[1] === 'kwcdn' || labels[1] === 'sycdn';
}

function safeLog(api, level, message) {
  try {
    const logger = api.log;
    if (logger && typeof logger[level] === 'function') logger[level](message);
  } catch {
    // 日志失败不影响请求
  }
}

/** 只把短小的技术标识写进日志（via/format/quality），其他字符一律去掉。 */
function audioLogToken(value, fallback) {
  const cleaned = String(value ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned ? cleaned.slice(0, 24) : fallback;
}

/**
 * main 入口。第二个参数只给测试用（缩短超时），宿主只传 api。
 * @param {object} api FoliumSourceMainApi
 * @param {{ timeoutMs?: number, directTimeoutMs?: number }} [options]
 */
function activate(api, options = {}) {
  if (!api || !api.rpc || typeof api.rpc.handle !== 'function') {
    throw new Error('hi-music: api.rpc is unavailable');
  }

  const config = {
    timeoutMs: positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS),
    directTimeoutMs: positiveInt(options.directTimeoutMs, DEFAULT_DIRECT_TIMEOUT_MS),
    onAudioUrl: () => {},
  };

  // 1) 刚签发的音频 URL：一次性放行，跟随重定向。
  let issuedRule = null;
  if (api.media && typeof api.media.allow === 'function') {
    issuedRule = api.media.allow({
      followRedirects: true,
      ttlMs: ISSUED_URL_TTL_MS,
      resourceTypes: ['media', 'xhr'],
    });
    // 2) 酷我音频与封面图片（img*.kuwo.cn）：按路径/内容类型/资源类型判断。
    api.media.allow({
      hosts: ['kuwo.cn', '*.kuwo.cn'],
      test: mediaTest,
      followRedirects: true,
      ttlMs: ISSUED_URL_TTL_MS,
      resourceTypes: ['media', 'xhr', 'image'],
    });
  }
  config.onAudioUrl = (url) => {
    try {
      if (issuedRule && typeof issuedRule.add === 'function') issuedRule.add(url);
    } catch {
      // 放行失败不阻断播放地址返回；hosts 规则仍覆盖酷我 CDN
    }
  };

  api.rpc.handle('request', async (action, params) => {
    const startedAt = Date.now();
    const actionName = typeof action === 'string' ? action : '';
    if (!ACTIONS.has(actionName)) {
      safeLog(api, 'warn', `hi-music: rejected action "${actionName.slice(0, 32)}"`);
      return { ok: false, error: { code: 'unsupported', message: '不支持的请求动作' } };
    }
    const safeParams = params && typeof params === 'object' && !Array.isArray(params)
      ? params
      : {};
    try {
      const data = await handleAction(api, actionName, safeParams, config);
      if (actionName === 'getUrl' && data && typeof data === 'object') {
        const bitrate = Number(data.bitrate);
        const bitrateText = Number.isFinite(bitrate) && bitrate > 0 ? String(Math.round(bitrate)) : '0';
        // 只记录 via/format/bitrate/quality，不带 URL、key、歌名、歌手。
        safeLog(
          api,
          'info',
          `hi-music getUrl ok via=${audioLogToken(data.via, 'unknown')}`
          + ` format=${audioLogToken(data.format, 'unknown')}`
          + ` bitrate=${bitrateText}`
          + ` quality=${audioLogToken(data.quality, 'unknown')}`,
        );
      } else {
        safeLog(api, 'info', `hi-music ${actionName} ok (${Date.now() - startedAt} ms)`);
      }
      return { ok: true, data };
    } catch (error) {
      const mapped = error instanceof HiError
        ? error
        : new HiError('unavailable', 'hi-music 请求失败');
      const payload = { code: mapped.code, message: mapped.message };
      if (Number.isFinite(mapped.httpStatus)) payload.httpStatus = mapped.httpStatus;
      if (Number.isFinite(mapped.retryAfterMs)) payload.retryAfterMs = mapped.retryAfterMs;
      safeLog(api, 'warn', `hi-music ${actionName} failed: ${mapped.code} (${Date.now() - startedAt} ms)`);
      return { ok: false, error: payload };
    }
  });
}

activate._internals = {
  ACTIONS,
  ALBUM_SONG_LIMIT,
  PLAYLIST_SONG_LIMIT,
  classifyApiMessage,
  mediaTest,
  normalizeAudioUrl,
  parseRetryAfter,
  audioQualityOf,
};

module.exports = activate;
