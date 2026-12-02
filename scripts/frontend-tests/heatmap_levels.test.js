// 统计热力图色阶的回归测试。
//
// 旧实现按全期 maxScore 线性分档：一个远高于日常的峰值日会把其余活跃日
// 全压成 lv1（线上数据实测 100 个活跃日里 86 天 lv1、4 天 lv3、只有 1 天 lv4）。
// 这里钉住 heatLevelFn 的分位口径：零活动日恒 lv0、活跃日分布到 lv1–4、
// 峰值日恒 lv4，以及「分数全相等 / 活跃日极少」时的保底不会退化成全 lv1。
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.resolve(__dirname, '../../web/app.js'), 'utf8');

function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  let params = 0, paramsEnd = -1;
  for (let i = src.indexOf('(', s); i < src.length; i++) {
    if (src[i] === '(') params++;
    else if (src[i] === ')') { params--; if (!params) { paramsEnd = i; break; } }
  }
  const b = src.indexOf('{', paramsEnd);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i], prev = src[i - 1];
    if (q) { if (c === q && prev !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

// eslint-disable-next-line no-eval
const heatLevelFn = eval('(' + grabFn('heatLevelFn') + ')');
const lv = (scores) => { const f = heatLevelFn(scores); return scores.map(f); };
const counts = (arr) => arr.reduce((m, x) => (m[x] = (m[x] || 0) + 1, m), {});

// 1) 没有任何活动：全部 lv0
assert.deepStrictEqual(lv([0, 0, 0]), [0, 0, 0], '零活动日应恒为 lv0');

// 2) 只有一个活跃日：保底中间档，不能是最浅的 lv1
assert.deepStrictEqual(lv([0, 5, 0]), [0, 2, 0], '单活跃日保底 lv2');

// 3) 分数全相等（无相对强弱）：全部保底 lv2，避免全 lv1
assert.deepStrictEqual(lv(Array(10).fill(7)), Array(10).fill(2), '分数全相等应统一 lv2');

// 4) 活跃日很少（两个不同分数）：低分 lv1、峰值日 lv4
assert.deepStrictEqual(lv([10, 20]), [1, 4], '稀疏数据峰值日应变 lv4');

// 5) 并列分数共享同一档：28 天低分 + 2 个峰值日
{
  const scores = [...Array(28).fill(3), 40, 40];
  const l = lv(scores);
  assert.deepStrictEqual(counts(l), { 2: 28, 4: 2 }, '并列的低分日应共享 lv2，峰值日 lv4');
}

// 6) 线上形态：大量日常 + 一个超大峰值日。分位档必须把活跃日均摊到 lv1–4，
//    峰值日 lv4 —— 这正是不再被单日峰值压成全浅色的关键。
{
  const scores = [0, 0, 0, ...Array.from({ length: 99 }, (_, i) => i + 1), 100000];
  const l = lv(scores);
  assert.deepStrictEqual(counts(l), { 0: 3, 1: 25, 2: 25, 3: 25, 4: 25 },
    '活跃日应均摊到 lv1–4（各 25 天）');
  assert.strictEqual(l[scores.length - 1], 4, '峰值日必须 lv4');
  // 旧实现：100000 为 max 时 1..99 全部 < 24% * max → lv1
  const oldLv1 = scores.filter((s) => s > 0 && s / Math.max(...scores) < 0.24).length;
  assert.strictEqual(oldLv1, 99, '对照：旧 max 口径会把 99 个活跃日全压成 lv1');
}

// 7) 档位随分数单调不降
{
  const scores = [0, 1, 2, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610];
  const l = lv(scores);
  for (let i = 1; i < scores.length; i++) {
    if (scores[i] > scores[i - 1]) assert.ok(l[i] >= l[i - 1], '同分/更高分不允许降到更浅档');
  }
}

console.log('heatmap_levels.test.js OK');
