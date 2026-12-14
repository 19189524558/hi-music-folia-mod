// 项目/hi-music-folia-mod/tests/main.test.mjs
// main 入口测试：mock api.net.fetch / api.rpc / api.media，不联网、不接触真实 key 以外的服务。

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const activate = require('../mod/index.cjs');

const SOURCE_TEXT = readFileSync(new URL('../mod/index.cjs', import.meta.url), 'utf8');
const KEY_MATCH = /const API_KEY = '([^']+)'/.exec(SOURCE_TEXT);
assert.ok(KEY_MATCH, 'index.cjs 必须声明 API_KEY');
const API_KEY = KEY_MATCH[1];
const API_ORIGIN = 'https://api.hi-music.ltd';
const API_PATH = '/api/kuwo';

function makeResponse(spec) {
  const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
  const headers = spec.headers || {};
  return {
    status: spec.status ?? 200,
    ok: (spec.status ?? 200) >= 200 && (spec.status ?? 200) < 300,
    headers: {
      get(name) {
        const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
        return key ? headers[key] : null;
      },
    },
    async text() {
      return body;
    },
  };
}

function makeApi(responder) {
  const handlers = new Map();
  const mediaRules = [];
  const calls = [];
  const logs = [];
  const api = {
    rpc: {
      handle(name, fn) {
        handlers.set(name, fn);
      },
    },
    net: {
      async fetch(url, init) {
        calls.push({ url, init });
        const spec = await responder(url, init, calls.length);
        if (spec && spec.throw) throw spec.throw;
        if (spec && spec.hang) {
          return new Promise((_, reject) => {
            const signal = init && init.signal;
            const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal) {
              if (signal.aborted) fail();
              else signal.addEventListener('abort', fail, { once: true });
            }
          });
        }
        return makeResponse(spec || { body: { code: 0, data: null } });
      },
    },
    media: {
      allow(rule) {
        const entry = { rule, urls: [] };
        mediaRules.push(entry);
        const disposer = () => {};
        disposer.add = (url) => entry.urls.push(url);
        return disposer;
      },
    },
    log: {
      info(message) { logs.push(['info', message]); },
      warn(message) { logs.push(['warn', message]); },
      error(message) { logs.push(['error', message]); },
    },
  };
  activate(api, { timeoutMs: 60, directTimeoutMs: 60 });
  assert.equal(handlers.has('request'), true);
  return {
    api,
    mediaRules,
    calls,
    logs,
    request: (action, params) => handlers.get('request')(action, params),
  };
}

const isMobi = (url) => url.startsWith('https://mobi.kuwo.cn/mobi.s?');
const bodyOf = (call) => new URLSearchParams(call.init.body);
const queryOf = (call) => new URL(call.url).searchParams;

test('activate：注册 request 与两条媒体规则，不把 key 放进日志', () => {
  const { mediaRules, logs } = makeApi(() => {
    throw new Error('不应发起请求');
  });
  assert.equal(mediaRules.length, 2);

  const issued = mediaRules[0].rule;
  assert.equal(issued.followRedirects, true);
  assert.equal(issued.ttlMs, 2 * 60 * 60 * 1000);
  assert.equal(issued.hosts, undefined);
  assert.equal(typeof mediaRules[0].urls.push, 'function');

  const hostsRule = mediaRules[1].rule;
  assert.deepEqual(hostsRule.hosts, ['kuwo.cn', '*.kuwo.cn']);
  assert.equal(hostsRule.followRedirects, true);
  assert.equal(typeof hostsRule.test, 'function');
  assert.deepEqual(hostsRule.resourceTypes, ['media', 'xhr', 'image']);

  const all = logs.map((entry) => entry.join(' ')).join('\n');
  assert.equal(all.includes(API_KEY), false);
});

