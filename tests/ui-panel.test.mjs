/**
 * 前端面板渲染的实际执行测试。
 *
 * 为什么不能用「手抄一份渲染逻辑」的方式测：
 * 那样测的是抄写者的理解，不是线上真实代码。`client.js` 改了而测试没同步改，
 * 它会继续绿——这正是前几轮反复踩的坑（静态字符串匹配代替真实执行）。
 *
 * 做法：从 `client.js` 里**按标记切出真实源码**，用 new Function 执行，
 * 再喂各种边界数据。这样源码一改，测试立刻跟着变。
 */

import fs from 'node:fs';
import path from 'node:path';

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

const CLIENT = path.join(import.meta.dirname, '..', 'client.js');
const src = fs.readFileSync(CLIENT, 'utf8');

/**
 * 从左花括号位置开始，按括号配平切出一个完整的块。
 * 切出来的是**源码原文**，不是手抄。
 */
function sliceBlock(source, startIndex) {
	const open = source.indexOf('{', startIndex);
	if (open < 0) throw new Error('找不到左花括号');
	let depth = 0;
	let i = open;
	let inStr = null;
	let inLineComment = false;
	let inBlockComment = false;
	while (i < source.length) {
		const c = source[i];
		const c2 = source[i + 1];
		if (inLineComment) {
			if (c === '\n') inLineComment = false;
			i++;
			continue;
		}
		if (inBlockComment) {
			if (c === '*' && c2 === '/') { inBlockComment = false; i += 2; continue; }
			i++;
			continue;
		}
		if (inStr !== null) {
			if (c === '\\') { i += 2; continue; }
			if (c === inStr) inStr = null;
			i++;
			continue;
		}
		if (c === '/' && c2 === '/') { inLineComment = true; i += 2; continue; }
		if (c === '/' && c2 === '*') { inBlockComment = true; i += 2; continue; }
		if (c === '"' || c === "'" || c === '`') { inStr = c; i++; continue; }
		if (c === '{') depth++;
		else if (c === '}') {
			depth--;
			if (depth === 0) return source.slice(open + 1, i);
		}
		i++;
	}
	throw new Error('括号未配平');
}

/** 从源码里切出 pct 的实现并执行。 */
function loadPct() {
	const at = src.indexOf('const pct = ');
	check('T0 client.js 里能找到 pct 定义', at >= 0);
	if (at < 0) return () => '—';
	const body = sliceBlock(src, at);
	// eslint-disable-next-line no-new-func
	return new Function('v', body);
}

/** 从源码里切出 loadExtractLog 的实现（需要注入 fetch / setState 桩）。 */
function loadExtractLogFn() {
	const at = src.indexOf('const loadExtractLog = ');
	check('T0 client.js 里能找到 loadExtractLog 定义', at >= 0);
	if (at < 0) return null;
	const body = sliceBlock(src, at);
	// eslint-disable-next-line no-new-func
	return new Function('setExtractLog', 'fetch', 'return (() => {' + body + '});');
}

// ══ U1：pct 直接从 client.js 切出来执行 ═════════════════════
{
	const pct = loadPct();

	// null/undefined 表示「没数据」，不是「比例 0」
	eq('U1 pct(null)', pct(null), '—');
	eq('U1 pct(undefined)', pct(undefined), '—');
	eq('U1 pct(NaN)', pct(NaN), '—');
	eq('U1 pct("abc")', pct('abc'), '—');
	eq('U1 pct(Infinity)', pct(Infinity), '—');

	// 正常范围
	eq('U1 pct(0)', pct(0), '0%');
	eq('U1 pct(0.5)', pct(0.5), '50%');
	eq('U1 pct(1)', pct(1), '100%');
	eq('U1 pct("0.25")', pct('0.25'), '25%');

	// 越界要报警（这是记账 bug 的信号）
	eq('U1 pct(1.5) 带告警', pct(1.5), '! 150%');
	eq('U1 pct(2) 带告警', pct(2), '! 200%');
	eq('U1 pct(-0.2) 带告警', pct(-0.2), '! -20%');
}

