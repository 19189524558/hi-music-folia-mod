// 项目/hi-music-folia-mod/tests/live-smoke.mjs
// 真实 API 冒烟（手工运行，不属于 node --test 离线单测）：
//   node tests/live-smoke.mjs
// 只用少量请求：search x2、songinfo、album、playlist、getLyric、直连 mobi、Range 验 FLAC。
// 不打印 API key 与完整签名音频 URL；结果写入 tests/live-smoke-result.json。

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const activate = require('../mod/index.cjs');

let handler = null;
const logs = [];
const issued = [];
const api = {
  rpc: {
    handle(name, fn) {
      handler = fn;
    },
  },
  net: {
    fetch: (url, init) => fetch(url, init),
  },
  media: {
    allow() {
      const disposer = () => {};
      disposer.add = (url) => issued.push(url);
      return disposer;
    },
  },
  log: {
    info(message) { logs.push(['info', message]); },
    warn(message) { logs.push(['warn', message]); },
    error(message) { logs.push(['error', message]); },
  },
};
activate(api);
assert.equal(typeof handler, 'function', 'main 入口必须注册 request');

async function request(action, params) {
  const started = Date.now();
  const result = await handler(action, params);
  const elapsedMs = Date.now() - started;
  if (!result.ok) {
    throw new Error(`${action} 失败：${result.error?.code} ${result.error?.message}`);
  }
  return { data: result.data, elapsedMs };
}

const summary = { at: new Date().toISOString(), steps: {} };

// 1) 搜索「告五人」
{
  const { data, elapsedMs } = await request('search', { keyword: '告五人', page: 1, size: 5 });
  assert.ok(data && Array.isArray(data.list) && data.list.length > 0, '搜索「告五人」应有结果');
  assert.ok(Number(data.total) > 0, '应返回 total');
  const first = data.list[0];
  assert.ok(first.id && first.name && first.artist, '搜索结果应有 id/name/artist');
  summary.steps.searchGaowuren = {
    ms: elapsedMs,
    total: data.total,
    returned: data.list.length,
    first: data.list.slice(0, 3).map((item) => ({
      id: item.id,
      name: item.name,
      artist: item.artist,
      album: item.album_name,
      duration: item.duration,
      hasSQ: item.hasSQ,
    })),
  };
}

// 2) 搜索「我不难过」，确认包含孙燕姿 95769
{
  const { data, elapsedMs } = await request('search', { keyword: '我不难过', page: 1, size: 10 });
  assert.ok(Array.isArray(data.list), '搜索「我不难过」应有列表');
  const target = data.list.find((item) => String(item.id) === '95769');
  assert.ok(target, '结果应包含 id 95769');
  assert.equal(target.name, '我不难过');
  assert.match(target.artist, /孙燕姿/);
  summary.steps.searchWoBuNanGuo = {
    ms: elapsedMs,
    total: data.total,
    returned: data.list.length,
    target: {
      id: target.id,
      name: target.name,
      artist: target.artist,
      album: target.album_name,
      albumId: target.album_id,
      duration: target.duration,
      hasSQ: target.hasSQ,
    },
  };
}

// 3) songinfo 95769
{
  const { data, elapsedMs } = await request('songinfo', { songid: '95769' });
  const item = data?.list?.[0];
  assert.ok(item, 'songinfo 应返回 list[0]');
  assert.equal(String(item.id), '95769');
  assert.equal(item.name, '我不难过');
  assert.match(item.artist, /孙燕姿/);
  assert.equal(String(item.album_id), '2160');
  assert.ok(Array.isArray(item.minfo) && item.minfo.some((entry) => entry.format === 'flac'));
  summary.steps.songinfo = {
    ms: elapsedMs,
    id: item.id,
    name: item.name,
    artist: item.artist,
    album: item.album_name,
    albumId: item.album_id,
    duration: item.duration,
    minfo: item.minfo,
  };
}

// 4) album 2160
{
  const { data, elapsedMs } = await request('album', { id: '2160', song_num: 5 });
  assert.ok(data?.info, 'album 应返回 info');
  assert.equal(data.info.name, '未完成');
  assert.ok(Array.isArray(data.list) && data.list.length > 0, 'album 应返回曲目');
  summary.steps.album2160 = {
    ms: elapsedMs,
    info: {
      name: data.info.name,
      artist: data.info.artist,
      releaseDate: data.info.releaseDate,
      playCnt: data.info.playCnt,
      count: data.info.count,
      descLength: String(data.info.desc || '').length,
    },
    tracksReturned: data.list.length,
    firstTrack: {
      id: data.list[0].id,
      name: data.list[0].name,
      artist: data.list[0].artist,
    },
  };
}

