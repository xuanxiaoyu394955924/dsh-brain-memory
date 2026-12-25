/**
 * LLM 重排的单元测试。
 */

import {
	queryFingerprint,
	buildRerankPrompt,
	parseRerankOutput,
	applyCachedRerank,
	rememberRerank,
	clearRerankCache,
	rerank,
	rerankForInjection,
} from '../lib/rerank.mjs';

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

const mk = (id, claim, kind = 'solution') => ({ entry: { id, claim, kind } });

// ── queryFingerprint ────────────────────────────────────────
{
	eq('相同查询指纹相同', queryFingerprint('压缩阈值'), queryFingerprint('压缩阈值'));
	eq('标点差异不影响', queryFingerprint('压缩阈值'), queryFingerprint('压缩阈值？？'));
	eq('空格差异不影响', queryFingerprint('压缩 阈值'), queryFingerprint('压缩阈值'));
	eq('不同查询指纹不同', queryFingerprint('压缩阈值') === queryFingerprint('会话索引'), false);
	eq('空串有稳定指纹', queryFingerprint(''), queryFingerprint(''));
	check('null 不抛错', typeof queryFingerprint(null) === 'string');
	// 只取前 200 字：超长查询的尾巴不影响指纹
	{
		const a = 'A'.repeat(200) + 'X'.repeat(100);
		const b = 'A'.repeat(200) + 'Y'.repeat(100);
		eq('超长查询只看前 200 字', queryFingerprint(a), queryFingerprint(b));
	}
}

// ── buildRerankPrompt ──────────────────────────────────────
{
	const cands = [mk('p-1', '压缩阈值是 0.54'), mk('p-2', '会话文件多帧拼接')];
	const prompt = buildRerankPrompt('压缩阈值是多少', cands);

	check('提示词含用户问题', prompt.includes('压缩阈值是多少'));
	check('提示词含候选 1', prompt.includes('1. [solution] 压缩阈值是 0.54'));
	check('提示词含候选 2', prompt.includes('2. [solution] 会话文件多帧拼接'));
	check('提示词要求编号输出', prompt.includes('只输出相关条目的编号'));
	check('提示词说明 NONE', prompt.includes('NONE'));
	check('提示词强调宁缺勿滥', prompt.includes('宁缺勿滥'));
	check('提示词禁止解释', prompt.includes('不要输出任何解释'));
	// 不该出现 id（模型容易抄错哈希）
	check('提示词不含内部 id', !prompt.includes('p-1'));

	// 空候选也能构造
	check('空候选不抛错', typeof buildRerankPrompt('q', []) === 'string');
	check('非数组不抛错', typeof buildRerankPrompt('q', null) === 'string');
}

// ── parseRerankOutput ──────────────────────────────────────
{
	eq('标准逗号分隔', parseRerankOutput('1,3', 5), [0, 2]);
	eq('中文顿号', parseRerankOutput('1、2', 5), [0, 1]);
	eq('方括号', parseRerankOutput('[2, 4]', 5), [1, 3]);
	eq('空格分隔', parseRerankOutput('1 2 3', 5), [0, 1, 2]);
	eq('NONE 返回空', parseRerankOutput('NONE', 5), []);
	eq('none 小写', parseRerankOutput('none', 5), []);
	eq('空串返回空', parseRerankOutput('', 5), []);
	eq('null 返回空', parseRerankOutput(null, 5), []);
	eq('越界被过滤', parseRerankOutput('1,99', 5), [0]);
	eq('0 被过滤（1-based）', parseRerankOutput('0,1', 5), [0]);
	eq('重复被去重', parseRerankOutput('1,1,1', 5), [0]);
	eq('最多 3 个', parseRerankOutput('1,2,3,4,5', 5), [0, 1, 2]);
	eq('带解释文字也能抽', parseRerankOutput('相关的有：1 和 3 这两条。理由略', 5), [0, 2]);
	eq('count 为 0 返回空', parseRerankOutput('1,2', 0), []);
	eq('count 非数字返回空', parseRerankOutput('1,2', 'x'), []);
}

