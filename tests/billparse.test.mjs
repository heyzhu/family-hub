/**
 * v5.4.0（M2/P1-6）单元测试：一句话记账解析（src/billparse.js）—— 金额 / 中文数字 / 日期 / 分类 ≥ 20 例。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const B = require(path.join(ROOT, 'src', 'billparse.js'));

const TODAY = '2026-12-25';
const parse = (t) => B.parseBillText(t, { todayKey: TODAY });

test('金额与分类：≥ 20 例表驱动', () => {
  const cases = [
    // [原文, 期望金额(分), 期望 kind, 期望分类, 期望 dateKey]
    ['买菜 35.5', 3550, 'expense', '餐饮', TODAY],
    ['今天打车花了 28 元', 2800, 'expense', '交通', TODAY],
    ['昨天晚饭 128.8', 12880, 'expense', '餐饮', '2026-12-24'],
    ['发工资 15000', 1500000, 'income', '工资', TODAY],
    ['妈妈 100', 10000, 'expense', '其他', TODAY],
    ['30', 3000, 'expense', '其他', TODAY],
    ['一百二十块', 12000, 'expense', '其他', TODAY],
    ['12块5', 1250, 'expense', '其他', TODAY],
    ['3.5元', 350, 'expense', '其他', TODAY],
    ['2026-12-20 超市 256.00', 25600, 'expense', '日用', TODAY],
    ['2026年12月24日 打车 18', 1800, 'expense', '交通', '2026-12-24'],
    ['买书 69 元 微信支付', 6900, 'expense', '其他', TODAY],
    ['早餐 8', 800, 'expense', '餐饮', TODAY],
    ['咖啡 32.5 星巴克', 3250, 'expense', '餐饮', TODAY],
    ['还信用卡 3000', 300000, 'expense', '其他', TODAY],
    ['收红包 200', 20000, 'expense', '人情', TODAY],
    ['电影票两张 90', 9000, 'expense', '娱乐', TODAY],
    ['水电费 220.5', 22050, 'expense', '水电', TODAY],
    ['牛奶 2 箱 120', 12000, 'expense', '其他', TODAY],
    ['0.5 元', 50, 'expense', '其他', TODAY],
    ['午饭 18.00 元', 1800, 'expense', '餐饮', TODAY],
    ['地铁 4', 400, 'expense', '交通', TODAY],
    ['房租 3500', 350000, 'expense', '住房', TODAY],
    ['奖金 800', 80000, 'income', '奖金', TODAY],
  ];
  assert.ok(cases.length >= 20);
  for (const [text, cents, kind, category, dateKey] of cases) {
    const r = parse(text);
    assert.equal(r.ok, true, `「${text}」应解析成功：` + JSON.stringify(r));
    assert.equal(r.amountCents, cents, `「${text}」金额`);
    assert.equal(r.kind, kind, `「${text}」收支方向`);
    assert.equal(r.category, category, `「${text}」分类`);
    assert.equal(r.dateKey, dateKey, `「${text}」日期`);
    assert.equal(r.raw, text);
  }
});

test('中文数字与金额换算', () => {
  assert.equal(B.cnToNumber('一百二十'), 120);
  assert.equal(B.cnToNumber('三十五'), 35);
  assert.equal(B.cnToNumber('两百'), 200);
  assert.equal(B.toCents('12.5'), 1250);
  assert.equal(B.fmtYuan(1250), '12.50');
  assert.equal(B.toYuan(1250), 12.5);
  assert.equal(parse('一百二十块').amountCents, 12000);
});

test('没有金额的句子：ok=false 且给出原因（不抛错）', () => {
  for (const t of ['今天天气不错', '', '   ', 'abc', '花了多少钱']) {
    const r = parse(t);
    assert.equal(r.ok, false, `「${t}」不应解析出金额`);
    assert.equal(r.amountCents, 0);
    assert.ok(r.reason, '应给出可读原因');
  }
});

test('CSV 导出防公式注入（= + - @ 开头补单引号）与转义', () => {
  assert.equal(B.csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(B.csvCell('+1'), "'+1");
  assert.equal(B.csvCell('-1'), "'-1");
  assert.equal(B.csvCell('@x'), "'@x");
  assert.equal(B.csvCell('a,b'), '"a,b"');
  assert.equal(B.csvCell('a"b'), '"a""b"');
  const csv = B.toCsv([['a', 'b,c'], ['=1', 'x']]);
  assert.equal(csv, 'a,"b,c"\r\n\'=1,x\r\n');
});