test('mediaTest：只放行酷我音频与 img* 封面/头像，拒绝其他请求', () => {
  const { mediaRules } = makeApi(() => ({ body: { code: 0, data: null } }));
  const testRule = mediaRules[1].rule.test;
  const request = (url, overrides = {}) => ({
    url,
    method: 'GET',
    resourceType: 'media',
    responseHeaders: {},
    ...overrides,
  });

  assert.equal(
    testRule(request('https://car-er.kuwo.cn/x.flac', { resourceType: 'media' })),
    true,
  );
  assert.equal(
    testRule(request('https://kw-bj.kuwo.cn/x', {
      resourceType: 'media',
      responseHeaders: { 'content-type': ['audio/x-flac'] },
    })),
    true,
  );
  assert.equal(
    testRule(request('https://img1.kuwo.cn/star/albumcover/240/a.jpg', { resourceType: 'image' })),
    true,
  );
  assert.equal(
    testRule(request('https://img2.kuwo.cn/star/starheads/240/a', {
      resourceType: 'xhr',
      responseHeaders: { 'content-type': ['image/jpeg'] },
    })),
    true,
  );
  assert.equal(testRule(request('https://car-er.kuwo.cn/playlist.html')), false);
  assert.equal(
    testRule(request('https://img1.kuwo.cn/star/albumcover/240/a.jpg', { resourceType: 'image' })),
    true,
  );
  assert.equal(
    testRule(request('https://example.com/x.flac', { resourceType: 'media' })),
    false,
  );
  assert.equal(
    testRule(request('https://car-er.kuwo.cn/x.flac', { method: 'POST' })),
    false,
  );
  assert.equal(
    testRule(request('https://car-er.kuwo.cn/x.flac', { resourceType: 'script' })),
    false,
  );
  assert.equal(
    testRule(request('https://img1.kuwo.cn/star/albumcover/240/a.jpg', { resourceType: 'media' })),
    false,
  );
  assert.equal(
    testRule(request('https://img1.kuwo.cn/star/other/a', {
      resourceType: 'xhr',
      responseHeaders: { 'content-type': ['text/html'] },
    })),
    false,
  );
});

test('search：POST 表单、参数夹紧、只走白名单 URL，不泄漏 key 到正文', async () => {
  const { request, calls, logs } = makeApi(() => ({
    body: {
      code: 0,
      msg: 'ok',
      data: {
        total: 1205,
        list: [{
          id: '95769',
          name: '我不难过',
          artist: '孙燕姿',
          album_name: '未完成',
          album_id: '2160',
          pic_url: 'https://img1.kuwo.cn/star/albumcover/120/s4s4/98/1020404523.jpg',
          duration: 320,
          minfo: [{ level: 'ff', bitrate: '2000', format: 'flac' }],
          hasSQ: true,
        }],
      },
    },
  }));

  const result = await request('search', {
    keyword: '  告五人  ',
    page: 0,
    size: 999,
    platform: 'evil',
    url: 'https://evil.example/steal',
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.total, 1205);
  assert.equal(result.data.list[0].id, '95769');
  assert.equal(calls.length, 1);

  const call = calls[0];
  const url = new URL(call.url);
  assert.equal(url.origin, API_ORIGIN);
  assert.equal(url.pathname, API_PATH);
  assert.equal(url.searchParams.get('act'), 'search');
  assert.equal(url.searchParams.get('key'), API_KEY);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['Content-Type'], 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.ok(call.init.signal instanceof AbortSignal);

  const body = bodyOf(call);
  assert.equal(body.get('keyword'), '告五人');
  assert.equal(body.get('page'), '1');
  assert.equal(body.get('size'), '50');
  assert.equal(body.get('platform'), 'kuwo');
  assert.equal(body.has('url'), false, '客户端不能注入任意 URL 参数');
  assert.equal(body.toString().includes(API_KEY), false);
  assert.equal(JSON.stringify(result).includes(API_KEY), false);

  const logText = logs.map((entry) => entry.join(' ')).join('\n');
  assert.equal(logText.includes(API_KEY), false);
  assert.ok(logs.some(([level, message]) => level === 'info' && message.startsWith('hi-music search ok')));
});

test('白名单：未知动作 / 非法参数直接拒绝或报错，不发网络请求', async () => {
  const { request, calls, logs } = makeApi(() => {
    throw new Error('不应发起请求');
  });
  for (const action of ['delete', 'https://evil.example', 'getUrl2', '__proto__']) {
    const result = await request(action, {});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'unsupported');
  }
  const empty = await request('search', { keyword: '   ' });
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'invalid-response');
  assert.equal(calls.length, 0);

  const weird = await request(null, null);
  assert.equal(weird.ok, false);
  assert.equal(weird.error.code, 'unsupported');

  const noParams = await request('search');
  assert.equal(noParams.ok, false);
  assert.equal(noParams.error.code, 'invalid-response');
  assert.equal(calls.length, 0);
  assert.equal(logs.join('\n').includes(API_KEY), false);
});