// ── rerank ─────────────────────────────────────────────────
{
	clearRerankCache();
	const cands = [mk('p-1', 'A'), mk('p-2', 'B'), mk('p-3', 'C')];

	// 正常
	{
		const r = await rerank(async () => '2', 'q', cands);
		eq('正常 ok', r.ok, true);
		eq('正常选中第 2 条', r.picked.length, 1);
		eq('选中的是 p-2', r.picked[0].entry.id, 'p-2');
	}

	// NONE
	{
		const r = await rerank(async () => 'NONE', 'q', cands);
		eq('NONE 时 ok', r.ok, true);
		eq('NONE 时无选中', r.picked.length, 0);
	}

	// 模型抛错：应该 ok=false 且不退化
	{
		const r = await rerank(async () => { throw new Error('down'); }, 'q', cands);
		eq('模型抛错 ok=false', r.ok, false);
		eq('模型抛错不返回全部候选', r.picked.length, 0);
		check('模型抛错带 error', String(r.error).includes('down'));
	}

	// 没有 callModel
	{
		const r = await rerank(undefined, 'q', cands);
		eq('没有 callModel ok=false', r.ok, false);
		eq('没有 callModel error', r.error, 'callModelMissing');
	}

	// 空候选：不该调模型
	{
		let called = false;
		const r = await rerank(async () => { called = true; return '1'; }, 'q', []);
		eq('空候选 ok', r.ok, true);
		eq('空候选不调模型', called, false);
	}

	// maxCandidates 截断
	{
		let seen = '';
		const many = Array.from({ length: 30 }, (_, i) => mk('p-' + i, '内容' + i));
		await rerank(async (p) => { seen = p; return '1'; }, 'q', many, { maxCandidates: 5 });
		check('只把前 5 条给模型', seen.includes('5. ') && !seen.includes('6. '));
	}
}

// ── 缓存 ───────────────────────────────────────────────────
{
	clearRerankCache();
	const cands = [mk('p-1', 'A'), mk('p-2', 'B')];

	// 没缓存时 undefined
	eq('无缓存返回 undefined', applyCachedRerank('s1', 'q', cands), undefined);

	// 存后能取
	rememberRerank('s1', '压缩阈值', [cands[1]]);
	{
		const got = applyCachedRerank('s1', '压缩阈值', cands);
		eq('缓存命中返回数组', Array.isArray(got), true);
		eq('缓存命中挑出正确条目', got.length, 1);
		eq('挑出 p-2', got[0].entry.id, 'p-2');
	}

	// 查询不同则缓存不命中
	eq('查询不同不命中', applyCachedRerank('s1', '完全不同的查询', cands), undefined);

	// 不同会话互不干扰
	eq('不同会话不命中', applyCachedRerank('s2', '压缩阈值', cands), undefined);

	// 存空选中：表示「一条都不相关」
	rememberRerank('s3', 'q', []);
	{
		const got = applyCachedRerank('s3', 'q', cands);
		eq('存空选中返回空数组', got, []);
	}

	// 清缓存
	clearRerankCache();
	eq('清缓存后不命中', applyCachedRerank('s1', '压缩阈值', cands), undefined);
}

// ── rerankForInjection：sync 模式 ──────────────────────────
{
	clearRerankCache();
	const cands = [mk('p-1', 'A'), mk('p-2', 'B')];

	{
		const r = await rerankForInjection({
			callModel: async () => '2',
			sessionId: 's1',
			query: 'q',
			candidates: cands,
			mode: 'sync',
		});
		eq('sync 模式 applied', r.applied, true);
		eq('sync 模式 mode', r.mode, 'sync');
		eq('sync 模式选中 p-2', r.picked[0].entry.id, 'p-2');
	}

	// sync 失败时返回原始候选（不退化成空）
	{
		const r = await rerankForInjection({
			callModel: async () => { throw new Error('x'); },
			sessionId: 's2',
			query: 'q',
			candidates: cands,
			mode: 'sync',
		});
		eq('sync 失败 applied=false', r.applied, false);
		eq('sync 失败退回原始候选', r.picked.length, cands.length);
	}
}

// ── rerankForInjection：async 模式 ─────────────────────────
{
	clearRerankCache();
	const cands = [mk('p-1', 'A'), mk('p-2', 'B')];

	// 第一次没有缓存：先用原始候选，后台跑 rerank
	{
		const r = await rerankForInjection({
			callModel: async () => '2',
			sessionId: 's1',
			query: '压缩阈值',
			candidates: cands,
			mode: 'async',
		});
		eq('async 首次 applied=false', r.applied, false);
		eq('async 首次返回原始候选', r.picked.length, cands.length);
		// 等后台的 promise 落地
		await new Promise((res) => setTimeout(res, 20));
	}

	// 第二次同样查询：应该用上缓存
	{
		const r = await rerankForInjection({
			callModel: async () => '2',
			sessionId: 's1',
			query: '压缩阈值',
			candidates: cands,
			mode: 'async',
		});
		eq('async 二次 applied=true', r.applied, true);
		eq('async 二次用上缓存', r.picked.length, 1);
		eq('async 二次选中 p-2', r.picked[0].entry.id, 'p-2');
	}

	// 查询变了：缓存不命中，回到原始候选
	{
		const r = await rerankForInjection({
			callModel: async () => '1',
			sessionId: 's1',
			query: '完全不同的查询',
			candidates: cands,
			mode: 'async',
		});
		eq('async 查询变化 applied=false', r.applied, false);
		eq('async 查询变化返回原始候选', r.picked.length, cands.length);
	}
}

