/**
 * reflect.mjs 的单元测试。
 *
 * 为什么补这个：这个模块此前**零测试覆盖**——全仓没有任何测试文件 import 它。
 * 它有 6 个导出（prompt 构建 + 模型回复解析），是「记忆整理」这条链的解析层。
 * 解析层出错的表现很隐蔽：模型返回的整理指令被静默丢弃，
 * 外部看到的是「这次整理什么都没做」，和「模型说没问题」分不出来。
 *
 * 设计目的（文件头注释）：
 *   dream 问「我们学到了什么」，reflect 问「架子还整齐吗」——
 *   读已存的记忆，决定哪些该合并、丢弃、重新归类。
 */

import {
	ENTRY_DIRS,
	buildReflectionPrompt,
	parseReflectionOps,
	buildAbstractPrompt,
	parseAbstractOps,
} from '../lib/reflect.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}

const ENTRIES = [
	{ idx: 1, dir: 'principles', title: '先验证再下结论', insight: '实测优先' },
	{ idx: 2, dir: 'errors', title: '把假设当事实', insight: '反复犯的错' },
	{ idx: 3, dir: 'ideas', title: '用表格对比', insight: '发散' },
];
const STATS = { describe: 'principles 3 条 / errors 2 条 / ideas 1 条' };

// ══ R1：ENTRY_DIRS 是记忆目录白名单 ══════════════════════════
{
	check('R1 ENTRY_DIRS 是数组', Array.isArray(ENTRY_DIRS));
	check('R1 含 principles', ENTRY_DIRS.includes('principles'));
	check('R1 含 errors', ENTRY_DIRS.includes('errors'));
	check('R1 含 ideas', ENTRY_DIRS.includes('ideas'));
	// 不该包含 progress/handoff：那是流水，不是要整理的知识
	check('R1 不含 progress', !ENTRY_DIRS.includes('progress'));
	check('R1 不含 handoff', !ENTRY_DIRS.includes('handoff'));
}

// ══ R2：prompt 必须带上每条记忆的 idx ═══════════════════════
{
	// 设计约束（文件头注释写明）：模型不擅长原样复述标题，
	// 所以必须给每条一个序号当句柄。
	const prompt = buildReflectionPrompt(ENTRIES, STATS);
	check('R2 prompt 是字符串', typeof prompt === 'string' && prompt.length > 0);
	for (const e of ENTRIES) {
		check('R2 prompt 含 idx ' + e.idx, prompt.includes(String(e.idx)));
		check('R2 prompt 含标题「' + e.title + '」', prompt.includes(e.title));
	}
	check('R2 prompt 提到可用的操作', /drop|merge|reclassify/i.test(prompt),
		prompt.slice(0, 200));
}

// ══ R3：空输入不该抛错 ══════════════════════════════════════
{
	for (const bad of [[], null, undefined]) {
		let threw = false;
		try { buildReflectionPrompt(bad, STATS); } catch { threw = true; }
		check('R3 buildReflectionPrompt(' + String(bad) + ') 不抛错', !threw);
	}
}

// ══ R4：解析正常回复 ════════════════════════════════════════
{
	const reply = JSON.stringify({
		ops: [
			{ op: 'drop', idx: 1, reason: '过时了' },
			{ op: 'merge', keep: 2, absorb: 3, reason: '同一件事' },
		],
	});
	const r = parseReflectionOps(reply, ENTRIES);
	check('R4 解析出 2 条操作', r.ops.length === 2, 'got ' + r.ops.length);
	check('R4 无错误', r.error === undefined || r.error === null, String(r.error));
	check('R4 drop 操作正确', r.ops[0]?.op === 'drop' && r.ops[0]?.idx === 1);
	check('R4 merge 操作正确', r.ops[1]?.op === 'merge' && r.ops[1]?.keep === 2);
	check('R4 带上了理由', String(r.ops[0]?.reason ?? '').includes('过时'));
}

