/**
 * memory_write 的 layer 与 supersedes 行为。
 *
 * 实测踩过两件事：
 * 1. 42 次写入全部落在 ledger，一条 skill 都没有——因为重复校验先挡了。
 *    改口径时填了 supersedes 也没用：重复校验在 supersedes 处理之前就 return 了。
 * 2. skill 层的 procedural 判定太宽：「跑/执行」这种词一出现就判成操作步骤，
 *    强制要求引用 scripts/xxx.mjs，模型被拒后改写回 ledger。
 *
 * 这份测试钉住：
 *  - supersedes 非空时跳过相似度/完全重复校验
 *  - 只带「跑」字的断言不算操作步骤（skill 层不要求脚本）
 *  - 明确的步骤段落仍要求脚本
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'layer-fix-'));
const home = path.join(tmp, 'h');
const ws = path.join(tmp, 'ws');
fs.mkdirSync(path.join(home, 'memory', 'skills'), { recursive: true });
fs.mkdirSync(path.join(ws, '.dsh-memory'), { recursive: true });

const prevHome = process.env.DSH_HOME;
const prevProfile = process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE_DIR;

function makeCtx() {
	const tools = [];
	const routes = [];
	const ctx = {
		on() { return () => {}; },
		get() {},
		effect(fn) { if (typeof fn === 'function') fn(); },
		inject(names, cb) {
			const s = {
				effect(fn) { if (typeof fn === 'function') fn(); },
				tools: { register(d) { tools.push(d); return () => {}; }, get() {}, restrict() { return () => {}; }, definitions() { return new Map(); } },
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
	return { ctx, tools, routes };
}

try {
	const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href + '?v=layerfix');
	const { ctx, tools } = makeCtx();
	await (mod.apply ?? mod.default?.apply)(ctx, { dream: false, reflect: false });
	const w = tools.find((t) => t.name === 'memory_write');
	check('L1 找到 memory_write', w !== undefined);
	if (w !== undefined) {
		const exec = { agent: { session: { header: { cwd: ws }, id: 'l1' } } };
		const call = async (a) => String(await w.execute(a, exec) ?? '');

		// 先写一条
		const first = await call({
			claim: '写表前先另存一份副本，避免原表被改坏需要回滚',
			topic: '表格/备份',
			when: '修改大型 xlsx 工作簿之前',
		});
		check('L2 首条写入成功', first.includes('已写入'), first.slice(0, 60));

		// 不填 supersedes，写一条相似的 → 应被重复校验挡住
		const dup = await call({
			claim: '写表前先另存一份副本，避免原表被改坏需要回滚呀',
			topic: '表格/备份',
			when: '修改大型 xlsx 工作簿之前',
		});
		check('L3 不填 supersedes 时重复校验生效', dup.includes('几乎一样') || dup.includes('未重复写入'), dup.slice(0, 80));

		// 填 supersedes → 应放行（即使相似度很高）
		// 先拿第一条的 id 从 ledger 里读
		const ledger = path.join(ws, '.dsh-memory', 'ledger.jsonl');
		const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
		const oldId = rows[0].id;
		const rep = await call({
			claim: '写表前先另存一份副本，避免原表被改坏需要回滚呀',
			topic: '表格/备份',
			when: '修改大型 xlsx 工作簿之前',
			supersedes: oldId,
		});
		check('L4 填了 supersedes 就放行（不算重复）', rep.includes('已写入'), rep.slice(0, 80));

		// skill 层：只带「跑」字的断言不应判成操作步骤
		const sk1 = await call({
			claim: '这条要执行一下才知道，结论在文件 lib/dream.mjs 里',
			topic: '测试技能/规则',
			layer: 'skill',
			when: '写技能条目验证 procedural 判定时',
		});
		check('L5 只带「执行一下」的断言不判成步骤（进得去 skill）', sk1.includes('已写入'), sk1.slice(0, 100));

		// skill 层：明确的步骤段落仍要脚本
		const sk2 = await call({
			claim: '步骤：先备份文件，再改写目标',
			topic: '测试技能/步骤',
			layer: 'skill',
			when: '写技能条目验证脚本要求时',
		});
		check('L6 明确步骤仍要求脚本', sk2.includes('没有引用脚本'), sk2.slice(0, 80));

		// P0：supersedes 指向自己同文本 -> 会生成同 id，旧条目被抹掉
		{
			// 先写一条全新的 active（不用 oldId，它已被 L4 supersede）
			const freshClaim = '一条用于验证 supersedes 自覆盖的断言文本';
			const w0 = await call({ claim: freshClaim, topic: '表格/备份', when: '验证 supersedes 自覆盖时' });
			check('L7a 新条目写入成功', w0.includes('已写入'), w0.slice(0, 60));
			const all0 = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
			const freshId = all0.filter((x) => x.status === 'active').pop()?.id;
			const r = await call({
				claim: freshClaim,
				topic: '表格/备份',
				when: '验证 supersedes 自覆盖时',
				supersedes: freshId,
			});
			check('L7 supersedes 指同文本（新 id 会等于旧 id）被拒', !r.includes('已写入'), r.slice(0, 80));
			// 原条目还活着
			const all = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
			const actives = all.filter((x) => x.status === 'active' && x.id === freshId);
			check('L8 原条目未被抹掉', actives.length >= 1, 'active 的 freshId 数=' + actives.length);
		}
		// supersedes 指向不存在的 id -> 拒绝
		{
			const r = await call({
				claim: '替换后要回读校验文件是否真的写出去了',
				topic: '表格/备份',
				when: '写文件之后做回读校验时',
				supersedes: 'deadbeef0000',
			});
			check('L9 supersedes 指向不存在 id 时被拒', !r.includes('已写入'), r.slice(0, 80));
		}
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
