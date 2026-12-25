/**
 * 端到端（生产入口）测试。
 *
 * 为什么必须有这个测试：其他测试文件大多直接调 `lib/` 里的函数，
 * 而真正的故障常出在「插件装配 → 事件回调 → 调 lib」这段接线上。
 * 实测踩过：`fs.promises` 上调用 `readdirSync` 返回 undefined 被 catch 吞掉，
 * 整条提炼链一次都没跑过，而所有单测全绿。
 *
 * v6 改动：外部 LLM 提炼链路已删除（实测 79 次调用 346 万 token，
 * 产出 64% 是过程记录）。本文件相应改成验证**新链路**：
 *   经历自检 → memory_write 带 when 字段 → 注入链读 ledger 能命中。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

/** 最小 ctx 桩：收集事件处理器与工具。 */
function makeCtx() {
	const handlers = new Map();
	const tools = [];
	// 可控的上下文量：经验自检现在按 token 增量触发，测试要能推动它。
	let meterTokens = 0;
	const ctx = {
		on(name, h) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(h);
			return () => {};
		},
		get(name) {
			if (name === 'tokenMeter') return ctx.tokenMeter;
			return undefined;
		},
		inject(names, cb) {
			const scoped = {};
			for (const n of names) {
				if (n === 'tools') scoped.tools = ctx.tools;
				if (n === 'commands') scoped.commands = ctx.commands;
				if (n === 'webServer') scoped.webServer = undefined;
				if (n === 'llm' || n === 'tokenMeter') scoped[n] = undefined;
			}
			try { cb(scoped); } catch { /* 与生产一致：注入失败不该弄死插件 */ }
		},
		effect(cb) { if (typeof cb === 'function') cb(); },
		systemPrompt: { section() { return () => {}; } },
		commands: { register() { return () => {}; } },
		tools: {
			register(def) { tools.push(def); return () => {}; },
			get() { return undefined; },
			restrict() { return () => {}; },
			definitions() { return new Map(); },
		},
		set() {}, provide() {}, plugin() {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	};
	// tokenMeter 桩：dsh-brain 通过 ctx.get('tokenMeter') 拿它算上下文占比。
	ctx.tokenMeter = {
		contextPressure() { return { pressureTokens: meterTokens, contextWindow: 1000000 }; },
	};
	return { ctx, tools, handlers, setMeter: (n) => { meterTokens = n; } };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'));
const home = path.join(tmp, 'dsh-home');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
fs.mkdirSync(path.join(ws, '.dsh-memory'), { recursive: true });

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

try {
	const { ctx, tools, handlers, setMeter } = makeCtx();
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href);
	const apply = mod.apply ?? mod.default?.apply;
	check('E1 index.js 导出了 apply', typeof apply === 'function');

	if (typeof apply === 'function') {
		await apply(ctx, { dream: false, reflect: false, injectProcess: false });

		const byName = new Map();
		for (const t of tools) if (t?.name !== undefined) byName.set(t.name, t);

		// ── E1：提炼链的模块已经不在仓库里 ──────────────────────
		//
		// 这是 v6 的核心删除。如果它们还在，说明删漏了。
		for (const gone of ['pipeline.mjs', 'extract.mjs', 'process-store.mjs', 'session-read.mjs']) {
			check('E1 lib/' + gone + ' 已删除',
				!fs.existsSync(path.join(import.meta.dirname, '..', 'lib', gone)),
				'还在，说明 v6 删漏了');
		}

		// ── E2：经历自检链路（turn-stopping → pre-step）─────────
		{
			const session = { id: 'e2e-selfcheck', header: { cwd: ws } };
			const ts = handlers.get('agent/turn-stopping') ?? [];
			check('E2 注册了 turn-stopping', ts.length > 0, 'got ' + ts.length);
			const ps = handlers.get('agent/pre-step') ?? [];
			check('E2 注册了 pre-step', ps.length > 0, 'got ' + ps.length);

			const runPreStep = async () => {
				let out = null;
				for (const h of ps) {
					out = await h({ agent: { session }, messages: [] },
						async () => ({ kind: 'enter', messages: [] }));
				}
				return JSON.stringify(out?.messages ?? []);
			};

			// 1) 第一次 turn-stopping 只建基线，不应提醒。
			// 理由：刚开始干活时还没东西可记，
			// 恢复旧会话时上下文已经很长，也不该立刻提醒。
			setMeter(100000);
			for (const h of ts) await h({ agent: { session } });
			check('E2 首次只建基线，不提醒',
				!(await runPreStep()).includes('下次还会踩的坑'));

			// 2) 增量不足不提醒（默认 40K）
			setMeter(120000);
			for (const h of ts) await h({ agent: { session } });
			check('E2 增量不足 40K 时不提醒',
				!(await runPreStep()).includes('下次还会踩的坑'));

			// 3) 增量超过 40K，应提醒
			setMeter(150000);
			for (const h of ts) await h({ agent: { session } });
			const text = await runPreStep();
			check('E2 增量超 40K 后出现经验自检提示',
				text.includes('下次还会踩的坑'), text.slice(0, 200));
			check('E2 自检提示里说明了「没有就不用写」',
				text.includes('不要凑数'), text.slice(0, 220));
			// 措辞必须对得上实际时机：这条提示是**上一段**结束时标记的，
			// 当前回合开头才送到。写成「这轮」会让模型以为问的是当下这一段。
			check('E2 提示说的是「刚才那一段」而不是「这轮」',
				text.includes('刚才那一段') && !text.includes('这轮有没有'),
				text.slice(0, 220));
			check('E2 提示里说明了滞后原因',
				text.includes('上一段结束时标记'), text.slice(0, 240));

			// 4) 放完即清：紧接着再一步不该重复
			check('E2 自检提示只出现一次（放完即清）',
				!(await runPreStep()).includes('下次还会踩的坑'));
		}

		// ── E3：memory_write 的 when 校验真的生效 ────────────────
		{
			const w = byName.get('memory_write');
			check('E3 注册了 memory_write', w !== undefined);
			if (w !== undefined) {
				const exec = { agent: { session: { header: { cwd: ws }, id: 'e3' } } };
				const call = async (a) => String(await w.execute(a, exec) ?? '');

				const noWhen = await call({ claim: '这是一条测试断言内容够长了', topic: '测试/t' });
				check('E3 缺 when 时拒绝写入', noWhen.includes('when'), noWhen.slice(0, 60));

				const shortWhen = await call({
					claim: '这是一条测试断言内容够长了', topic: '测试/t', when: '有时',
				});
				check('E3 when 太短时拒绝', shortWhen.includes('太短'), shortWhen.slice(0, 60));

				const emptyWhen = await call({
					claim: '这是一条测试断言内容够长了', topic: '测试/t', when: '任何时候都可以用',
				});
				check('E3 when 是空话时拒绝', emptyWhen.includes('等于没写条件'),
					emptyWhen.slice(0, 80));

				const ok = await call({
					claim: '抓导出符号的正则必须覆盖 export async function',
					topic: '测试/静态检查',
					when: '写静态检查扫描源码符号时',
					stop: '扫出的符号数明显少于预期',
					evidence: 'session-abc123#100-200',
				});
				check('E3 合法输入写入成功', ok.includes('已写入'), ok.slice(0, 80));

				// 落盘校验
				const ledger = path.join(ws, '.dsh-memory', 'ledger.jsonl');
				const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
				const last = rows[rows.length - 1];
				eq('E3 落盘含 when', last.when, '写静态检查扫描源码符号时');
				eq('E3 落盘含 stop', last.stop, '扫出的符号数明显少于预期');
				eq('E3 落盘含 evidence', last.evidence, 'session-abc123#100-200');
			}
		}

		// ── E4：注入链能从 ledger 检索到刚写的经验 ──────────────
		{
			const { retrieveForInjection } = await import('../lib/retrieve.mjs');
			const r = await retrieveForInjection(ws, '静态检查 正则', {
				limit: 3, minCoverage: 0.1, minScore: 0.1, minQuality: 1,
				maxItems: 3, maxChars: 800,
			});
			check('E4 注入链能从 ledger 命中', r.hits.length > 0, 'got ' + r.hits.length);
			check('E4 注入文本里带出了适用条件（when）',
				r.text.includes('写静态检查扫描源码符号时'), r.text.slice(0, 200));
		}
	}
} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR;
	else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

