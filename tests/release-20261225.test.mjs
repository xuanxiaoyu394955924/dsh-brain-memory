/**
 * Release-readiness regression tests (v0.4.3, 2026-12-25).
 *
 * Covers the pre-release audit fixes:
 *   - Config defaults: identityWritable false, dream/rerank provider empty (auto),
 *     presaveAtRatio 0.8, inputBudgetKB 80, injectRerankMode sync.
 *   - No hardcoded 'workbuddy' provider fallback in runtime code.
 *   - resolveModelTarget: explicit / session-last-model / flash auto-pick / none.
 *   - ctxPresaveText: default 0.8 base, reserve capped at 25% of base, floor 10%.
 *   - enabled master switch stops post-execute injections and pre-step self-check.
 *   - inject switch gates project memo / profile / retrieval injection.
 *   - Metadata: package.json engines.dsh, no private, LICENSE, locale descriptions,
 *     README covers all 9 tools and all /memory subcommands, seeds sanitized.
 *   - client.js: corrected blue box, new labels, atomic writePair, renamed tab.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail) {
	if (ok) pass += 1;
	else { fail += 1; failures.push(name + (detail ? '  → ' + detail : '')); }
}

const ROOT = path.join(import.meta.dirname, '..');
const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'zh.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'en.json'), 'utf8'));

/** Extract a top-level function/const block by brace matching. */
function sliceBlock(src, startMarker) {
	const at = src.indexOf(startMarker);
	if (at < 0) return '';
	const open = src.indexOf('{', at);
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		if (src[i] === '{') depth++;
		else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(at, i + 1); }
	}
	return '';
}