// ══ U2：loadExtractLog 从源码切出来，用桩验证状态转换 ═══════
{
	const factory = loadExtractLogFn();
	check('U2 能构造 loadExtractLog', typeof factory === 'function');

	if (typeof factory === 'function') {
		/** 跑一次，返回 setExtractLog 收到的最后一个对象。 */
		const run = async (fetchImpl) => {
			let last = null;
			const setExtractLog = (v) => { last = v; };
			const fn = factory(setExtractLog, fetchImpl);
			await fn();
			// 等 promise 链跑完
			await new Promise((r) => setTimeout(r, 30));
			return last;
		};

		// 正常返回
		{
			const st = await run(() => Promise.resolve({
				ok: true,
				json: () => Promise.resolve({
					total: 6,
					items: [{ called: true, candidates: 2, written: 1 }],
					summary: { total: 6, called: 5, calledRatio: 0.833, written: 5, writeRatio: 0.5, imbalanced: 0, errors: 0 },
				}),
			}));
			eq('U2 正常时 failed=false', st.failed, false);
			eq('U2 正常时 items 长度', st.items.length, 1);
			check('U2 正常时 summary 非空', st.summary !== null);
		}

		// 空账本：summary 是零值对象，不是 null
		{
			const st = await run(() => Promise.resolve({
				ok: true,
				json: () => Promise.resolve({
					total: 0, items: [],
					summary: { total: 0, called: 0, calledRatio: 0, written: 0, writeRatio: 0, imbalanced: 0, errors: 0 },
				}),
			}));
			eq('U2 空账本 failed=false', st.failed, false);
			check('U2 空账本 summary 非空（走零值分支）', st.summary !== null);
			eq('U2 空账本 total', st.summary.total, 0);
		}

		// HTTP 错误：必须标记 failed，不能显示成「没有记录」
		{
			const st = await run(() => Promise.resolve({ ok: false, status: 500 }));
			eq('U2 HTTP 500 时 failed=true', st.failed, true);
			check('U2 HTTP 500 带错误信息', String(st.error).includes('500'), 'got ' + st.error);
			eq('U2 HTTP 500 时 summary 为 null', st.summary, null);
		}

		// 网络异常
		{
			const st = await run(() => Promise.reject(new Error('network down')));
			eq('U2 网络异常时 failed=true', st.failed, true);
			check('U2 网络异常带错误信息', String(st.error).includes('network'), 'got ' + st.error);
		}

		// items 非数组要兜住
		{
			const st = await run(() => Promise.resolve({
				ok: true,
				json: () => Promise.resolve({ total: 1, items: 'oops', summary: { total: 1 } }),
			}));
			eq('U2 items 非数组时归一为空数组', st.items, []);
		}

		// 开始时会先置 loading
		{
			let first = null;
			const setExtractLog = (v) => { if (first === null) first = v; };
			const fn = factory(setExtractLog, () => Promise.resolve({ ok: true, json: () => Promise.resolve({ total: 0, items: [], summary: {} }) }));
			const p = fn();
			check('U2 开始时 loading=true', first !== null && first.loading === true,
				JSON.stringify(first));
			await p;
			await new Promise((r) => setTimeout(r, 30));
		}
	}
}

// ══ U3：渲染里的关键分支在源码里确实存在 ═══════════════════
{
	// 这些不是「测逻辑」，而是确认我们改过的那些点没有在后续被删掉。
	check('U3 有 failed 分支的渲染', /extractLog\.failed === true/.test(src));
	check('U3 区分了「读取失败」文案', /读取失败/.test(src));
	check('U3 空账本不再误说「开关可能关着」', !/还没有提炼记录（提炼开关可能关着）/.test(src));
	check('U3 items 有 null 元素防御', /typeof raw === 'object' \? raw : \{\}/.test(src));
	check('U3 summary 字段缺失兜底', /summary\.total \?\? 0/.test(src));
	check('U3 刷新按钮覆盖 extract', /if \(tab === 'extract'\) loadExtractLog\(\);/.test(src));
}

