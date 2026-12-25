/**
 * Regression tests for the 2026-12-23 fixes:
 *   1. move rewrote the 「类型」 line in dest, then fs.rename(from, dest)
 *      overwrote it with the untouched original → directory changed but the
 *      type stayed stale (69 brain-ideas in principles/, 2 methodology in errors/).
 *   2. abstraction wrote temporary catalog indices (`-164 标题`) into the
 *      「来源条目」block; the catalog is renumbered each run so the numbers could
 *      never be looked up again. Must write stable paths relative to memory root.
 *   3. /recent returned insight truncated to 400 chars; the panel needs the
 *      full body for its 「看全文」 button.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass += 1;
	else { fail += 1; failures.push(name + (detail ? '  → ' + detail : '')); }
}

function makeCtx(llm) {
	const handlers = new Map();
	return {
		on(name, h) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(h);
			return () => {};
		},
		get() { return undefined; },
		inject(names, cb) {
			const scoped = {};
			for (const n of names) if (n === 'llm') scoped.llm = llm;
			try { cb(scoped); } catch { /* ignore */ }
		},
		effect(cb) { if (typeof cb === 'function') cb(); },
		systemPrompt: { section() { return () => {}; } },
		commands: { register() { return () => {}; } },
		tools: { register() { return () => {}; }, get() { return undefined; }, restrict() { return () => {}; }, definitions() { return new Map(); } },
		set() {}, provide() {}, plugin() {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	};
}

