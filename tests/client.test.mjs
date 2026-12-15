// 项目/hi-music-folia-mod/tests/client.test.mjs
// client.mjs 的纯函数与能力测试；用 mock folium 走 RPC，不联网。

import test from 'node:test';
import assert from 'node:assert/strict';

import activate, {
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
} from '../mod/client.mjs';

function makeFolium({ rpc = async () => ({ ok: true, data: null }), pureMusic = () => false } = {}) {
  const registered = [];
  const homeTabs = [];
  const errors = [];
  const calls = [];
  const folium = {
    registries: {
      homeTabs: {
        register(def) {
          homeTabs.push(def);
          return { id: `hi-music:${def.id}`, unregister() {} };
        },
      },
    },
    sources: {
      register(def) {
        registered.push(def);
        return { id: `folium.hi-music.${def.id}`, unregister() {}, changed() {}, notify() {} };
      },
      supports() {
        return true;
      },
      error(code, message, details) {
        const error = new Error(message);
        error.code = code;
        if (details && Number.isFinite(details.httpStatus)) error.httpStatus = details.httpStatus;
        if (details && Number.isFinite(details.retryAfterMs)) error.retryAfterMs = details.retryAfterMs;
        if (details && details.cause !== undefined) error.cause = details.cause;
        errors.push({ code, message, details });
        return error;
      },
      pageStore() {
        return { get() { return null; }, set() {}, keys() { return []; } };
      },
    },
    rpc: {
      async call(name, action, params) {
        calls.push({ name, action, params });
        return rpc(action, params);
      },
    },
    i18n: {
      key(i18nKey, params) {
        return { i18nKey, ...(params ? { params } : {}) };
      },
      text(key) {
        return key;
      },
    },
    lyrics: { isPureMusicText: (value) => pureMusic(value) },
    log: { info() {}, warn() {}, error() {} },
    env: { context: 'main' },
    host: { folium: { major: 2, minor: 2 }, folia: '0.8.4' },
  };
  return { folium, registered, homeTabs, errors, calls };
}

function setup(options) {
  const harness = makeFolium(options);
  activate(harness.folium);
  assert.equal(harness.registered.length, 1);
  return { ...harness, source: harness.registered[0] };
}

test('activate：用 explore@1 接 Folia 原生首页，不注册自定义 homeTabs 面板', async () => {
  const harness = makeFolium({
    rpc: async (action) => {
      if (action === 'homePlaylists') {
        return {
          ok: true,
          data: {
            list: [{
              id: '1082685104',
              name: '每日最新单曲推荐',
              coverUrl: 'https://img1.kuwo.cn/star/userpl2015/10/13/cover.jpg',
              trackCount: 678,
              playCount: 206110000,
              creator: '酷小编',
              description: '官方，每日最新单曲推荐',
            }],
          },
        };
      }
      throw new Error(`未预期的动作 ${action}`);
    },
  });
  activate(harness.folium);
  assert.equal(harness.homeTabs.length, 0, '自定义首页面板已移除');
  const source = harness.registered[0];
  const feed = await source.capabilities['explore@1'].getFeed();
  assert.equal(feed.sections.length, 1);
  assert.equal(feed.sections[0].title['zh-CN'], '推荐歌单');
  assert.equal(feed.sections[0].items.length, 1);
  assert.equal(feed.sections[0].items[0].kind, 'collection');
  assert.equal(feed.sections[0].items[0].collection.id, '1082685104');
  assert.equal(feed.sections[0].items[0].collection.trackCount, 678);
});

function rawSong(id, overrides = {}) {
  return {
    id: String(id),
    name: `歌曲${id}`,
    artist: '测试歌手',
    album_name: '测试专辑',
    album_id: '100',
    pic_url: `http://img1.kuwo.cn/star/albumcover/120/a/b/${id}.jpg`,
    duration: 200,
    platform: 'kuwo',
    minfo: [
      { level: 'ff', bitrate: '2000', format: 'flac', size: '20Mb' },
      { level: 'p', bitrate: '320', format: 'mp3', size: '8Mb' },
    ],
    hasSQ: true,
    hasHQ: true,
    ...overrides,
  };
}

