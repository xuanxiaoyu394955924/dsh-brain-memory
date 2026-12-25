/**
 * 新版 DSH 0.3.0 的兼容性回归测试。
 *
 * 2026-12-18 DSH 升级到 0.3.0-rc.4 后踩到两个真问题：
 *   1. connection.admit(req)：新版 Cordis 在未 inject 的服务上取嵌套属性时抛
 *      `cannot get property "connection.authentication" without inject`
 *      → 每请求 503 → 面板/开关全灭（trace 146 次）。
 *      授权改由 webserver 的 route.auth 做（默认 required）。
 *   2. tools.definitions(agent) 被移除，换成 tools.getAll(scope)（返回工具对象数组）。
 *      旧调用返回 undefined → 只读模式 all=[] → 回退到硬编码 6 个名字的 deny 清单
 *      → 新版工具（apply_patch 等）全漏放，只读模式形同虚设。
 *
 * 这份测试用「只有 getAll，没有 definitions」的 tools 服务来模拟新版。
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compat-'));
const home = path.join(tmp, 'h');
fs.mkdirSync(path.join(home, 'memory'), { recursive: true });
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

const created = [];
const restricted = [];
const registeredTools = [];
const ALL = ['read', 'grep', 'glob', 'memory_query', 'memory_readonly', 'pwsh', 'apply_patch', 'write', 'edit', 'run_code', 'plugin_manager', 'unity_eval'];

const agentTools = {
	// 新版只有 getAll —— 故意不给 definitions
	getAll(scope) {
		return ALL.filter((n) => n !== 'memory_readonly').map((name) => ({ name }));
	},
	names(scope) {
		// 新版 ToolsService 也有 names() .restrictable（PTC 下 getALl 只给 run_code）
		return { restrictable: new Set(ALL.filter((n) => n !== 'memory_readonly')), known: new Set(ALL) };
	},
	restrict(filter) {
		if ([...(filter?.deny ?? []), ...(filter?.allow ?? [])].includes('run_code')) {
			throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"');
		}
		restricted.push(filter);
		return () => {};
	},
};

const toolsService = {
	// 新版形态：register/get/getAll/restrict，没有 definitions
	register(def) { registeredTools.push(def); return () => {}; },
	get() { return undefined; },
	getAll(scope) {
		return ALL.filter((n) => n !== 'memory_readonly').map((name) => ({ name }));
	},
	restrict(filter) { restricted.push(filter); return () => {}; },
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
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=dshcompat');
	await (mod.apply ?? mod.default?.apply)(ctx, { dream: false, reflect: false });

	// 触发 agent/created，拿住 readonly 的 entry
	for (const f of created) {
		await f({ agent: { session: { header: { cwd: path.join(tmp, 'ws') }, id: 'compat1' }, ctx: { tools: agentTools } } });
	}

	const ro = registeredTools.find((t) => t.name === 'memory_readonly');
	check('C0 找到了 memory_readonly 工具', ro !== undefined, String(registeredTools.length));
	if (ro !== undefined) {
		const out = String(await ro.execute({ on: true }, { agent: { session: { id: 'compat1' } } }));
		check('C1 只读开启返回成功文本', out.includes('只读模式已开启') || out.includes('已记录状态'), out.slice(0, 100));
	}

	await new Promise((r) => setTimeout(r, 100));

	check('C2 注册了 agent/created 回调', created.length > 0, String(created.length));
	check('C3 只读开启时 restrict 被调用（说明拿到了工具清单）',
		restricted.length > 0, JSON.stringify(restricted).slice(0, 120));
	if (restricted.length > 0) {
		const deny = restricted[0]?.deny ?? [];
		check('C4 写类工具 pwsh 被禁', deny.includes('pwsh'), JSON.stringify(deny).slice(0, 200));
		check('C5 新版写类工具 apply_patch 被禁', deny.includes('apply_patch'), JSON.stringify(deny).slice(0, 200));
		// 旧代码的 fallback 清单只有 6 个固定名字，plugin_manager/unity_eval 这些新版写工具会漏放
		check('C5b 新版写工具 plugin_manager 被禁（fallback 清单没有它）', deny.includes('plugin_manager'), JSON.stringify(deny).slice(0, 200));
		check('C5c unity_eval 被禁', deny.includes('unity_eval'), JSON.stringify(deny).slice(0, 200));
		check('C6 只读工具 read 没被禁', !deny.includes('read'), JSON.stringify(deny).slice(0, 200));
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
