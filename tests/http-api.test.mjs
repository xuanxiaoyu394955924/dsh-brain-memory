// HTTP API 冒烟：每个路由至少能返回，不能抛 ReferenceError。
//
// 为什么必须单独一个文件：这组路由注册在 `ctx.inject(['webServer'], …)` 里的
// `scoped.effect` 回调中，`apply()` 之外的测试都摸不到它。实测踩过——
// `/status` 里引用 `root` 但 handler 作用域没声明，
// 面板每次轮询都抛 ReferenceError，而 1142 条断言全绿。
//
// 判据不是「返回 200」，而是「不能是 THREW / not defined」——路由按业务可以 404，
// 但绝不能因为变量没声明而崩。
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

const registered = [];
// agent/created 的处理器要存下来：ensureScaffold 就挂在这里。
// 只检查「注册了多少」不够，必须真的调一次看它建没建出东西。
const createdHandlers = [];

function makeCtx() {
	const ctx = {
		on(name, fn) {
			if (name === 'agent/created') createdHandlers.push(fn);
			return () => {};
		},
		get() {},
		// ctx.effect 和 scoped.effect 都要有：apply 里两处都用到。
		effect(fn) {
			if (typeof fn === 'function') fn();
		},
		inject(names, cb) {
			const scoped = {
				effect(fn) {
					if (typeof fn === 'function') fn();
				},
				// 新版 Cordis：拿未 inject 的服务的嵌套属性会抛错（旧代码因此每请求 503）。
				// 旧版这里返回 undefined，所以这个问题测试一直看不出来。
				get(name) {
					if (name === 'connection') {
						throw new Error('cannot get property "connection.authentication" without inject');
					}
					return undefined;
				},
			};
			for (const n of names) {
				if (n === 'tools') scoped.tools = ctx.tools;
				if (n === 'webServer') {
					scoped.webServer = {
						register(route) {
							registered.push(route);
							return () => {};
						},
					};
				}
				if (n === 'commands') scoped.commands = ctx.commands;
			}
			cb(scoped);
		},
		systemPrompt: { section() { return () => {}; } },
		commands: { register() { return () => {}; } },
		tools: {
			register() { return () => {}; },
			get() {},
			restrict() { return () => {}; },
			definitions() { return new Map(); },
		},
		set() {},
		provide() {},
		plugin() {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	};
	return ctx;
}

/** 直接调 route.handler，不经网络。 */
function callRoute(route, pathname, method = 'GET') {
	return new Promise((resolve) => {
		let body = '';
		const response = {
			writeHead(code) { this.code = code; },
			end(chunk) {
				body = String(chunk ?? '');
				resolve({ code: this.code ?? 200, body });
			},
		};
		const req = {
			url: '/api/dsh-brain' + pathname,
			method,
			headers: {},
			on(event, fn) { if (event === 'end') setImmediate(fn); },
			destroy() {},
		};
		Promise.resolve(route.handler(req, response))
			.catch((error) => resolve({ code: 0, body: 'THREW: ' + String(error && error.message || error) }));
	});
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-http-'));
const home = path.join(tmp, 'h');
fs.mkdirSync(path.join(home, 'memory'), { recursive: true });

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

try {
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=httpapi');
	await (mod.apply ?? mod.default?.apply)(makeCtx(), { dream: false, reflect: false });

	check('H1 注册了一条 prefix 路由', registered.length === 1, 'got ' + registered.length);

	if (registered.length > 0) {
		const route = registered[0];

		// 全部 GET 路由都要能返回，且不能因为未声明变量而崩。
		for (const rt of ['/status', '/review', '/extract-log', '/reflect-log', '/recent']) {
			const out = await callRoute(route, rt);
			check('H2 ' + rt + ' 不因未声明变量崩溃',
				!/THREW|not defined/.test(out.body),
				out.body.slice(0, 80));
		}

		// /status 是面板轮询最频繁的接口，单独确认它真的返回了 JSON。
		const status = await callRoute(route, '/status');
		let parsed;
		try { parsed = JSON.parse(status.body); } catch { parsed = undefined; }
		check('H3 /status 返回合法 JSON', parsed !== undefined, status.body.slice(0, 80));

		// /extract-log 现在要带 cost.inject 和 cost.write。
		const cost = await callRoute(route, '/extract-log');
		let costObj;
		try { costObj = JSON.parse(cost.body); } catch { costObj = undefined; }
		check('H4 /extract-log 返回合法 JSON', costObj !== undefined, cost.body.slice(0, 80));
		if (costObj !== undefined) {
			check('H5 cost 含 inject 与 write 两块',
				costObj.cost !== undefined && costObj.cost.inject !== undefined && costObj.cost.write !== undefined,
				JSON.stringify(costObj.cost ?? null).slice(0, 120));
		}
	}

	// H7：新版 DSH（0.3.0）的兼容点。
	//   - 授权交给 webserver 的 route.auth（默认 required），不再自己调 connection.admit
	//   - tools 服务没有 definitions()，只有 getAll(scope)
	{
		const route = registered[0];
		check('H7 路由声明 auth: required', route.auth === 'required', String(route.auth));
		// 旧版会调用 scoped.get('connection')，在新版抛异常 → 503。
		// 这里没有 connection 服务，handler 仍须正常返回 /status JSON。
		const status = await callRoute(route, '/status');
		let parsed;
		try { parsed = JSON.parse(status.body); } catch { parsed = undefined; }
		check('H7 没有 connection 服务时 /status 仍返回 JSON',
			parsed !== undefined && status.code === undefined || status.code === 200,
			status.body.slice(0, 80));
	}

	// H6：ensureScaffold 必须真的建出结构。
	//
	// 它由 agent/created 触发，内部是一个大 try 块。实测踩过：
	// 里面引用 `root` 但没声明，一抛就把后面全部跳过——
	// context-budget 技能同步、seeds 内置技能安装、给工作区建 .dsh-memory 全不做。
	// 生产 trace 连报 3 次 `scaffold failed: root is not defined` 才暴露。
	const created = createdHandlers;	check('H6 注册了 agent/created 处理器', created.length > 0, 'got ' + created.length);
	for (const f of created) await f({ agent: { session: { header: { cwd: path.join(tmp, 'ws') }, id: 'h6' } } });
	// ensureScaffold 是 fire-and-forget 的异步，给一拍让它落盘。
	await new Promise((r) => setTimeout(r, 400));
	check('H6 scaffold 建出了 skills 目录', fs.existsSync(path.join(home, 'memory', 'skills')),
		'skills 目录不存在——说明 ensureScaffold 半路抛错了');
	const skillDir = path.join(home, 'memory', 'skills');
	if (fs.existsSync(skillDir)) {
		check('H6 scaffold 装进了内置技能', fs.readdirSync(skillDir).length > 0,
			'目录是空的，seeds 没装进去');
	}
} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

// 格式必须和 run-all 的正则 `/通过 (\d+) \/ 失败 (\d+)/` 完全对齐：
// 中间只能是单个空格。用 padStart 对齐数字会引入额外空格，
// 实测那样写会导致 run-all 报「未产出结果行」——测试明明跑通了却记成失败。
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
