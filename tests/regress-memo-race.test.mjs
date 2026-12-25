/**
 * Regression test: parallel tool calls must not inject PROJECT.md more than once.
 *
 * Real cause (measured 2026-12-25): tools/post-execute runs once per tool call;
 * in one step several tool calls run concurrently. projectMemoNote used to add
 * its "already injected" marker AFTER reading the file (await), so each
 * concurrent call saw "not yet injected" and appended the same 1.5K memo.
 * Observed: 1003 project-memo injections across 897 sessions, 370 duplicates,
 * 65.7M carried tokens. Fix: reserve the marker before the first await and
 * release it on read failure.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0; let fail = 0;
const check = (name, ok, detail) => {
	if (ok) pass += 1;
	else { fail += 1; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-race-'));
const home = path.join(tmp, 'h'); const ws = path.join(tmp, 'ws');
for (const d of ['principles', 'errors', 'ideas', 'identity']) fs.mkdirSync(path.join(home, 'memory', d), { recursive: true });
fs.mkdirSync(path.join(ws, '.dsh-memory'), { recursive: true });
fs.writeFileSync(path.join(ws, '.dsh-memory', 'PROJECT.md'), '# Test\n\nproject facts line\n');
fs.writeFileSync(path.join(home, 'memory', 'identity', 'PROFILE.md'), '# profile\n');
const prevHome = process.env.DSH_HOME; const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home; delete process.env.DSH_PROFILE_DIR;

try {
	const handlers = new Map();
	const ctx = {
		on(n, h) { if (!handlers.has(n)) handlers.set(n, []); handlers.get(n).push(h); return () => {}; },
		get() { return undefined; },
		inject(names, cb) {
			const s = {
				effect(fn) { if (typeof fn === 'function') fn(); }, get() { return undefined; },
				tools: { register() { return () => {}; }, get() { return undefined; }, restrict() { return () => {}; }, definitions() { return new Map(); } },
				commands: { register() { return () => {}; } },
			};
			try { cb(s); } catch { /* ignore */ }
		},
		effect(fn) { if (typeof fn === 'function') fn(); },
		systemPrompt: { section() { return () => {}; } },
		commands: { register() { return () => {}; } },
		tools: { register() { return () => {}; }, get() { return undefined; }, restrict() { return () => {}; }, definitions() { return new Map(); } },
		set() {}, provide() {}, plugin() {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	};
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=memo-race');
	await (mod.apply ?? mod.default?.apply)(ctx, { dream: false, reflect: false, injectProcess: false });
	const post = handlers.get('tools/post-execute') ?? [];
	check('registered tools/post-execute', post.length > 0, 'got ' + post.length);
	if (post.length > 0) {
		const session = { id: 'race-test-1', header: { cwd: ws } };
		const exec = { agent: { session }, name: 'ops_bash', arguments: { command: 'echo hi' } };
		const runOne = async () => post[0](exec, {}, async () => ({ additionalContexts: [] }));
		const results = await Promise.all([runOne(), runOne(), runOne(), runOne()]);
		const memos = results.map((r) => (r?.additionalContexts ?? []).map((c) => c.content.map((x) => x.text).join('')).join('|')).filter((t) => t.includes('当前工作区的项目事实'));
		check('4 concurrent tool calls inject PROJECT.md exactly once', memos.length === 1, 'got ' + memos.length);
		// a later call in the same session must not inject again
		const later = await runOne();
		const laterText = (later?.additionalContexts ?? []).map((c) => c.content.map((x) => x.text).join('')).join('|');
		check('later call in same session does not re-inject memo', !laterText.includes('当前工作区的项目事实'));
	}
} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n=== memo race regression ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) process.exitCode = 1;
