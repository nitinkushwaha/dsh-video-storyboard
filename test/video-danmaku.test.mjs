/**
 * video-danmaku.test.mjs - `video_danmaku` (#98).
 *
 * Everything here tests "will it misread what the audience said", not "does it run":
 * skip one NFKC pass -> the same line splits into two groups and its frequency rank drops;
 * a wrong verdict -> fan chants read as "public opinion"; single-signal ad filtering -> kills normal danmaku.
 * All three bit us in real runs, so each has a dedicated case.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchDanmaku, formatDanmaku, isAd, normalizeDanmaku, parseDanmakuXml, summarizeDanmaku,
} from '../src/storyboard/danmaku.js';

// ---------------------------------------------------------------- parsing

test('parseDanmakuXml: reads the p field positionally and restores XML entities', () => {
  const xml = '<i><d p="12.5,1,25,16777215,1700000000,0,abc,123,10">666</d>'
    + '<d p="30,5,25,0,1700000000,0,def,124,10">a &amp; b &lt;3</d>'
    + '<d p="bad,1,25,0,0,0,x,y,10">\u574f\u65f6\u95f4\u6233</d>'
    + '<d p="40,1,25,0,0,0,x,y,10">   </d></i>';
  const rows = parseDanmakuXml(xml);
  assert.equal(rows.length, 2, 'bad timestamps and empty bodies are dropped; never produce NaN times');
  assert.deepEqual(rows[0], { t: 12.5, mode: 1, pool: 0, text: '666' });
  assert.equal(rows[1].text, 'a & b <3');
  assert.equal(rows[1].mode, 5);
});

test('normalizeDanmaku: NFKC is mandatory (full-width and ASCII question marks are the same line)', () => {
  assert.equal(normalizeDanmaku('\uff1f'), normalizeDanmaku('?'));
  assert.equal(normalizeDanmaku('\uff2d\uff21\uff2e\uff01'), normalizeDanmaku('man!'));
  // strip whitespace + lowercase
  assert.equal(normalizeDanmaku(' Man \uff01 '), 'man!');
  // CJK text must survive intact
  assert.equal(normalizeDanmaku('\u5413\u54ed\u4e86'), '\u5413\u54ed\u4e86');
});

// ---------------------------------------------------------------- verdict

const rows = (text, n, t0 = 0) => Array.from({ length: n }, (_, i) => ({
  t: t0 + i, mode: 1, pool: 0, text,
}));

test('scattered (knowledge/review): high-frequency is noise, long lines are the body; middle tier counted but not listed', () => {
  const list = [
    ...rows('\u5413\u54ed\u4e86', 27, 10),
    ...rows('\uff1f', 10, 100),      // full-width
    ...rows('?', 5, 200),        // ASCII - after NFKC these must merge into the group above
    ...Array.from({ length: 60 }, (_, i) => ({ t: 300 + i, mode: 1, pool: 0,
      text: `\u7b2c${i}\u6761\u8ba4\u771f\u8bf4\u7684\u957f\u53e5\u5b50\uff0c\u8ba8\u8bba\u7684\u662f\u6a21\u578b\u80fd\u529b\u548c\u4ef7\u683c\u5dee` })),
    ...Array.from({ length: 20 }, (_, i) => ({ t: 400 + i, mode: 1, pool: 0, text: `\u77ed\u53e5${i}` })),
    ...rows('\u501f\u8fc7\u4e00\u4e0b', 4, 500),
  ];
  const r = summarizeDanmaku(list);
  assert.equal(r.concentrated, false, 'top-10 coverage is single-digit percent, so the verdict must be scattered');
  assert.ok(r.coverage < 0.5);

  // full-width + ASCII "?" both count as the same line after NFKC: 15 occurrences; without
  // NFKC they would be two groups (10 and 5), neither reaching the top ranks
  const question = r.shortGroups.find((g) => g.text === '\uff1f');
  assert.equal(question?.count, 15, 'full-width and ASCII question marks must merge into one group');
  // highest frequency is the crying line at 27 (noise); the question-mark group comes second
  assert.equal(r.shortGroups[0].count, 27);

  // long lines: even single occurrences stay (that IS "the one serious remark")
  assert.equal(r.longTail.length, 60);
  // single-occurrence short lines report a count only, no content
  assert.equal(r.onceShort.groups, 20);
  // the 2-5 occurrences tier is counted separately, never treated as body text
  assert.equal(r.mid.groups, 1);
  assert.equal(r.mid.rows, 4);
});

test('concentrated (fan/charts): the high-frequency lines ARE the content; long tail is a supplement', () => {
  const list = [
    ...rows('\u9633\u4e4b\u529b\u9e23\u4eba', 300, 0),
    ...rows('\u706b\u5f7111\u5468\u5e74', 200, 0),
    ...Array.from({ length: 100 }, (_, i) => ({ t: 50 + i, mode: 1, pool: 0,
      text: `\u96f6\u6563\u7684\u4e00\u53e5\u6bd4\u8f83\u957f\u7684\u89c2\u540e\u611f\u7b2c${i}\u6761\u5728\u8fd9\u91cc` })),
  ];
  const r = summarizeDanmaku(list);
  assert.equal(r.concentrated, true);
  assert.ok(r.coverage > 0.5);
  const text = formatDanmaku(r, { stats: { danmaku: 600 } });
  // concentrated body order: high-frequency table first, then long lines
  const hi = text.indexOf('## High frequency');
  const lo = text.indexOf('## Long lines');
  assert.ok(hi > 0 && lo > hi, 'concentrated must present the high-frequency table first - that is what this video is about');
});

test('minChars / topShort are real knobs: tightening them shortens the body', () => {
  const list = Array.from({ length: 50 }, (_, i) => ({ t: i, mode: 1, pool: 0,
    text: `${i}\u53f7\u8def\u8fc7\u8bf4\u4e00\u53e5\u6bd4\u8f83\u957f\u7684\u8bdd\u5728\u8fd9\u91cc` }));
  const loose = summarizeDanmaku(list, { minChars: 1 });
  const strict = summarizeDanmaku(list, { minChars: 30 });
  assert.equal(loose.longTail.length, 50);
  assert.equal(strict.longTail.length, 0);
  assert.equal(summarizeDanmaku(list, { topShort: 0 }).shortGroups.length, 0);
});

// ---------------------------------------------------------------- ads

test('isAd: strong signals drop immediately; a weak signal alone must never kill a line', () => {
  assert.equal(isAd('gpt\u76f4\u5145\u4f60\u53f7, codex/claude\u5b89\u88c5\u3001\u6a21\u578b\u63a5\u5165\u3001\u9a8c\u8bc1, \u7eff\u6ce1\u53ef\u5e2e: seven9485777'), true);
  assert.equal(isAd('\u63a5\u5355\u4ee3\u5237\uff0c\u9700\u8981\u7684\u79c1\u4fe1\u6211 13800138000'), true);

  // measured false positive: "profile page" is a weak signal and this line is normal speech
  assert.equal(isAd('\u6211\u53bb\u5c45\u7136\u662f\u91cd\u8fd4\u672a\u67651999\u7684\u4e3b\u9875\u80cc\u666f\u97f3\u4e50'), false);
  // a weak signal only counts together with a phone-number shape
  assert.equal(isAd('\u5173\u6ce8\u6211\u4e3b\u9875\u6709\u60ca\u559c 12345678901'), true);
  // ordinary danmaku is never touched
  assert.equal(isAd('\u8fd9\u6bb5\u771f\u7684\u7edd\u4e86'), false);
});

test('the ad-removal count must be reported (otherwise nobody knows what went missing)', () => {
  const list = [
    ...rows('\u6b63\u5e38\u7684\u4e00\u53e5', 3),
    { t: 9, mode: 1, pool: 0, text: '\u4ee3\u5145\u70b9\u5361 \u5fae\u4fe1 abc12345' },
  ];
  const withFilter = summarizeDanmaku(list, { filterAds: true });
  const without = summarizeDanmaku(list, { filterAds: false });
  assert.equal(withFilter.ads.rows, 1);
  assert.equal(without.ads.rows, 0);
  assert.equal(withFilter.rawTotal, 4);
  assert.equal(withFilter.total, 3, 'after removal, 3 rows feed the stats');
  assert.match(formatDanmaku(withFilter), /Removed 1 suspected promo row/);
});

// ---------------------------------------------------------------- full path (fake API)

test('fetchDanmaku: the sampling ratio must appear in the body (122k on site yielding 9.6k is a measured case)', async () => {
  const xml = '<i>' + rows('\u9633\u4e4b\u529b\u9e23\u4eba', 8).map((r, i) => `<d p="${r.t},1,25,0,0,0,a,${i},10">${r.text}</d>`).join('') + '</i>';
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/pagelist')) return { ok: true, json: async () => ({ code: 0, data: [{ cid: 5, page: 1, part: 'p', duration: 60 }] }) };
    if (u.includes('comment.bilibili.com')) return { ok: true, text: async () => xml };
    if (u.includes('/x/web-interface/view')) return { ok: true, json: async () => ({ code: 0, data: { title: 't', stat: { danmaku: 122756 }, pages: [{ page: 1, danmaku: 122756 }] } }) };
    throw new Error(`unexpected ${u}`);
  };
  const got = await fetchDanmaku({ input: 'BV19UySzZEc8', fetchImpl });
  assert.equal(got.part.cid, 5);
  assert.equal(got.rows.length, 8);
  assert.equal(got.stats.danmaku, 122756);

  const text = formatDanmaku(summarizeDanmaku(got.rows), { stats: got.stats });
  assert.match(text, /API sample/);
  assert.match(text, /only fetched 8 of the 122756 on site/);
});

test('fetchDanmaku: multi-part videos take only the requested part; out-of-range states the valid range', async () => {
  const xml = '<i><d p="1,1,25,0,0,0,a,1,10">x</d></i>';
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/pagelist')) return { ok: true, json: async () => ({ code: 0, data: [
      { cid: 11, page: 1, part: 'A', duration: 10 }, { cid: 22, page: 2, part: 'B', duration: 10 },
    ] }) };
    if (u.endsWith('/22.xml')) return { ok: true, text: async () => xml };
    if (u.endsWith('/11.xml')) return { ok: true, text: async () => '<i></i>' };
    if (u.includes('/x/web-interface/view')) return { ok: true, json: async () => ({ code: 0, data: { stat: { danmaku: 1 } } }) };
    throw new Error(`unexpected ${u}`);
  };
  const got = await fetchDanmaku({ input: 'BV1ris26hEa2', page: 2, fetchImpl });
  assert.equal(got.part.cid, 22);
  await assert.rejects(
    () => fetchDanmaku({ input: 'BV1ris26hEa2', page: 9, fetchImpl }),
    /page 9 does not exist/,
  );
});
