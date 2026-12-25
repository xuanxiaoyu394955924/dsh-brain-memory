/**
 * M5 注入侧逻辑的单元测试。
 */

import {
	lastUserText,
	injectionKey,
	decideInjection,
	insertAfterLastUser,
} from '../lib/inject.mjs';
import { renderInjection } from '../lib/retrieve.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
function eq(name, actual, expected) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	check(name, a === e, 'got ' + a + ' want ' + e);
}

const msg = (role, text, kind) => ({
	role,
	content: [{ type: 'text', text }],
	...(kind === undefined ? {} : { source: { kind } }),
});

// ── lastUserText ─────────────────────────────────────────────
{
	eq('取最后一条用户消息', lastUserText([msg('user', '第一句', 'user'), msg('user', '第二句', 'user')]), '第二句');
	eq('跳过助手消息', lastUserText([msg('user', '问题', 'user'), msg('assistant', '回答')]), '问题');
	eq('跳过插件噪音', lastUserText([
		msg('user', '真实问题', 'user'),
		msg('user', '上下文提醒', 'brain:context-reminder'),
		msg('user', '时间', 'time-context'),
	]), '真实问题');
	eq('跳过已注入的记忆', lastUserText([
		msg('user', '真实问题', 'user'),
		msg('user', '记忆参考', 'brain:memory-inject'),
	]), '真实问题');
	eq('无 source 当用户消息', lastUserText([msg('user', '现造的消息')]), '现造的消息');
	eq('全是噪音返回空', lastUserText([
		msg('user', '提醒', 'brain:context-reminder'),
		msg('user', '时间', 'time-context'),
	]), '');
	eq('空数组', lastUserText([]), '');
	eq('非数组', lastUserText(null), '');
	eq('空文本被跳过', lastUserText([msg('user', '   ', 'user')]), '');
}

// ── injectionKey ────────────────────────────────────────────
{
	const h1 = [{ entry: { id: 'p-a' } }, { entry: { id: 'p-b' } }];
	const h2 = [{ entry: { id: 'p-b' } }, { entry: { id: 'p-a' } }];
	eq('顺序无关', injectionKey(h1), injectionKey(h2));
	eq('键内容', injectionKey(h1), 'p-a,p-b');
	eq('无命中返回空', injectionKey([]), '');
	eq('非数组返回空', injectionKey(null), '');
	eq('缺 id 被跳过', injectionKey([{ entry: {} }, { entry: { id: 'p-x' } }]), 'p-x');
}

// ── decideInjection ─────────────────────────────────────────
{
	const hits = [{ entry: { id: 'p-a' } }];
	const base = { enabled: true, shadow: false, query: '压缩阈值', hits, lastKey: '' };

	eq('正常注入', decideInjection(base).inject, true);
	eq('正常 reason', decideInjection(base).reason, 'ok');

	eq('总开关关', decideInjection({ ...base, enabled: false }).reason, 'disabled');
	eq('总开关关不注入', decideInjection({ ...base, enabled: false }).inject, false);

	eq('无 query', decideInjection({ ...base, query: '' }).reason, 'noQuery');
	eq('无命中', decideInjection({ ...base, hits: [] }).reason, 'noHits');

	// 影子模式：记账但不注入
	const shadow = decideInjection({ ...base, shadow: true });
	eq('影子不注入', shadow.inject, false);
	eq('影子 reason', shadow.reason, 'shadow');
	check('影子仍算出去重键', shadow.key !== '');

	// 同一批命中不重复注入
	const first = decideInjection(base);
	const again = decideInjection({ ...base, lastKey: first.key });
	eq('重复命中不注入', again.inject, false);
	eq('重复 reason', again.reason, 'duplicate');

	// 命中集合变了 → 允许注入
	const other = decideInjection({ ...base, hits: [{ entry: { id: 'p-z' } }], lastKey: first.key });
	eq('命中变化允许注入', other.inject, true);
}