const SUN_YANZI = {
  id: '95769',
  name: '我不难过',
  artist: '孙燕姿',
  album_name: '未完成',
  album_id: '2160',
  pic_url: 'http://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg',
  duration: 320,
  platform: 'kuwo',
  minfo: [{ level: 'ff', bitrate: '2000', format: 'flac', size: '34.14Mb' }],
  hasSQ: true,
  hasHQ: true,
};

test('注册：在同步阶段注册 main 音源，声明全部能力与 Q2 开关', () => {
  const { source, calls, registered } = setup();
  assert.equal(registered.length, 1);
  assert.equal(source.id, 'main');
  assert.deepEqual(source.displayName, { i18nKey: 'name.full' });
  assert.deepEqual(source.shortName, { i18nKey: 'name.short' });
  assert.deepEqual(source.mark, { letter: 'H', color: '#6aa8ff' });
  assert.deepEqual(
    Object.keys(source.capabilities).sort(),
    ['auth@1', 'catalog@1', 'covers@1', 'explore@1', 'lyrics@1', 'playback.audio@1', 'recommendations@1', 'search@1', 'songs@1'],
  );
  assert.equal(source.capabilities['songs@1'].metadataMatch, true);
  assert.deepEqual(source.capabilities['lyrics@1'].crossSource.linesOnly, true);
  assert.deepEqual(source.capabilities['lyrics@1'].crossSource.name, { i18nKey: 'name.short' });
  assert.deepEqual(source.capabilities['playback.audio@1'].audioQualityLevels, ['standard', 'high', 'lossless']);
  assert.deepEqual(source.capabilities['covers@1'].hosts, ['*.kuwo.cn']);
  assert.equal(calls.length, 0);
});

test('DTO：歌曲字段归一化、封面 https 化、data 保持小体积', () => {
  const song = normalizeSong(SUN_YANZI);
  assert.deepEqual(song, {
    id: '95769',
    title: '我不难过',
    artists: [{ id: '', name: '孙燕姿', ref: false }],
    album: {
      id: '2160',
      name: '未完成',
      coverUrl: 'https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg',
    },
    coverUrl: 'https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg',
    durationMs: 320000,
    data: { hasFlac: true },
  });
  assert.ok(JSON.stringify(song.data).length <= 16 * 1024);
  assert.ok(JSON.stringify(song.data).length < 64, 'data 不应塞入 minfo 大对象');
});

test('DTO：缺字段回退与坏数据', () => {
  const bare = normalizeSong({ id: '1', name: '无专辑', artist: '某人', duration: 0 });
  assert.equal(bare.album, undefined);
  assert.equal(bare.coverUrl, undefined);
  assert.equal(bare.durationMs, undefined);
  assert.deepEqual(bare.artists, [{ id: '', name: '某人', ref: false }]);

  const noArtist = normalizeSong({ id: '2', name: '无名', artist: '' });
  assert.deepEqual(noArtist.artists, [{ id: '', name: '未知歌手', ref: false }]);

  const noAlbumId = normalizeSong({ id: '3', name: '无 ID 专辑', artist: 'A', album_name: '专辑名' });
  assert.deepEqual(noAlbumId.album, { id: '', name: '专辑名', ref: false });

  assert.throws(() => normalizeSong({ name: '没有 id' }), (error) => error.code === 'invalid-response');
  assert.throws(() => normalizeSongs('not-array'), (error) => error.code === 'invalid-response');
  assert.throws(
    () => normalizeSongs([{ name: '全都缺 id' }, { name: '也缺 id' }]),
    (error) => error.code === 'invalid-response' && /无法解析/.test(error.message),
  );

  const mixed = normalizeSongs([{ name: '缺 id' }, rawSong(9)]);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].id, '9');

  assert.equal(normalizeCoverUrl('http://img1.kuwo.cn/a.jpg'), 'https://img1.kuwo.cn/a.jpg');
  assert.equal(normalizeCoverUrl('//img1.kuwo.cn/a.jpg'), 'https://img1.kuwo.cn/a.jpg');
  assert.equal(normalizeCoverUrl(''), '');
  assert.equal(rawHasFlac({ minfo: [{ format: 'FLAC' }] }), true);
  assert.equal(rawHasFlac({ minfo: 'level:ff,bitrate:2000,format:flac;' }), true);
  assert.equal(rawHasFlac({ hasLossless: true }), true);
  assert.equal(rawHasFlac({ minfo: [{ format: 'mp3' }] }), false);
  assert.equal(durationMs(320), 320000);
  assert.equal(durationMs('320'), 320000);
  assert.equal(durationMs('05:20'), 320000);
  assert.equal(durationMs(''), 0);
  assert.equal(durationMs('bad'), 0);
  assert.equal(cleanSongId(' 95769 '), '95769');
  assert.equal(cleanSongId('abc'), '');
  assert.equal(cleanSongId(95769), '95769');
});

