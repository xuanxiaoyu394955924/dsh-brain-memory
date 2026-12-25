/**
 * DSH 0.3 的 PTC preset 下，只读模式曾经静默失效。
 *
 * 旧实现用 tools.getAll(agent) 枚举工具。PTC preset 的 root 是 PtcToolRegistry，
 * getAll() 只返回 run_code（程序入口）。把它放进 deny 后 restrict() 直接抛
 * "cannot name reserved PTC program entry \"run_code\""，被 catch 吞掉 →
 * 只读模式完全没施加，模型还收到「已开启」的成功文本。
 *
 * 修法：用 tools.names(agent).restrictable（限制前的继承工具名，不含 run_code）
 * 算 deny，并显式过滤掉 run_code。PTC 下 restrict({deny}) 会过滤 PTC 的 bindings。
 *
 * 这份测试模拟 PTC root：getAll=[run_code]，names().restrictable=原生工具全集。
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ptc-'));
const home = path.join(tmp, 'h');
fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

const created = [];
const registered = [];
const restricted = [];
const RESTRICTABLE = ['read', 'grep', 'glob', 'memory_query', 'memory_readonly', 'memory_write', 'pwsh', 'write', 'edit', 'apply_patch', 'plugin_manager'];

// PTC root: getAll 只有 run_code；names().restrictable 是原生继承工具
const toolsService = {
	register(def) { registered.push(def); return () => {}; },
	get() { return undefined; },
	getAll() { return [{ name: 'run_code' }]; },
	names() { return { restrictable: new Set(RESTRICTABLE), known: new Set([...RESTRICTABLE, 'run_code']) }; },
	restrict(filter) {
		const names = [...(filter?.deny ?? []), ...(filter?.allow ?? [])];
		if (names.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"');
		restricted.push(filter);
		return () => {};
	},
};

const ctx = {
	on(name, fn) { if (name === 'agent/created') created.push(fn); return () => {}; },
	get() { return undefined; },
	effect(fn) { if (typeof fn === 'function') fn(); },
	inject(names, cb) {
		const s = { effect(fn) { if (typeof fn === 'function') fn(); }, get() { return undefined; } };
		for (const n of names) {
			if (n === 'tools') s.tools = toolsService;
			if (n === 'webServer') s.webServer = { register: () => () => {} };
			if (n === 'commands') s.commands = ctx.commands;
		}
		cb(s);
	},
	systemPrompt: { section() { return () => {}; } },
	commands: { register() { return () => {}; } },
	tools: toolsService,
	set() {}, provide() {}, plugin() {},
	logger: { debug() {}, info() {}, warn() {}, error() {} },
};

try {
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=dshptc');
	await (mod.apply ?? mod.default?.apply)(ctx, { dream: false, reflect: false });

	for (const f of created) {
		await f({ agent: { session: { header: { cwd: path.join(tmp, 'ws') }, id: 'ptc1' }, ctx: { tools: toolsService } } });
	}

	const ro = registered.find((t) => t.name === 'memory_readonly');
	check('P0 找到 memory_readonly', ro !== undefined, String(registered.length));
	if (ro !== undefined) {
		const out = String(await ro.execute({ on: true }, { agent: { session: { id: 'ptc1' } } }));
		check('P1 开启只读不再抛 run_code 错误（返回的是已开启）', out.includes('只读模式已开启'), out.slice(0, 120));
		check('P2 没有返回「没有生效」', !out.includes('没有生效'), out.slice(0, 120));
		check('P3 restrict() 被调用（deny 生效）', restricted.length > 0, JSON.stringify(restricted).slice(0, 120));
		const deny = restricted[0]?.deny ?? [];
		check('P4 deny 不含 run_code（否则 restrict 会抛）', !deny.includes('run_code'), JSON.stringify(deny).slice(0, 200));
		check('P5 deny 含写类工具 pwsh', deny.includes('pwsh'), JSON.stringify(deny).slice(0, 200));
		check('P6 deny 含 plugin_manager', deny.includes('plugin_manager'), JSON.stringify(deny).slice(0, 200));
		check('P7 只读工具 read 保留', !deny.includes('read'), JSON.stringify(deny).slice(0, 200));
	}
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
