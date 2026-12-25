/**
 * v5.4.0（M2/P1-6）单元测试：periodic 规则（public/repeat.js，前后端同一份实现）
 * 6 种规则 × 月末 / 小月 / 闰年 / 基准年表驱动。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const R = require(path.join(ROOT, 'public', 'repeat.js'));

test('6 种重复规则齐备（daily / weekly / monthly_solar / monthly_lunar / yearly_solar / yearly_lunar）', () => {
  assert.deepEqual([...R.REPEATS].sort(), ['daily', 'monthly_lunar', 'monthly_solar', 'weekly', 'yearly_lunar', 'yearly_solar']);
  assert.equal(R.isDaily('daily'), true);
  assert.equal(R.isWeekly('weekly'), true);
  assert.equal(R.isMonthly('monthly_solar'), true);
  assert.equal(R.isMonthly('monthly_lunar'), true);
  assert.equal(R.isMonthly('daily'), false);
  assert.equal(R.isDaily('weekly'), false);
});

test('monthly_solar：月末自动夹到当月最后一天（1/31 → 2/28 或闰年 2/29、4/30）', () => {
  const y2026 = R.occurrencesInYear({ date: '2026-01-31', repeat: 'monthly_solar' }, 2026);
  assert.deepEqual(y2026, [
    '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30',
    '2026-07-31', '2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31',
  ]);
  const y2024 = R.occurrencesInYear({ date: '2024-01-31', repeat: 'monthly_solar' }, 2024);
  assert.equal(y2024[0], '2024-02-29', '闰年 2 月应夹到 29 日');
  assert.equal(y2024.length, 11);
  assert.equal(R.isOccurrence({ date: '2026-01-31', repeat: 'monthly_solar' }, '2026-02-28'), true);
  assert.equal(R.isOccurrence({ date: '2026-01-31', repeat: 'monthly_solar' }, '2026-02-27'), false);
  assert.equal(R.nextOccurrence({ date: '2026-01-31', repeat: 'monthly_solar' }, '2026-02-01'), '2026-02-28');
});

test('weekly：2026-01-01（周四）起全年 52 个落点，间隔严格 7 天', () => {
  const list = R.occurrencesInYear({ date: '2026-01-01', repeat: 'weekly' }, 2026);
  assert.equal(list.length, 52);
  assert.equal(list[0], '2026-01-08');
  assert.equal(list[list.length - 1], '2026-12-31');
  for (let i = 1; i < list.length; i++) {
    const d = (Date.parse(list[i] + 'T00:00:00Z') - Date.parse(list[i - 1] + 'T00:00:00Z')) / 86400000;
    assert.equal(d, 7, `第 ${i} 个间隔应为 7 天`);
  }
  assert.equal(R.isOccurrence({ date: '2026-01-01', repeat: 'weekly' }, '2026-01-01'), true, '基准日自身也是落点');
  assert.equal(R.isOccurrence({ date: '2026-01-01', repeat: 'weekly' }, '2026-01-08'), true);
  assert.equal(R.isOccurrence({ date: '2026-01-01', repeat: 'weekly' }, '2026-01-07'), false);
});

test('daily：基准日之后全年 364 个落点（含基准日本身）', () => {
  const list = R.occurrencesInYear({ date: '2026-01-01', repeat: 'daily' }, 2026);
  assert.equal(list.length, 364);
  assert.equal(list[0], '2026-01-02');
  assert.equal(list[list.length - 1], '2026-12-31');
  assert.equal(R.isOccurrence({ date: '2026-01-01', repeat: 'daily' }, '2026-06-15'), true);
  assert.equal(R.nextOccurrence({ date: '2026-01-01', repeat: 'daily' }, '2026-06-01'), '2026-06-01');
});

test('monthly_lunar / yearly_lunar：落点均为合法日期且满足 isOccurrence', () => {
  const ml = R.occurrencesInYear({ date: '2026-03-15', repeat: 'monthly_lunar' }, 2026);
  assert.ok(Array.isArray(ml) && ml.length >= 9 && ml.length <= 13, '农历每月一次：一年 9–13 个落点，实际 ' + ml.length);
  for (const k of ml) assert.match(k, /^2026-\d{2}-\d{2}$/);
  assert.equal(R.isOccurrence({ date: '2026-03-15', repeat: 'monthly_lunar' }, ml[0]), true);

  assert.equal(R.isOccurrence({ date: '2026-03-15', repeat: 'yearly_lunar' }, '2026-03-15'), true, '基准日自身是落点');
  const nxt = R.nextOccurrence({ date: '2026-03-15', repeat: 'yearly_lunar' }, '2026-01-01');
  assert.match(String(nxt), /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(R.occurrencesInYear({ date: '2026-03-15', repeat: 'yearly_lunar' }, 2026).length <= 1);
});

test('非法 / 空规则不抛错，返回空数组', () => {
  assert.deepEqual(R.occurrencesInYear({ date: '', repeat: '' }, 2026), []);
  assert.deepEqual(R.occurrencesInYear({ date: '不是日期', repeat: 'weekly' }, 2026), []);
  assert.deepEqual(R.occurrencesInYear({ date: '2026-01-01', repeat: 'never_ever' }, 2026), []);
  assert.equal(R.rule({ repeat_rule: 'daily' }), 'daily');
  assert.equal(R.rule({ repeat: 'solar_weekly' }), 'weekly', '旧枚举回落翻译');
  assert.equal(R.rule({}), '');
});