test('生成端分页：searchSongs 按 50 条窗口换算 page，并切片/汇总 total', async () => {
  const TOTAL = 120;
  const { source, calls } = setup({
    rpc: async (action, params) => {
      assert.equal(action, 'searchFast');
      const start = (params.page - 1) * params.size;
      const list = [];
      for (let index = start; index < Math.min(start + params.size, TOTAL); index += 1) {
        list.push(rawSong(index + 1));
      }
      return { ok: true, data: { total: TOTAL, list } };
    },
  });
  const search = source.capabilities['search@1'].searchSongs;

  const page = await search('  告五人  ', 10, 20);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    name: 'request',
    action: 'searchFast',
    params: { keyword: '告五人', page: 1, size: 50 },
  });
  assert.equal(page.total, 120);
  assert.equal(page.items.length, 10);
  assert.equal(page.items[0].id, '21');
  assert.equal(page.items[9].id, '30');
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, 30);

  calls.length = 0;
  const last = await search('告五人', 30, 100);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.page, 3);
  assert.equal(last.items.length, 20);
  assert.equal(last.items[0].id, '101');
  assert.equal(last.items[19].id, '120');
  assert.equal(last.hasMore, false);
  assert.equal(last.nextOffset, 120);

  calls.length = 0;
  const wide = await search('告五人', 60, 0);
  assert.equal(wide.items.length, 60);
  assert.equal(wide.nextOffset, 60);
  assert.equal(wide.hasMore, true);
  assert.deepEqual(calls.map((call) => call.params.page), [1, 2]);
});

test('searchSongs：空关键词不请求，返回空页；失败一律抛错', async () => {
  const { source, calls, errors } = setup({
    rpc: async () => {
      throw new Error('不该被调用');
    },
  });
  const search = source.capabilities['search@1'].searchSongs;
  assert.deepEqual(await search('', 20, 0), { items: [], total: 0, hasMore: false });
  assert.deepEqual(await search('   ', 20, 0), { items: [], total: 0, hasMore: false });
  assert.deepEqual(await search('x', 0, 0), { items: [], total: 0, hasMore: false });
  assert.equal(calls.length, 0);

  const failing = setup({
    rpc: async () => ({ ok: false, error: { code: 'network', message: '请求超时', httpStatus: 503 } }),
  });
  await assert.rejects(
    failing.source.capabilities['search@1'].searchSongs('告五人', 20, 0),
    (error) => {
      assert.equal(error.code, 'network');
      assert.equal(error.httpStatus, 503);
      assert.equal(error.message, '请求超时');
      return true;
    },
  );
  assert.equal(failing.errors.length, 1);
  assert.equal(failing.errors[0].code, 'network');
  console.log('  [search 错误已映射]', failing.errors[0].code);

  const malformed = setup({ rpc: async () => ({ ok: true, data: { total: 1 } }) });
  await assert.rejects(
    malformed.source.capabilities['search@1'].searchSongs('告五人', 20, 0),
    (error) => error.code === 'invalid-response',
  );
  assert.ok(errors.length === 0);

  // P2-01：上游单页混入坏条目，跳过坏条目后不能出现“空页 + hasMore=true + nextOffset 不前进”
  const partial = setup({
    rpc: async () => ({
      ok: true,
      data: {
        total: 2,
        list: [rawSong(52001, { name: '好条目' }), { name: '没有 id 的坏条目' }],
      },
    }),
  });
  const searchPartial = partial.source.capabilities['search@1'].searchSongs;
  const first = await searchPartial('部分坏条目', 5, 0);
  assert.equal(first.items.length, 1);
  assert.equal(first.total, 2);
  assert.equal(first.hasMore, false, '原始 total 与可翻页条数不一致时不能虚报 hasMore');
  const again = await searchPartial('部分坏条目', 5, first.nextOffset);
  assert.equal(again.items.length, 0);
  assert.equal(again.hasMore, false, '按 nextOffset 再取应结束，而不是原地重试');
});

