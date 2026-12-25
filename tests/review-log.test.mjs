/**
 * M6 记账的单元测试。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	LOG_FILE,
	reviewLogPath,
	buildRecord,
	appendReview,
	readReviewLog,
	summarize,
} from '../lib/review-log.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
function eq(name, actual, expected) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	check(name, a === e, 'got ' + a + ' want ' + e);
}

const tmpRoot = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dsh-rl-'));

// ── 路径 ─────────────────────────────────────────────────────
eq('reviewLogPath', reviewLogPath('/mem'), path.join('/mem', LOG_FILE));

// ── buildRecord：不变量 ──────────────────────────────────────
{
	const r = buildRecord({
		called: true, candidates: 5, written: 2,
		rejected: { badShape: 1, lowImportance: 1, duplicate: 1 },
	});
	eq('candidates', r.candidates, 5);
	eq('written', r.written, 2);
	eq('rejectedTotal', r.rejectedTotal, 3);
	eq('平衡', r.balanced, true);
	eq('called', r.called, true);
	eq('默认 kind', r.kind, 'extract');

	// 失衡要被抓出来
	const bad = buildRecord({ called: true, candidates: 5, written: 2, rejected: { badShape: 1 } });
	eq('失衡被标记', bad.balanced, false);
	eq('失衡仍写入（不丢证据）', typeof bad.at, 'number');
}

// ── called=false 与 0 产出可区分 ─────────────────────────────
{
	const notCalled = buildRecord({ called: false, candidates: 0, written: 0 });
	const calledEmpty = buildRecord({ called: true, candidates: 0, written: 0, parseOk: true });
	check('未调用 called=false', notCalled.called === false);
	check('调用了但 0 产出 called=true', calledEmpty.called === true);
	check('两者可区分', notCalled.called !== calledEmpty.called);
}

// ── error 字段 ───────────────────────────────────────────────
{
	eq('无错误为 null', buildRecord({ called: true }).error, null);
	const e = buildRecord({ called: true, error: new Error('timeout') });
	eq('Error 转字符串', e.error, 'Error: timeout');
	const long = buildRecord({ called: true, error: 'x'.repeat(1000) });
	check('错误信息被截断到 500', long.error.length === 500, 'got ' + long.error.length);
}

// ── appendReview / readReviewLog ─────────────────────────────
{
	eq('空文件读出空数组', (await readReviewLog(tmpRoot)).length, 0);

	await appendReview(tmpRoot, { called: true, candidates: 3, written: 2, rejected: { duplicate: 1 }, at: 1000 });
	await appendReview(tmpRoot, { called: true, candidates: 0, written: 0, at: 2000 });
	await appendReview(tmpRoot, { called: false, candidates: 0, written: 0, at: 3000 });

	const all = await readReviewLog(tmpRoot);
	eq('三条记录', all.length, 3);
	eq('按时间升序', all.map((r) => r.at), [1000, 2000, 3000]);

	eq('sinceMs 过滤', (await readReviewLog(tmpRoot, { sinceMs: 2000 })).length, 2);
	eq('limit 取最近', (await readReviewLog(tmpRoot, { limit: 2 })).map((r) => r.at), [2000, 3000]);

	// 坏行被跳过
	fs.appendFileSync(reviewLogPath(tmpRoot), 'garbage\n', 'utf8');
	eq('坏行不影响', (await readReviewLog(tmpRoot)).length, 3);
}

// ── summarize ────────────────────────────────────────────────
{
	const records = [
		{ called: true, candidates: 4, written: 3, balanced: true, error: null },
		{ called: true, candidates: 0, written: 0, balanced: true, error: null },
		{ called: false, candidates: 0, written: 0, balanced: true, error: null },
		{ called: true, candidates: 2, written: 0, balanced: false, error: 'timeout' },
	];
	const s = summarize(records);
	eq('total', s.total, 4);
	eq('called', s.called, 3);
	eq('calledRatio', s.calledRatio, 3 / 4);
	eq('emptyCalls', s.emptyCalls, 1);
	eq('emptyRatio', s.emptyRatio, 1 / 3);
	eq('candidates 合计', s.candidates, 6);
	eq('written 合计', s.written, 3);
	eq('writeRatio', s.writeRatio, 3 / 6);
	eq('imbalanced', s.imbalanced, 1);
	eq('errors', s.errors, 1);

	// 空输入不除零
	const empty = summarize([]);
	eq('空输入 total', empty.total, 0);
	eq('空输入 calledRatio 不 NaN', empty.calledRatio, 0);
	eq('空输入 writeRatio 不 NaN', empty.writeRatio, 0);
	eq('非数组输入', summarize(null).total, 0);
}

// ── 清理 ─────────────────────────────────────────────────────
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }

// ── 消费方：记账必须真的能被读出来 ────────────────────────
{
	// M6 的设计目的是「能观测」，只写不读等于没达到。
	// 这里验证 index.js 的 /extract-log 路由所依赖的读取链路。
	const root = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'rl-read-'));
	for (let i = 0; i < 5; i++) {
		await appendReview(root, {
			kind: 'extract', sessionId: 's', compactionId: 'c', batchIndex: i,
			called: true, candidates: 2, written: 1,
			rejected: { 'extract:quoteTooShort': 1 },
		});
	}
	// 一条「没调用」的记录：它和「调用了但 0 产出」必须能区分
	await appendReview(root, {
		kind: 'extract', sessionId: 's', compactionId: 'c', batchIndex: 9,
		called: false, error: null, note: 'skipped: only 3 new events',
	});

	const recs = await readReviewLog(root, { limit: 200 });
	eq('R1 能读回全部记录', recs.length, 6);

	const stats = summarize(recs);
	eq('R1 total 正确', stats.total, 6);
	eq('R1 called 正确', stats.called, 5);
	check('R1 calledRatio 在 0-1 之间', stats.calledRatio > 0.8 && stats.calledRatio < 0.9,
		'got ' + stats.calledRatio);
	eq('R1 written 汇总正确', stats.written, 5);
	check('R1 writeRatio 可读', typeof stats.writeRatio === 'number');
	eq('R1 失衡数为 0（不变量成立）', stats.imbalanced, 0);

	// 「没调用」与「调用了但 0 产出」是两种不同故障，必须区分得开
	{
		const notCalled = recs.filter((r) => r.called === false).length;
		const calledEmpty = recs.filter((r) => r.called === true && r.written === 0).length;
		eq('R1 能区分「没调用」', notCalled, 1);
		eq('R1 能区分「调用了但 0 产出」', calledEmpty, 0);
	}

	fs.rmSync(root, { recursive: true, force: true });
}

// ── 记账接口在全链路上都有消费方 ──────────────────────────
{
	// 防止「只写不读」再次发生：后端要暴露、前端要真的调。
	const fs = await import('node:fs');
	const path = await import('node:path');
	const root = path.join(import.meta.dirname, '..');
	const indexSrc = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
	const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8');

	// 后端
	check('R2 index.js 导入了 readReviewLog', /readReviewLog/.test(indexSrc));
	check('R2 index.js 导入了 summarize', /summarize/.test(indexSrc));
	check('R2 有 /extract-log 路由', /\/extract-log/.test(indexSrc));
	// total 必须来自全量，不能被 limit 截断
	check('R2 /extract-log 的 total 用全量统计',
		/total:\s*all\.length/.test(indexSrc),
		'用 records.length 且传了 limit 会让 total 永远 ≤ limit');

	// 前端
	check('R3 client.js 调用了 /extract-log', /extract-log/.test(clientSrc));
	check('R3 client.js 有 loadExtractLog', /loadExtractLog/.test(clientSrc));
	check('R3 client.js 展示 calledRatio', /calledRatio/.test(clientSrc));
	check('R3 client.js 展示 writeRatio', /writeRatio/.test(clientSrc));
	check('R3 client.js 展示 imbalanced', /imbalanced/.test(clientSrc));

	// note 字段必须能存能读（否则「为什么跳过」永远看不到）
	const { buildRecord } = await import('../lib/review-log.mjs');
	const rec = buildRecord({ called: false, note: 'skipped: only 3 new events' });
	eq('R4 buildRecord 保留 note', rec.note, 'skipped: only 3 new events');
	const rec2 = buildRecord({ called: false });
	eq('R4 无 note 时为 null', rec2.note, null);
}

console.log('\n=== M6 review-log 测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