// ── 注入位置：必须插在末尾，不能插在中间 ─────────────────────
{
	// 为什么是末尾而不是「最后一条 user 之后」：
	//   1. 插在中间会让 user 之后所有消息位次后移，工具调用与结果的紧邻关系也变
	//   2. 不打断 tool 调用配对校验（宿主会校验 tool call 必须紧跟 tool result）
	//
	// 注意：**插入位置不影响会不会落库**。宿主收到 pre-step 的 decision 后，
	// 会把 decision.messages 整批追加进会话日志，与位置无关。
	const messages = [
		msg('user', '问题', 'user'),
		msg('assistant', '思考'),
		msg('user', '追问', 'user'),
		msg('assistant', '再思考'),
	];
	const injected = msg('user', '记忆参考', 'brain:memory-inject');
	const out = insertAfterLastUser(messages, injected);

	eq('长度 +1', out.length, messages.length + 1);
	eq('注入消息在末尾', out[out.length - 1].content[0].text, '记忆参考');
	// 关键：原有消息位次一个都不能变，否则前缀断掉
	eq('原有消息位次不变 0', out[0].content[0].text, '问题');
	eq('原有消息位次不变 1', out[1].content[0].text, '思考');
	eq('原有消息位次不变 2', out[2].content[0].text, '追问');
	eq('原有消息位次不变 3', out[3].content[0].text, '再思考');
	check('不修改原数组', messages.length === 4);

	// 空数组
	{
		const r = insertAfterLastUser([], injected);
		eq('空数组也能插入', r.length, 1);
	}
	// 无用户消息（纯工具续跑的 step）：仍然要能注入
	{
		const noUser = [msg('assistant', '只有助手')];
		const r = insertAfterLastUser(noUser, injected);
		eq('无用户消息时也能注入', r.length, 2);
		eq('无用户消息时注入在末尾', r[1].content[0].text, '记忆参考');
	}
	// 非数组原样返回
	eq('非数组原样返回', insertAfterLastUser(null, injected), null);

	// 前缀保持性：插入后的前 N 条必须与原数组逐条相同
	{
		let same = true;
		for (let i = 0; i < messages.length; i++) {
			if (JSON.stringify(out[i]) !== JSON.stringify(messages[i])) { same = false; break; }
		}
		check('原有前缀逐条不变（缓存命中的前提）', same);
	}
}

// ── 注入文本预算 ────────────────────────────────────────────
{
	const hits = [
		{ entry: { id: 'p-a', kind: 'solution', claim: 'A'.repeat(200) }, coverage: 0.9 },
		{ entry: { id: 'p-b', kind: 'failure', claim: 'B'.repeat(200) }, coverage: 0.8 },
		{ entry: { id: 'p-c', kind: 'rationale', claim: 'C'.repeat(200) }, coverage: 0.7 },
	];
	const text = renderInjection(hits, { maxChars: 800, maxItems: 3 });
	check('注入不超预算', text.length <= 820, 'got ' + text.length);
	check('注入含头部说明', text.includes('[记忆参考]'));
	check('注入含免责', text.includes('无关请忽略'));
}

// ── 端到端：query → 检索 → 渲染 → 决策 ──────────────────────
{
	// 用内存索引模拟一次完整链路，验证各段能串起来
	const { MemoryIndex, scoreByCoverage } = await import('../lib/retrieve.mjs');
	const idx = new MemoryIndex().build([
		{ id: 'p-1', claim: '压缩阈值是 0.54，超过就触发压缩', kind: 'rationale', importance: 8 },
		{ id: 'p-2', claim: '会话文件由多个 zstd 帧拼接', kind: 'solution', importance: 8 },
	]);
	const messages = [msg('user', '压缩阈值是多少', 'user')];
	const query = lastUserText(messages);
	const hits = scoreByCoverage(idx, query, { limit: 3 });
	const verdict = decideInjection({ enabled: true, shadow: false, query, hits, lastKey: '' });
	const text = renderInjection(hits, { maxChars: 800 });

	check('端到端有 query', query === '压缩阈值是多少');
	check('端到端有命中', hits.length > 0);
	check('端到端决定注入', verdict.inject === true);
	check('端到端文本含结论', text.includes('0.54'));
}