test('getSong / getAvailability：songinfo、空结果、非法 id 与错误', async () => {
  const { source, calls } = setup({
    rpc: async (action, params) => {
      assert.equal(action, 'songinfoFast');
      assert.deepEqual(params, { songid: '95769' });
      return { ok: true, data: { info: { count: 1 }, total: 1, list: [SUN_YANZI] } };
    },
  });
  const songs = source.capabilities['songs@1'];
  const song = await songs.getSong('95769');
  assert.equal(song.id, '95769');
  assert.equal(song.title, '我不难过');
  assert.equal(calls.length, 1);

  assert.equal(await songs.getSong('abc'), null);
  assert.equal(calls.length, 1, '非法 id 不发请求');
  assert.deepEqual(songs.getAvailability(song), { state: 'unknown' });

  const empty = setup({ rpc: async () => ({ ok: true, data: { list: [] } }) });
  assert.equal(await empty.source.capabilities['songs@1'].getSong('1'), null);

  const missing = setup({ rpc: async () => ({ ok: true, data: null }) });
  assert.equal(await missing.source.capabilities['songs@1'].getSong('1'), null);

  const failed = setup({ rpc: async () => ({ ok: false, error: { code: 'network', message: '断网' } }) });
  await assert.rejects(
    failed.source.capabilities['songs@1'].getSong('1'),
    (error) => error.code === 'network',
  );

  const bad = setup({ rpc: async () => ({ ok: true, data: { info: {}, total: 0 } }) });
  await assert.rejects(
    bad.source.capabilities['songs@1'].getSong('1'),
    (error) => error.code === 'invalid-response',
  );
});

test('getAudioSource：请求 getUrl、返回真实 quality、空 URL 抛 not-playable', async () => {
  const { source, calls } = setup({
    rpc: async (action, params) => {
      assert.equal(action, 'getUrl');
      return {
        ok: true,
        data: {
          url: 'https://car-er.kuwo.cn/x.flac',
          format: 'flac',
          bitrate: 2000,
          quality: 'lossless',
          via: 'direct',
        },
      };
    },
  });
  const audio = source.capabilities['playback.audio@1'];
  const result = await audio.getAudioSource(normalizeSong(SUN_YANZI), 'lossless');
  assert.deepEqual(result, { url: 'https://car-er.kuwo.cn/x.flac', quality: 'lossless' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
    name: '我不难过',
    artist: '孙燕姿',
  });

  const noFlac = setup({
    rpc: async () => ({
      ok: true,
      data: { url: 'https://kw-bj.kuwo.cn/x.mp3', format: 'mp3', bitrate: 128 },
    }),
  });
  const downgraded = await noFlac.source.capabilities['playback.audio@1']
    .getAudioSource(normalizeSong({ ...SUN_YANZI, minfo: [], hasSQ: false }), 'lossless');
  assert.equal(downgraded.quality, 'standard');
  assert.equal(noFlac.calls[0].params.hasFlac, false);

  const empty = setup({ rpc: async () => ({ ok: true, data: {} }) });
  await assert.rejects(
    empty.source.capabilities['playback.audio@1'].getAudioSource(normalizeSong(SUN_YANZI), 'lossless'),
    (error) => error.code === 'not-playable',
  );

  const notPlayable = setup({
    rpc: async () => ({ ok: false, error: { code: 'not-playable', message: '暂无可用音源' } }),
  });
  await assert.rejects(
    notPlayable.source.capabilities['playback.audio@1']
      .getAudioSource(normalizeSong(SUN_YANZI), 'lossless'),
    (error) => error.code === 'not-playable' && error.message === '暂无可用音源',
  );

  const brokenScheme = setup({
    rpc: async () => ({ ok: true, data: { url: 'javascript:alert(1)', quality: 'high' } }),
  });
  await assert.rejects(
    brokenScheme.source.capabilities['playback.audio@1']
      .getAudioSource(normalizeSong(SUN_YANZI), 'high'),
    (error) => error.code === 'invalid-response',
  );
});

