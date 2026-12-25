/**
 * 健壮性测试：类型炸弹、极端数值。
 *
 * 这些不是「正常路径」的测试，而是「上游传错东西时不该崩」的守卫。
 * 插件跑在宿主进程里，任一模块抛未捕获异常会拖垮整个会话。
 *
 * v6 后只剩还在用的模块。原文件里 session-read / extract / process-store
 * 的用例随模块一起删了——那些模块已经不存在，测它们没有意义。
 */

import { MemoryIndex, scoreByCoverage, renderInjection, searchProcess } from '../lib/retrieve.mjs';
import { buildRecord, summarize, readReviewLog, appendReview } from '../lib/review-log.mjs';
import { lastUserText, decideInjection, appendMessage, injectionKey } from '../lib/inject.mjs';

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
function noThrow(name, fn) {
	try { fn(); check(name, true); } catch (error) {
		check(name, false, String(error && error.message || error));
	}
}

// ── 类型炸弹：传 null/undefined 不能崩 ──────────────────────
noThrow('scoreByCoverage(null,"x")', () => scoreByCoverage(null, 'x'));
noThrow('renderInjection(null)', () => renderInjection(null));
noThrow('buildRecord(null)', () => buildRecord(null));
noThrow('summarize(undefined)', () => summarize(undefined));
noThrow('lastUserText(undefined)', () => lastUserText(undefined));
noThrow('decideInjection(null)', () => decideInjection(null));
noThrow('appendMessage(undefined,{})', () => appendMessage(undefined, {}));
noThrow('injectionKey(undefined)', () => injectionKey(undefined));
noThrow('MemoryIndex.build(null)', () => new MemoryIndex().build(null));
noThrow('MemoryIndex.build(undefined)', () => new MemoryIndex().build(undefined));

// ── 返回值必须是安全值，不能是 undefined / NaN ──────────────
{
	const r6 = scoreByCoverage(null, 'x');
	check('scoreByCoverage(null) 返回空数组', Array.isArray(r6) && r6.length === 0);

	const r7 = renderInjection(null);
	check('renderInjection(null) 明确说未找到', String(r7).includes('未找到'));

	const r8 = decideInjection(null);
	eq('decideInjection(null) 不注入', r8.inject, false);

	const r9 = injectionKey(undefined);
	eq('injectionKey(undefined) 是空串', r9, '');

	const r10 = summarize(undefined);
	eq('summarize(undefined) total 为 0', r10.total, 0);
	check('summarize(undefined) 不产生 NaN',
		!Number.isNaN(r10.calledRatio) && !Number.isNaN(r10.writeRatio));

	const r11 = buildRecord(null);
	check('buildRecord(null) 有 at 时间戳', typeof r11.at === 'number');
	eq('buildRecord(null) called 为 false', r11.called, false);

	const r12 = appendMessage(undefined, { role: 'user' });
	eq('appendMessage(undefined) 原样返回 undefined', r12, undefined);

	const r13 = lastUserText([]);
	eq('lastUserText([]) 是空串', r13, '');
}

// ── 极端数值 ────────────────────────────────────────────────
noThrow('scoreByCoverage limit=0', () => scoreByCoverage(
	new MemoryIndex().build([{ id: 'a', claim: '内容', kind: 'solution', importance: 8 }]), '内容', { limit: 0 }));
noThrow('scoreByCoverage limit 负数', () => scoreByCoverage(
	new MemoryIndex().build([{ id: 'a', claim: '内容', kind: 'solution', importance: 8 }]), '内容', { limit: -3 }));
noThrow('scoreByCoverage minCoverage=NaN', () => scoreByCoverage(
	new MemoryIndex().build([{ id: 'a', claim: '内容', kind: 'solution', importance: 8 }]), '内容', { minCoverage: NaN }));
noThrow('renderInjection maxChars=0', () => renderInjection(
	[{ entry: { id: 'a', claim: '内容' }, coverage: 1, score: 1 }], { maxChars: 0 }));
noThrow('renderInjection maxChars 负数', () => renderInjection(
	[{ entry: { id: 'a', claim: '内容' }, coverage: 1, score: 1 }], { maxChars: -10 }));

// ── searchProcess：根目录不存在 / 空库 ─────────────────────
{
	const emptyRoot = 'Z:\\definitely-not-exists-' + String(Date.now());
	let threw = false;
	let r;
	try { r = await searchProcess(emptyRoot, '任意', { limit: 3 }); } catch { threw = true; }
	check('searchProcess 根目录不存在时不抛错', !threw);
	check('searchProcess 根目录不存在时返回空', Array.isArray(r) && r.length === 0);
}

// ── review-log：坏行不能带崩 ───────────────────────────────
{
	const { promises: fsp } = await import('node:fs');
	const os = await import('node:os');
	const path = await import('node:path');
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'rb-'));
	await fsp.writeFile(path.join(tmp, 'review-log.jsonl'),
		'{"at":1,"called":true,"candidates":2,"written":2}\n不是JSON\n{"at":2}\n', 'utf8');
	let threw = false;
	let rows;
	try { rows = await readReviewLog(tmp); } catch { threw = true; }
	check('review-log 坏行不抛错', !threw);
	check('review-log 坏行被跳过、好行保留', Array.isArray(rows) && rows.length === 2,
		'got ' + rows?.length);

	// 空目录
	const empty = await fsp.mkdtemp(path.join(os.tmpdir(), 'rb2-'));
	const r2 = await readReviewLog(empty);
	check('review-log 无文件时返回空数组', Array.isArray(r2) && r2.length === 0);

	// 写入后能读回
	await appendReview(empty, { called: true, candidates: 1, written: 1 });
	const r3 = await readReviewLog(empty);
	check('review-log 写入后能读回', r3.length === 1, 'got ' + r3.length);

	await fsp.rm(tmp, { recursive: true, force: true });
	await fsp.rm(empty, { recursive: true, force: true });
}

console.log('\n=== 健壮性测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