// ── 话题交替时不重复注入（recentKeys 数组）──────────────────
{
	// 只存最近一次 key 时，A→B→A 交替会让 A 的记忆被重复注入。
	// 下面是模拟（不是真实观测）：6 步序列里 A 出现 3 次，
	// 旧实现会把 3 次全部注入，多占三份上下文。
	const hitsA = [{ entry: { id: 'p-a' } }];
	const hitsB = [{ entry: { id: 'p-b' } }];
	const hitsC = [{ entry: { id: 'p-c' } }];

	const seq = [['A', hitsA], ['B', hitsB], ['A', hitsA], ['B', hitsB], ['A', hitsA], ['C', hitsC]];
	let recent = [];
	let injected = 0;
	const log = [];
	for (const [name, hits] of seq) {
		const d = decideInjection({ enabled: true, shadow: false, query: name, hits, recentKeys: recent });
		if (d.inject) {
			injected++;
			recent = [...recent.filter((k) => k !== d.key), d.key].slice(-5);
		}
		log.push(name + ':' + (d.inject ? 'inject' : d.reason));
	}

	eq('ALT 交替话题只注入 3 次（A/B/C 各一次）', injected, 3);
	eq('ALT 第二次 A 被拦为 duplicate', log[2], 'A:duplicate');
	eq('ALT 第二次 B 被拦为 duplicate', log[3], 'B:duplicate');
	eq('ALT 新话题 C 能注入', log[5], 'C:inject');

	// 单值形式（旧调用）仍然工作
	{
		const d = decideInjection({ enabled: true, shadow: false, query: 'q', hits: hitsA, lastKey: 'p-a' });
		eq('ALT 单值 lastKey 仍能判重', d.reason, 'duplicate');
	}
	// 数组里不含该键时能注入
	{
		const d = decideInjection({ enabled: true, shadow: false, query: 'q', hits: hitsA, recentKeys: ['p-x', 'p-y'] });
		eq('ALT 不在最近列表里则注入', d.inject, true);
	}
	// recentKeys 非数组时的容错
	{
		const d = decideInjection({ enabled: true, shadow: false, query: 'q', hits: hitsA, recentKeys: 'oops' });
		eq('ALT recentKeys 非数组仍能注入', d.inject, true);
	}
}

// ── 注入状态不能无界增长（内存泄漏回归）────────────────────
{
	const fs = await import('node:fs');
	const path = await import('node:path');
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');

	// lastInjectedKey 存数组：话题交替时要能记住多批，不能只留最近一次
	check('MEM lastInjectedKey 存的是数组（不是单值）',
		/recentKeys: lastInjectedKey\.get\(sid\) \?\? \[\]/.test(src),
		'存单值会让 A→B→A 重复注入');

	// 每次写入后必须 trim
	check('MEM lastInjectedKey 写入后有 trimMap',
		/lastInjectedKey\.set\(sid, next\);[\s\S]{0,120}trimMap\(lastInjectedKey\)/.test(src));

	// restrictHandles 持有整个 agent 对象，必须 trim
	// 判据要严：trimMap(restrictHandles) 必须出现在 set 之后**同一段代码里**，
	// 且中间不能有别的 return / continue 提前跳走。
	{
		const setAt = src.indexOf('restrictHandles.set(sid, entry)');
		check('MEM 能找到 restrictHandles.set', setAt >= 0);
		if (setAt >= 0) {
			// 只看到下一个空行或右花括号为止，避免匹配到远处无关的调用
			const window = src.slice(setAt, setAt + 400);
			const trimmed = window.split(/\n\s*\n/)[0]; // 第一段（到空行为止）
			check('MEM restrictHandles 写入后紧邻 trimMap',
				/trimMap\(restrictHandles\)/.test(trimmed),
				'取到的片段：' + JSON.stringify(trimmed.slice(0, 200)));
		}
	}

	// 所有 module 级 Map/Set 要么有 trim 要么有 delete
	{
		const containers = [...src.matchAll(/^const ([\w$]+) = new (Map|Set)\(\);/gm)].map((m) => m[1]);
		check('MEM 能找到 module 级容器', containers.length >= 8, 'got ' + containers.length);
		const leaky = containers.filter((n) => {
			const hasTrim = new RegExp('trimMap\\(' + n + '\\)').test(src);
			const hasDelete = new RegExp(n + '\\.delete\\(').test(src);
			const hasClear = new RegExp(n + '\\.clear\\(').test(src);
			return !hasTrim && !hasDelete && !hasClear;
		});
		check('MEM 没有无界增长的容器', leaky.length === 0,
			'无任何清理：' + leaky.join(', '));
	}
}

console.log('\n=== M5 inject 测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