test('quality 映射：flac 无损、mp3 320 高档、128/aac 标准，不谎报', () => {
  assert.equal(audioQualityOf('flac', 2000), 'lossless');
  assert.equal(audioQualityOf('FLAC', 2000), 'lossless');
  assert.equal(audioQualityOf('mp3', 320), 'high');
  assert.equal(audioQualityOf('mp3', 256), 'high');
  assert.equal(audioQualityOf('mp3', 128), 'standard');
  assert.equal(audioQualityOf('aac', 1), 'standard');
  assert.equal(audioQualityOf('m4a', 320), 'standard');
  assert.equal(audioQualityOf('', 0), 'standard');
});

test('lyrics：字符串/对象兼容、null 与空串、纯音乐、错误传播', async () => {
  const { source, calls } = setup({
    rpc: async (action, params) => {
      assert.equal(action, 'getLyric');
      assert.deepEqual(params, { songid: '95769' });
      return { ok: true, data: '[00:00.378]我不难过\n[00:03.226]词：杨明学' };
    },
  });
  const lyrics = source.capabilities['lyrics@1'];
  const result = await lyrics.getLyrics(normalizeSong(SUN_YANZI));
  assert.deepEqual(result, {
    main: { format: 'lrc', text: '[00:00.378]我不难过\n[00:03.226]词：杨明学' },
    isPureMusic: false,
  });
  assert.equal(calls.length, 1);

  const asObject = setup({
    rpc: async () => ({ ok: true, data: { lrc: '[00:01.00]对象形态' } }),
  });
  const objectResult = await asObject.source.capabilities['lyrics@1']
    .getLyrics(normalizeSong(SUN_YANZI));
  assert.equal(objectResult.main.text, '[00:01.00]对象形态');

  const asText = setup({ rpc: async () => ({ ok: true, data: { text: '[00:02.00]text 字段' } }) });
  assert.equal(
    (await asText.source.capabilities['lyrics@1'].getLyrics(normalizeSong(SUN_YANZI))).main.text,
    '[00:02.00]text 字段',
  );

  const none = setup({ rpc: async () => ({ ok: true, data: null }) });
  assert.equal(await none.source.capabilities['lyrics@1'].getLyrics(normalizeSong(SUN_YANZI)), null);
  const blank = setup({ rpc: async () => ({ ok: true, data: '   \n' }) });
  assert.equal(await blank.source.capabilities['lyrics@1'].getLyrics(normalizeSong(SUN_YANZI)), null);

  const bad = setup({ rpc: async () => ({ ok: true, data: { unexpected: 1 } }) });
  await assert.rejects(
    bad.source.capabilities['lyrics@1'].getLyrics(normalizeSong(SUN_YANZI)),
    (error) => error.code === 'invalid-response',
  );

  const failed = setup({
    rpc: async () => ({ ok: false, error: { code: 'network', message: '超时' } }),
  });
  await assert.rejects(
    failed.source.capabilities['lyrics@1'].getLyrics(normalizeSong(SUN_YANZI)),
    (error) => error.code === 'network',
  );
  assert.equal(failed.errors.length, 1);

  const pure = setup({
    rpc: async () => ({ ok: true, data: '纯音乐，请欣赏' }),
    pureMusic: () => true,
  });
  const pureResult = await pure.source.capabilities['lyrics@1']
    .getLyrics(normalizeSong(SUN_YANZI));
  assert.equal(pureResult.isPureMusic, true);
  assert.equal(pureResult.main.text, '纯音乐，请欣赏');

  assert.equal(lyricTextOf('abc'), 'abc');
  assert.equal(lyricTextOf(null), null);
  assert.throws(() => lyricTextOf(42), (error) => error.code === 'invalid-response');
});

