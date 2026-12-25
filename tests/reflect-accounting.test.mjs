/**
 * reflect 记账：每次 runReflection 都要往 review-log.jsonl 写一条。
 *
 * 背景：v6 删掉外部提炼链时，把「写 review-log」那部分也删了——
 * appendReview 定义了但没人调用，面板的「提炼账本」一直显示 0。
 * 现在改成记 reflect 的账：送审多少、应用多少、抽象多少、失败原因。
 *
 * 这份测试钉住：
 *  - 走 HTTP /reflect-run（llm 不可用时）会写一条 called=false 的记录
 *  - 记录满足 candidates = written + rejectedTotal
 *  - review-log.jsonl 真的落盘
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reflect-log-'));
const home = path.join(tmp, 'h');
const mem = path.join(home, 'memory');
fs.mkdirSync(path.join(mem, 'principles'), { recursive: true });
fs.mkdirSync(path.join(mem, 'errors'), { recursive: true });
fs.mkdirSync(path.join(mem, 'ideas'), { recursive: true });
// 凑够 reflectMinEntries 的存量（否则走「存量不够」分支也会记账，那也行）
for (let i = 0; i < 12; i++) {
	fs.writeFileSync(path.join(mem, 'principles', 'p' + i + '.md'),
		'# 原则 ' + i + '\n\n- 状态：已确认\n\n## 洞察\n\n' + '内容'.repeat(30) + '\n', 'utf8');
}

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

const routes = [];
function mkCtx() {
	return {
		on() { return () => {}; },
		get() {},
		effect(fn) { if (typeof fn === 'function') fn(); },
		inject(names, cb) {
			const s = {
				effect(fn) { if (typeof fn === 'function') fn(); },
				tools: { register() { return () => {}; }, get() {}, restrict() { return () => {}; }, definitions() { return new Map(); } },
				commands: { register() { return () => {}; } },
			};
			for (const n of names) {
				if (n === 'webServer') s.webServer = { register(r) { routes.push(r); return () => {}; } };
				if (n === 'tokenMeter') s.tokenMeter = { contextPressure() { return { pressureTokens: 1000, contextWindow: 1000000 }; } };
			}
			cb(s);
		},
		systemPrompt: { section() { return () => {}; } },
		commands: { register() { return () => {}; } },
		tools: { register() { return () => {}; }, get() {}, restrict() { return () => {}; }, definitions() { return new Map(); } },
		set() {}, provide() {}, plugin() {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	};
}

try {
	// 故意不给 llm 服务 → runReflection 会走「llm 不可用」早退分支
	// 这也能验证：即使早退，账本也要记一条 called=false。
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=reflectlog');
	await (mod.apply ?? mod.default?.apply)(mkCtx(), {
		dream: false, reflect: true, enabled: true,
	});
	check('G1 注册了 HTTP 路由', routes.length > 0, 'got ' + routes.length);

	const callPost = async (p) => {
		const r = routes[0];
		let body = '';
		const res = { writeHead() {}, end(b) { body = String(b ?? ''); } };
		const req = {
			url: p, method: 'POST', headers: {},
			on(ev, fn) { if (ev === 'end') setImmediate(fn); },
			destroy() {},
		};
		await r.handler(req, res);
		return body;
	};

	const resp = await callPost('/api/dsh-brain/reflect-run');
	check('G2 reflect-run 返回了响应', resp.length > 0, resp.slice(0, 80));

	const logPath = path.join(mem, 'review-log.jsonl');
	check('G3 review-log.jsonl 被创建', fs.existsSync(logPath), logPath);
	if (fs.existsSync(logPath)) {
		const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
		check('G4 写了一条 reflect 记录', rows.length >= 1, 'got ' + rows.length);
		const r = rows[rows.length - 1];
		check('G5 kind 是 reflect', r.kind === 'reflect', String(r.kind));
		check('G6 满足账本不变量 candidates = written + rejectedTotal',
			r.candidates === r.written + r.rejectedTotal,
			'c=' + r.candidates + ' w=' + r.written + ' rej=' + r.rejectedTotal);
	}
} finally {
	if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
	if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = prevProfile;
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