// ── async 模式不阻塞 ───────────────────────────────────────
{
	clearRerankCache();
	const cands = [mk('p-1', 'A')];
	// 模型很慢（100ms），但 async 模式应该立即返回
	const t0 = Date.now();
	const r = await rerankForInjection({
		callModel: () => new Promise((res) => setTimeout(() => res('1'), 100)),
		sessionId: 'slow',
		query: 'q',
		candidates: cands,
		mode: 'async',
	});
	const elapsed = Date.now() - t0;
	eq('async 立即返回', r.applied, false);
	check('async 不被模型阻塞', elapsed < 50, '耗时 ' + elapsed + 'ms');
}

// ── 关键：rerank 能过滤掉词频误命中的噪音 ─────────────────
{
	clearRerankCache();
	// 模拟真实场景：词频检索给出 3 条，其中 2 条是噪音
	const cands = [
		mk('p-noise1', '我的文档乱码，用了两次就没电'),
		mk('p-right', '压缩阈值 0.54 由 dsh-compaction-tuner 管理'),
		mk('p-noise2', '最近文件丢失，页面加载不出来'),
	];
	// 模型正确判断只选第 2 条
	const r = await rerank(async () => '2', '压缩阈值是多少', cands);
	eq('rerank 过滤掉噪音', r.picked.length, 1);
	eq('rerank 保留正确条目', r.picked[0].entry.id, 'p-right');
}

// ── 超时保护：模型挂住不能卡死 pre-step ────────────────────
{
	clearRerankCache();
	const cands = [mk('p-1', 'A'), mk('p-2', 'B'), mk('p-3', 'C')];

	// sync 模式 + 永不返回的模型 → 必须在超时后返回
	{
		const t0 = Date.now();
		const r = await rerankForInjection({
			callModel: () => new Promise(() => {}),
			sessionId: 'hang',
			query: 'q',
			candidates: cands,
			mode: 'sync',
			timeoutMs: 300,
		});
		const elapsed = Date.now() - t0;
		eq('T1 sync 超时 applied=false', r.applied, false);
		eq('T1 sync 超时 error=timeout', r.error, 'timeout');
		eq('T1 sync 超时退回原始候选', r.picked.length, 3);
		check('T1 sync 超时在 1 秒内返回', elapsed < 1000, '耗时 ' + elapsed + 'ms');
	}

	// 正常路径不受超时影响
	{
		const r = await rerankForInjection({
			callModel: async () => '2',
			sessionId: 'ok',
			query: 'q',
			candidates: cands,
			mode: 'sync',
			timeoutMs: 300,
		});
		eq('T2 正常路径仍生效', r.applied, true);
		eq('T2 正常路径选中 1 条', r.picked.length, 1);
	}

	// 模型抛错也走 fallback（不是挂住）
	{
		const r = await rerankForInjection({
			callModel: async () => { throw new Error('boom'); },
			sessionId: 'err',
			query: 'q',
			candidates: cands,
			mode: 'sync',
			timeoutMs: 300,
		});
		eq('T3 模型抛错 applied=false', r.applied, false);
		check('T3 模型抛错带 error', String(r.error).includes('boom'));
		eq('T3 模型抛错退回原始候选', r.picked.length, 3);
	}

	// async 模式挂住不影响返回
	{
		const t0 = Date.now();
		const r = await rerankForInjection({
			callModel: () => new Promise(() => {}),
			sessionId: 'hang2',
			query: 'q',
			candidates: cands,
			mode: 'async',
			timeoutMs: 300,
		});
		const elapsed = Date.now() - t0;
		check('T4 async 挂住不阻塞', elapsed < 100, '耗时 ' + elapsed + 'ms');
		eq('T4 async 首次 applied=false', r.applied, false);
	}
}

console.log('\n=== LLM 重排测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