// ══ E5：节点 API 存在性（原来 locateSessionFile 踩过的坑）═════
{
	// 实测踩过：fs.promises 上没有 readdirSync/statSync，
	// 调用返回 undefined 被 catch 吞掉，整条链静默不跑。
	// 现在虽然 locateSessionFile 删了，但这条守卫仍值得留着：
	// 任何模块在 promises 命名空间上调同步 API 都会踩同一个坑。
	const { readdirSync, statSync } = await import('node:fs');
	check('E5 node:fs 有 readdirSync', typeof readdirSync === 'function');
	check('E5 node:fs 有 statSync', typeof statSync === 'function');
	const fsp = (await import('node:fs')).promises;
	eq('E5 fs.promises 没有 readdirSync', typeof fsp.readdirSync, 'undefined');
	eq('E5 fs.promises 没有 statSync', typeof fsp.statSync, 'undefined');
}

// ══ E6：压缩前预警里必须带经验自检 ════════════
//
// 压缩一发生原文就没了。两档预警都得提经验：
// 档 1 提「别忘了 when」，档 2 要求写交接单并检查经验。
// 不提的话，那一段里的坑就永远没人记下来了。
{
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
	const i0 = src.indexOf('function ctxPresaveText');
	const i1 = src.indexOf('function ctxWindowTokens');
	check('E6 找到 ctxPresaveText', i0 > 0 && i1 > i0);
	const body = src.slice(i0, i1);
	check('E6 档 1 提到写经验要带 when', body.includes('when'), body.slice(0, 100));
	check('E6 档 2 要求写交接单', body.includes('memory_handoff'));
	check('E6 档 2 要求检查经验', body.includes('下次还会踩的坑'),
		'压缩前不提经验，那段里的坑就丢了');
	check('E6 档 2 明确说「不要凑数」', body.includes('不要凑数'));

// ══ E8：经验层条目渲染要对 ═════════════════
//
// 实测碰到三个错：kind 取错字段、topic 被后写覆盖、标签用 id 不用 topic。
{
	const { retrieveForInjection } = await import('../lib/retrieve.mjs');
	const tmpE = fs.mkdtempSync(path.join(os.tmpdir(), 'e8-'));
	fs.mkdirSync(path.join(tmpE, 'principles'), { recursive: true });
	fs.writeFileSync(path.join(tmpE, 'principles', 'a.md'),
		'# 验证看端到端结果\n\n- 类型：方法论\n- 模型：deepseek\n- 整理：2026-11-25\n\n要打开产出物读渲染后的文本。\n', 'utf8');
	const rE = await retrieveForInjection(tmpE, '验证 渲染', {
		limit: 3, minCoverage: 0.1, minScore: 0.1, minQuality: 1, maxItems: 3, maxChars: 800,
	});
	check('E8 经验层能被检索到', rE.hits.length > 0, 'got ' + rE.hits.length);
	if (rE.hits.length > 0) {
		const e8 = rE.hits[0].entry;
		check('E8 kind 是 principle 不是 ledger', e8.kind === 'principle', 'got ' + e8.kind);
		check('E8 topic 是标题不是目录名',
			e8.topic !== 'principles' && e8.topic.includes('验证'), 'got ' + e8.topic);
		check('E8 元数据行不进 claim',
			!e8.claim.includes('类型：') && !e8.claim.includes('整理：'),
			e8.claim.slice(0, 60));
		check('E8 注入标签用 topic 不用 id',
			rE.text.includes('· ' + e8.topic + ']'), rE.text.slice(0, 120));
	}

// ══ E9：子代理 audit 报的 5 个缺陷 ══════════════
//
// 每条都是实测复现过的真缺陷，不是推测。
{
	const { retrieveForInjection: rfi, renderInjection: ri } = await import('../lib/retrieve.mjs');

	// 缺陷 5：maxChars 过小时不能只给标题、正文全空
	{
		const hits9 = [{ entry: { id: 'x1', topic: 't', kind: 'ledger', claim: '这是一条正文' }, coverage: 1 }];
		const t9 = ri(hits9, { maxChars: 50 });
		check('E9 maxChars 过小时不输出空条目',
			t9.includes('未找到') || t9.includes('正文'),
			'不能只给标题不给内容：' + t9.slice(0, 60));
		check('E9 maxChars 过小时长度受控', t9.length <= 60, 'got ' + t9.length);
	}

	// 缺陷 4：跨工作区同 id 不能静默互相覆盖
	{
		const tmpW = fs.mkdtempSync(path.join(os.tmpdir(), 'e9w-'));
		const memW = path.join(tmpW, 'memory');
		const w1 = path.join(tmpW, 'wa'), w2 = path.join(tmpW, 'wb');
		fs.mkdirSync(path.join(memW, 'workspaces'), { recursive: true });
		for (const w of [w1, w2]) fs.mkdirSync(path.join(w, '.dsh-memory'), { recursive: true });
		fs.writeFileSync(path.join(memW, 'workspaces', 'INDEX.md'),
			'| a | `' + w1 + '` | t | 1 |\n| b | `' + w2 + '` | t | 1 |\n', 'utf8');
		// 同一个 id，不同内容
		fs.writeFileSync(path.join(w1, '.dsh-memory', 'ledger.jsonl'),
			JSON.stringify({ id: 'same1', claim: '甲工作区的内容甲乙丙', status: 'active' }) + '\n', 'utf8');
		fs.writeFileSync(path.join(w2, '.dsh-memory', 'ledger.jsonl'),
			JSON.stringify({ id: 'same1', claim: '乙工作区的内容甲乙丙', status: 'active' }) + '\n', 'utf8');
		const r9 = await rfi(memW, '内容 甲乙丙', { limit: 5, minCoverage: 0.1, minScore: 0.1, minQuality: 1, maxItems: 5, maxChars: 2000 });
		const claims9 = r9.hits.map((h) => String(h.entry.claim));
		check('E9 跨工作区同 id 两条都在', claims9.length === 2,
			'got ' + claims9.length + '（用裸 id 作键时只会剩 1 条）');
		fs.rmSync(tmpW, { recursive: true, force: true });
	}

// ══ E10：when / stop 的长度阈值 ══════════════════
//
// 原来 when 下限 8 字、上限偏严：「验证写入链路时」7 字语义完整却被拒。
// 降到 6 字；stop 从 6 降到 4。两个阈值都要钉住，不能又被抬回去。
{
	const { ctx: cW, tools: tW } = makeCtx();
	const modW = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=e10');
	const tmpW2 = fs.mkdtempSync(path.join(os.tmpdir(), 'e10-'));
	const homeW = path.join(tmpW2, 'h');
	const wsW = path.join(tmpW2, 'ws');
	fs.mkdirSync(path.join(homeW, 'memory'), { recursive: true });
	fs.mkdirSync(path.join(wsW, '.dsh-memory'), { recursive: true });
	const prevH = process.env.DSH_HOME;
	const prevP = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = homeW;
	delete process.env.DSH_PROFILE_DIR;
	try {
		await (modW.apply ?? modW.default?.apply)(cW, { dream: false, reflect: false });
		const wr = tW.find((t) => t.name === 'memory_write');
		check('E10 找到 memory_write', wr !== undefined);
		if (wr !== undefined) {
			let n = 0;
			const callW = async (a) => {
				n += 1;
				return String(await wr.execute(
					{ ...a, claim: '测试断言编号' + n + '内容足够长了吧' },
					{ agent: { session: { header: { cwd: wsW }, id: 'e10' } } }) ?? '');
			};
			const ok7 = await callW({ topic: 't/a', when: '验证写入链路时' });
			check('E10 when 7 字应通过', ok7.includes('已写入'), ok7.slice(0, 40));
			const bad5 = await callW({ topic: 't/b', when: '扫描代码符' });
			check('E10 when 5 字应拒绝', bad5.includes('太短'), bad5.slice(0, 40));
			const empty = await callW({ topic: 't/c', when: '任何时候都可以' });
			check('E10 when 空话应拒绝', empty.includes('等于没写条件'), empty.slice(0, 40));
			const stop3 = await callW({ topic: 't/d', when: '验证写入链路时', stop: '符号少' });
			check('E10 stop 3 字应拒绝', stop3.includes('太短'), stop3.slice(0, 40));
		}

// ══ E11：写入记账（kind='write'）══════════════
//
// memory_write 不调模型，所以记的不是 token，而是「写了多少条 / 多长 / 带不带 when」。
// 它和 dream、inject 放同一个文件，靠 kind 分开，不能混算。
{
	const { ctx: cR, tools: tR } = makeCtx();
	const modR = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=e11');
	const tmpR = fs.mkdtempSync(path.join(os.tmpdir(), 'e11-'));
	const homeR = path.join(tmpR, 'h');
	const wsR = path.join(tmpR, 'ws');
	fs.mkdirSync(path.join(homeR, 'memory'), { recursive: true });
	fs.mkdirSync(path.join(wsR, '.dsh-memory'), { recursive: true });
	const prevH = process.env.DSH_HOME;
	const prevP = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = homeR;
	delete process.env.DSH_PROFILE_DIR;
	try {
		await (modR.apply ?? modR.default?.apply)(cR, { dream: false, reflect: false });
		const wr = tR.find((t) => t.name === 'memory_write');
		if (wr !== undefined) {
			await wr.execute(
				{ claim: '写入记账验证用的断言', topic: 't/e11', when: '验证写入记账时' },
				{ agent: { session: { header: { cwd: wsR }, id: 'e11' } } });
			const uf = path.join(homeR, 'memory', 'dream-usage.jsonl');
			const rows = fs.existsSync(uf) ? fs.readFileSync(uf, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
			const wrows = rows.filter((r) => r.kind === 'write');
			check('E11 写入后产生 kind=write 记录', wrows.length === 1, 'got ' + wrows.length);
			if (wrows.length > 0) {
				check('E11 记录含 hasWhen', wrows[0].hasWhen === true, String(wrows[0].hasWhen));
				check('E11 记录含 chars', typeof wrows[0].chars === 'number' && wrows[0].chars > 0, String(wrows[0].chars));
				check('E11 记录含 layer', wrows[0].layer === 'ledger', String(wrows[0].layer));
			}
		}
	} finally {
		if (prevH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevH;
		if (prevP === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevP;
		fs.rmSync(tmpR, { recursive: true, force: true });
	}
}

// ══ E12：readUsage 把 write / inject 单独归类 ════════
{
	const { readUsage } = await import('../lib/dream.mjs');
	const tmpU = fs.mkdtempSync(path.join(os.tmpdir(), 'e12-'));
	const uf2 = path.join(tmpU, 'dream-usage.jsonl');
	const lines = [
		JSON.stringify({ kind: 'dream', at: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
		JSON.stringify({ kind: 'inject', at: 2, inputTokens: 20, outputTokens: 5, totalTokens: 25, calls: 1, hits: 2 }),
		JSON.stringify({ kind: 'write', at: 3, chars: 40, hasWhen: true, isSupersede: false }),
		JSON.stringify({ kind: 'write', at: 4, chars: 60, hasWhen: false, isSupersede: true }),
	];
	fs.writeFileSync(uf2, lines.join('\n') + '\n', 'utf8');
	const uu = await readUsage(uf2);
	check('E12 dream 与 inject 分开统计', uu.dream.total === 150 && uu.inject.total === 25,
		'dream=' + uu.dream.total + ' inject=' + uu.inject.total);
	check('E12 write 不计入 token', uu.write.runs === 2 && uu.write.chars === 100,
		JSON.stringify(uu.write));
	check('E12 write 统计带 when 的条数', uu.write.withWhen === 1, String(uu.write.withWhen));
	check('E12 write 统计 supersede 数', uu.write.supersedes === 1, String(uu.write.supersedes));
	fs.rmSync(tmpU, { recursive: true, force: true });
}

// ══ E13：memory_write 四个分支都不能抛错 ════
//
// 实测踩过的 P0：execute 里漏了 `const root`，
// project 层走 cwd 没事，另三层直接 THREW。
// 而当时的测试全绿——因为没人 execute 过那三层。
{
	const { ctx: cL, tools: tL } = makeCtx();
	const modL = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=e13');
	const tmpL = fs.mkdtempSync(path.join(os.tmpdir(), 'e13-'));
	const homeL = path.join(tmpL, 'h');
	const wsL = path.join(tmpL, 'ws');
	const memL = path.join(homeL, 'memory');
	for (const d of ['identity', 'principles', 'skills']) fs.mkdirSync(path.join(memL, d), { recursive: true });
	fs.mkdirSync(path.join(wsL, '.dsh-memory'), { recursive: true });
	fs.writeFileSync(path.join(memL, 'identity', 'PROFILE.md'), '# 用户档案\n\n## 基本\n\n- 测试\n', 'utf8');
	const prevH = process.env.DSH_HOME;
	const prevP = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = homeL;
	delete process.env.DSH_PROFILE_DIR;
	try {
		// identityWritable 默认 true（不调设置也允许模型写档案）；本用例不传该字段以验证默认行为。
		await (modL.apply ?? modL.default?.apply)(cL, { dream: false, reflect: false });
		const wl = tL.find((t) => t.name === 'memory_write');
		if (wl !== undefined) {
			const callL = async (a) => {
				try {
					return String(await wl.execute(a, { agent: { session: { header: { cwd: wsL }, id: 'e13' } } }) ?? '');
				} catch (error) { return 'THREW: ' + String(error && error.message || error); }
			};
			const led = await callL({ claim: '四层写入验证的账本层断言', topic: 't/a', when: '验证四层写入时' });
			check('E13 ledger 层不抛错', !led.startsWith('THREW'), led.slice(0, 50));
			const pri = await callL({ claim: '四层写入验证的方法论层断言', topic: 't/b', when: '验证四层写入时', layer: 'principle' });
			check('E13 principle 层不抛错', !pri.startsWith('THREW'), pri.slice(0, 50));
			check('E13 principle 层真的写进去了', pri.includes('已写入'), pri.slice(0, 50));
			const idn = await callL({ claim: '四层写入验证的用户偏好断言', topic: '基本/测试', layer: 'identity' });
			check('E13 identity 层不抛错', !idn.startsWith('THREW'), idn.slice(0, 50));
			check('E13 identity 层真的写进去了', idn.includes('已写入'), idn.slice(0, 50));
			const sk = await callL({ claim: '四层写入验证的技能层断言', topic: 't/c', when: '验证四层写入时', layer: 'skill' });
			check('E13 skill 层不抛错', !sk.startsWith('THREW'), sk.slice(0, 50));
		}

// ══ E13b：显式 identityWritable:false 时拒绝写 PROFILE.md ════
{
	const { ctx: cD, tools: tD } = makeCtx();
	const modD = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=e13b');
	const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'e13b-'));
	const homeD = path.join(tmpD, 'h');
	const wsD = path.join(tmpD, 'ws');
	const memD = path.join(homeD, 'memory');
	for (const d of ['identity', 'principles', 'skills']) fs.mkdirSync(path.join(memD, d), { recursive: true });
	fs.mkdirSync(path.join(wsD, '.dsh-memory'), { recursive: true });
	fs.writeFileSync(path.join(memD, 'identity', 'PROFILE.md'), '# 用户档案\n\n## 基本\n\n- 测试\n', 'utf8');
	const prevH = process.env.DSH_HOME;
	const prevP = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = homeD;
	delete process.env.DSH_PROFILE_DIR;
	try {
		await (modD.apply ?? modD.default?.apply)(cD, { dream: false, reflect: false, identityWritable: false });
		const wd = tD.find((t) => t.name === 'memory_write');
		check('E13b memory_write 工具已注册', wd !== undefined);
		if (wd !== undefined) {
			const out = String(await wd.execute({ claim: '默认不应写入档案的断言', topic: '基本/测试', layer: 'identity' }, { agent: { session: { header: { cwd: wsD }, id: 'e13b' } } }) ?? '');
			check('E13b identityWritable=false 时拒绝写入', out.includes('identityWritable') && !out.includes('已写入'), out.slice(0, 80));
			const body = fs.readFileSync(path.join(memD, 'identity', 'PROFILE.md'), 'utf8');
			check('E13b 拒绝后 PROFILE.md 未被改动', !body.includes('默认不应写入档案的断言'));
		}
	} finally {
		if (prevH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevH;
		if (prevP === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevP;
		fs.rmSync(tmpD, { recursive: true, force: true });
	}
}

// ══ E14：minQuality 过滤（原名 injectMinImportance 会误导）════
//
// ledger 里根本没有 importance 字段。分数是「写没写 when」算出来的：
// 写了记 8、没写记 6。所以 minQuality=8 等于「只要没写 when 就拦」。
// 改名后行为不变，但这个行为本身要钉住。
{
	const { retrieveForInjection: rq, clearIndexCache } = await import('../lib/retrieve.mjs');
	const tmpQ = fs.mkdtempSync(path.join(os.tmpdir(), 'e14-'));
	fs.mkdirSync(path.join(tmpQ, '.dsh-memory'), { recursive: true });
	const addQ = (r) => fs.appendFileSync(path.join(tmpQ, '.dsh-memory', 'ledger.jsonl'), JSON.stringify(r) + '\n', 'utf8');
	addQ({ id: 'q1', claim: '有 when 的质量测试断言内容', status: 'active', when: '写测试时', topic: 't' });
	addQ({ id: 'q2', claim: '无 when 的质量测试断言内容', status: 'active', topic: 't' });
	clearIndexCache();
	const opts = { limit: 5, minCoverage: 0.1, minScore: 0.1, maxItems: 5, maxChars: 800 };
	const r0 = await rq(tmpQ, '质量测试断言内容', { ...opts, minQuality: 0 });
	const r8 = await rq(tmpQ, '质量测试断言内容', { ...opts, minQuality: 8 });
	check('E14 minQuality=0 两条都放行', r0.hits.length === 2, 'got ' + r0.hits.length);
	check('E14 minQuality=8 只放行写了 when 的', r8.hits.length === 1, 'got ' + r8.hits.length);
	fs.rmSync(tmpQ, { recursive: true, force: true });
}

// ══ E15：errors 的 ## 章节要按结构渲染 ═════════
//
// 实测踩过：原来把整篇 join 成一团，
// 「拦截动作」（最该被看到的一段）被埋到后面、被字数上限切掉。
// 证据那串 bullet 又占字数最多、信息最少。
{
	const { retrieveForInjection: re15, clearIndexCache: ci15 } = await import('../lib/retrieve.mjs');
	const tmpE = fs.mkdtempSync(path.join(os.tmpdir(), 'e15-'));
	fs.mkdirSync(path.join(tmpE, 'errors'), { recursive: true });
	fs.writeFileSync(path.join(tmpE, 'errors', 'a.md'),
		'# 错误模板\n\n- 类型：错误模式\n\n'
		+ '## 洞察\n\n洞察正文一\n\n'
		+ '## 拦截动作\n\n拦截动作正文二\n\n'
		+ '## 证据\n\n- 证据一\n- 证据二\n- 证据三\n- 证据四\n', 'utf8');
	ci15();
	const r15 = await re15(tmpE, '错误模板 洞察 拦截', { limit: 3, minCoverage: 0.1, minScore: 0.1, minQuality: 1, maxItems: 3, maxChars: 2000 });
	const c15 = r15.hits.length > 0 ? String(r15.hits[0].entry.claim) : '';
	check('E15 命中经验层', r15.hits.length > 0, 'got ' + r15.hits.length);
	check('E15 保留章节标题「洞察」', c15.includes('洞察：'), c15.slice(0, 60));
	check('E15 保留「拦截动作」', c15.includes('拦截动作：'), c15.slice(0, 80));
	check('E15 证据只取前两条', c15.includes('证据：证据一；证据二（另有 2 条）'),
		c15.slice(-80));
	check('E15 证据后两条不在', !c15.includes('证据三') && !c15.includes('证据四'), c15.slice(-80));
	fs.rmSync(tmpE, { recursive: true, force: true });
}
	} finally {
		if (prevH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevH;
		if (prevP === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevP;
		fs.rmSync(tmpL, { recursive: true, force: true });
	}
}
	} finally {
		if (prevH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevH;
		if (prevP === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevP;
		fs.rmSync(tmpW2, { recursive: true, force: true });
	}
}
}
	fs.rmSync(tmpE, { recursive: true, force: true });
}
}

// ══ E7：同一条用户消息只检索一次 ═════════════
//
// pre-step 每个 step 都触发，一轮对话 20-40 个 step。
// 不挡的话同一条消息要跨 19 个工作区计算 20-40 遍，
// 开了重排就是 20-40 次 LLM 调用。
{
	const tmpQ = fs.mkdtempSync(path.join(os.tmpdir(), 'e7q-'));
	const homeQ = path.join(tmpQ, 'h');
	const wsQ = path.join(tmpQ, 'ws');
	const memQ = path.join(homeQ, 'memory');
	fs.mkdirSync(path.join(memQ, 'workspaces'), { recursive: true });
	fs.mkdirSync(path.join(wsQ, '.dsh-memory'), { recursive: true });
	fs.writeFileSync(path.join(memQ, 'workspaces', 'INDEX.md'),
		'| 工作区 | 路径 | 用途 | 断言 |\n|---|---|---|---|\n| t | `' + wsQ + '` | 测试 | 1 |\n', 'utf8');
	fs.writeFileSync(path.join(wsQ, '.dsh-memory', 'ledger.jsonl'),
		JSON.stringify({ id: 'e7a', claim: '同一消息只检索一次验证用的断言', topic: 't', status: 'active', when: '验证去重时' }) + '\n', 'utf8');

	const prevH = process.env.DSH_HOME;
	const prevP = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = homeQ;
	delete process.env.DSH_PROFILE_DIR;
	try {
		const { ctx: cQ, handlers: hQ } = makeCtx();
		const modQ = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=e7');
		await (modQ.apply ?? modQ.default?.apply)(cQ, {
			dream: false, reflect: false, injectProcess: true, injectShadow: false,
		});
		const psQ = hQ.get('agent/pre-step') ?? [];
		const sessQ = { id: 'e7', header: { cwd: wsQ } };
		const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '同一消息只检索' }] };
		let injected = 0;
		for (let i = 0; i < 5; i++) {
			let out = null;
			for (const f of psQ) out = await f({ agent: { session: sessQ }, messages: [msg] }, async () => ({ kind: 'enter', messages: [] }));
			if (JSON.stringify(out?.messages ?? []).includes('同一消息只检索一次验证')) injected++;
		}
		// 注意：这条只能验证「注入一次」，验不出「检索一次」——
		// decideInjection 的 key 去重也能让注入只发生一次。
		// 真正拦住重复检索的是源码里那个 lastSearchQuery 守卫，所以另加一条源码断言。
		check('E7 同一 query 连跑 5 个 step 只注入 1 次', injected === 1, 'got ' + injected);
		const srcQ = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
		check('E7 源码里有同 query 短路守卫',
			/lastSearchQuery\.get\(sid\) === searchKey/.test(srcQ),
			'没有守卫的话每个 step 都会重新检索，开重排就是 20-40 次 LLM 调用');
	} finally {
		if (prevH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevH;
		if (prevP === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevP;
		fs.rmSync(tmpQ, { recursive: true, force: true });
	}
}

// ══ E16：会话索引自动刷新 ══════════════════
//
// 实测踩过：sessions-index 停在 16 天不动，collectSessionDigest 恒返回 0 行。
// 它只能手动跑，而模型不会主动去跑。现在 dream 前自动刷。
//
// 判据不是「有没有调用刷新函数」，而是「刷新真的跑了、且刷新后不再重复跑」。
{
	const tmpI = fs.mkdtempSync(path.join(os.tmpdir(), 'e16-'));
	const homeI = path.join(tmpI, 'h');
	const memI = path.join(homeI, 'memory');
	// 造两层会话 + 一个调旧 3 天的索引
	fs.mkdirSync(path.join(homeI, 'sessions', 'ws1', 'sid1'), { recursive: true });
	fs.writeFileSync(path.join(homeI, 'sessions', 'ws1', 'sid1', 'session.v4.jsonl.zstd'), 'x');
	fs.mkdirSync(path.join(memI, 'sessions-index'), { recursive: true });
	fs.writeFileSync(path.join(memI, 'sessions-index', 'a.json'), '{}');
	const oldT = Date.now() - 3 * 24 * 3600 * 1000;
	fs.utimesSync(path.join(memI, 'sessions-index', 'a.json'), new Date(oldT), new Date(oldT));
	// 假脚本：被 spawn 时把索引文件 mtime 刷新为现在，并留一个标记
	const scriptsI = path.join(memI, 'skills', 'DSH_拆会话分析', 'scripts');
	fs.mkdirSync(scriptsI, { recursive: true });
	fs.writeFileSync(path.join(scriptsI, 'scan-sessions.mjs'),
		'import fs from "node:fs";\n'
		+ 'const d = ' + JSON.stringify(path.join(memI, 'sessions-index')) + ';\n'
		+ 'for (const n of fs.readdirSync(d)) fs.utimesSync(d + "/" + n, new Date(), new Date());\n'
		+ 'fs.writeFileSync(' + JSON.stringify(path.join(tmpI, 'RAN.flag')) + ', "yes");\n', 'utf8');

	const prevHI = process.env.DSH_HOME;
	const prevPI = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = homeI;
	delete process.env.DSH_PROFILE_DIR;
	const routesI = [];
	try {
		const mkI = () => {
			const ctxI = {
				on() { return () => {}; },
				get() {},
				effect(fn) { if (typeof fn === 'function') fn(); },
				inject(names, cb) {
					const sI = {
						effect(fn) { if (typeof fn === 'function') fn(); },
						tools: { register() { return () => {}; }, get() {}, restrict() { return () => {}; }, definitions() { return new Map(); } },
						commands: { register() { return () => {}; } },
					};
					for (const n of names) {
						if (n === 'webServer') {
							sI.webServer = { register(r) { routesI.push(r); return () => {}; } };
						}
					}
					cb(sI);
				},
				systemPrompt: { section() { return () => {}; } },
				commands: { register() { return () => {}; } },
				tools: {
					register() { return () => {}; },
					get() {},
					restrict() { return () => {}; },
					definitions() { return new Map(); },
				},
				set() {}, provide() {}, plugin() {},
				logger: { debug() {}, info() {}, warn() {}, error() {} },
			};
			return ctxI;
		};
		const modI = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=e16');
		await (modI.apply ?? modI.default?.apply)(mkI(), { dream: false, reflect: false });
		check('E16 注册了 HTTP 路由', routesI.length > 0, 'got ' + routesI.length);
		if (routesI.length > 0) {
			const rI = routesI[0];
			const callI = async () => {
				let bodyI = '';
				const respI = { writeHead(c) { this.code = c; }, end(b) { bodyI = String(b ?? ''); } };
				const reqI = {
					url: '/api/dsh-brain/dream-run', method: 'POST', headers: {},
					on(ev, fn) { if (ev === 'end') setImmediate(fn); },
					destroy() {},
				};
				await rI.handler(reqI, respI);
				return bodyI;
			};
			const beforeI = fs.statSync(path.join(memI, 'sessions-index', 'a.json')).mtimeMs;
			await callI();
			// 脚本是 spawn 出去的，给一拍让它落盘
			await new Promise((r) => setTimeout(r, 800));
			const afterI = fs.statSync(path.join(memI, 'sessions-index', 'a.json')).mtimeMs;
			check('E16 索引过期时自动跑了扫描', afterI !== beforeI, 'mtime 没变，说明脚本没跑');
			check('E16 扫描脚本确实被 spawn', fs.existsSync(path.join(tmpI, 'RAN.flag')), '标记文件没生成');

			// 再调一次：索引已被刷成新的，不应再跑
			fs.rmSync(path.join(tmpI, 'RAN.flag'), { force: true });
			await callI();
			await new Promise((r) => setTimeout(r, 500));
			check('E16 节流：刚刷过就不再刷', !fs.existsSync(path.join(tmpI, 'RAN.flag')),
				'又跑了一次，节流失效');
		}
	} finally {
		if (prevHI === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHI;
		if (prevPI === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevPI;
		fs.rmSync(tmpI, { recursive: true, force: true });
	}
}

console.log('\n=== 端到端（生产入口）测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
