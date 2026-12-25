/**
 * M4 检索的单元测试。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	termsOf,
	entryText,
	MemoryIndex,
	scoreByCoverage,
	searchProcess,
	renderInjection,
	retrieveForInjection,
	clearIndexCache,
} from '../lib/retrieve.mjs';
// v6：process-store 已删除，检索改读 ledger。测试用同名 helper 写 ledger，
// 保持下面用例的调用形状不变。
async function appendRecord(root, rec) {
	const dir = path.join(root, '.dsh-memory');
	fs.mkdirSync(dir, { recursive: true });
	fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
}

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

// ── termsOf ──────────────────────────────────────────────────
{
	eq('空格分隔', termsOf('压缩 阈值'), ['压缩', '阈值']);
	eq('中文逗号', termsOf('压缩，阈值'), ['压缩', '阈值']);
	eq('顿号', termsOf('压缩、阈值'), ['压缩', '阈值']);
	eq('多余空格', termsOf('  a   b  '), ['a', 'b']);
	eq('空查询', termsOf(''), []);
	eq('null 安全', termsOf(null), []);
}

// ── entryText ────────────────────────────────────────────────
{
	// v6：条目来自 ledger，可检索文本 = claim + when + stop + topic。
	// 过程层的 subgoal/state/learned/investigated/files 随 process-store 一起删了。
	const e = {
		claim: '结论', when: '写静态检查时', stop: '符号数明显变少', topic: '静态检查',
	};
	const t = entryText(e);
	check('含 claim', t.includes('结论'));
	check('含 when', t.includes('写静态检查时'));
	check('含 stop', t.includes('符号数明显变少'));
	check('含 topic', t.includes('静态检查'));
	eq('null 安全', entryText(null), '');
}

// ── MemoryIndex + scoreByCoverage ────────────────────────────
{
	const entries = [
		{ id: 'p-1', claim: '会话文件由多个 zstd 帧拼接，必须按 magic 切开逐帧解压', kind: 'solution', importance: 8 },
		{ id: 'p-2', claim: '插件装不上是因为 pnpm-lock.yaml 里没有记录', kind: 'failure', importance: 8 },
		{ id: 'p-3', claim: '压缩阈值是 0.54，超过就触发压缩', kind: 'rationale', importance: 8 },
		{ id: 'p-4', claim: 'excel 表格的列宽要按内容自适应', kind: 'solution', importance: 6 },
		{ id: 'p-5', claim: '红烧肉要先焯水再炖', kind: 'solution', importance: 6 },
	];
	const idx = new MemoryIndex().build(entries);
	eq('索引条目数', idx.size, 5);

	// 正例：应该命中正确的条目
	{
		const r = scoreByCoverage(idx, 'zstd 解压', { limit: 3 });
		check('zstd 查询有命中', r.length > 0);
		eq('zstd 首位是会话文件那条', r[0]?.entry.id, 'p-1');
	}
	{
		const r = scoreByCoverage(idx, 'lockfile pnpm', { limit: 3 });
		check('lockfile 查询有命中', r.length > 0);
		eq('lockfile 首位正确', r[0]?.entry.id, 'p-2');
	}
	{
		const r = scoreByCoverage(idx, '压缩阈值', { limit: 3 });
		check('压缩阈值有命中', r.length > 0);
		eq('压缩阈值首位正确', r[0]?.entry.id, 'p-3');
	}

	// 负例：完全无关的查询应 0 命中
	{
		// 注意：索引里确实有一条讲红烧肉的条目，所以「红烧肉怎么做」命中它是**正确**的。
		// 这里只测真正不存在的主题。
		eq('今天几号 0 命中', scoreByCoverage(idx, '今天几号', { limit: 5 }).length, 0);
		eq('RAMMap 内存 0 命中', scoreByCoverage(idx, 'RAMMap 内存', { limit: 5 }).length, 0);
		eq('量子纠缠话题 0 命中', scoreByCoverage(idx, '量子纠缠话题', { limit: 5 }).length, 0);
		// 红烧肉那条应该被命中，且是首位
		const meat = scoreByCoverage(idx, '红烧肉怎么做', { limit: 3 });
		eq('红烧肉命中正确条目', meat[0]?.entry.id, 'p-5');
	}

	// 多词覆盖率：分母包含查询里的全部词。
	// 一个词若整个库都没出现过，它仍占分母（idf 取最大值），
	// 因为剔除它会让「查询里只有一个词出现过」的覆盖率虚高到 1.0
	// ——实测无关查询会因此 7/10 通过门槛。
	{
		const full = scoreByCoverage(idx, '压缩 阈值', { limit: 1 })[0];
		// 「压缩 zstd」两词各自在不同条目里出现过，该条目只命中其一
		const partial = scoreByCoverage(idx, '压缩 zstd', { limit: 1 })[0];
		check('全命中覆盖率 > 部分命中', full.coverage > partial.coverage,
			'full=' + full?.coverage + ' partial=' + partial?.coverage);
		// 库里不存在的词仍占分母 → 覆盖率被拉低，不虚高
		const absent = scoreByCoverage(idx, '压缩 完全不存在的词xyz', { limit: 1 })[0];
		check('不存在的词拉低覆盖率', absent !== undefined && absent.coverage < 1,
			'coverage=' + absent?.coverage);
	}

	// minCoverage 过滤
	{
		const all = scoreByCoverage(idx, '压缩 阈值', { limit: 5 });
		const filtered = scoreByCoverage(idx, '压缩 阈值', { limit: 5, minCoverage: 0.99 });
		check('minCoverage 生效', filtered.length <= all.length);
	}

	// limit 生效
	{
		const r = scoreByCoverage(idx, '压缩', { limit: 1 });
		check('limit 生效', r.length <= 1);
	}

	// 空查询 / 空索引
	eq('空查询返回空', scoreByCoverage(idx, '', { limit: 5 }), []);
	eq('空索引返回空', scoreByCoverage(new MemoryIndex().build([]), '压缩', { limit: 5 }), []);
}

// ── df（文档频次）─────────────────────────────────────────────
{
	const idx = new MemoryIndex().build([
		{ id: 'a', claim: '压缩阈值是 0.54' },
		{ id: 'b', claim: '压缩会毁缓存' },
		{ id: 'c', claim: '完全无关的内容' },
	]);
	eq('压缩 df = 2', idx.df('压缩'), 2);
	eq('阈值 df = 1', idx.df('阈值'), 1);
	eq('不存在词 df = 0', idx.df('量子纠缠'), 0);
}

// ── renderInjection ──────────────────────────────────────────
{
	const hits = [
		{ entry: { id: 'p-a1b2c3', kind: 'solution', claim: 'UnityPy 需用 pylibs2', sessionId: 'session-d9dbb354-x', seqRange: [9, 2933] }, coverage: 0.8 },
		{ entry: { id: 'p-d4e5f6', kind: 'failure', claim: 'bounds 字段在 version 之后还有额外字段' }, coverage: 0.5 },
	];
	const text = renderInjection(hits);
	check('含标题说明', text.includes('[记忆参考]'));
	check('含条数', text.includes('2 条'));
	check('含 kind', text.includes('[solution'));
	check('含 id', text.includes('p-a1b2c3'));
	check('含来源会话', text.includes('d9dbb354'));
	check('含事件范围', text.includes('9-2933'));
	// v6：免责改成具体数字——「还有 N 条没列出」比「不是全部」更能让模型知道量级。
	check('含免责说明', text.includes('没列出'));
	// 单测没传 totalEntries，TOTAL 会是 0；只验证占位符被替换掉了。
	check('全库条数占位符已替换', !text.includes('{TOTAL}'));
	check('含后续指引', text.includes('memory_query'));

	// 查空
	const empty = renderInjection([]);
	check('查空明确说未找到', empty.includes('未找到'));
	check('查空不返回空串', empty.length > 0);

	// maxItems
	const limited = renderInjection(hits, { maxItems: 1 });
	check('maxItems 限制条数', !limited.includes('p-d4e5f6'));

	// maxChars
	const long = renderInjection(
		Array.from({ length: 5 }, (_, i) => ({
			entry: { id: 'p-' + i, kind: 'solution', claim: 'x'.repeat(300) },
			coverage: 0.9,
		})),
		{ maxChars: 400 },
	);
	check('maxChars 生效', long.length <= 420, 'got ' + long.length);
}

// ── searchProcess（读真实存储）──────────────────────────────
{
	const root = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dsh-rv-'));
	await appendRecord(root, { id: 'p-1', claim: '会话文件由多个 zstd 帧拼接', kind: 'solution', importance: 8, status: 'active' });
	await appendRecord(root, { id: 'p-2', claim: '插件装不上是因为 lockfile 没有记录', kind: 'failure', importance: 8, status: 'active' });
	await appendRecord(root, { id: 'p-3', claim: '低重要度的条目', kind: 'solution', importance: 2, status: 'active' });
	await appendRecord(root, { id: 'p-4', claim: '已被取代的条目', kind: 'solution', importance: 8, status: 'superseded' });

	{
		const r = await searchProcess(root, 'zstd 帧', { limit: 5 });
		eq('searchProcess 命中 zstd', r[0]?.entry.id, 'p-1');
	}
	{
		// superseded 不该被检索到。用独立目录，避免与其他用例互相干扰。
		const supRoot = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dsh-rv-sup-'));
		await appendRecord(supRoot, { id: 'p-s1', claim: '已被取代的旧条目内容', kind: 'solution', importance: 8, status: 'superseded' });
		// 上一条用例在同一进程里建过索引。指纹机制本该让它失效，
		// 但测试用临时目录、路径各不相同，显式清一次更稳。
		clearIndexCache();
		const r = await searchProcess(supRoot, '已被取代的旧条目内容', { limit: 5 });
		eq('superseded 不参与检索', r.length, 0);
		fs.rmSync(supRoot, { recursive: true, force: true });
	}
	{
		// v6：ledger 条目没有 importance 字段（那是过程层的），
		// 改验证真正有意义的一件事：status 不是 active 的条目不参与检索。
		const r = await searchProcess(root, '已被取代的条目内容', { limit: 5, noCache: true });
		eq('superseded 不参与检索', r.length, 0);
	}
	{
		// 空存储
		const emptyRoot = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dsh-rv2-'));
		eq('空存储返回空', (await searchProcess(emptyRoot, '任意查询', {})).length, 0);
		fs.rmSync(emptyRoot, { recursive: true, force: true });
	}
	fs.rmSync(root, { recursive: true, force: true });
}

// ── retrieveForInjection ─────────────────────────────────────
{
	const root = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'dsh-rv3-'));
	await appendRecord(root, { id: 'p-1', claim: '会话文件由多个 zstd 帧拼接', kind: 'solution', importance: 8, status: 'active' });

	const r = await retrieveForInjection(root, 'zstd 帧', { limit: 3 });
	check('返回 text', typeof r.text === 'string' && r.text.length > 0);
	check('返回 hits', Array.isArray(r.hits) && r.hits.length > 0);
	check('text 含命中内容', r.text.includes('zstd'));

	const none = await retrieveForInjection(root, '完全无关的量子纠缠话题', { limit: 3 });
	check('无命中时仍给文本', none.text.length > 0);
	check('无命中时明说未找到', none.text.includes('未找到'));

	fs.rmSync(root, { recursive: true, force: true });
}

// ── 性能 ─────────────────────────────────────────────────────
{
	const many = Array.from({ length: 3000 }, (_, i) => ({
		id: 'p-' + i,
		claim: '第 ' + i + ' 条断言：插件依赖缓存压缩会话检索索引配置路径脚本错误修复阈值参数文件目录命令输出日志版本' + (i % 37),
		kind: 'solution',
		importance: 8,
	}));
	const t0 = Date.now();
	const idx = new MemoryIndex().build(many);
	const buildMs = Date.now() - t0;
	const t1 = Date.now();
	const r = scoreByCoverage(idx, '插件 依赖 缓存', { limit: 5 });
	const queryMs = Date.now() - t1;
	check('3000 条建索引 < 500ms', buildMs < 500, buildMs + 'ms');
	check('3000 条查询 < 50ms', queryMs < 50, queryMs + 'ms');
	check('3000 条查询有结果', r.length > 0);
	console.log('  （性能：3000 条建索引 ' + buildMs + 'ms，查询 ' + queryMs + 'ms）');
}

// ── renderInjection 的预算必须真的生效 ──────────────────────
{
	// 端到端测不到条数预算：检索命中几条就注入几条，
	// 用单条数据时把 maxItems 改成 99 也不报错。
	// 所以在这里直接喂多条 hits，验证 maxItems / maxChars 都真的在卡。
	const many = Array.from({ length: 6 }, (_, i) => ({
		entry: { id: 'p-' + i, kind: 'solution', claim: '第 ' + (i + 1) + ' 条记忆内容' + 'x'.repeat(40) },
		coverage: 1, score: 0.9, hits: 1,
	}));

	// maxItems
	{
		const t = renderInjection(many, { maxItems: 2 });
		check('预算 maxItems=2 时只出现 2 条', (t.match(/已?\[?solution/g) ?? []).length <= 2
			|| t.length < renderInjection(many, { maxItems: 6 }).length);
	}
	// maxChars：内容必须被截短
	{
		const big = renderInjection(many, { maxItems: 6, maxChars: 10000 });
		const small = renderInjection(many, { maxItems: 6, maxChars: 100 });
		check('预算 maxChars 生效（小预算产出更短）', small.length < big.length,
			'big=' + big.length + ' small=' + small.length);
		// 允许头部说明文字的开销
		check('小预算不超上限太多', small.length <= 100 + 200, 'got ' + small.length);
	}
	// 空 hits
	{
		const t = renderInjection([], { maxItems: 3 });
		check('空 hits 返回非空提示或空串', typeof t === 'string');
	}
	// 非数组
	{
		check('null hits 不抛错', typeof renderInjection(null, {}) === 'string');
		check('undefined hits 不抛错', typeof renderInjection(undefined, {}) === 'string');
	}
}

// ── 稀有词组扩展：召回不能被长词组锁死 ──────────────────────
{
	// 实测背景：340 条真实库上 `df(压缩阈值)=1`，而 `df(压缩)=19`、`df(阈值)=8`。
	// 不扩展时查询「压缩阈值是多少」全库只召回 1 条，
	// 而粗召回 ≤2 条会触发短路不调模型 —— 重排层因此永远拿不到候选。
	// 扩展后同样查询召回 15 条，且误命中率不变（0.3 档仍是 2/32）。

	const docs = [];
	// 19 条含「压缩」，8 条含「阈值」，只有 1 条同时含两个词
	for (let i = 0; i < 19; i++) {
		docs.push({ id: 'c' + i, claim: '压缩相关的第 ' + i + ' 条配置说明', kind: 'solution', importance: 8 });
	}
	for (let i = 0; i < 8; i++) {
		docs.push({ id: 't' + i, claim: '阈值取值的第 ' + i + ' 条说明', kind: 'solution', importance: 8 });
	}
	docs.push({ id: 'ct', claim: '压缩阈值 0.54 同时提到两个词', kind: 'solution', importance: 8 });

	const idx = new MemoryIndex().build(docs);
	check('前置：df(压缩阈值) 很小', idx.df('压缩阈值') <= 1, 'got ' + idx.df('压缩阈值'));
	check('前置：df(压缩) 明显更大', idx.df('压缩') >= 19, 'got ' + idx.df('压缩'));

	// 粗召回（门槛 0）应该远多于 1 条
	const coarse = scoreByCoverage(idx, '压缩阈值是多少', { limit: 15, minScore: 0, minCoverage: 0 });
	check('稀有词组不再锁死召回（>2 条）', coarse.length > 2, 'got ' + coarse.length);

	// expandRareTerms 的直接测试
	const { expandRareTerms } = await import('../lib/retrieve.mjs');
	const dfFn = (w) => idx.df(w);
	const expanded = expandRareTerms(['压缩阈值'], dfFn);
	check('扩展后包含原词组', expanded.includes('压缩阈值'));
	check('扩展后包含子词「压缩」', expanded.includes('压缩'), JSON.stringify(expanded));
	check('扩展后包含子词「阈值」', expanded.includes('阈值'), JSON.stringify(expanded));

	// 不该扩展的情形
	check('df 很小的词组不扩展', expandRareTerms(['不存在的词组'], () => 0).length === 1);
	check('短词不扩展', expandRareTerms(['压缩'], dfFn).length === 1);
	check('非数组不抛错', Array.isArray(expandRareTerms(null, dfFn)));
	check('df 不是函数时原样返回',
		JSON.stringify(expandRareTerms(['压缩阈值'], null)) === JSON.stringify(['压缩阈值']));
	// 子词不比原词组常见 3 倍以上 → 不扩展（避免硬拆引入噪音）
	check('子词不够常见时不扩展',
		expandRareTerms(['压缩阈值'], (w) => (w === '压缩阈值' ? 5 : 6)).length === 1);
}


// ── 词表塌缩到单个词时不该拿满分覆盖率 ──────────────────────
{
	// 实测背景：「手机怎么备份照片」切成 3 个碎片（手机怎么/怎么备份/备份照片），
	// 词表最长匹配后只剩 `备份` 一个键，于是任何含「备份」两字的条目
	// 都拿到 coverage=1.00 满分，召回了讲 git rev-parse、讲看板报表的无关条目。
	//
	// 修法：词表被合并成 1 个词、且原查询碎片 >=3 时，单命中覆盖率打折。
	// 判据不能只看 prepared.length===1——`压缩 阈值` 也会被合并成 `压缩阈值` 一个键，
	// 但那两个成分其实都命中了，不该罚（罚了会把「全命中 > 部分命中」打反）。
	const docs = [
		{ id: 'a', claim: '备份文件要按日期分目录，旧的不要删', kind: 'solution', importance: 8 },
		{ id: 'b', claim: '会话按目录名取最新，取回一个格式合法的东西', kind: 'solution', importance: 8 },
		{ id: 'c', claim: '压缩阈值 0.54 由 tuner 管理', kind: 'solution', importance: 8 },
	];
	const idx = new MemoryIndex().build(docs);

	// 塌缩场景：3 个碎片 → 1 个词，覆盖率必须被打折
	const r = scoreByCoverage(idx, '手机怎么备份照片', { limit: 3, minCoverage: 0, minScore: 0 });
	if (r.length > 0) {
		check('词表塌缩时单命中覆盖率 < 1.0', r[0].coverage < 1.0,
			'got ' + r[0].coverage + '（1.0 说明惩罚没生效）');
	}

	// 不该罚的场景：`压缩 阈值` 合并成 `压缩阈值` 但两词都命中
	const full = scoreByCoverage(idx, '压缩 阈值', { limit: 1 })[0];
	const partial = scoreByCoverage(idx, '压缩 zstd', { limit: 1 })[0];
	check('两成分都命中时不惩罚（全命中 >= 部分命中）',
		full !== undefined && partial !== undefined && full.coverage >= partial.coverage,
		'full=' + full?.coverage + ' partial=' + partial?.coverage);

	// 单词查询不罚
	const single = scoreByCoverage(idx, '压缩', { limit: 1, minCoverage: 0, minScore: 0 })[0];
	check('单词查询覆盖率仍是 1.0', single !== undefined && single.coverage === 1,
		'got ' + single?.coverage);
}


// ── outsideLibrary：区分「库里的词」与「bigram 拼巧」 ────────
{
	// 这个字段承载一个语义区分，别删：
	// 「正常命中库里的词」和「整词从没在库里出现过、只是 bigram 拼巧了」
	// 是两回事。保留它是为了让调用方能看出后一种情况。
	// （曾经因为「没被读取」删掉过，那是错的——语义丢失比多一个字段糟。）
	const idx = new MemoryIndex().build([
		{ id: 'a', claim: '压缩阈值 0.54 由 tuner 管理', kind: 'solution', importance: 8 },
	]);
	const hit = scoreByCoverage(idx, '压缩', { limit: 1, minCoverage: 0, minScore: 0 })[0];
	check('结果带 outsideLibrary 字段',
		hit !== undefined && typeof hit.outsideLibrary === 'number',
		'got ' + typeof hit?.outsideLibrary);
	check('命中库里的词时 outsideLibrary 为 0',
		hit !== undefined && hit.outsideLibrary === 0, 'got ' + hit?.outsideLibrary);
}


console.log('\n=== M4 检索测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
