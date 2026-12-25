/**
 * dreamTick 的索引刷新必须在 material 门禁之前。
 *
 * 实测踩过的死锁：
 *   sessions-index 旧 → collectSessionDigest 返回 0 行 → material = claims + 0
 *   → 不够 3 → 不进 runDream → refreshSessionIndex（只在 runDream 里）不跑
 *   → sessions-index 永远旧。
 *
 * 这份测试造一个「索引过期、且没有任何新断言」的环境，让 poll 触发 dreamTick。
 * 旧代码下 manifest 不刷新（因为根本进不到 runDream）；修复后 dreamTick 会先刷新索引。
 *
 * 判据：扫描脚本的标记文件有没有生成。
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamtick-'));
const home = path.join(tmp, 'h');
const mem = path.join(home, 'memory');
// 会话文件：内容随意（假脚本不解析它）
fs.mkdirSync(path.join(home, 'sessions', 'ws1', 'sid1'), { recursive: true });
fs.writeFileSync(path.join(home, 'sessions', 'ws1', 'sid1', 'session.v4.jsonl.zstd'), 'x');
// 索引：mtime 调到 3 天前 → 超过 24h 阈值，必须刷新
fs.mkdirSync(path.join(mem, 'sessions-index'), { recursive: true });
fs.writeFileSync(path.join(mem, 'sessions-index', 'a.json'), '{}');
const oldT = Date.now() - 3 * 24 * 3600 * 1000;
fs.utimesSync(path.join(mem, 'sessions-index', 'a.json'), new Date(oldT), new Date(oldT));
// 假扫描脚本：被 spawn 时写标记文件，并把索引 mtime 刷成现在
const scripts = path.join(mem, 'skills', 'DSH_拆会话分析', 'scripts');
fs.mkdirSync(scripts, { recursive: true });
fs.writeFileSync(path.join(scripts, 'scan-sessions.mjs'),
	'import fs from "node:fs";\n'
	+ 'const d = ' + JSON.stringify(path.join(mem, 'sessions-index')) + ';\n'
	+ 'for (const n of fs.readdirSync(d)) fs.utimesSync(d + "/" + n, new Date(), new Date());\n'
	+ 'fs.writeFileSync(' + JSON.stringify(path.join(tmp, 'RAN.flag')) + ', "yes");\n', 'utf8');
// 一个空的工作区（让 computeImportance 有东西查但没 claims）
fs.mkdirSync(path.join(tmp, 'ws'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'ws', '.dsh-memory'), { recursive: true });

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

const timers = [];
const mkCtx = () => {
	const ctx = {
		on() { return () => {}; },
		get() {},
		effect(fn) {
			if (typeof fn === 'function') {
				try { fn(); } catch { /* 忽略 effect 内部错误 */ }
			}
		},
		inject(names, cb) {
			const s = {
				effect(fn) { if (typeof fn === 'function') fn(); },
				tools: { register() { return () => {}; }, get() {}, restrict() { return () => {}; }, definitions() { return new Map(); } },
				commands: { register() { return () => {}; } },
			};
			for (const n of names) {
				if (n === 'webServer') s.webServer = { register() { return () => {}; } };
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
	return ctx;
};

try {
	// pollSeconds 默认最小 10s，对于测试太慢——直接手调 dreamTick 更稳。
	// 这里改用模块内部：通过 HTTP dream-run 测不到 dreamTick 路径，所以走定时器。
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=dreamtick');
	const origSetInterval = globalThis.setInterval;
	const captured = [];
	globalThis.setInterval = (fn, ms) => {
		captured.push({ fn, ms });
		const t = origSetInterval(() => {}, 60_000);
		timers.push(t);
		return t;
	};
	try {
		await (mod.apply ?? mod.default?.apply)(mkCtx(), {
			dream: true, reflect: false, enabled: true,
			pollSeconds: 10, idleMinutes: 0, importanceThreshold: 50,
			dreamMinClaims: 999, // 故意让 material 门禁永远过不去
		});
	} finally {
		globalThis.setInterval = origSetInterval;
	}
	// dreamTick 是 5 分钟一次的 poll 回调；这里直接调它（captured 里最后一个）
	const poll = captured.find((c) => c.ms === 10_000);
	check('C1 poll 注册了 10s 定时器', poll !== undefined, JSON.stringify(captured.map((c) => c.ms)));
	if (poll !== undefined) {
		await poll.fn();
		await new Promise((r) => setTimeout(r, 1200));
		check('C2 索引过期时先刷新（不走门禁就刷了）', fs.existsSync(path.join(tmp, 'RAN.flag')),
			'RAN.flag 没生成：刷新被门禁挡住了');
	}
} finally {
	for (const t of timers) clearInterval(t);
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