// 4.5) playlist 2867496601（公开酷我歌单，前 50 首）
{
  const { data, elapsedMs } = await request('playlist', { id: '2867496601', song_num: 50 });
  assert.ok(Array.isArray(data?.list) && data.list.length > 0, 'playlist 应返回曲目');
  summary.steps.playlist2867496601 = {
    ms: elapsedMs,
    name: data.info?.name || '',
    count: data.info?.count ?? null,
    returned: data.list.length,
    firstTrack: {
      id: data.list[0].id,
      name: data.list[0].name,
      artist: data.list[0].artist,
    },
  };
}

// 5) getLyric 95769
{
  const { data, elapsedMs } = await request('getLyric', { songid: '95769' });
  assert.equal(typeof data, 'string', '歌词应为字符串');
  assert.match(data, /\[00:\d{2}\.\d{2,3}\]/, '歌词应带 LRC 时间轴');
  assert.match(data, /我不难过/);
  summary.steps.getLyric = {
    ms: elapsedMs,
    characters: data.length,
    firstTimedLine: data.split('\n').find((line) => /^\[\d{2}:\d{2}/.test(line)),
  };
}

// 6) 直连 mobi lossless + Range 验证 FLAC 文件头
{
  const { data, elapsedMs } = await request('getUrl', {
    songid: '95769',
    quality: 'lossless',
    hasFlac: true,
    name: '我不难过',
    artist: '孙燕姿',
  });
  assert.equal(data.via, 'direct', '应走官方 mobi.s 直连');
  assert.equal(data.format, 'flac');
  assert.equal(data.bitrate, 2000);
  assert.equal(data.quality, 'lossless');
  assert.match(data.url, /^https:\/\//);
  assert.ok(issued.includes(data.url), '签发的 URL 应登记到媒体放行规则');

  const getUrlLog = logs
    .map((entry) => entry[1])
    .find((line) => typeof line === 'string' && line.startsWith('hi-music getUrl ok '));
  assert.ok(getUrlLog, 'getUrl 成功应写入运行日志');
  assert.equal(
    getUrlLog,
    'hi-music getUrl ok via=direct format=flac bitrate=2000 quality=lossless',
    '运行日志只记录 via/format/bitrate/quality',
  );
  assert.equal(getUrlLog.includes(data.url), false, '运行日志不得包含音频 URL');

  const response = await api.net.fetch(data.url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(response.status, 206, 'Range 请求应返回 206');
  const contentType = response.headers.get('content-type') || '';
  assert.match(contentType, /audio\/x-flac|audio\/flac/i, `Content-Type 应为 FLAC 音频，实际 ${contentType}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, 4);
  assert.equal(bytes.toString('ascii'), 'fLaC', '文件头魔数应为 fLaC');
  const contentRange = response.headers.get('content-range') || '';
  summary.steps.getUrlLossless = {
    ms: elapsedMs,
    via: data.via,
    format: data.format,
    bitrate: data.bitrate,
    quality: data.quality,
    downgraded: data.downgraded,
    urlHost: new URL(data.url).hostname,
    log: getUrlLog,
    range: {
      status: response.status,
      contentType,
      contentRange,
      first4Hex: [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' '),
      first4Ascii: bytes.toString('ascii'),
      totalBytes: Number((/(?:\/)(\d+)$/.exec(contentRange) || [])[1]) || null,
    },
  };
}

// 7) 日志与 key 不外泄（按源码里的 key 值检查）
const sourceText = readFileSync(new URL('../mod/index.cjs', import.meta.url), 'utf8');
const keyMatch = /const API_KEY = '([^']+)'/.exec(sourceText);
assert.ok(keyMatch, '无法从 index.cjs 读取 API_KEY');
const logText = logs.map((entry) => entry.join(' ')).join('\n');
assert.equal(logText.includes(keyMatch[1]), false, '日志中不得出现 API key');
const summaryText = JSON.stringify(summary);
assert.equal(summaryText.includes(keyMatch[1]), false, '摘要中不得出现 API key');
assert.equal(summaryText.includes('http://'), false, '摘要中不应出现 http 链接');

summary.logCount = logs.length;
summary.ok = true;
writeFileSync(new URL('./live-smoke-result.json', import.meta.url), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(summary, null, 2));