test('crossSource：只认数字 id，行级歌词声明', async () => {
  const { source } = setup();
  const lyrics = source.capabilities['lyrics@1'];
  assert.equal(lyrics.crossSource.linesOnly, true);
  assert.equal(lyrics.songIdOf('95769'), '95769');
  assert.equal(lyrics.songIdOf(' 95769 '), '95769');
  assert.equal(lyrics.songIdOf('abc'), null);
  assert.equal(lyrics.songIdOf('12a'), null);
  assert.equal(lyrics.songIdOf(''), null);
  assert.equal(lyrics.songIdOf(95769), null);
});

test('catalog：专辑详情/曲目分页、歌单回退、缺字段与错误', async () => {
  const albumList = [1, 2, 3, 4, 5].map((id) => rawSong(id));
  const albumData = {
    info: {
      name: '未完成',
      artist: '孙燕姿',
      pic: 'http://img1.kuwo.cn/star/albumcover/300/s4s4/98/1020404523.jpg',
      releaseDate: '2003-01-10',
      desc: '专辑简介',
      playCnt: 12345,
      count: 5,
    },
    list: albumList,
  };
  const playlistAll = [rawSong(11), rawSong(12), rawSong(13)];
  const { source, calls } = setup({
    rpc: async (action, params) => {
      if (action === 'album') {
        assert.equal(params.id, '2160');
        assert.ok(params.song_num >= 1 && params.song_num <= 500);
        return { ok: true, data: { ...albumData, list: albumData.list.slice(0, params.song_num) } };
      }
      if (action === 'playlistFast') {
        assert.ok(params.id === '123' || params.id === '90002');
        assert.ok(params.song_num >= 1 && params.song_num <= 1000);
        const list = playlistAll.slice(0, params.song_num);
        return { ok: true, data: { info: { name: '', count: list.length }, list } };
      }
      throw new Error(`未预期的动作 ${action}`);
    },
  });
  const catalog = source.capabilities['catalog@1'];

  const detail = await catalog.getAlbumDetail('2160');
  assert.deepEqual(detail, {
    id: '2160',
    type: 'album',
    name: '未完成',
    artists: [{ id: '', name: '孙燕姿', ref: false }],
    coverUrl: 'https://img1.kuwo.cn/star/albumcover/300/s4s4/98/1020404523.jpg',
    description: '专辑简介',
    publishedAt: Date.UTC(2003, 0, 10),
    playCount: 12345,
    trackCount: 5,
  });
  assert.deepEqual(calls[0].params, { id: '2160', song_num: 50 });

  const tracks = await catalog.getAlbumTracks('2160', 2, 1);
  // 只向后端取 offset+limit=3 的前缀，再切出第 2、3 首；还可能有下一页，total 暂不谎报
  assert.equal(calls[1].params.song_num, 3);
  assert.equal(tracks.total, undefined);
  assert.equal(tracks.items.length, 2);
  assert.deepEqual(tracks.items.map((song) => song.id), ['2', '3']);
  assert.equal(tracks.hasMore, true);
  assert.equal(tracks.nextOffset, 3);

  const lastTracks = await catalog.getAlbumTracks('2160', 10, 4);
  assert.equal(calls[2].params.song_num, 14);
  assert.deepEqual(lastTracks.items.map((song) => song.id), ['5']);
  assert.equal(lastTracks.total, 5);
  assert.equal(lastTracks.hasMore, false);

  const playlist = await catalog.getPlaylistDetail('123');
  assert.deepEqual(playlist, {
    id: '123',
    type: 'playlist',
    name: '酷我歌单 123',
    trackCount: 3,
    coverUrl: 'https://img1.kuwo.cn/star/albumcover/120/a/b/11.jpg',
  });
  assert.equal(calls[3].params.song_num, 50);

  const playlistTracks = await catalog.getPlaylistTracks('123', 2, 1);
  assert.equal(calls[4].params.song_num, 3);
  assert.deepEqual(playlistTracks.items.map((song) => song.id), ['12', '13']);
  assert.equal(playlistTracks.hasMore, true);
  assert.equal(playlistTracks.total, undefined);

  const playlistRest = await catalog.getPlaylistTracks('123', 2, 2);
  assert.equal(calls[5].params.song_num, 4);
  assert.deepEqual(playlistRest.items.map((song) => song.id), ['13']);
  assert.equal(playlistRest.total, 3);
  assert.equal(playlistRest.hasMore, false);

  // P2-02：上游歌单名恒为空时，优先使用宿主已持有的 collection 的名称/封面/描述
  const hosted = await catalog.getPlaylistDetail('90002', {
    id: '90002',
    type: 'playlist',
    name: '宿主已有歌单名',
    coverUrl: 'https://img1.kuwo.cn/star/albumcover/240/host.jpg',
    description: '宿主已有描述',
  });
  assert.equal(hosted.name, '宿主已有歌单名');
  assert.equal(hosted.coverUrl, 'https://img1.kuwo.cn/star/albumcover/240/host.jpg');
  assert.equal(hosted.description, '宿主已有描述');
  assert.equal(hosted.trackCount, 3);

  assert.equal(await catalog.getAlbumDetail('abc'), null);
  assert.equal(await catalog.getPlaylistDetail(''), null);

  const missing = setup({ rpc: async () => ({ ok: true, data: null }) });
  assert.equal(await missing.source.capabilities['catalog@1'].getAlbumDetail('2160'), null);
  assert.deepEqual(
    await missing.source.capabilities['catalog@1'].getAlbumTracks('2160', 10, 0),
    { items: [], total: 0, hasMore: false },
  );

  const broken = setup({ rpc: async () => ({ ok: true, data: { info: {} } }) });
  await assert.rejects(
    broken.source.capabilities['catalog@1'].getAlbumDetail('2160'),
    (error) => error.code === 'invalid-response',
  );

  const failed = setup({
    rpc: async () => ({ ok: false, error: { code: 'network', message: '断网' } }),
  });
  await assert.rejects(
    failed.source.capabilities['catalog@1'].getAlbumTracks('2160', 10, 0),
    (error) => error.code === 'network',
  );
});

