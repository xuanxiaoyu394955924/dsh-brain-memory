/**
 * memoryNudge 的「首次非只读工具调用后提醒先查记忆」逻辑，DSH 0.3 时的字段修复。
 *
 * DSH 0.3 的 tools/post-execute 的 exec 顶层字段是 name / arguments（没有 call 嵌套）。
 * 旧写法 `exec?.call?.arguments` 恒为 {}，`MEMORY_READS` 的短路永远不命中：
 * 如果第一次非只读调用的参数里已经含 memory_query / memory_recall / principles/INDEX，
 * 还会多发一次「先查记忆」提醒。
 *
 * 修后读 `exec.arguments`。本测试调 tools/post-execute handler 模拟：
 *  - exec = { name: 'pwsh', arguments: { command: 'cat ...principles/INDEX.md' }, agent }
 *  - 期望不注入（本应被 MEMORY_READS 短路）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra) {
	if (ok) { pass += 1; return; }
	fail += 1;
	failures.push(name + (extra === undefined ? '' : '  → ' + extra));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-nudge-'));
const home = path.join(tmp, 'h');
fs.mkdirSync(path.join(home, 'memory', 'principles'), { recursive: true });
fs.writeFileSync(path.join(home, 'memory', 'principles', 'x.md'), '# x\n', 'utf8');
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

const postHandlers = [];
const ctx = {
	on(name, fn) { if (name === 'tools/post-execute') postHandlers.push(fn); return () => {}; },
	get() { return undefined; },
	effect(fn) { if (typeof fn === 'function') fn(); },
	inject(names, cb) {
		const s = { effect(fn) { if (typeof fn === 'function') fn(); }, get() { return undefined; } };
		for (const n of names) {
			if (n === 'tools') s.tools = ctx.tools;
			if (n === 'commands') s.commands = ctx.commands;
			if (n === 'webServer') s.webServer = undefined;
		}
		try { cb(s); } catch { /* ignore */ }
	},
	systemPrompt: { section() { return () => {}; } },
	commands: { register() { return () => {}; } },
	tools: { register() { return () => {}; }, get() {}, getAll() { return []; }, restrict() { return () => {}; } },
	set() {}, provide() {}, plugin() {},
	logger: { debug() {}, info() {}, warn() {}, error() {} },
};

try {
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=nudge');
	await (mod.apply ?? mod.default?.apply)(ctx, { dream: false, reflect: false });

	check('N0 注册了 tools/post-execute 处理器', postHandlers.length >= 1, String(postHandlers.length));
	if (postHandlers.length === 0) throw new Error('no post-execute handler');

	const exec = (args) => ({ name: 'pwsh', arguments: args, agent: { session: { id: 'n1', header: { cwd: path.join(tmp, 'ws') } } } });
	const downstream = { kind: 'accept', content: [] };

	// 情况 1：参数里已含 memory_query（旧代码读 exec.call.arguments 而是 {} → 会注入提醒）
	let seenAdditional = undefined;
	const ret1 = await postHandlers[0](exec({ command: 'memory_query 看看' }), {}, async () => {
		seenAdditional = undefined;
		return downstream;
	});
	const ac1 = Array.isArray(ret1?.additionalContexts) ? ret1.additionalContexts : [];
	const hasNudge1 = ac1.some((m) => JSON.stringify(m).includes('先查既有积累'));
	check('N1 exec.arguments 含 memory_query 时不注入提醒（MEMORY_READS 短路命中）', !hasNudge1,
		JSON.stringify(ac1).slice(0, 200));

	// 情况 2：新会话，参数里不带 memory_* → 应注入提醒
	const exec2 = { name: 'pwsh', arguments: { command: 'ls' }, agent: { session: { id: 'n2', header: { cwd: path.join(tmp, 'ws') } } } };
	const ret2 = await postHandlers[0](exec2, {}, async () => downstream);
	const ac2 = Array.isArray(ret2?.additionalContexts) ? ret2.additionalContexts : [];
	const hasNudge2 = ac2.some((m) => JSON.stringify(m).includes('先查既有积累'));
	check('N2 exec.arguments 不带 memory_* 时注入提醒', hasNudge2, JSON.stringify(ac2).slice(0, 200));
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
