/**
 * 目标行缓存链路（session/event → goal → pre-step query）。
 *
 * 为什么需要它：原先的设计假设 pre-step 的 payload.messages 里有历史
 * assistant 文本，实测**没有**——它只有本步新领取的 user 消息。
 * 所以 lastGoalText 永远返回空，query 退回用户原话（功能静默失效）。
 *
 * 改成：session/event 里监听 assistant/message 事件缓存目标行（方案 A），
 * 缓存未命中再从会话文件解析（方案 B，多帧 zstd 逐帧解压）。
 *
 * 这个测试钉住：
 *  - 监听 assistant/message 事件能缓存目标行
 *  - 不含「目标：」的 assistant 消息不覆盖已有缓存
 *  - pre-step 里优先用缓存，缓存命中后 query 用目标行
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

// 复用 e2e 的 ctx mock 思路
function makeCtx() {
	const handlers = new Map();
	const tools = [];
	const routes = [];
	const ctx = {
		on(name, fn) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
			return () => {};
		},
		get() {},
		effect(fn) { if (typeof fn === 'function') fn(); },
		inject(names, cb) {
			const scoped = {
				effect(fn) { if (typeof fn === 'function') fn(); },
				tools: {
					register(d) { tools.push(d); return () => {}; },
					get() {}, restrict() { return () => {}; }, definitions() { return new Map(); },
				},
				commands: { register() { return () => {}; } },
			};
			for (const n of names) {
				if (n === 'webServer') scoped.webServer = { register(r) { routes.push(r); return () => {}; } };
				if (n === 'tokenMeter') scoped.tokenMeter = {
					contextPressure() { return { pressureTokens: 5000, contextWindow: 1000000 }; },
				};
			}
			cb(scoped);
		},
		systemPrompt: { section() { return () => {}; } },
		commands: { register() { return () => {}; } },
		tools: {
			register() { return () => {}; }, get() {}, restrict() { return () => {}; },
			definitions() { return new Map(); },
		},
		set() {}, provide() {}, plugin() {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	};
	return { ctx, handlers, tools, routes };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-cache-'));
const home = path.join(tmp, 'h');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(path.join(home, 'memory', 'workspaces'), { recursive: true });
fs.mkdirSync(path.join(ws, '.dsh-memory'), { recursive: true });
fs.writeFileSync(path.join(home, 'memory', 'workspaces', 'INDEX.md'),
	'| a | `' + ws + '` | t | 1 |\n', 'utf8');
fs.writeFileSync(path.join(ws, '.dsh-memory', 'ledger.jsonl'),
	JSON.stringify({ id: 'g1', claim: '目标行 缓存 断言 验证 内容够长了', topic: 't', status: 'active', when: '验证目标缓存时' }) + '\n', 'utf8');

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

try {
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=goalcache');
	const { ctx, handlers } = makeCtx();
	await (mod.apply ?? mod.default?.apply)(ctx, {
		dream: false, reflect: false, injectProcess: true, injectShadow: false,
	});
	const evHandlers = handlers.get('session/event') ?? [];
	const preHandlers = handlers.get('agent/pre-step') ?? [];
	check('G1 注册了 session/event 处理器', evHandlers.length > 0, 'got ' + evHandlers.length);

	const sid = 'goal-test-session';
	const session = { id: sid, header: { cwd: ws } };

	// 发一条带目标行的 assistant/message 事件
	if (evHandlers.length > 0) {
		await evHandlers[0](session, {
			type: 'assistant/message',
			data: { message: { role: 'assistant', content: [{ type: 'text', text: '进展。\n目标：验证 目标行 缓存 断言' }] } },
		});
	}

	// 不带目标行的 assistant 消息不该覆盖缓存
	if (evHandlers.length > 0) {
		await evHandlers[0](session, {
			type: 'assistant/message',
			data: { message: { role: 'assistant', content: [{ type: 'text', text: '继续干活。' }] } },
		});
	}

	// 跑一次 pre-step，看 query 是否用了目标行
	let out = null;
	if (preHandlers.length > 0) {
		const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] };
		for (const f of preHandlers) {
			out = await f({ agent: { session }, turn: 1, messages: [msg] }, async () => ({ kind: 'enter', messages: [] }));
		}
	}
	const rendered = JSON.stringify(out?.messages ?? []);
	check('G2 pre-step 注入用了目标行（不是用户原话）',
		// 用户原话是「继续」，检索不到任何东西；
		// 能注入就说明用的是缓存里的目标行。
		rendered.includes('目标行 缓存 断言 验证'),
		'注入内容: ' + rendered.slice(0, 120));
	check('G3 注入内容里能看到检索命中',
		rendered.includes('记忆参考'), rendered.slice(0, 60));
} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

// G4: 真人用户发新消息 → 旧目标失效
{
	const prevHome = process.env.DSH_HOME;
	const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-cache2-'));
	const home2 = path.join(tmp2, 'h');
	const ws2 = path.join(tmp2, 'ws');
	fs.mkdirSync(path.join(home2, 'memory', 'workspaces'), { recursive: true });
	fs.mkdirSync(path.join(ws2, '.dsh-memory'), { recursive: true });
	fs.writeFileSync(path.join(home2, 'memory', 'workspaces', 'INDEX.md'),
		'| a | `' + ws2 + '` | t | 1 |\n', 'utf8');
	fs.writeFileSync(path.join(ws2, '.dsh-memory', 'ledger.jsonl'),
		JSON.stringify({ id: 'g2', claim: '目标行 缓存 断言 验证 内容够长了', topic: 't', status: 'active', when: '验证目标缓存时' }) + '\n', 'utf8');
	process.env.DSH_HOME = home2;
	delete process.env.DSH_PROFILE_DIR;
	try {
		const mod2 = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=goalcache2');
		const { ctx: ctx2, handlers: handlers2 } = makeCtx();
		await (mod2.apply ?? mod2.default?.apply)(ctx2, {
			dream: false, reflect: false, injectProcess: true, injectShadow: false,
		});
		const ev2 = handlers2.get('session/event') ?? [];
		const pre2 = handlers2.get('agent/pre-step') ?? [];
		const sid2 = 'goal-test-session-2';
		const session2 = { id: sid2, header: { cwd: ws2 } };

		// 先写一个目标
		for (const f of ev2) {
			await f(session2, {
				type: 'assistant/message',
				data: { message: { role: 'assistant', content: [{ type: 'text', text: '目标：目标行 缓存 断言 验证' }] } },
			});
		}
		// 真人用户发新消息 → 旧目标应失效
		for (const f of ev2) {
			await f(session2, {
				type: 'user/message',
				data: { source: { kind: 'user' }, content: [{ type: 'text', text: '换个话题' }] },
			});
		}
		// pre-step 里用用户原话「换个话题」而不是旧目标
		let out2 = null;
		for (const f of pre2) {
			out2 = await f({ agent: { session: session2 }, turn: 2, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '换个话题' }] }] }, async () => ({ kind: 'enter', messages: [] }));
		}
		const rendered2 = JSON.stringify(out2?.messages ?? []);
		// 旧目标的检索结果不应再出现（因为 query 换成了用户原话）
		check('G4 用户换话题后旧目标失效', !rendered2.includes('目标行 缓存 断言 验证'), rendered2.slice(0, 80));
	} finally {
		if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
		fs.rmSync(tmp2, { recursive: true, force: true });
	}
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