test('catalog：缺 info/封面的回退', () => {
  const detail = normalizeAlbumDetail({ list: [rawSong(1, { album_name: '回退专辑', artist: '回退歌手' })] }, '9');
  assert.equal(detail.name, '回退专辑');
  assert.equal(detail.artists[0].name, '回退歌手');
  assert.equal(detail.coverUrl, 'https://img1.kuwo.cn/star/albumcover/120/a/b/1.jpg');
  assert.equal(detail.trackCount, 1);

  const playlist = normalizePlaylistDetail({ info: {}, list: [] }, '77');
  assert.equal(playlist.name, '酷我歌单 77');
  assert.equal(playlist.trackCount, 0);

  const hosted = normalizePlaylistDetail({ info: {}, list: [] }, '77', {
    collection: {
      name: '宿主歌单',
      coverUrl: 'http://img1.kuwo.cn/star/albumcover/240/host.jpg',
      description: '宿主描述',
    },
  });
  assert.equal(hosted.name, '宿主歌单');
  assert.equal(hosted.coverUrl, 'https://img1.kuwo.cn/star/albumcover/240/host.jpg');
  assert.equal(hosted.description, '宿主描述');

  const onlyYear = normalizeAlbumDetail({ info: { name: 'x', releaseDate: '2003' }, list: [] }, '1');
  assert.equal(onlyYear.publishedAt, Date.UTC(2003, 0, 1));
  assert.equal(parseReleaseDate('2003-01-10'), Date.UTC(2003, 0, 10));
  assert.equal(parseReleaseDate('not-a-date'), null);
});