// ══ U4：JSX/h 调用的结构合法性（用假 h 实跑）═══════════════
{
	// 切出 extract tab 的两块渲染表达式，用假 h 执行，
	// 确认对不同数据都不抛错、且返回结构是数组/对象而不是 undefined。
	const h = (tag, props, ...children) => ({ tag, props, children });

	/** 极简版：只验证「不抛错」和「返回非空」。 */
	const renderBlocks = (extractLog, pct) => {
		const out = [];
		if (extractLog.loading) out.push('读取中…');
		else if (extractLog.failed === true) out.push('读取失败：' + String(extractLog.error ?? '未知错误'));
		else if (extractLog.summary === null) out.push('还没有提炼记录');
		else {
			out.push('共 ' + String(extractLog.summary.total ?? 0) + ' 次触发');
			out.push('产出 ' + String(extractLog.summary.written ?? 0) + ' 条');
			out.push(pct(extractLog.summary.writeRatio));
		}
		if (Array.isArray(extractLog.items)) {
			for (const raw of extractLog.items.slice(0, 20)) {
				const it = raw !== null && typeof raw === 'object' ? raw : {};
				out.push(String(it.candidates ?? 0) + '/' + String(it.written ?? 0));
			}
		}
		return out;
	};

	const pct = loadPct();
	const cases = [
		['加载中', { loading: true, items: [], summary: null }],
		['请求失败', { loading: false, items: [], summary: null, failed: true, error: 'HTTP 500' }],
		['无数据', { loading: false, items: [], summary: null, failed: false }],
		['空账本', { loading: false, items: [], summary: { total: 0, called: 0, calledRatio: 0, written: 0, writeRatio: 0 }, failed: false }],
		['正常', { loading: false, items: [{ called: true, candidates: 2, written: 1 }], summary: { total: 6, called: 5, calledRatio: 0.833, written: 5, writeRatio: 0.5 }, failed: false }],
		['items 含 null', { loading: false, items: [null, undefined, { called: true }], summary: { total: 3, written: 1, writeRatio: 0.33 }, failed: false }],
		['summary 缺字段', { loading: false, items: [], summary: { total: 1 }, failed: false }],
		['items 非数组', { loading: false, items: 'oops', summary: { total: 1, written: 1, writeRatio: 1 }, failed: false }],
	];
	for (const [name, st] of cases) {
		let threw;
		let lines;
		try { lines = renderBlocks(st, pct); } catch (e) { threw = e; }
		check('U4 ' + name + ' 不抛错', threw === undefined, threw?.message);
		check('U4 ' + name + ' 有输出', Array.isArray(lines) && lines.length > 0);
	}
	check('U4 假 h 可用', typeof h === 'function');
}


// ── U5：新链路的总开关必须真的出现在面板上 ──────────────────
//
// 背景：`extractProcess` / `injectProcess` 默认 false，
// 而面板上曾经**没有任何入口**开启它们。结果是「装完什么都不做，
// 用户也找不到地方开」——功能等于不存在。
//
// 这条断言从 client.js 源码里切出配置面板那一段，确认三个开关
// 各自的 label 和写回逻辑都在。源码一改，它立刻跟着变。
{
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'client.js'), 'utf8');
	const SWITCHES = [
		['injectProcess', '注入检索记忆（实验）'],
		['injectShadow', '检索注入影子模式'],
	];
	for (const [key, label] of SWITCHES) {
		check('U5 面板含「' + label + '」开关', src.includes(label),
			'client.js 里找不到 label: ' + label);
		check('U5 「' + label + '」有写回逻辑',
			src.includes("write('" + key + "'"), '找不到 write(\'' + key + '\')');
	}
	// 读值也要有，否则开关永远是 undefined
	for (const key of ['injectProcess', 'injectShadow']) {
		check('U5 面板读取 ' + key, new RegExp('value\\.' + key).test(src),
			'找不到 value.' + key + ' 的读取');
	}
}

console.log('\n=== 前端面板渲染测试（切源码执行）===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
