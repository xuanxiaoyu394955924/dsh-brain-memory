/**
 * Regression tests for the 2026-12-25 fixes.
 *
 *   B1 usage: overall runs counted write rows (482 vs 349 real calls);
 *      legacy kind-less rows folded into dream.runs; estimateCost treated
 *      inputTokens as including cacheRead (it does not: total = input + cache + output);
 *      inject dropped cacheReadTokens when recording.
 *   B2 extract-log: client dropped `cost` in loadExtractLog and rendered the
 *      removed extract shape (cost.runs/totalTokens) instead of cost.inject/write.
 *   B3 abstraction: no duplicate check beyond exact filename; two runs wrote
 *      《校验器先证明会报错》 and 《校验器先证明它会红》 saying the same thing.
 *   B4 source refs: move/merge/drop left 提炼自 / 来源条目 paths dangling.
 *   B5 duplicate startup trace from an async interval with no in-flight guard.
 *   B6 undo: remove-file deleted a file later edited; restore overwrote a target.
 *   Inject repeat: one-shot marker sets evicted active sessions (TRACK_MAX 200),
 *      re-injecting the 1.5K PROJECT.md memo (1003 events, 370 duplicates).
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

const ROOT = path.join(import.meta.dirname, '..');
const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
const dreamSrc = fs.readFileSync(path.join(ROOT, 'lib', 'dream.mjs'), 'utf8');

// ── B1: readUsage run counting + legacy bucket ───────────────────────
{
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fix25-usage-'));
	const file = path.join(tmp, 'dream-usage.jsonl');
	const rows = [
		{ kind: 'dream', at: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, totalTokens: 160 },
		{ kind: 'write', at: 2, chars: 40, hasWhen: true },
		{ kind: 'write', at: 3, chars: 60, hasWhen: true },
		{ kind: 'inject', at: 4, inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, totalTokens: 25, calls: 1 },
		{ at: 5, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, totalTokens: 15 }, // legacy, no kind
	];
	fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
	const { readUsage } = await import('../lib/dream.mjs');
	const u = await readUsage(file);
	check('F25 B1 overall runs excludes write rows', u.runs === 3, 'got ' + u.runs + ' want 3');
	check('F25 B1 write still counted separately', u.write.runs === 2, 'got ' + u.write.runs);
	check('F25 B1 legacy rows not folded into dream.runs', u.dream.runs === 1, 'got ' + u.dream.runs);
	check('F25 B1 legacy bucket exposed', u.legacy !== undefined && u.legacy.runs === 1, JSON.stringify(u.legacy));
	check('F25 B1 token totals still include every row', u.total === 200, 'got ' + u.total);
	fs.rmSync(tmp, { recursive: true, force: true });
}

// ── B1: estimateCost semantics (extracted from client.js and executed) ──
{
	// Pull the real estimateCost body out of client.js and run it.
	const at = clientSrc.indexOf('const estimateCost = ');
	const open = clientSrc.indexOf('{', clientSrc.indexOf('=>', at));
	let depth = 0; let end = -1;
	for (let i = open; i < clientSrc.length; i++) {
		if (clientSrc[i] === '{') depth++;
		else if (clientSrc[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
	}
	const fnSrc = clientSrc.slice(at, end);
	check('F25 B1 estimateCost extractable', fnSrc.length > 50);
	const fn = new Function('PRICE_USD_PER_M', 'USD_TO_CNY', fnSrc + '\nreturn estimateCost;')(
		{ cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 }, 7.2,
	);
	// inputTokens is the NON-cached part; cacheRead is separate.
	const c = fn({ input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 });
	// 1M miss*0.15 + 1M hit*0.003 + 1M out*0.6 = 0.753 USD
	check('F25 B1 estimateCost does not subtract cache from input', Math.abs(c.usd - 0.753) < 1e-9,
		'got ' + c.usd + ' want 0.753');
	check('F25 B1 estimateCost reports miss=input', c.miss === 1_000_000 && c.hit === 1_000_000,
		JSON.stringify({ hit: c.hit, miss: c.miss }));
	check('F25 B1 client shows abstract line', clientSrc.includes("'　抽象提炼：'"));
	check('F25 B1 client shows inject line', clientSrc.includes('注入重排（有模型调用的轮次）：'));
	check('F25 B1 client labels runs as model calls', clientSrc.includes('次模型调用'));
}

// ── B1: inject records cacheReadTokens ──────────────────────────────
{
	check('F25 B1 injectUsage has cacheRead field', /const injectUsage = \{[^}]*cacheRead/.test(indexSrc));
	check('F25 B1 inject callback sums cacheReadTokens', /injectUsage\.cacheRead \+= Number\(u\.cacheReadTokens/.test(indexSrc));
	check('F25 B1 inject record writes cacheReadTokens', /cacheReadTokens: injectUsage\.cacheRead/.test(indexSrc));
	check('F25 B1 /status exposes abstract/inject/legacy', /abstract: usage\.abstract/.test(indexSrc) && /inject: usage\.inject/.test(indexSrc) && /legacy: usage\.legacy/.test(indexSrc));
}

// ── B2: extract-log cost survives loadExtractLog and renders new shape ──
{
	check('F25 B2 loadExtractLog keeps cost', /cost: d\?\.cost/.test(clientSrc));
	check('F25 B2 extract panel reads cost.inject', clientSrc.includes('extractLog.cost?.inject'));
	check('F25 B2 extract panel reads cost.write', clientSrc.includes('extractLog.cost?.write'));
	check('F25 B2 old extract cost shape gone from render', !clientSrc.includes('extractLog.cost.runs'));
	check('F25 B2 extract state has cost field', /useState\(\{[^}]*failed: false, cost: undefined/.test(clientSrc));
	// Run loadExtractLog with a fetch stub to prove cost reaches state.
	const at = clientSrc.indexOf('const loadExtractLog = ');
	const open = clientSrc.indexOf('{', clientSrc.indexOf('=>', at));
	let depth = 0; let end = -1;
	for (let i = open; i < clientSrc.length; i++) {
		if (clientSrc[i] === '{') depth++;
		else if (clientSrc[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
	}
	const body = clientSrc.slice(clientSrc.indexOf('{', at) + 1, end - 1);
	const fn = new Function('setExtractLog', 'fetch', 'return (() => {' + body + '});');
	let last = null;
	const call = fn((v) => { last = v; }, () => Promise.resolve({
		ok: true,
		json: () => Promise.resolve({ items: [], summary: {}, cost: { inject: { runs: 2, totalTokens: 99, calls: 2, inputTokens: 70, outputTokens: 29, hits: 4, avgTokensPerRun: 49 }, write: { runs: 3, chars: 120, withWhen: 3 } } }),
	}))();
	await call;
	await new Promise((r) => setTimeout(r, 30));
	check('F25 B2 loadExtractLog state has cost.inject', last?.cost?.inject?.runs === 2, JSON.stringify(last?.cost));
}

// ── B3: abstraction duplicate check ─────────────────────────────────
{
	check('F25 B3 abstraction compares against existing entries', /abstractExisting = await readComparableEntries/.test(indexSrc));
	check('F25 B3 abstraction skips duplicates above threshold', /abstraction skipped duplicate/.test(indexSrc));
	check('F25 B3 abstraction feeds written entries into existing', /abstractExisting\.push\(\{ dir, file: slug \+ '\.md', title: op\.title, text: body \}\)/.test(indexSrc));
	check('F25 B3 near-note added when above warn', /近似已有：/.test(indexSrc));
}

// ── B4: source ref rewrite helper + call sites ──────────────────────
{
	check('F25 B4 rewriteSourceRefs helper exists', /async function rewriteSourceRefs\(/.test(indexSrc));
	check('F25 B4 drop rewrites refs', /await rewriteSourceRefs\(root, new Map\(\[\[e\.dir \+ '\/' \+ e\.file, relToRoot\(root, moved\)\]\]\)\)/.test(indexSrc));
	check('F25 B4 merge rewrites refs', /await rewriteSourceRefs\(root, new Map\(\[\[absorb\.dir \+ '\/' \+ absorb\.file, relToRoot\(root, movedAbsorb\)\]\]\)\)/.test(indexSrc));
	check('F25 B4 move rewrites refs', /await rewriteSourceRefs\(root, new Map\(\[\[e\.dir \+ '\/' \+ e\.file, toDir \+ '\/' \+ e\.file\]\]\)\)/.test(indexSrc));
	check('F25 B4 move refuses existing destination', /reflection move skipped: destination exists/.test(indexSrc));
	check('F25 B4 undo records refs mapping', /refs: \{ \[e\.dir \+ '\/' \+ e\.file\]: relToRoot\(root, moved\) \}/.test(indexSrc));
}

// ── B5: startup self-check guard ────────────────────────────────────
{
	check('F25 B5 startup self-check has done guard', /let done = false;/.test(indexSrc) && /if \(done\) return;/.test(indexSrc));
}

// ── B6: undo guards ────────────────────────────────────────────────
{
	check('F25 B6 abstract undo records content sha', /undo: \{ kind: 'remove-file', file, sha: fingerprint\(body\) \}/.test(indexSrc));
	check('F25 B6 remove-file checks sha before deleting', /内容已被后续改动，拒绝删除/.test(indexSrc));
	check('F25 B6 restore refuses existing target', /还原目标已存在，跳过/.test(indexSrc));
	check('F25 B6 undo reverses ref rewrite', /new Map\(Object\.entries\(u\.refs\)\.map\(\(\[oldRel, newRel\]\) => \[newRel, oldRel\]\)\)/.test(indexSrc));
}

// ── inject repeat: active sessions not evicted ──────────────────────
{
	check('F25 touchSet helper exists', /function touchSet\(/.test(indexSrc));
	// The real cause of duplicate memos: parallel tool calls in one step run the
	// hook concurrently; the marker used to be added after the file read, so
	// several calls each saw "not yet injected". It must be reserved before the
	// first await and released on failure.
	{
		const at = indexSrc.indexOf('async function projectMemoNote(');
		const seg = indexSrc.slice(at, at + 2400);
		const addAt = seg.indexOf('projectMemoInjected.add(id)');
		const awaitAt = seg.indexOf('await locateProjectFile');
		check('F25 memo marker reserved before first await', addAt > 0 && awaitAt > addAt,
			'addAt=' + addAt + ' awaitAt=' + awaitAt);
		check('F25 memo marker released when file missing', /if \(file === undefined\) \{ projectMemoInjected\.delete\(id\); return undefined; \}/.test(seg));
		check('F25 memo marker released when read fails', /if \(raw === undefined \|\| raw\.trim\(\) === ''\) \{ projectMemoInjected\.delete\(id\); return undefined; \}/.test(seg));
		check('F25 memo marker not added twice (only reservation)', (seg.match(/projectMemoInjected\.add\(id\)/g) || []).length === 1);
	}
	check('F25 projectMemo touch on hit', /if \(projectMemoInjected\.has\(id\)\) \{ touchSet\(projectMemoInjected, id\); return undefined; \}/.test(indexSrc));
	check('F25 profile touch on hit', /if \(profileInjected\.has\(id\)\) \{ touchSet\(profileInjected, id\); return undefined; \}/.test(indexSrc));
	check('F25 memoryNudge touch on hit', /if \(memoryNudged\.has\(id\)\) \{ touchSet\(memoryNudged, id\); return undefined; \}/.test(indexSrc));
	// touchSet works on both Set and Map (selfCheckAtTokens is a Map)
	const fnAt = indexSrc.indexOf('function touchSet(');
	const open = indexSrc.indexOf('{', fnAt);
	let depth = 0; let end = -1;
	for (let i = open; i < indexSrc.length; i++) {
		if (indexSrc[i] === '{') depth++;
		else if (indexSrc[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
	}
	const touch = new Function(indexSrc.slice(fnAt, end) + '\nreturn touchSet;')();
	{
		const s = new Set(['a', 'b', 'c']);
		touch(s, 'a');
		check('F25 touchSet on Set moves key to tail', [...s].join(',') === 'b,c,a', [...s].join(','));
		const m = new Map([['a', 1], ['b', 2]]);
		touch(m, 'a');
		check('F25 touchSet on Map moves key to tail', [...m.keys()].join(',') === 'b,a', [...m.keys()].join(','));
		check('F25 touchSet on Map keeps value', m.get('a') === 1);
	}
}

console.log('\n=== 2026-12-25 fixes ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
