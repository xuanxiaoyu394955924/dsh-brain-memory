/**
 * 工具层回归：真实驱动 memory_recall / memory_query 的 execute。
 *
 * 为什么需要这个套件：`memory_recall` 曾经因为一个裸标识符
 * （`similarityBounded` 没导入、导入时被重命名成 `similarityOf`）
 * 对**任何带非空 query 的调用**抛 ReferenceError，
 * 而当时 1440 项测试全绿——因为没有任何一条测试真的调用过这个工具。
 *
 * 这个缺陷的危险之处：错误被工具层吞成一条异常，
 * 外部看起来像「没查到」，用户不会知道是自己踩了崩溃。
 *
 * 所以本套件只做一件事：**把工具真正调起来**，确认它不抛错、返回合理结果。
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

/** 最小 ctx 桩，收集注册的工具。 */
function makeCtx() {
	const handlers = new Map();
	const tools = [];
	const ctx = {
		on(name, h) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(h);
			return () => {};
		},
		get() { return undefined; },
		inject(names, cb) {
			// 工具是通过 `ctx.inject(['tools'], scoped => scoped.tools.register(...))`
			// 注册的，所以桩必须把这些服务真的挂上去，否则一个工具都收不到。
			const scoped = {};
			for (const n of names) {
				if (n === 'tools') scoped.tools = ctx.tools;
				if (n === 'commands') scoped.commands = ctx.commands;
				if (n === 'webServer') scoped.webServer = undefined;
				if (n === 'llm' || n === 'tokenMeter') scoped[n] = undefined;
			}
			try { cb(scoped); } catch { /* 与生产一致：失败的注入不该弄死插件 */ }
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
	return { ctx, tools };
}

/** 造一个含记忆条目的小工作区。 */
function seedWorkspace(root) {
	const ws = path.join(root, 'ws1');
	const mem = path.join(ws, '.dsh-memory');
	fs.mkdirSync(mem, { recursive: true });
	const rows = [
		// 必须带 status: 'active'，否则 memory_recall 会过滤掉它们，
		// 走不到打分逻辑（那样就等于没测到缺陷点）。
		{ id: 'a1', status: 'active', topic: '检索/打分', claim: '压缩阈值 0.54 由 tuner 管理，调高会漏记忆', confidence: 'confirmed', at: Date.now() },
		{ id: 'a2', status: 'active', topic: '测试', claim: '改 import 别名必须同步调用点，否则裸标识符会抛 ReferenceError', confidence: 'confirmed', at: Date.now() },
	];
	fs.writeFileSync(path.join(mem, 'ledger.jsonl'),
		rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
	// 工作区索引，让 locate 能找到它
	const idxDir = path.join(root, 'workspaces');
	fs.mkdirSync(idxDir, { recursive: true });
	fs.writeFileSync(path.join(idxDir, 'INDEX.md'),
		'# 工作区\n\n| 名称 | 路径 |\n|---|---|\n| ws1 | ' + ws + ' |\n', 'utf8');
	fs.writeFileSync(path.join(root, 'MANIFEST.md'), '# 记忆\n', 'utf8');
	return ws;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tool-'));
const home = path.join(tmp, 'dsh-home');
const memRoot = path.join(home, 'memory');
fs.mkdirSync(memRoot, { recursive: true });
const ws = seedWorkspace(memRoot);

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

try {
	const { ctx, tools } = makeCtx();
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href);
	const apply = mod.apply ?? mod.default?.apply;
	check('导出 apply', typeof apply === 'function');

	if (typeof apply === 'function') {
		await apply(ctx, { dream: false, reflect: false, extractProcess: false, injectProcess: false });

		const byName = new Map();
		for (const t of tools) if (t?.name !== undefined) byName.set(t.name, t);
		check('注册了 memory_recall', byName.has('memory_recall'));
		check('注册了 memory_query', byName.has('memory_query'));

		// ── T1：带非空 query 调用 memory_recall，不能抛错 ──────────
		//
		// 这是原来的缺陷点：query 非空时会走到打分逻辑，
		// 那里调用了未导入的 similarityBounded。
		{
			const tool = byName.get('memory_recall');
			if (tool !== undefined) {
				let threw = false;
				let out;
				try {
					out = await tool.execute({ query: '压缩阈值' }, { agent: { session: { header: { cwd: ws }, id: 't1' } } });
				} catch (error) {
					threw = true;
					failures.push('T1 memory_recall(query) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T1 memory_recall 带 query 不抛错', !threw);
				if (!threw) {
					check('T1 返回字符串', typeof out === 'string', 'got ' + typeof out);
					check('T1 返回非空', String(out ?? '').length > 0, '空返回');
				}
			}
		}

		// ── T2：带 query 且有多词时也不能崩 ───────────────────────
		//
		// 原版这里想断言「能返回命中的内容」，但那依赖工作区定位
		// （resolveWorkspace 要读真实索引），测试环境造不准。
		// 本套件的目的是「不崩」，不是「召回准」——召回的验收在
		// design-purpose / real-data 里。所以这里只测多词 query 不抛错。
		{
			const tool = byName.get('memory_recall');
			if (tool !== undefined) {
				let threw = false;
				for (const q of ['压缩 阈值', 'ReferenceError', 'a b c', '中文 english 混合']) {
					try {
						await tool.execute({ query: q },
							{ agent: { session: { header: { cwd: ws }, id: 't2' } } });
					} catch (error) {
						threw = true;
						failures.push('T2 memory_recall(query="' + q + '") 抛错 → '
							+ String(error && error.message || error));
						fail++;
					}
				}
				check('T2 memory_recall 多种 query 都不抛错', !threw);
			}
		}

		// ── T3：空 query 也不该崩 ─────────────────────────────────
		{
			const tool = byName.get('memory_recall');
			if (tool !== undefined) {
				let threw = false;
				try {
					await tool.execute({}, { agent: { session: { header: { cwd: ws }, id: 't3' } } });
				} catch (error) {
					threw = true;
					failures.push('T3 memory_recall(空) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T3 memory_recall 空参数不抛错', !threw);
			}
		}

		// ── T4：memory_query 同样要能真跑 ─────────────────────────
		{
			const tool = byName.get('memory_query');
			if (tool !== undefined) {
				let threw = false;
				let out;
				try {
					out = await tool.execute({ query: '压缩' }, { agent: { session: { header: { cwd: ws }, id: 't4' } } });
				} catch (error) {
					threw = true;
					failures.push('T4 memory_query(query) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T4 memory_query 带 query 不抛错', !threw);
				if (!threw) check('T4 返回字符串', typeof out === 'string');
			}
		}

		// ── T6：memory_confirm 真能改状态 ─────────────────────────
		//
		// 这类「改数据」的工具最危险：写错了会把用户已确认的知识标成作废。
		// 所以不只测「不抛错」，还要验证状态真的变了。
		{
			const tool = byName.get('memory_confirm');
			check('注册了 memory_confirm', tool !== undefined);
			if (tool !== undefined) {
				const ledger = path.join(ws, '.dsh-memory', 'ledger.jsonl');
				// 造一条待确认
				fs.appendFileSync(ledger, JSON.stringify({
					id: 'tent-1', status: 'active', confidence: 'tentative',
					topic: '测试', claim: '这是一条待确认断言，等待被审议', at: Date.now(),
				}) + '\n', 'utf8');

				// 只列不确认
				let listed = '';
				try {
					listed = String(await tool.execute({},
						{ agent: { session: { header: { cwd: ws }, id: 't6' } } }) ?? '');
				} catch (error) {
					failures.push('T6 memory_confirm(列表) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T6 列出待确认时能看到那条', listed.includes('待确认断言'), listed.slice(0, 120));

				// 真的确认它
				let threw = false;
				try {
					await tool.execute({ id: 'tent-1', verdict: 'confirmed' },
						{ agent: { session: { header: { cwd: ws }, id: 't6b' } } });
				} catch (error) {
					threw = true;
					failures.push('T6 memory_confirm(确认) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T6 memory_confirm 不抛错', !threw);
				// 验证账本里真的写入了 confirmed
				const body = fs.readFileSync(ledger, 'utf8');
				check('T6 确认操作真的落盘了（账本里有 confidence:confirmed）',
					/confirmed/.test(body.split('tent-1').pop() ?? ''), body.slice(-200));
			}
		}

		// ── T7：memory_progress 真的写文件 ────────────────────────
		{
			const tool = byName.get('memory_progress');
			check('注册了 memory_progress', tool !== undefined);
			if (tool !== undefined) {
				let threw = false;
				try {
					await tool.execute({
						action: 'write', note: '测试进度：确认 memory_progress 能真写盘',
						tag: '测试标签',
					}, { agent: { session: { header: { cwd: ws }, id: 't7' } } });
				} catch (error) {
					threw = true;
					failures.push('T7 memory_progress 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T7 memory_progress 不抛错', !threw);
				// 它写到**全局**记忆根的 progress/<sessionId>/ 下，不是工作区目录
				const progressDir = path.join(memRoot, 'progress');
				let found = false;
				const walk = (dir) => {
					let items = [];
					try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
					for (const it of items) {
						const full = path.join(dir, it.name);
						if (it.isDirectory()) walk(full);
						else if (it.name.endsWith('.md')) {
							try {
								if (fs.readFileSync(full, 'utf8').includes('memory_progress 能真写盘')) found = true;
							} catch { /* 忽略 */ }
						}
					}
				};
				walk(progressDir);
				check('T7 memory_progress 真的写了文件', found,
					'在 ' + progressDir + ' 下没找到写入内容');
			}
		}

		// ── T8：memory_handoff 的核心承诺「一个会话只有一张」 ──────
		//
		// 工具描述里写得很明确：「一个会话最多一张，再次写入覆盖同一份——
		// 曾有会话写了 123 张碎片，把统计搞乱」。
		// 这是这个工具最容易退化的地方，必须验证。
		{
			const tool = byName.get('memory_handoff');
			check('注册了 memory_handoff', tool !== undefined);
			if (tool !== undefined) {
				let threw = false;
				try {
					await tool.execute({
						action: 'write', title: '第一次交接', goal: '目标A',
						done: '做完A', todo: 'P1: 待办B', pitfalls: '坑A',
					}, { agent: { session: { header: { cwd: ws }, id: 'hand-1' } } });
				} catch (error) {
					threw = true;
					failures.push('T8 handoff 第一次 write 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T8 handoff 第一次写入不抛错', !threw);

				// 找到交接单目录
				const handoffDir = path.join(memRoot, 'handoff');
				const countMd = () => {
					try {
						return fs.readdirSync(handoffDir).filter((n) => n.endsWith('.md')).length;
					} catch { return 0; }
				};
				const after1 = countMd();
				check('T8 第一次写入产生了文件', after1 >= 1, 'got ' + after1);

				// 同一会话再写一次：**必须覆盖同一份，不能新增**
				try {
					await tool.execute({
						action: 'write', title: '第二次交接', goal: '目标B',
						done: '做完B', todo: 'P1: 待办C', pitfalls: '坑B',
					}, { agent: { session: { header: { cwd: ws }, id: 'hand-1' } } });
				} catch (error) {
					failures.push('T8 handoff 第二次 write 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				const after2 = countMd();
				check('T8 同一会话再写只覆盖、不新增（文件数不变）',
					after2 === after1, '第一次 ' + after1 + ' 个，第二次 ' + after2 + ' 个');

				// 内容应该是第二次的
				let body2 = '';
				try {
					for (const n of fs.readdirSync(handoffDir).filter((x) => x.endsWith('.md'))) {
						const t = fs.readFileSync(path.join(handoffDir, n), 'utf8');
						if (t.includes('目标B') || t.includes('坑B')) body2 = t;
					}
				} catch { /* 忽略 */ }
				check('T8 覆盖后内容是第二次写入的', body2.includes('目标B') || body2.includes('坑B'),
					body2.slice(0, 120));

				// read 能读回来
				let readBack = '';
				try {
					readBack = String(await tool.execute({ action: 'read' },
						{ agent: { session: { header: { cwd: ws }, id: 'hand-1' } } }) ?? '');
				} catch { readBack = ''; }
				check('T8 handoff read 能读回内容', readBack.length > 0, '空返回');
			}
		}

		// ── T9：memory_review 的 list / accept 真的生效 ────────────
		{
			const tool = byName.get('memory_review');
			check('注册了 memory_review', tool !== undefined);
			if (tool !== undefined) {
				// 空库时列出应给提示而不是崩
				let empty = '';
				try {
					empty = String(await tool.execute({ action: 'list' },
						{ agent: { session: { header: { cwd: ws }, id: 'r1' } } }) ?? '');
				} catch (error) {
					failures.push('T9 memory_review(list 空) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T9 空候选时给出提示', empty.includes('没有') || empty.length > 0, empty.slice(0, 60));

				// 造一条候选（必须含「状态：候选」才会被认出来）
				const pdir = path.join(memRoot, 'principles');
				fs.mkdirSync(pdir, { recursive: true });
				const candFile = path.join(pdir, '测试候选条目.md');
				fs.writeFileSync(candFile, [
					'# 测试候选条目', '', '- 类型：方法论', '- 状态：候选',
					'- 生成：2026-12-13', '', '## 洞察', '',
					'这是一条用于测试 memory_review 的候选内容。', '',
				].join('\n'), 'utf8');

				let listed = '';
				try {
					listed = String(await tool.execute({ action: 'list' },
						{ agent: { session: { header: { cwd: ws }, id: 'r2' } } }) ?? '');
				} catch { listed = ''; }
				check('T9 list 能列出刚造的候选', listed.includes('测试候选条目'), listed.slice(0, 150));

				// 采纳它
				let threw = false;
				try {
					await tool.execute({ action: 'accept', name: '测试候选条目' },
						{ agent: { session: { header: { cwd: ws }, id: 'r3' } } });
				} catch (error) {
					threw = true;
					failures.push('T9 memory_review(accept) 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T9 accept 不抛错', !threw);
				// 采纳后状态应从「候选」变成「已确认」
				let after = '';
				try { after = fs.readFileSync(candFile, 'utf8'); } catch { after = ''; }
				check('T9 accept 后状态不再是「候选」',
					after !== '' && !after.includes('状态：候选'),
					after.slice(0, 200));
				check('T9 accept 后标成已确认', after.includes('已确认'), after.slice(0, 200));
			}
		}

		// ── T5：memory_write 真能写进去（端到端）──────────────────
		{
			const tool = byName.get('memory_write');
			if (tool !== undefined) {
				let threw = false;
				try {
					await tool.execute({
						claim: '这是一条测试断言，用于确认 memory_write 能真的写盘',
						topic: '测试/写入', layer: 'ledger',
						when: '确认 memory_write 能落盘时',
					}, { agent: { session: { header: { cwd: ws }, id: 't5' } } });
				} catch (error) {
					threw = true;
					failures.push('T5 memory_write 抛错 → ' + String(error && error.message || error));
					fail++;
				}
				check('T5 memory_write 不抛错', !threw);
				// 真写进去了吗
				const ledger = path.join(ws, '.dsh-memory', 'ledger.jsonl');
				const body = fs.readFileSync(ledger, 'utf8');
				check('T5 memory_write 真的追加到了账本', body.includes('这是一条测试断言'),
					body.slice(-200));
			}
		}
	}
	// ── T10：memory_dream 的参数校验 ───────────────────────────
	//
	// 这个工具会真的调模型，不适合放进单测。
	// 但它前面有几道纯参数校验，那些是本地逻辑，必须验证——
	// 校验漏了会把超长内容或空内容写进记忆库。
	//
	// 注意 dream 开关必须先开：关着时它在校验之前就返回
	// 「dream 开关未开启」，根本走不到校验分支
	// （第一版测试就是因此三条全挂）。
	{
		const { ctx: ctx2, tools: tools2 } = makeCtx();
		await apply(ctx2, { dream: true, reflect: false, extractProcess: false, injectProcess: false });
		const byName2 = new Map();
		for (const t of tools2) if (t?.name !== undefined) byName2.set(t.name, t);
		const tool = byName2.get('memory_dream');
		check('T10 注册了 memory_dream', tool !== undefined);
		if (tool !== undefined) {
			const call = async (args) => {
				try {
					return String(await tool.execute(args,
						{ agent: { session: { header: { cwd: ws }, id: 'd1' } } }) ?? '');
				} catch (error) {
					return 'THREW:' + String(error && error.message || error);
				}
			};
			const r1 = await call({ kind: 'principle', title: '', body: '有内容' });
			check('T10 空标题被拒', r1.includes('为空'), r1.slice(0, 60));
			const r2 = await call({ kind: 'principle', title: '有标题', body: '' });
			check('T10 空内容被拒', r2.includes('为空'), r2.slice(0, 60));
			const r3 = await call({ kind: 'principle', title: 'T', body: 'x'.repeat(301) });
			check('T10 超过 300 字被拒', r3.includes('300'), r3.slice(0, 80));
			check('T10 校验路径不抛异常',
				![r1, r2, r3].some((x) => x.startsWith('THREW:')),
				[r1, r2, r3].join(' | ').slice(0, 160));
		}
	}

// ── T11b：scope 语义的端到端验证（真调 execute）──────────────
//
// 光看源码条件不够——上面 T11 只证明「写的是这样」，
// 这条证明「跑起来也这样」。
{
	const mod2 = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href);
	const { ctx: ctxS, tools: toolsS } = makeCtx();
	const applyS = mod2.apply ?? mod2.default?.apply;
	await applyS(ctxS, { dream: false, reflect: false, extractProcess: false, injectProcess: false });
	const q = toolsS.find((t) => t.name === 'memory_query');
	check('T11b 找到 memory_query', q !== undefined);

	if (q !== undefined) {
		// 造两条内容不重叠的记录：
		//   progress 里一个词「进度内容魔法Q」
		//   principles 里另一个词「记忆内容魔法R」
		const pdir = path.join(memRoot, 'progress', 'scopeTest');
		fs.mkdirSync(pdir, { recursive: true });
		// 关键：索引是派生数据，造完文件必须重建索引，
		// 否则读到的是 apply 时建好的旧索引，新文件不在里面。
		const { rebuildProgressIndex: reb } = await import('../lib/progress-index.mjs');
		fs.writeFileSync(path.join(pdir, 'a.md'),
			'# 进度 t\n\n- 时间：2026-12-01T00:00:00.000Z\n- 标签：测试\n- 会话：scopeTest\n\n进度内容魔法Q\n', 'utf8');
		fs.mkdirSync(path.join(memRoot, 'principles'), { recursive: true });
		fs.writeFileSync(path.join(memRoot, 'principles', 'scope.md'),
			'# 原则\n\n记忆内容魔法R\n', 'utf8');

		await reb(memRoot);

		const call = async (scope, query) => String(await q.execute(
			{ scope, query }, { agent: { session: { header: { cwd: ws }, id: 't11b' } } }) ?? '');

		// 注意：**不能**用「返回里有没有查询词」判断命中——
		// 未命中时的提示语本身会回显查询词（「X」没有命中…），
		// 那样断言永远为真。要看返回里有没有**文件路径或正文**。
		// 调试：确认索引真的建好了
		const dbgIdx = path.join(memRoot, 'progress', 'INDEX.jsonl');
		check('T11b 索引文件已生成', fs.existsSync(dbgIdx), dbgIdx);
		if (fs.existsSync(dbgIdx)) {
			const idxBody = fs.readFileSync(dbgIdx, 'utf8');
			check('T11b 索引里含造的那条', idxBody.includes('进度内容魔法Q'),
				idxBody.slice(0, 150));
		}

		const allProgress = await call('all', '进度内容魔法Q');
		check('T11b scope:all 查不到 progress 的文件',
			!allProgress.includes('scopeTest/a.md') && !allProgress.includes('进度内容魔法Q\n'),
			allProgress.slice(0, 120));
		check('T11b scope:all 对 progress 关键词明确报未命中',
			allProgress.includes('没有命中'), allProgress.slice(0, 100));

		// 调试：直接看现在 DSH_HOME 解析出的根
		check('T11b DSH_HOME 指向测试目录',
			String(process.env.DSH_HOME) === home, 'DSH_HOME=' + process.env.DSH_HOME + ' home=' + home);

		const progHit = await call('progress', '进度内容魔法Q');
		check('T11b scope:progress 能查到 progress 的文件',
			progHit.includes('scopeTest/a.md') || progHit.includes('scopeTest'),
			progHit.slice(0, 120));
		check('T11b scope:progress 返回了正文',
			progHit.includes('进度内容魔法Q') && !progHit.includes('没有命中'),
			progHit.slice(0, 120));

		const allMemory = await call('all', '记忆内容魔法R');
		check('T11b scope:all 仍能查到记忆层的内容',
			allMemory.includes('记忆内容魔法R'), allMemory.slice(0, 100));
	}
}

} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR;
	else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

// ── T11：memory_query 的 scope 语义 ─────────────────────────
//
// progress 是任务流水，不是沉淀的记忆。`scope:'all'` **不该**包含它，
// 否则「搜全部记忆」会变成「搜全部记忆和全部草稿」。
// 这条从源码层面钉住判断条件，防止哪天被顺手改回去。
{
	const idxSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
	// 找 progress 的读取分支。
	// 不能假设换行符是 \n——这个仓库的文件是 CRLF，
	// 用 [\s\S] 跨行匹配才稳。
	const m = idxSrc.match(/if \(scope === ([^)]*)\) \{[\s\S]{0,80}?readProgressIndex/);
	check('T11 能找到 progress 读取分支', m !== null, '没匹配到，可能结构变了');
	if (m !== null) {
		const cond = m[1].trim();
		check('T11 progress 分支只认 progress（不含 all）',
			cond === "'progress'", '条件实际是: ' + cond);
		check('T11 progress 分支没有 all',
			!cond.includes("'all'"), '条件实际是: ' + cond);
	}
	// 工具描述里要写明这件事，否则调用方不知道
	check('T11 scope 描述里说明 all 不含 progress',
		/all \*\*不含\*\* progress|all 不含 progress/.test(idxSrc),
		'工具描述没写清楚，调用方会以为 all 能查到进度');
}

console.log('\n=== 工具层回归（真实调用 execute）===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