test('HTTP 错误、超时、非法 JSON → 各自映射为网络 / 解析错误', async () => {
  const http500 = makeApi(() => ({ status: 500, body: 'boom' }));
  const r500 = await http500.request('search', { keyword: 'x' });
  assert.equal(r500.ok, false);
  assert.equal(r500.error.code, 'network');
  assert.equal(r500.error.httpStatus, 500);
  assert.equal(JSON.stringify(r500).includes(API_KEY), false);

  const http429 = makeApi(() => ({ status: 429, body: 'slow', headers: { 'Retry-After': '3' } }));
  const r429 = await http429.request('search', { keyword: 'x' });
  assert.equal(r429.ok, false);
  assert.equal(r429.error.code, 'network');
  assert.equal(r429.error.httpStatus, 429);
  assert.equal(r429.error.retryAfterMs, 3000);

  const invalid = makeApi(() => ({ status: 200, body: 'not-json' }));
  const rInvalid = await invalid.request('search', { keyword: 'x' });
  assert.equal(rInvalid.ok, false);
  assert.equal(rInvalid.error.code, 'invalid-response');

  const timeout = makeApi(() => ({ hang: true }));
  const started = Date.now();
  const rTimeout = await timeout.request('search', { keyword: 'x' });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.error.code, 'network');
  assert.match(rTimeout.error.message, /超时/);
  assert.ok(Date.now() - started < 3000, '超时应被触发而不是挂起');

  const refused = makeApi(() => ({ throw: new Error('ECONNREFUSED') }));
  const rRefused = await refused.request('search', { keyword: 'x' });
  assert.equal(rRefused.ok, false);
  assert.equal(rRefused.error.code, 'network');
});

test('接口 code:-1：按 msg 映射，且“确实没有”才答 null', async () => {
  const mapping = activate._internals.classifyApiMessage;
  assert.equal(mapping('search', 'API key 无效'), 'unavailable');
  assert.equal(mapping('search', '不支持的动作：x'), 'unsupported');
  assert.equal(mapping('search', '搜索关键词不能为空'), 'invalid-response');
  assert.equal(mapping('songinfo', '歌曲不存在或已下架'), 'not-found');
  assert.equal(mapping('getLyric', '这首歌暂时没有歌词'), 'not-found');
  assert.equal(mapping('getUrl', '该歌曲暂无可用音源（可能已下架）'), 'not-playable');
  assert.equal(mapping('songinfo', '上游未知错误'), 'unavailable');

  const missing = makeApi(() => ({ body: { code: -1, msg: '歌曲不存在或已下架' } }));
  const song = await missing.request('songinfo', { songid: '1' });
  assert.deepEqual(song, { ok: true, data: null });
  const lyric = await missing.request('getLyric', { songid: '1' });
  assert.deepEqual(lyric, { ok: true, data: null });
  const album = await missing.request('album', { id: '1' });
  assert.deepEqual(album, { ok: true, data: null });
  const playlist = await missing.request('playlist', { id: '1' });
  assert.deepEqual(playlist, { ok: true, data: null });

  const keyBad = makeApi(() => ({ body: { code: -1, msg: 'API key 无效' } }));
  const rKey = await keyBad.request('search', { keyword: 'x' });
  assert.equal(rKey.ok, false);
  assert.equal(rKey.error.code, 'unavailable');
  assert.equal(rKey.error.message, 'API key 无效');

  const unsupported = makeApi(() => ({ body: { code: -1, msg: '不支持的动作：x' } }));
  const rUnsupported = await unsupported.request('search', { keyword: 'x' });
  assert.equal(rUnsupported.ok, false);
  assert.equal(rUnsupported.error.code, 'unsupported');

  const noAudio = makeApi((url) => {
    if (isMobi(url)) return { body: { code: 500, data: {} } };
    return { body: { code: -1, msg: '该歌曲暂无可用音源（可能已下架）' } };
  });
  const rNoAudio = await noAudio.request('getUrl', {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
  });
  assert.equal(rNoAudio.ok, false);
  assert.equal(rNoAudio.error.code, 'not-playable');
});