/** llm stub that returns a scripted JSON reply for each call. */
function makeScriptedLlm(replies) {
	let i = 0;
	return {
		async prepareCall() {
			return {
				config: { provider: 'stub', model: 'stub' },
				stream() {
					return (async function* gen() {
						const text = replies[Math.min(i, replies.length - 1)];
						i += 1;
						yield { type: 'text-delta', index: 0, text };
						yield { type: 'block-end', index: 0, block: { type: 'text', text } };
						yield { type: 'finish', reason: { kind: 'stop' } };
					})();
				},
			};
		},
	};
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fix23-'));
const home = path.join(tmp, 'h');
const mem = path.join(home, 'memory');
const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

try {
	// ── fixtures: 4 principles + 2 ideas (to be moved) ──
	const pdir = path.join(mem, 'principles');
	const idir = path.join(mem, 'ideas');
	const edir = path.join(mem, 'errors');
	for (const d of [pdir, idir, edir]) fs.mkdirSync(d, { recursive: true });
	// two long-insight principles so /recent can prove it returns full text
	const longInsight = '这是一段很长的洞察文本，'.repeat(80);
	fs.writeFileSync(path.join(pdir, '长洞察.md'),
		'# 长洞察\n\n- 类型：方法论\n- 生成：2026-12-23\n- 状态：已确认\n\n## 洞察\n\n' + longInsight + '\n', 'utf8');
	for (let i = 1; i <= 3; i++) {
		fs.writeFileSync(path.join(pdir, '原料条目' + i + '.md'),
			'# 原料条目 ' + i + '\n\n- 类型：方法论\n- 生成：2026-12-23\n- 状态：已确认\n\n## 洞察\n\n第 ' + i + ' 条洞察，与原料条目 ' + (i === 3 ? 1 : i + 1) + ' 有共同词：缓存验证路径。\n', 'utf8');
	}
	// same 连接词 for similarity so reflection picks them up
	fs.writeFileSync(path.join(idir, '脑洞待迁.md'),
		'# 脑洞待迁\n\n- 类型：脑洞\n- 生成：2026-12-23\n- 状态：已确认\n\n## 洞察\n\n给系统加一个缓存验证路径的设想，想法很具体但仍是设想。\n\n- 针对：从缓存验证联想到\n', 'utf8');
	fs.writeFileSync(path.join(idir, '脑洞待迁2.md'),
		'# 脑洞待迁2\n\n- 类型：脑洞\n- 生成：2026-12-23\n- 状态：已确认\n\n## 洞察\n\n再一个缓存验证路径的设想。\n\n- 针对：从缓存验证联想到\n', 'utf8');
	for (let i = 1; i <= 3; i++) {
		fs.writeFileSync(path.join(edir, '错误条目' + i + '.md'),
			'# 错误条目 ' + i + '\n\n- 类型：错误模式\n- 生成：2026-12-23\n- 状态：已确认\n\n## 洞察\n\n第 ' + i + ' 条错误模式，缓存验证路径相关。\n', 'utf8');
	}

	// Run reflection through the real HTTP route. The first call is the tidy
	// prompt; our scripted replies: tidy → move idea into principles (to prove
	// the type line is rewritten and not clobbered by rename), then abstraction
	// round 1 returns need so round 2 provides an item citing 2 sources (to
	// prove the source block stores real paths).
	const replies = [
		JSON.stringify({ ops: [{ op: 'move', idx: 1, to: 'principles', reason: '内容是可执行规则' }] }),
		JSON.stringify({ need: [1, 2] }),
		JSON.stringify({ items: [{ kind: 'principle', title: '测试提炼条目', body: '这是一条用于验证来源路径写入的抽象内容。', from: [1, 2], check: '可重跑' }] }),
	];
	// We need to know which idx the idea got: entries are iterated over
	// principles, errors, ideas in COMPARABLE_DIRS order; check dedupe.mjs order.
	const { readComparableEntries } = await import('../lib/dedupe.mjs');
	const entries = await readComparableEntries([mem]);
	const ideaEntry = entries.find((e) => e.file === '脑洞待迁.md');
	const ideaIdx = entries.indexOf(ideaEntry) + 1;
	replies[0] = JSON.stringify({ ops: [{ op: 'move', idx: ideaIdx, to: 'principles', reason: '内容是可执行规则' }] });

	const routes = [];
	const ctx = makeCtx(makeScriptedLlm(replies));
	// webServer + llm both need injection: wrap ctx.inject to give both
	const origInject = ctx.inject.bind(ctx);
	ctx.inject = (names, cb) => {
		const scoped = {
			effect(fn) { if (typeof fn === 'function') fn(); },
			get() { return undefined; },
		};
		for (const n of names) {
			if (n === 'llm') scoped.llm = ctx.__llm;
			if (n === 'webServer') scoped.webServer = { register(r) { routes.push(r); return () => {}; } };
		}
		try { cb(scoped); } catch { /* ignore */ }
	};
	ctx.__llm = makeScriptedLlm(replies);

	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=fix23');
	await (mod.apply ?? mod.default?.apply)(ctx, {
		dream: false, reflect: true, enabled: true,
		reflectMinEntries: 2, reflectBatchSize: 40,
		dreamProvider: 'stub', dreamModel: 'stub',
		reflectMaxTokens: 2000, dreamMaxTokens: 2000,
	});
	check('F23 routes registered', routes.length > 0, 'got ' + routes.length);
	const route = routes[0];

	const call = async (pathname, method = 'GET') => {
		let body = '';
		const res = { writeHead() {}, end(b) { body = String(b ?? ''); } };
		const req = { url: '/api/dsh-brain' + pathname, method, headers: {}, on(ev, fn) { if (ev === 'end') setImmediate(fn); }, destroy() {} };
		await route.handler(req, res);
		return body;
	};

	// Trigger the reflection run (tidy → move) through the real HTTP route.
	const runResp = await call('/reflect-run', 'POST');
	check('F23 reflect-run responded', runResp.length > 0, runResp.slice(0, 120));

	// ── 1. /recent returns full body and insight, not cut at 400 ──
	const recentRaw = await call('/recent');
	let recent;
	try { recent = JSON.parse(recentRaw); } catch { recent = undefined; }
	check('F23 /recent returns valid JSON', recent !== undefined, recentRaw.slice(0, 80));
	const card = (recent?.items ?? []).find((it) => it.name === '长洞察');
	check('F23 /recent 长洞察 present', card !== undefined);
	check('F23 /recent insight is full (not cut to 400)',
		card !== undefined && String(card.insight ?? '').length === longInsight.length,
		String(card?.insight ?? '').length + ' vs ' + longInsight.length);
	check('F23 /recent body present', card !== undefined && String(card.body ?? '').includes('## 洞察'));
	check('F23 /recent items carry file+dir for source lookup',
		card !== undefined && typeof card.file === 'string' && card.dir === 'principles');

	// ── 2. move fixed: type label matches the destination dir after the run ──
	const moved = fs.readFileSync(path.join(pdir, '脑洞待迁.md'), 'utf8');
	check('F23 moved file exists in principles', fs.existsSync(path.join(pdir, '脑洞待迁.md')));
	check('F23 moved file type rewritten to 方法论',
		/- 类型：方法论/.test(moved), moved.split('\n').slice(0, 8).join(' | '));
	check('F23 moved file not left as 脑洞', !/- 类型：脑洞/.test(moved));

	// ── 3. abstraction writes real source paths, not ephemeral indices ──
	const absFile = path.join(pdir, '测试提炼条目.md');
	check('F23 abstraction file written', fs.existsSync(absFile));
	if (fs.existsSync(absFile)) {
		const body = fs.readFileSync(absFile, 'utf8');
		check('F23 来源条目 contains real path (not bare -数字)',
			/来源条目[\s\S]*- (principles|errors|ideas)\//.test(body),
			body.slice(body.indexOf('来源条目'), body.indexOf('来源条目') + 200));
		check('F23 来源条目 has no old bare-index line',
			!/^- \d+\s+/m.test(body.split('## 来源条目')[1] ?? ''),
			(body.split('## 来源条目')[1] ?? '').slice(0, 100));
		check('F23 提炼自 uses paths',
			/- 提炼自：.*(principles|errors|ideas)\//.test(body));
	}
	// ── 4. client.js has the 「看全文」 button and reader modal ──
	{
		const clientSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'client.js'), 'utf8');
		check('F23 client has 看全文 button', clientSrc.includes('看全文'));
		check('F23 client has reader state', /const \[reader, setReader\] = useState\(null\)/.test(clientSrc));
		check('F23 client renders reader body from body field',
			/String\(reader\.body \?\? reader\.insight/.test(clientSrc));
		check('F23 client sets reader from a recent card',
			/setReader\(it\)/.test(clientSrc));
	}
} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n=== 2026-12-23 fixes ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