test('covers：酷我封面 240/800/1200 规则、identity/original/requestedSize', () => {
  const url = new URL('https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg');
  assert.equal(
    covers.sized(url, 64),
    'https://img1.kuwo.cn/star/albumcover/240/s4s4/98/1020404523.jpg',
  );

  const u300 = new URL('https://img1.kuwo.cn/star/albumcover/300/s4s4/98/1020404523.jpg');
  assert.equal(
    covers.sized(u300, 300),
    'https://img1.kuwo.cn/star/albumcover/800/s4s4/98/1020404523.jpg',
  );

  const u500 = new URL('https://img1.kuwo.cn/star/albumcover/500/s4s4/98/1020404523.jpg');
  assert.equal(
    covers.sized(u500, 500),
    'https://img1.kuwo.cn/star/albumcover/800/s4s4/98/1020404523.jpg',
  );

  const u120 = new URL('https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg');
  assert.equal(
    covers.sized(u120, 1000),
    'https://img1.kuwo.cn/star/albumcover/1000/s4s4/98/1020404523.jpg',
  );
  const u2000 = new URL('https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg');
  assert.equal(
    covers.sized(u2000, 2000),
    'https://img1.kuwo.cn/star/albumcover/1200/s4s4/98/1020404523.jpg',
  );

  const starhead = new URL('https://img4.kuwo.cn/star/starheads/300/12/34/56.jpg');
  assert.equal(
    covers.sized(starhead, 64),
    'https://img4.kuwo.cn/star/starheads/240/12/34/56.jpg',
  );

  const notKuwo = new URL('https://example.com/star/albumcover/120/a.jpg');
  assert.equal(covers.sized(notKuwo, 64), null);
  assert.equal(notKuwo.href, 'https://example.com/star/albumcover/120/a.jpg');
  const nonImg = new URL('https://www.kuwo.cn/star/albumcover/120/a.jpg');
  assert.equal(covers.sized(nonImg, 64), null);
  assert.equal(covers.identity(nonImg), null);
  assert.equal(covers.original(nonImg), null);
  assert.equal(covers.requestedSize(nonImg), undefined);

  const badPath = new URL('https://img1.kuwo.cn/star/albumcover/abc/a.jpg');
  assert.equal(covers.sized(badPath, 64), null);

  const a = new URL('https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg');
  const b = new URL('https://img1.kuwo.cn/star/albumcover/800/s4s4/98/1020404523.jpg');
  assert.equal(covers.identity(a), covers.identity(b));
  assert.equal(covers.requestedSize(a), 120);
  assert.equal(covers.requestedSize(b), 800);
  assert.equal(
    covers.original(a),
    'https://img1.kuwo.cn/star/albumcover/1200/s4s4/98/1020404523.jpg',
  );
  assert.deepEqual(covers.hosts, ['*.kuwo.cn']);
});

test('本地匹配（Q2=B）：按歌名/歌手搜索后取回歌曲信息与跨源歌词', async () => {
  const { source } = setup({
    rpc: async (action, params) => {
      if (action === 'searchFast') {
        assert.equal(params.keyword, '我不难过 孙燕姿');
        return { ok: true, data: { total: 1, list: [SUN_YANZI] } };
      }
      if (action === 'songinfoFast') {
        assert.equal(params.songid, '95769');
        return { ok: true, data: { list: [SUN_YANZI] } };
      }
      if (action === 'getLyric') {
        assert.equal(params.songid, '95769');
        return { ok: true, data: '[00:00.00]我不难过' };
      }
      throw new Error(`未预期的动作 ${action}`);
    },
  });
  const songs = source.capabilities['songs@1'];
  const lyrics = source.capabilities['lyrics@1'];
  const search = source.capabilities['search@1'].searchSongs;

  assert.equal(songs.metadataMatch, true);
  assert.equal(lyrics.crossSource.linesOnly, true);

  const page = await search('我不难过 孙燕姿', 5, 0);
  assert.equal(page.items[0].id, '95769');
  assert.equal(page.items[0].title, '我不难过');
  assert.equal(page.items[0].artists[0].name, '孙燕姿');

  const song = await songs.getSong(page.items[0].id);
  assert.equal(song.data.hasFlac, true);
  const lyric = await lyrics.getLyrics(song);
  assert.equal(lyric.main.text, '[00:00.00]我不难过');
  assert.equal(lyrics.songIdOf(song.id), '95769');
});

test('slicePage 辅助函数：偏移、已知 total 与未知 total', () => {
  const items = [1, 2, 3, 4, 5];
  assert.deepEqual(slicePage(items, 5, 2, 1), { items: [2, 3], total: 5, hasMore: true, nextOffset: 3 });
  assert.deepEqual(slicePage(items, 5, 10, 4), { items: [5], total: 5, hasMore: false, nextOffset: 5 });
  const unknown = slicePage(items, undefined, 10, 0);
  assert.deepEqual(unknown, { items: [1, 2, 3, 4, 5], hasMore: false, nextOffset: 5 });
});