test('直连 mobi.s：lossless 返回真 FLAC、https 化、登记媒体放行，不走 API', async () => {
  const { request, calls, mediaRules, logs } = makeApi((url) => {
    if (isMobi(url)) {
      return {
        body: {
          code: 200,
          data: {
            url: 'http://car-er.kuwo.cn/a.flac?bitrate$2000&format$flac',
            format: 'flac',
            bitrate: 2000,
          },
        },
      };
    }
    return { status: 500, body: '不应回退 API' };
  });

  const result = await request('getUrl', {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
    name: '我不难过',
    artist: '孙燕姿',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, {
    url: 'https://car-er.kuwo.cn/a.flac?bitrate$2000&format$flac',
    format: 'flac',
    bitrate: 2000,
    quality: 'lossless',
    via: 'direct',
    downgraded: false,
  });
  assert.equal(calls.length, 1);

  const call = calls[0];
  assert.equal(call.init.method, 'GET');
  const query = queryOf(call);
  assert.equal(query.get('f'), 'web');
  assert.equal(query.get('type'), 'convert_url_with_sign');
  assert.equal(query.get('br'), '2000kflac');
  assert.equal(query.get('rid'), '95769');
  assert.equal(query.get('source'), 'kwplayerhd_ar_4.3.0.8_tianbao_T1A_qirui.apk');
  assert.match(query.get('user'), /^\d+$/);
  assert.equal(call.init.headers.Authorization, undefined);
  assert.equal(call.url.includes(API_KEY), false, 'mobi 直连不带 hi-music key');

  assert.equal(mediaRules[0].urls.includes(result.data.url), true);
  assert.equal(mediaRules[0].urls.length, 1);

  const logText = logs.map((entry) => entry.join(' ')).join('\n');
  assert.ok(
    logText.includes('hi-music getUrl ok via=direct format=flac bitrate=2000 quality=lossless'),
    '成功日志应记录 via/format/bitrate/quality',
  );
  assert.equal(logText.includes(result.data.url), false, '日志不得包含音频 URL');
  assert.equal(logText.includes(API_KEY), false, '日志不得包含 API key');
  assert.equal(logText.includes('我不难过'), false, '日志不得包含歌名');
  assert.equal(logText.includes('孙燕姿'), false, '日志不得包含歌手');
});

test('直连失败回退 API：lossless 被降成 128k 时如实标 standard', async () => {
  let apiCallCount = 0;
  const { request, calls, mediaRules, logs } = makeApi((url) => {
    if (isMobi(url)) return { throw: new Error('blocked') };
    apiCallCount += 1;
    return {
      body: {
        code: 0,
        msg: 'ok',
        data: {
          url: 'http://kw-bj.kuwo.cn/x.mp3',
          format: 'mp3',
          bitrate: 128,
          downgraded: true,
          requestedBr: '2000kflac',
        },
      },
    };
  });

  const result = await request('getUrl', {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.via, 'api');
  assert.equal(result.data.quality, 'standard');
  assert.equal(result.data.downgraded, true);
  assert.equal(result.data.format, 'mp3');
  assert.equal(result.data.bitrate, 128);
  assert.equal(result.data.url, 'https://kw-bj.kuwo.cn/x.mp3');
  assert.equal(apiCallCount, 1);
  assert.equal(calls.length, 2);

  const apiCall = calls[1];
  assert.equal(new URL(apiCall.url).searchParams.get('act'), 'getUrl');
  const body = bodyOf(apiCall);
  assert.equal(body.get('songid'), '95769');
  assert.equal(body.get('format'), 'flac');
  assert.equal(body.get('bitrate'), '2000');
  assert.equal(body.toString().includes(API_KEY), false);
  assert.equal(mediaRules[0].urls.includes('https://kw-bj.kuwo.cn/x.mp3'), true);

  const fallbackLogs = logs.map((entry) => entry.join(' ')).join('\n');
  assert.ok(
    fallbackLogs.includes('hi-music getUrl ok via=api format=mp3 bitrate=128 quality=standard'),
    '回退成功日志应如实记录质量',
  );
  assert.equal(fallbackLogs.includes('https://kw-bj.kuwo.cn/x.mp3'), false);

  const badJsonDirect = makeApi((url) => {
    if (isMobi(url)) return { status: 200, body: 'oops' };
    return {
      body: { code: 0, data: { url: 'https://car-er.kuwo.cn/b.flac', format: 'flac', bitrate: 2000 } },
    };
  });
  const rBad = await badJsonDirect.request('getUrl', {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
  });
  assert.equal(rBad.ok, true);
  assert.equal(rBad.data.via, 'api');
  assert.equal(rBad.data.quality, 'lossless');

  const noUrlDirect = makeApi((url) => {
    if (isMobi(url)) return { body: { code: 200, data: {} } };
    return {
      body: { code: 0, data: { url: 'https://car-er.kuwo.cn/c.mp3', format: 'mp3', bitrate: 320 } },
    };
  });
  const rNoUrl = await noUrlDirect.request('getUrl', {
    songid: '95769',
    quality: 'high',
    hasFlac: true,
  });
  assert.equal(rNoUrl.ok, true);
  assert.equal(rNoUrl.data.via, 'api');
  assert.equal(rNoUrl.data.quality, 'high');
});

test('音质映射：无 FLAC 的 lossless 降到 high；直连给低音质也不谎报', async () => {
  const noFlac = makeApi((url) => {
    if (isMobi(url)) {
      return {
        body: {
          code: 200,
          data: { url: 'http://car-er.kuwo.cn/a.mp3', format: 'mp3', bitrate: 320 },
        },
      };
    }
    return { status: 500, body: 'no' };
  });
  const rNoFlac = await noFlac.request('getUrl', {
    songid: '123',
    quality: 'lossless',
    hasFlac: false,
  });
  assert.equal(rNoFlac.ok, true);
  assert.equal(rNoFlac.data.quality, 'high');
  assert.equal(rNoFlac.data.downgraded, true);
  assert.equal(queryOf(noFlac.calls[0]).get('br'), '320kmp3');

  const fallbackNoFlac = makeApi((url) => {
    if (isMobi(url)) return { throw: new Error('blocked') };
    return {
      body: { code: 0, data: { url: 'https://kw-bj.kuwo.cn/a.mp3', format: 'mp3', bitrate: 320 } },
    };
  });
  const rFallback = await fallbackNoFlac.request('getUrl', {
    songid: '123',
    quality: 'lossless',
    hasFlac: false,
  });
  assert.equal(rFallback.ok, true);
  assert.equal(rFallback.data.quality, 'high');
  assert.equal(rFallback.data.via, 'api');
  const fallbackBody = bodyOf(fallbackNoFlac.calls[1]);
  assert.equal(fallbackBody.get('format'), 'mp3');
  assert.equal(fallbackBody.get('bitrate'), '320');

  const lower = makeApi((url) => {
    if (isMobi(url)) {
      return {
        body: {
          code: 200,
          data: { url: 'http://car-er.kuwo.cn/a.mp3', format: 'mp3', bitrate: 128 },
        },
      };
    }
    return { status: 500, body: 'no' };
  });
  const rLower = await lower.request('getUrl', {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
  });
  assert.equal(rLower.ok, true);
  assert.equal(rLower.data.quality, 'standard');
  assert.equal(rLower.data.via, 'direct');
  assert.equal(rLower.data.downgraded, true);
  assert.equal(lower.calls.length, 1);

  const standard = makeApi((url) => {
    if (isMobi(url)) {
      return {
        body: {
          code: 200,
          data: { url: 'http://car-er.kuwo.cn/a.mp3', format: 'mp3', bitrate: 128 },
        },
      };
    }
    return { status: 500, body: 'no' };
  });
  const rStandard = await standard.request('getUrl', { songid: '9', quality: 'standard' });
  assert.equal(rStandard.ok, true);
  assert.equal(rStandard.data.quality, 'standard');
  assert.equal(rStandard.data.downgraded, false);
  assert.equal(queryOf(standard.calls[0]).get('br'), '128kmp3');

  const high = makeApi((url) => {
    if (isMobi(url)) {
      return {
        body: {
          code: 200,
          data: { url: 'http://car-er.kuwo.cn/a.mp3', format: 'mp3', bitrate: 320 },
        },
      };
    }
    return { status: 500, body: 'no' };
  });
  const rHigh = await high.request('getUrl', { songid: '9', quality: 'high' });
  assert.equal(rHigh.data.quality, 'high');
  assert.equal(queryOf(high.calls[0]).get('br'), '320kmp3');

  const aac = makeApi((url) => {
    if (isMobi(url)) return { throw: new Error('blocked') };
    return {
      body: { code: 0, data: { url: 'https://kw-bj.kuwo.cn/a.aac', format: 'aac', bitrate: 1 } },
    };
  });
  const rAac = await aac.request('getUrl', { songid: '9', quality: 'high', hasFlac: false });
  assert.equal(rAac.ok, true);
  assert.equal(rAac.data.quality, 'standard');
});

test('getUrl：非法 id、无 URL、非法地址 → not-playable / invalid-response', async () => {
  const api = makeApi(() => ({ body: { code: 0, data: {} } }));
  for (const params of [{}, { songid: 'abc' }, { songid: '12a' }, { songid: '' }, null]) {
    const result = await api.request('getUrl', params);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'not-playable');
  }
  assert.equal(api.calls.length, 0);

  const noUrl = makeApi((url) => {
    if (isMobi(url)) return { throw: new Error('blocked') };
    return { body: { code: 0, data: { url: '', format: 'mp3', bitrate: 128 } } };
  });
  const rNoUrl = await noUrl.request('getUrl', { songid: '9', quality: 'high' });
  assert.equal(rNoUrl.ok, false);
  assert.equal(rNoUrl.error.code, 'not-playable');

  const badScheme = makeApi((url) => {
    if (isMobi(url)) return { throw: new Error('blocked') };
    return { body: { code: 0, data: { url: 'javascript:alert(1)', format: 'mp3', bitrate: 128 } } };
  });
  const rBadScheme = await badScheme.request('getUrl', { songid: '9', quality: 'high' });
  assert.equal(rBadScheme.ok, false);
  assert.equal(rBadScheme.error.code, 'not-playable');

  const invalidShape = makeApi((url) => {
    if (isMobi(url)) return { throw: new Error('blocked') };
    return { body: { code: 0, data: 'oops' } };
  });
  const rInvalidShape = await invalidShape.request('getUrl', { songid: '9', quality: 'high' });
  assert.equal(rInvalidShape.ok, false);
  assert.equal(rInvalidShape.error.code, 'invalid-response');
});

test('songinfo / getLyric / album / playlist：参数夹紧与真实 ID 校验', async () => {
  const { request, calls } = makeApi((url) => {
    const act = new URL(url).searchParams.get('act');
    if (act === 'songinfo') {
      return {
        body: {
          code: 0,
          data: {
            info: { count: 1 },
            total: 1,
            list: [{ id: '95769', name: '我不难过', artist: '孙燕姿' }],
          },
        },
      };
    }
    if (act === 'getLyric') return { body: { code: 0, data: '[00:00.00]歌词' } };
    if (act === 'album') {
      return { body: { code: 0, data: { info: { name: '未完成', count: 1 }, list: [] } } };
    }
    if (act === 'playlist') {
      return { body: { code: 0, data: { info: { name: '', count: 0 }, list: [] } } };
    }
    return { status: 500, body: 'unexpected' };
  });

  const song = await request('songinfo', { songid: '95769' });
  assert.equal(song.ok, true);
  assert.equal(song.data.list[0].name, '我不难过');
  assert.equal(bodyOf(calls[0]).get('songid'), '95769');

  assert.deepEqual(await request('songinfo', { songid: 'abc' }), { ok: true, data: null });
  assert.equal(calls.length, 1, '非法 songid 不发请求');

  const lyric = await request('getLyric', { songid: '95769' });
  assert.deepEqual(lyric, { ok: true, data: '[00:00.00]歌词' });
  assert.equal(bodyOf(calls[1]).get('songid'), '95769');

  assert.deepEqual(await request('getLyric', { songid: 'abc' }), { ok: true, data: null });

  const album = await request('album', { id: '2160', song_num: 99999 });
  assert.equal(album.ok, true);
  assert.equal(bodyOf(calls[2]).get('id'), '2160');
  assert.equal(bodyOf(calls[2]).get('song_num'), '500');
  assert.deepEqual(await request('album', { id: 'abc' }), { ok: true, data: null });

  const playlist = await request('playlist', { id: '123', song_num: 99999 });
  assert.equal(playlist.ok, true);
  assert.equal(bodyOf(calls[3]).get('id'), '123');
  assert.equal(bodyOf(calls[3]).get('song_num'), '1000');
  assert.deepEqual(await request('playlist', { id: 'abc' }), { ok: true, data: null });
});

test('每次 getUrl 都重新请求，不缓存地址', async () => {
  let token = 0;
  const { request, calls } = makeApi((url) => {
    if (isMobi(url)) {
      token += 1;
      return {
        body: {
          code: 200,
          data: {
            url: `http://car-er.kuwo.cn/a.flac?n=${token}`,
            format: 'flac',
            bitrate: 2000,
          },
        },
      };
    }
    return { status: 500, body: 'no' };
  });

  const first = await request('getUrl', { songid: '95769', quality: 'lossless', hasFlac: true });
  const second = await request('getUrl', { songid: '95769', quality: 'lossless', hasFlac: true });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.data.url, second.data.url);
  assert.equal(calls.length, 2);
});