// ── Config defaults ─────────────────────────────────────────────────
{
	const { Config } = await import(pathToFileURL(path.join(ROOT, 'index.js')).href + '?v=rel25-cfg');
	const d = Config({});
	const v = (k) => (d[k] && typeof d[k].get === 'function' ? d[k].get() : d[k]);
	check('R1 enabled default true', v('enabled') === true);
	check('R1 inject default true', v('inject') === true);
	check('R1 identityWritable default true', v('identityWritable') === true, String(v('identityWritable')));
	check('R1 dreamProvider default empty (auto)', v('dreamProvider') === '', JSON.stringify(v('dreamProvider')));
	check('R1 dreamModel default empty (auto)', v('dreamModel') === '');
	check('R1 rerankProvider default empty (auto)', v('rerankProvider') === '');
	check('R1 rerankModel default empty (auto)', v('rerankModel') === '');
	check('R1 presaveAtRatio default 0.8', v('presaveAtRatio') === 0.8, String(v('presaveAtRatio')));
	check('R1 inputBudgetKB default 80', v('inputBudgetKB') === 80, String(v('inputBudgetKB')));
	check('R1 injectRerankMode default sync', v('injectRerankMode') === 'sync', String(v('injectRerankMode')));
	check('R1 dream/reflect default off', v('dream') === false && v('reflect') === false);
	check('R1 injectProcess default on (main feature works out of the box)', v('injectProcess') === true, String(v('injectProcess')));
	check('R1 injectShadow default off (real injection by default)', v('injectShadow') === false, String(v('injectShadow')));
	check('R1 rerankTimeoutMs default 15000', v('rerankTimeoutMs') === 15000, String(v('rerankTimeoutMs')));
	const rerankSrc = fs.readFileSync(path.join(ROOT, 'lib', 'rerank.mjs'), 'utf8');
	check('R1 lib/rerank default timeout 15000', /const DEFAULT_TIMEOUT_MS = 15000;/.test(rerankSrc));
	check('R1 rerank inner callModel gets same timeout', /timeoutMs: rerankTimeout/.test(indexSrc) && /rawRerank\(prompt, \{\s*\n\s*\.\.\.ov,\s*\n\s*timeoutMs: rerankTimeout,/.test(indexSrc));
	check('R1 contextBudget default true', v('contextBudget') === true);
	check('R1 handoffTtlDays default 14', v('handoffTtlDays') === 14);
	check('R1 Config has 51 top-level fields', Object.keys(d).length === 51, String(Object.keys(d).length));
}

// ── No hardcoded provider fallback ─────────────────────────────────
{
	const workbuddyLiterals = (indexSrc.match(/['"]workbuddy['"]/g) || []).length;
	check('R2 no workbuddy string literal in index.js', workbuddyLiterals === 0, 'found ' + workbuddyLiterals);
	check('R2 no hy4flash-free in index.js', !indexSrc.includes('hy4flash-free'));
	check('R2 resolveModelTarget exists', /async function resolveModelTarget\(/.test(indexSrc));
	check('R2 dreamTarget helper exists', /async function dreamTarget\(/.test(indexSrc));
	check('R2 session model captured from assistant source', /src\?\.kind === 'model'/.test(indexSrc) && /modelRuntime\.lastBySession\.set/.test(indexSrc));
	check('R2 compaction recall gated by inject', /!readVolatile\(config\?\.enabled, true\) \|\| !readVolatile\(config\?\.inject, true\)\) return;\s*\n\s*void compactionRecall/.test(indexSrc));
	check('R2 session scope auto-builds index on demand', /const built = await withSoftTimeout\(refreshSessionIndex\(\), 20000, 'timeout'\)/.test(indexSrc));
	check('R2 session index refresh is single-flight', /const runSessionIndexRefresh = singleFlight\(\)/.test(indexSrc) && /return runSessionIndexRefresh\(\(\) => refreshSessionIndexOnce\(opts\)\)/.test(indexSrc));
	check('R2 single-flight helper defined', /function singleFlight\(\)/.test(indexSrc));
	check('R2 soft timeout helper defined', /function withSoftTimeout\(promise, ms, sentinel\)/.test(indexSrc) && /built === 'timeout'/.test(indexSrc));
	check('R2 dream tick gated by enabled', /if \(!readVolatile\(config\?\.enabled, true\) \|\| !readVolatile\(config\?\.dream, false\)\)/.test(indexSrc));
	check('R2 reflect tick gated by enabled', /if \(!readVolatile\(config\?\.enabled, true\) \|\| !readVolatile\(config\?\.reflect, false\)\) return;/.test(indexSrc));
	check('R2 ratio recorded before everyKB branch', indexSrc.indexOf('Record the pressure ratio on every path') > 0 && indexSrc.indexOf('Record the pressure ratio on every path') < indexSrc.indexOf('if (!(everyKB > 0))'));
	check('R2 section cleared only on explicit switch-off', /section cleared \(inject disabled\)/.test(indexSrc) && /if \(next === undefined \|\| next === ''\) return;/.test(indexSrc));
	check('R2 refreshSection is serialized', /refreshChain = refreshChain\.then\(\(\) => refreshSectionOnce\(\)\)/.test(indexSrc));
	check('R2 buildSection fails on missing identity/manifest', /if \(identity === undefined \|\| identity\.trim\(\) === '' \|\| manifest === undefined \|\| manifest\.trim\(\) === ''\) return undefined;/.test(indexSrc));
	check('R2 pollSeconds NaN guard', /Number\.isFinite\(n\) \? Math\.max\(10, n\) : 300/.test(indexSrc));
	check('R2 computeImportance first-run uses activeWithinHours', /const activeHours = Number\(readVolatile\(config\?\.activeWithinHours, 24\)\);/.test(indexSrc) && /now - activeHours \* 3_600_000/.test(indexSrc));
	check('R2 manual dream uses info.since', (indexSrc.match(/runDream\(\{ claims: info\.claims, since: info\.since \}\)/g) || []).length === 2 && !indexSrc.includes('since: info.lastRunAt'));
	check('R2 turn-stopping awaits refresh before enabled gate', /await refreshSection\(\)\.catch\(\(\) => \{\}\);\s*\n\s*if \(!readVolatile\(config\?\.enabled, true\)\) return;/.test(indexSrc));
	check('R2 dreamTarget uses last active session', /modelRuntime\.lastSessionId \|\| null/.test(indexSrc));
}

// ── resolveModelTarget unit behavior ───────────────────────────────
{
	const runtimeSrc = sliceBlock(indexSrc, 'const modelRuntime = {');
	const fnSrc = sliceBlock(indexSrc, 'async function resolveModelTarget(');
	check('R3 modelRuntime + resolveModelTarget extractable', runtimeSrc.length > 50 && fnSrc.length > 100);
	const factory = new Function(runtimeSrc + '\n' + fnSrc + '\nreturn { modelRuntime, resolveModelTarget };');
	const { modelRuntime, resolveModelTarget } = factory();

	// explicit config wins
	let t = await resolveModelTarget('p1', 'm1', 's1');
	check('R3 explicit provider/model returned as-is', t && t.provider === 'p1' && t.model === 'm1', JSON.stringify(t));

	// session last model fills both
	modelRuntime.lastBySession.set('s1', { provider: 'sess-prov', model: 'sess-model' });
	t = await resolveModelTarget('', '', 's1');
	check('R3 session last model used when config empty', t && t.provider === 'sess-prov' && t.model === 'sess-model', JSON.stringify(t));

	// explicit provider only must NOT borrow the session model (could be unsupported by that provider)
	t = await resolveModelTarget('other-prov', '', 's1');
	check('R3 explicit provider only does not borrow session model', t === undefined, JSON.stringify(t));

	// no session model: auto-pick flash from llm
	modelRuntime.lastBySession.clear();
	modelRuntime.cache = undefined;
	modelRuntime.cacheAt = 0;
	modelRuntime.llm = {
		listProviders: () => [{ id: 'provA' }, { id: 'provB' }],
		async listModels(pid) {
			if (pid === 'provA') return [{ id: 'big-reasoner' }];
			return [{ id: 'cheap-mini' }, { id: 'deepseek-v4.1-flash' }];
		},
	};
	t = await resolveModelTarget('', '', 's2');
	check('R3 auto-pick prefers flash-class model', t && t.provider === 'provB' && t.model === 'deepseek-v4.1-flash', JSON.stringify(t));

	// explicit provider only with pool → picks a model from that provider
	modelRuntime.cache = undefined; modelRuntime.cacheAt = 0;
	t = await resolveModelTarget('provA', '', 's2');
	check('R3 explicit provider only picks from that provider', t && t.provider === 'provA' && t.model === 'big-reasoner', JSON.stringify(t));

	// explicit model only, present in pool → provider filled from matching entry
	modelRuntime.cache = undefined; modelRuntime.cacheAt = 0;
	t = await resolveModelTarget('', 'cheap-mini', 's2');
	check('R3 explicit model only resolves matching provider', t && t.provider === 'provB' && t.model === 'cheap-mini', JSON.stringify(t));

	// explicit model only, NOT in pool → undefined (must not pair with unrelated provider)
	modelRuntime.cache = undefined; modelRuntime.cacheAt = 0;
	t = await resolveModelTarget('', 'custom-model', 's2');
	check('R3 explicit unknown model returns undefined', t === undefined, JSON.stringify(t));

	// explicit provider only, NOT in pool → undefined
	modelRuntime.cache = undefined; modelRuntime.cacheAt = 0;
	t = await resolveModelTarget('ghost-prov', '', 's2');
	check('R3 explicit unknown provider returns undefined', t === undefined, JSON.stringify(t));

	// listModels throws for every provider → undefined, no crash
	modelRuntime.cache = undefined; modelRuntime.cacheAt = 0;
	modelRuntime.llm = {
		listProviders: () => [{ id: 'bad' }],
		async listModels() { throw new Error('boom'); },
	};
	t = await resolveModelTarget('', '', 's4');
	check('R3 listModels failure returns undefined', t === undefined, JSON.stringify(t));

	// no flash-class model → falls back to the first available model
	modelRuntime.cache = undefined; modelRuntime.cacheAt = 0;
	modelRuntime.llm = {
		listProviders: () => [{ id: 'only-plain' }],
		async listModels() { return [{ id: 'big-reasoner' }, { id: 'another' }]; },
	};
	t = await resolveModelTarget('', '', 's5');
	check('R3 no flash falls back to first available model', t && t.provider === 'only-plain' && t.model === 'big-reasoner', JSON.stringify(t));

	// cache expiry: past TTL re-enumerates and picks the new model
	modelRuntime.cacheAt = Date.now() - 400_000;
	modelRuntime.llm = {
		listProviders: () => [{ id: 'fresh-prov' }],
		async listModels() { return [{ id: 'fresh-flash' }]; },
	};
	t = await resolveModelTarget('', '', 's6');
	check('R3 expired cache re-enumerates', t && t.provider === 'fresh-prov' && t.model === 'fresh-flash', JSON.stringify(t));

	// no llm at all → undefined (caller skips cleanly)
	modelRuntime.llm = undefined;
	modelRuntime.cache = undefined;
	t = await resolveModelTarget('', '', 's3');
	check('R3 no available model returns undefined', t === undefined, JSON.stringify(t));
}

// ── ctxPresaveText behavior ────────────────────────────────────────
{
	const fnSrc = sliceBlock(indexSrc, 'function ctxPresaveText(');
	check('R4 ctxPresaveText extractable', fnSrc.length > 200);
	const make = (observed, cfg) => new Function(
		'observedCompactRatio', 'pluginConfig', 'readVolatile', 'presaveWarned', 'trimMap',
		fnSrc + '\nreturn ctxPresaveText;',
	)(observed, cfg, (v, fb) => (v === undefined || v === null ? fb : v), new Map(), () => {});

	// default 0.8 base, 128K window: reserve = min(60000/128000, 0.8*0.25=0.2) = 0.2 → at = 0.6
	let f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 default base: 30% no warning', f(0.3, { id: 'a' }, 128000) === undefined);
	check('R4 default base: 62% warns', typeof f(0.62, { id: 'a' }, 128000) === 'string');
	// 200K window: reserve = min(0.3, 0.2) = 0.2 → at = 0.6
	f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 200K window: 59% no warning', f(0.59, { id: 'b' }, 200000) === undefined);
	check('R4 200K window: 61% warns', typeof f(0.61, { id: 'b' }, 200000) === 'string');

	// user sets 0.42 on 128K window: reserve = min(0.46875, 0.105) = 0.105 → at = 0.315 (not 0.05)
	f = make(undefined, { presaveAtRatio: 0.42 });
	check('R4 low base 0.42: 5% no longer warns', f(0.05, { id: 'c' }, 128000) === undefined);
	check('R4 low base 0.42: 12% no warning', f(0.12, { id: 'c' }, 128000) === undefined);
	check('R4 low base 0.42: 32% warns', typeof f(0.32, { id: 'c' }, 128000) === 'string');

	// observed compaction ratio overrides config base: base 0.55, reserve = min(0.46875, 0.1375) = 0.1375 → at = 0.4125
	f = make(0.55, { presaveAtRatio: 0.8 });
	check('R4 observed ratio overrides config', f(0.40, { id: 'd' }, 128000) === undefined && typeof f(0.42, { id: 'd' }, 128000) === 'string');

	// invalid ratio inputs
	f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 invalid ratio NaN/0/1.5 ignored', f(NaN, { id: 'e' }, 128000) === undefined && f(0, { id: 'e' }, 128000) === undefined && f(1.5, { id: 'e' }, 128000) === undefined);

	// invalid base (0 / negative) falls back to 0.8 → at 0.6 on 128K
	f = make(undefined, { presaveAtRatio: 0 });
	check('R4 base 0 falls back to 0.8', f(0.59, { id: 'f' }, 128000) === undefined && typeof f(0.61, { id: 'f' }, 128000) === 'string');
	f = make(undefined, { presaveAtRatio: -1 });
	check('R4 negative base falls back to 0.8', f(0.59, { id: 'g' }, 128000) === undefined && typeof f(0.61, { id: 'g' }, 128000) === 'string');

	// 10% floor: base 0.1, reserve = min(0.46875, 0.025) = 0.025 → at = max(0.075, 0.1) = 0.1
	f = make(undefined, { presaveAtRatio: 0.1 });
	check('R4 floor 10%: 9% no warning', f(0.09, { id: 'h' }, 128000) === undefined);
	check('R4 floor 10%: 11% warns', typeof f(0.11, { id: 'h' }, 128000) === 'string');

	// no window info: reserve 0.1 → at 0.7
	f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 no window: 69% no warning', f(0.69, { id: 'i' }, undefined) === undefined);
	check('R4 no window: 71% warns', typeof f(0.71, { id: 'i' }, undefined) === 'string');

	// tier jump + one-time reminder per tier
	f = make(undefined, { presaveAtRatio: 0.8 });
	const t1 = f(0.62, { id: 'j' }, 128000);
	check('R4 tier1 text mentions memory_write', typeof t1 === 'string' && t1.includes('memory_write') && !t1.includes('马上要压缩'));
	check('R4 same tier not repeated', f(0.63, { id: 'j' }, 128000) === undefined);
	const t2 = f(0.75, { id: 'j' }, 128000);
	check('R4 tier2 text asks for handoff', typeof t2 === 'string' && t2.includes('马上要压缩') && t2.includes('memory_handoff'));
	check('R4 tier2 not repeated', f(0.8, { id: 'j' }, 128000) === undefined);
	// direct jump from 0 to tier2 still warns once
	const j2 = f(0.75, { id: 'k' }, 128000);
	check('R4 direct jump to tier2 warns', typeof j2 === 'string' && j2.includes('memory_handoff'));

	// ratio 1 is accepted and warns
	f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 ratio=1 accepted and warns', typeof f(1, { id: 'l' }, 128000) === 'string');

	// window 0 / NaN: reserve falls back to 0.1 → at 0.7 on base 0.8
	f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 window=0: 69% no warning, 71% warns', f(0.69, { id: 'm' }, 0) === undefined && typeof f(0.71, { id: 'm' }, 0) === 'string');
	f = make(undefined, { presaveAtRatio: 0.8 });
	check('R4 window=NaN: 69% no warning, 71% warns', f(0.69, { id: 'n' }, NaN) === undefined && typeof f(0.71, { id: 'n' }, NaN) === 'string');

	// invalid observed ratio (1.5 / negative) falls back to config 0.8 base
	f = make(1.5, { presaveAtRatio: 0.8 });
	check('R4 invalid observed 1.5 falls back to 0.8', f(0.59, { id: 'o' }, 128000) === undefined && typeof f(0.61, { id: 'o' }, 128000) === 'string');
	f = make(-0.5, { presaveAtRatio: 0.8 });
	check('R4 invalid observed -0.5 falls back to 0.8', f(0.59, { id: 'p' }, 128000) === undefined && typeof f(0.61, { id: 'p' }, 128000) === 'string');
}

// ── Integration: master switch + inject gating ─────────────────────
{
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel25-'));
	const home = path.join(tmp, 'h');
	const ws = path.join(tmp, 'ws');
	for (const d of ['principles', 'errors', 'ideas', 'identity']) fs.mkdirSync(path.join(home, 'memory', d), { recursive: true });
	fs.mkdirSync(path.join(ws, '.dsh-memory'), { recursive: true });
	fs.writeFileSync(path.join(ws, '.dsh-memory', 'PROJECT.md'), '# Demo\n\nproject facts line\n', 'utf8');
	fs.writeFileSync(path.join(home, 'memory', 'identity', 'PROFILE.md'), '# 用户档案\n\n- 测试偏好\n', 'utf8');
	fs.writeFileSync(path.join(home, 'memory', 'identity', 'IDENTITY.md'), '# 身份与准则\n\n- 测试身份\n', 'utf8');
	fs.writeFileSync(path.join(home, 'memory', 'MANIFEST.md'), '# 记忆总入口\n\n- 测试入口\n', 'utf8');
	fs.writeFileSync(path.join(home, 'memory', 'principles', '示例原则.md'), '# 示例原则\n\n- 测试原则\n', 'utf8');
	fs.mkdirSync(path.join(home, 'memory', 'progress', 'on-1'), { recursive: true });
	fs.writeFileSync(path.join(home, 'memory', 'progress', 'on-1', '2026-12-25T00-00-00Z.md'),
		'# 进度\n\n- 时间：2026-12-25\n- 标签：测试\n- 会话：on-1\n\n测试进度结论行\n', 'utf8');
	const prevHome = process.env.DSH_HOME;
	const prevProfile = process.env.DSH_PROFILE_DIR;
	process.env.DSH_HOME = home;
	delete process.env.DSH_PROFILE_DIR;

	const makeCtx = (meter) => {
		const handlers = new Map();
		const sections = [];
		const effects = [];
		const tools = [];
		const ctx = {
			on(n, h) { if (!handlers.has(n)) handlers.set(n, []); handlers.get(n).push(h); return () => {}; },
			get() { return undefined; },
			inject(names, cb) {
				const s = {
					effect(fn) { if (typeof fn === 'function') fn(); }, get() { return undefined; },
					tools: { register(t) { tools.push(t); return () => {}; }, get() { return undefined; }, restrict() { return () => {}; }, definitions() { return new Map(); } },
					commands: { register() { return () => {}; } },
				};
				if (names.includes('tokenMeter')) s.tokenMeter = meter;
				try { cb(s); } catch { /* ignore */ }
			},
			effect(fn, label) { effects.push(label); if (typeof fn === 'function') fn(); },
			systemPrompt: { section(sec) { sections.push(sec); return () => {}; } },
			commands: { register() { return () => {}; } },
			tools: { register() { return () => {}; }, get() { return undefined; }, restrict() { return () => {}; }, definitions() { return new Map(); } },
			set() {}, provide() {}, plugin() {},
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		};
		return { ctx, handlers, sections, effects, tools };
	};
	const load = async (tag, config, meter) => {
		const { ctx, handlers, sections, effects, tools } = makeCtx(meter);
		const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href + '?v=rel25-' + tag);
		await (mod.apply ?? mod.default?.apply)(ctx, config);
		return { handlers, sections, effects, tools };
	};
	const firePost = async (handlers, sid) => {
		const post = handlers.get('tools/post-execute') ?? [];
		const session = { id: sid, header: { cwd: ws } };
		const exec = { agent: { session }, name: 'ops_bash', arguments: { command: 'echo hi' } };
		const r = await post[0](exec, {}, async () => ({ additionalContexts: [] }));
		return (r?.additionalContexts ?? []).map((c) => c.content.map((x) => x.text).join('')).join('\n');
	};
	const waitFor = async (fn, ms = 2000) => {
		const t0 = Date.now();
		while (Date.now() - t0 < ms) {
			if (await fn()) return true;
			await new Promise((r) => setTimeout(r, 20));
		}
		return false;
	};
	const firePre = async (handlers, sid) => {
		const pre = handlers.get('agent/pre-step') ?? [];
		const session = { id: sid, header: { cwd: ws } };
		const r = await pre[0]({ agent: { session }, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
		return JSON.stringify(r?.messages ?? []);
	};

	try {
		// enabled:false → no injections at all
		{
			const { handlers } = await load('off', { enabled: false, dream: false, reflect: false, injectProcess: true, injectShadow: false });
			const text = await firePost(handlers, 'off-1');
			check('R5 enabled:false stops post-execute injections', text === '', text.slice(0, 80));
			// turn-stopping must not queue self-check when disabled
			const ts = handlers.get('agent/turn-stopping') ?? [];
			for (const h of ts) await h({ agent: { session: { id: 'off-1', header: { cwd: ws } } } });
			const pre = await firePre(handlers, 'off-1');
			check('R5 enabled:false stops pre-step self-check', !pre.includes('下次还会踩的坑'), pre.slice(0, 80));
		}
		// enabled:true, inject:true → memo + profile + nudge
		{
			const { handlers, sections, effects, tools } = await load('on', { enabled: true, inject: true, dream: false, reflect: false });
			const memTools = tools.filter((t) => t && /^memory_/.test(String(t.name ?? '')));
			check('R5 runtime: 9 memory tools registered', memTools.length === 9, String(memTools.length));
			check('R5 runtime: 1 systemPrompt section registered', sections.length === 1, String(sections.length));
			const timers = effects.filter((l) => /poller|self-check/.test(String(l ?? '')));
			check('R5 runtime: 3 timer effects registered', timers.length === 3, JSON.stringify(timers));
			const text = await firePost(handlers, 'on-1');
			check('R5 enabled+inject: project memo injected', text.includes('project facts line'), text.slice(0, 80));
			check('R5 enabled+inject: profile injected', text.includes('测试偏好'));
			check('R5 enabled+inject: memory nudge injected', text.includes('动手前先查既有积累'));
			// compaction/end queues the recall; next tool call delivers profile + progress
			const se = handlers.get('session/event') ?? [];
			for (const h of se) h({ id: 'on-1', header: { cwd: ws } }, { type: 'compaction/end' });
			// compactionRecall is async (void promise); poll until the parked recall is ready
			let after = '';
			await waitFor(async () => { after = await firePost(handlers, 'on-1'); return after.includes('压缩后重发用户档案与进度记录'); }, 1500);
			check('R5 enabled+inject: compaction recall delivered', after.includes('压缩后重发用户档案与进度记录') && after.includes('测试进度结论行'), after.slice(0, 120));
		}
		// inject:false → no memo, no profile, but nudge reminder remains
		{
			const { handlers } = await load('noinject', { enabled: true, inject: false, dream: false, reflect: false, injectProcess: true, injectShadow: false });
			const text = await firePost(handlers, 'noinject-1');
			check('R5 inject:false stops project memo', !text.includes('project facts line'), text.slice(0, 80));
			check('R5 inject:false stops profile injection', !text.includes('测试偏好'));
			check('R5 inject:false keeps memory nudge reminder', text.includes('动手前先查既有积累'));
			const pre = await firePre(handlers, 'noinject-1');
			check('R5 inject:false stops retrieval injection', !pre.includes('记忆参考') && !pre.includes('brain:memory-inject'));
			// compaction/end must not queue a recall when inject is off
			const se = handlers.get('session/event') ?? [];
			for (const h of se) h({ id: 'noinject-1', header: { cwd: ws } }, { type: 'compaction/end' });
			await new Promise((r) => setTimeout(r, 120));
			const after = await firePost(handlers, 'noinject-1');
			check('R5 inject:false stops compaction recall', !after.includes('压缩后重发') && !after.includes('测试进度结论行'), after.slice(0, 120));
		}
		// injectProject:false → profile + nudge still, memo absent
		{
			const { handlers } = await load('nomemo', { enabled: true, inject: true, injectProject: false, dream: false, reflect: false });
			const text = await firePost(handlers, 'nomemo-1');
			check('R5 injectProject:false skips memo', !text.includes('project facts line'), text.slice(0, 80));
			check('R5 injectProject:false keeps profile', text.includes('测试偏好'));
		}
		// presave integration: meter at 62% of 128K triggers warning; 30% does not
		{
			const meter62 = { contextPressure: () => ({ pressureTokens: 79360, contextWindow: 128000 }) };
			const { handlers } = await load('presave62', { enabled: true, inject: true, dream: false, reflect: false }, meter62);
			const text = await firePost(handlers, 'presave-1');
			check('R5 presave warning at 62% of 128K', text.includes('上下文已用到约 62%'), text.slice(0, 140));
			const meter30 = { contextPressure: () => ({ pressureTokens: 38400, contextWindow: 128000 }) };
			const { handlers: h30 } = await load('presave30', { enabled: true, inject: true, dream: false, reflect: false }, meter30);
			const text30 = await firePost(h30, 'presave-2');
			check('R5 no presave warning at 30% of 128K', !text30.includes('上下文已用到约'), text30.slice(0, 140));
		}
		// system prompt section empty when enabled:false from the start
		{
			const { handlers, sections } = await load('section-off', { enabled: false, dream: false, reflect: false });
			const ts = handlers.get('agent/turn-stopping') ?? [];
			for (const h of ts) await h({ agent: { session: { id: 'sec-1', header: { cwd: ws } } } });
			await new Promise((r) => setTimeout(r, 50));
			const sec = sections[0];
			check('R5 system section registered', sec !== undefined && typeof sec.text === 'function');
			check('R5 system section empty when enabled:false', sec !== undefined && sec.text() === '', String(sec?.text?.()).slice(0, 60));
		}
		// dynamic toggle: section appears, then clears when inject/enabled turned off
		{
			const cfg = { enabled: true, inject: true, dream: false, reflect: false };
			const { handlers, sections } = await load('section-toggle', cfg);
			const ts = handlers.get('agent/turn-stopping') ?? [];
			const fireTurn = async () => { for (const h of ts) await h({ agent: { session: { id: 'sec-2', header: { cwd: ws } } } }); };
			const sec = sections[0];
			await fireTurn();
			check('R5 dynamic: section filled when inject on', await waitFor(() => sec.text().includes('测试身份')), sec.text().slice(0, 60));
			cfg.inject = false;
			await fireTurn();
			check('R5 dynamic: section cleared when inject off', await waitFor(() => sec.text() === ''), sec.text().slice(0, 60));
			cfg.inject = true;
			await fireTurn();
			check('R5 dynamic: section restored when inject on again', await waitFor(() => sec.text().includes('测试身份')), sec.text().slice(0, 60));
			cfg.enabled = false;
			await fireTurn();
			check('R5 dynamic: section cleared when enabled off', await waitFor(() => sec.text() === ''), sec.text().slice(0, 60));
			// transient read failure must not wipe the section
			cfg.enabled = true;
			await fireTurn();
			check('R5 dynamic: section restored again', await waitFor(() => sec.text().includes('测试身份')), sec.text().slice(0, 60));
			const idFile = path.join(home, 'memory', 'identity', 'IDENTITY.md');
			const savedId = fs.readFileSync(idFile, 'utf8');
			fs.rmSync(idFile);
			await fireTurn();
			await new Promise((r) => setTimeout(r, 150));
			check('R5 dynamic: read failure keeps previous section', sec.text().includes('测试身份'), sec.text().slice(0, 60));
			fs.writeFileSync(idFile, savedId, 'utf8');
		}
	} finally {
		if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
		if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// ── writePair executes a single mutate with both fields ────────────
{
	const at = clientSrc.indexOf('const writePair = React.useCallback(');
	check('R5b writePair definition found', at >= 0);
	if (at >= 0) {
		const arrowAt = clientSrc.indexOf('(f1, v1, f2, v2) =>', at);
		const revAt = clientSrc.indexOf('snapshot?.revision)', arrowAt);
		const endAt = revAt > arrowAt ? revAt + 'snapshot?.revision)'.length : -1;
		check('R5b writePair arrow extractable', arrowAt > 0 && endAt > arrowAt);
		if (arrowAt > 0 && endAt > arrowAt) {
			const arrowSrc = clientSrc.slice(arrowAt, endAt);
			const calls = [];
			const form = { mutate(ops, rev) { calls.push({ ops, rev }); return Promise.resolve(); } };
			const snapshot = { revision: 7 };
			const fn = new Function('form', 'snapshot', 'return (' + arrowSrc + ');')(form, snapshot);
			fn('dreamProvider', 'p1', 'dreamModel', 'm1');
			check('R5b writePair mutates once', calls.length === 1, String(calls.length));
			check('R5b writePair sets both fields in one call', calls[0]?.ops?.length === 2
				&& calls[0].ops[0].path[0] === 'dreamProvider' && calls[0].ops[0].value === 'p1'
				&& calls[0].ops[1].path[0] === 'dreamModel' && calls[0].ops[1].value === 'm1', JSON.stringify(calls[0]));
			check('R5b writePair passes snapshot revision', calls[0]?.rev === 7, String(calls[0]?.rev));
			fn('rerankProvider', '', 'rerankModel', '');
			check('R5b writePair auto clears both to empty', calls[1]?.ops?.[0]?.value === '' && calls[1]?.ops?.[1]?.value === '', JSON.stringify(calls[1]));
		}
	}
	check('R5b dream select uses writePair for auto', /if \(v === 'auto'\) \{ writePair\('dreamProvider', '', 'dreamModel', ''\); return; \}/.test(clientSrc));
	check('R5b rerank select uses writePair for auto', /if \(v === 'auto'\) \{ writePair\('rerankProvider', '', 'rerankModel', ''\); return; \}/.test(clientSrc));
}

// ── singleFlight + withSoftTimeout runtime behavior ────────────────
{
	const sfSrc = sliceBlock(indexSrc, 'function singleFlight()');
	const wtSrc = sliceBlock(indexSrc, 'function withSoftTimeout(promise, ms, sentinel)');
	check('R5c helpers extractable', sfSrc.length > 50 && wtSrc.length > 50);
	const { singleFlight, withSoftTimeout } = new Function(sfSrc + '\n' + wtSrc + '\nreturn { singleFlight, withSoftTimeout };')();

	// single flight: concurrent callers share one run; next call after settle runs again
	let runs = 0;
	const run = singleFlight();
	let release;
	const gate = new Promise((r) => { release = r; });
	const p1 = run(() => { runs += 1; return gate.then(() => 'ok'); });
	const p2 = run(() => { runs += 1; return 'second'; });
	await Promise.resolve(); // the helper starts fn in a microtask
	check('R5c singleFlight shares in-flight promise', p1 === p2 && runs === 1, 'runs=' + runs);
	release('ok');
	check('R5c singleFlight resolves shared value', await p1 === 'ok' && await p2 === 'ok');
	const p3 = run(() => { runs += 1; return 'third'; });
	check('R5c singleFlight resets after settle', await p3 === 'third' && runs === 2, 'runs=' + runs);

	// failure must reset the slot too
	let failRuns = 0;
	const runFail = singleFlight();
	const f1 = runFail(() => { failRuns += 1; return Promise.reject(new Error('boom')); });
	let rejected = false;
	try { await f1; } catch { rejected = true; }
	check('R5c singleFlight rejects on failure', rejected && failRuns === 1);
	const f2 = runFail(() => { failRuns += 1; return 'recovered'; });
	check('R5c singleFlight resets after failure', await f2 === 'recovered' && failRuns === 2, 'runs=' + failRuns);

	// withSoftTimeout: value, timeout sentinel, rejection→false
	let resolveSlow;
	const slow = new Promise((r) => { resolveSlow = r; });
	const t0 = Date.now();
	// the helper unrefs its timer (right for the host); keep this process alive for the test
	const keep = setInterval(() => {}, 1000);
	const timed = await withSoftTimeout(slow, 30, 'timeout');
	clearInterval(keep);
	check('R5c withSoftTimeout returns sentinel on timeout', timed === 'timeout' && Date.now() - t0 < 1000, String(timed));
	resolveSlow('late'); // underlying continues; must not throw
	check('R5c withSoftTimeout returns value when fast', await withSoftTimeout(Promise.resolve(42), 1000, 'timeout') === 42);
	check('R5c withSoftTimeout rejection maps to false', await withSoftTimeout(Promise.reject(new Error('x')), 1000, 'timeout') === false);
}

// ── Metadata / docs / privacy ──────────────────────────────────────
{
	check('R6 package version 0.4.3', pkg.version === '0.4.3', pkg.version);
	check('R6 package not private', pkg.private === undefined);
	check('R6 engines.dsh declared', pkg.engines?.dsh === '^0.3.0-rc.4', JSON.stringify(pkg.engines));
	check('R6 LICENSE in files', Array.isArray(pkg.files) && pkg.files.includes('LICENSE'));
	check('R6 LICENSE file exists and is MIT', fs.existsSync(path.join(ROOT, 'LICENSE')) && fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8').includes('MIT License'));
	check('R6 docs/TROUBLESHOOTING not in files', !(pkg.files ?? []).some((f) => f.includes('docs')));
	check('R6 docs dir removed', !fs.existsSync(path.join(ROOT, 'docs')));
	check('R6 keywords present', Array.isArray(pkg.keywords) && pkg.keywords.includes('dsh-plugin'));

	// locale descriptions
	for (const [lang, loc] of [['zh', zh], ['en', en]]) {
		const desc = loc?.meta?.description ?? '';
		check('R6 ' + lang + ' description present and concise', desc.length > 100 && desc.length < 600, 'len=' + desc.length);
		check('R6 ' + lang + ' description no stale claim', !/常驻的只有身份和入口路径|Only identity and an entry-point path/.test(desc));
		check('R6 ' + lang + ' description mentions tools', /memory_\*/.test(desc) && /9 /.test(desc));
		check('R6 ' + lang + ' description mentions dream/reflect/rerank', /dream/i.test(desc) && /(自省|reflection|reflect)/i.test(desc) && /(重排|rerank)/i.test(desc));
		check('R6 ' + lang + ' description mentions master switch', /(总开关|master switch)/i.test(desc));
		check('R6 ' + lang + ' description mentions data scope', /(本机|local)/i.test(desc) && /(provider|服务商)/i.test(desc));
		check('R6 ' + lang + ' meta.detail omitted (README fallback)', loc?.meta?.detail === undefined);
	}

	// README coverage
	const tools = ['memory_query', 'memory_write', 'memory_handoff', 'memory_progress', 'memory_review', 'memory_confirm', 'memory_dream', 'memory_recall', 'memory_readonly'];
	for (const t of tools) check('R6 README documents ' + t, readme.includes(t));
	for (const c of ['/memory refresh', '/memory dream run', '/memory dream reset', '/memory reflect undo', '/memory sections', '/memory migrate']) {
		check('R6 README documents ' + c, readme.includes(c));
	}
	check('R6 README no stale field count', !readme.includes('共 56 个顶层字段'));
	check('R6 README no stale "MANIFEST.md 的路径" injection claim', !readme.includes('`MANIFEST.md` 的路径'));
	check('R6 README mentions all 51 fields', readme.includes('共 51 个顶层字段'));
	check('R6 README mentions identityWritable default true', /identityWritable` \| `true`/.test(readme));
	check('R6 README states not a token-saving tool', readme.includes('本插件不以节省 token 为目标') && readme.includes('治理模型失忆/遗忘'));
	check('R6 README documents default rerank model calls', readme.includes('默认会调用重排模型'));
	check('R6 README mentions engines.dsh', readme.includes('^0.3.0-rc.4'));

	// seeds sanitized
	const seedFiles = [];
	const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else seedFiles.push(p); } };
	walk(path.join(ROOT, 'seeds'));
	for (const f of seedFiles) {
		const t = fs.readFileSync(f, 'utf8');
		check('R6 seed sanitized: ' + path.relative(ROOT, f), !/Users[\\/]|AppData/.test(t));
	}
	check('R6 seed session skill mentions Electron-as-Node fallback', fs.readFileSync(path.join(ROOT, 'seeds', 'DSH_拆会话分析', 'SKILL.md'), 'utf8').includes('ELECTRON_RUN_AS_NODE'));

	// client.js copy fixes
	check('R6 client blue box no stale claim', !clientSrc.includes('系统提示词里只有两项'));
	check('R6 client blue box mentions IDENTITY + MANIFEST full text', clientSrc.includes('IDENTITY.md 全文 + MANIFEST.md 全文'));
	check('R6 client no stale restart hints', !clientSrc.includes('改完需重启'));
	check('R6 client has master switch label', clientSrc.includes('启用插件（总开关）'));
	check('R6 client has identityWritable toggle', clientSrc.includes("write('identityWritable'"));
	check('R6 client has rerank toggle', clientSrc.includes("write('injectRerank'"));
	check('R6 client has rerank model select', clientSrc.includes("writePair('rerankProvider'"));
	check('R6 client has dream model select with auto', clientSrc.includes("writePair('dreamProvider'"));
	check('R6 client has presave ratio control', clientSrc.includes("write('presaveAtRatio'"));
	check('R6 client has ctxRemindEveryKB control', clientSrc.includes("write('ctxRemindEveryKB'"));
	check('R6 client tab renamed to 成本与记账', clientSrc.includes("['extract', '成本与记账']"));
	check('R6 client no stale 提炼账本 tab label', !clientSrc.includes("['extract', '提炼账本']"));
	check('R6 client writePair defined', /const writePair = React\.useCallback/.test(clientSrc));
	check('R6 client inputBudgetKB fallback 80', clientSrc.includes('value.inputBudgetKB ?? 80'));
	check('R6 client no workbuddy fallback', !clientSrc.includes("?? 'workbuddy'"));
	{
		const msAt = clientSrc.indexOf('function MemorySettings(props)');
		const usageHookAt = clientSrc.indexOf('useState(props.usage)', msAt);
		const formEarlyAt = clientSrc.indexOf('if (form === undefined)', msAt);
		const unavailAt = clientSrc.indexOf("if (snapshot?.status === 'unavailable')", msAt);
		check('R6 MemorySettings hooks before form early return', usageHookAt > msAt && formEarlyAt > usageHookAt, 'usage=' + usageHookAt + ' form=' + formEarlyAt);
		check('R6 MemorySettings hooks before status early returns', unavailAt > usageHookAt, 'usage=' + usageHookAt + ' unavail=' + unavailAt);
	}

	// all 51 config fields are editable from the settings panel
	{
		const cfgAt = indexSrc.indexOf('export const Config = z.object({');
		const cfgEnd = indexSrc.indexOf('}).default({});', cfgAt);
		const cfgBody = indexSrc.slice(cfgAt, cfgEnd).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
		const keys = [...cfgBody.matchAll(/^\s*(\w+):\s*z\./gm)].map((m) => m[1]);
		check('R6 config key count 51', keys.length === 51, String(keys.length));
		const missing = keys.filter((k) => !new RegExp('\\b' + k + '\\b').test(clientSrc));
		check('R6 every config field appears in client.js', missing.length === 0, missing.join(','));
		const noWrite = keys.filter((k) => !new RegExp("write(?:Pair)?\\([^)]*'" + k + "'").test(clientSrc));
		check('R6 every config field has a write call', noWrite.length === 0, noWrite.join(','));
	}

	// review fixes: comment sanitization, dynamic poller, active window fallback
	check('R6 no K1/session-count comment residue', !indexSrc.includes('K1 会话') && !indexSrc.includes('3581 次'));
	check('R6 pollSeconds re-read dynamically', indexSrc.includes('const readPoll = () =>') && indexSrc.includes('const watcher = setInterval'));
	check('R6 activeWithinHours used as first-run fallback', indexSrc.includes('Number.isFinite(Number(since)) && Number(since) > 0'));
	check('R6 client no stale cheap-tier claim', !clientSrc.includes('便宜档'));
	check('R6 client active window hint corrected', !clientSrc.includes('这么多小时内没有写入就不触发'));
	check('R6 client migration blue box wording', clientSrc.includes('先确认范围，再原样复制并建索引，最后确认归类'));
	check('R6 badge recent text not hardcoded 7 days', !clientSrc.includes('最近 7 天产出'));
	check('R6 client importance hint includes edit score', clientSrc.includes('主题改动分'));
	check('R6 client min material hint', clientSrc.includes("label: '最少原料'"));
	check('R6 client grouping helpers exist', /function SettingsSection\(/.test(clientSrc) && /function AdvancedGroup\(/.test(clientSrc));
	check('R6 client uses SettingsSection groups', (clientSrc.match(/h\(SettingsSection, \{/g) || []).length >= 6, String((clientSrc.match(/h\(SettingsSection, \{/g) || []).length));
	check('R6 client uses AdvancedGroup folds', (clientSrc.match(/h\(AdvancedGroup, \{/g) || []).length >= 3, String((clientSrc.match(/h\(AdvancedGroup, \{/g) || []).length));
	check('R6 client prominent token warning', clientSrc.includes('本插件不以节省 token 为目标') && clientSrc.includes('治理模型失忆/遗忘'));
	check('R6 client overview mentions main layers', clientSrc.includes('常驻系统提示') && clientSrc.includes('首调与压缩后补发') && clientSrc.includes('按需工具'));
	check('R6 client group titles', ['基础与注入', '检索记忆注入（实验）', 'Dream 记忆沉淀', '自省与抽象提炼', '提醒与预警', '用量与显示'].every((t) => clientSrc.includes(t)));
	check('R6 client identityWritable fallback default true', clientSrc.includes('value.identityWritable !== false'));
	check('R6 client injectProcess fallback default true', clientSrc.includes('value.injectProcess !== false'));
	check('R6 client injectShadow fallback default false', clientSrc.includes('value.injectShadow === true'));
	check('R6 client rerankTimeout fallback 15000', clientSrc.includes('value.rerankTimeoutMs ?? 15000'));
	check('R6 client rerank timeout hint mentions 15s', clientSrc.includes('默认 15000 = 15 秒'));
	check('R6 locale zh master switch location', !zh.meta.description.includes('右上角「启用插件') && zh.meta.description.includes('设置 → 插件 → 脑子'));
	check('R6 locale en master switch location', en.meta.description.includes('Settings > Plugins > Brain'));
	check('R6 locale zh states not for saving tokens', zh.meta.description.includes('不为省 token') && en.meta.description.includes('not to save tokens'));
	check('R6 locale zh mentions default retrieval injection on', zh.meta.description.includes('默认开启检索注入与模型重排'));
	check('R6 locale en mentions default retrieval injection on', en.meta.description.includes('Retrieval injection with model rerank is ON by default'));
	check('R6 README documents default injectProcess on', /`injectProcess` \| `true`/.test(readme));
	check('R6 README documents default injectShadow off', /`injectShadow` \| `false`/.test(readme));
	check('R6 README documents rerankTimeoutMs 15000', /`rerankTimeoutMs` \| `15000`/.test(readme));
	check('R6 cordis.patch injectProcess true', fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8').includes('injectProcess: true'));
	check('R6 README all 51 fields editable', readme.includes('全部 51 个配置字段'));
	check('R6 README auto model fallback wording', readme.includes('否则取第一个可用模型'));
	check('R6 README active window corrected', readme.includes('首次运行（还没有上次运行水位）时回看多少小时内的沉淀内容'));
}

console.log('\n=== 2026-12-25 发布前修复（v0.4.3） ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