// ══ R5：模型回复脏了要能兜住 ════════════════════════════════
{
	// 没有 JSON
	const noJson = parseReflectionOps('我觉得都挺好的，不用改。', ENTRIES);
	check('R5 无 JSON 时返回空操作 + 错误', noJson.ops.length === 0, JSON.stringify(noJson.ops));
	check('R5 无 JSON 时有错误说明', typeof noJson.error === 'string' && noJson.error !== '');

	// JSON 坏了
	const badJson = parseReflectionOps('{"ops": [{"op": "drop"', ENTRIES);
	check('R5 坏 JSON 时返回空操作', badJson.ops.length === 0);
	check('R5 坏 JSON 时有错误说明', typeof badJson.error === 'string');

	// JSON 前后有噪音（模型常见行为：包在 ```json 里）
	const fenced = '```json\n{"ops":[{"op":"drop","idx":1,"reason":"x"}]}\n```';
	const rf = parseReflectionOps(fenced, ENTRIES);
	check('R5 能容忍代码围栏', rf.ops.length === 1, 'got ' + rf.ops.length);

	// 空输入
	for (const bad of ['', null, undefined]) {
		let threw = false;
		try { parseReflectionOps(bad, ENTRIES); } catch { threw = true; }
		check('R5 parseReflectionOps(' + String(bad) + ') 不抛错', !threw);
	}
}

// ══ R6：越界 / 重复的 idx 必须被丢弃 ════════════════════════
{
	// 设计约束：模型只能用给定的句柄，编造或重复用同一句柄都要丢掉——
	// 否则会对错条目动手，或对同一条应用两次操作。
	const reply = JSON.stringify({
		ops: [
			{ op: 'drop', idx: 99, reason: '不存在的序号' },   // 越界
			{ op: 'drop', idx: 1, reason: '第一次' },
			{ op: 'drop', idx: 1, reason: '重复用同一个序号' }, // 重复
		],
	});
	const r = parseReflectionOps(reply, ENTRIES);
	check('R6 越界 idx 被丢弃', !r.ops.some((o) => o.idx === 99),
		JSON.stringify(r.ops));
	check('R6 重复 idx 只用一次', r.ops.filter((o) => o.idx === 1).length === 1,
		JSON.stringify(r.ops));
	check('R6 只剩 1 条有效操作', r.ops.length === 1, 'got ' + r.ops.length);
}

// ══ R7：未知操作类型被忽略 ══════════════════════════════════
{
	const reply = JSON.stringify({
		ops: [
			{ op: 'destroy', idx: 1, reason: '没这个操作' },
			{ op: 'drop', idx: 2, reason: '正常' },
		],
	});
	const r = parseReflectionOps(reply, ENTRIES);
	check('R7 未知 op 被忽略', !r.ops.some((o) => o.op === 'destroy'), JSON.stringify(r.ops));
	check('R7 正常 op 仍生效', r.ops.some((o) => o.op === 'drop' && o.idx === 2));
}

// ══ R8：abstraction 相关解析也要能兜住脏输入 ════════════════
{
	check('R8 buildAbstractPrompt 是函数', typeof buildAbstractPrompt === 'function');
	check('R8 parseAbstractOps 是函数', typeof parseAbstractOps === 'function');

	let threw = false;
	try { buildAbstractPrompt(ENTRIES, STATS); } catch { threw = true; }
	check('R8 buildAbstractPrompt 正常输入不抛错', !threw);

	for (const bad of ['', null, undefined, '不是 JSON', '{"ops": [']) {
		let t = false;
		try {
			const r = parseAbstractOps(bad, ENTRIES);
			// 要么返回空数组/对象，要么返回带 error 的对象；不能抛
			check('R8 parseAbstractOps(' + JSON.stringify(bad) + ') 返回对象',
				r !== null && typeof r === 'object', 'got ' + typeof r);
		} catch { t = true; }
		check('R8 parseAbstractOps(' + JSON.stringify(bad) + ') 不抛错', !t);
	}
}

console.log('\n=== reflect 模块测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
