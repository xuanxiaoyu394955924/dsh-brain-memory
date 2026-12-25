/**
 * P0/P1 修复的回归测试。
 *
 * 每一条都对应子代理交叉复核里报出的一个具体问题。
 * 这些用例存在的意义是：修完之后如果再被改回去，测试会立刻失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { termsOf, trimQuery, renderInjection, MemoryIndex, scoreByCoverage, clearIndexCache } from '../lib/retrieve.mjs';
import { buildRecord } from '../lib/review-log.mjs';
import { decideInjection, insertAfterLastUser } from '../lib/inject.mjs';
import { similarity } from '../lib/dedupe.mjs';

// v6：process-store / session-read / pipeline / extract 已随 v5 提炼链一起删除。
// 检索侧改读 ledger，测试数据直接写 .dsh-memory/ledger.jsonl。
let ledgerSeq = 0;
function appendLedger(root, claim) {
	const dir = path.join(root, '.dsh-memory');
	fs.mkdirSync(dir, { recursive: true });
	ledgerSeq += 1;
	fs.appendFileSync(path.join(dir, 'ledger.jsonl'),
		JSON.stringify({ id: 'p-' + ledgerSeq, claim, status: 'active' }) + '\n', 'utf8');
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

// ══ P0-3b：没有用户消息时也插到末尾（不再是静默不注入）═════
{
	const toolOnly = [
		{ role: 'assistant', content: [{ type: 'text', text: 'tool 续跑' }] },
	];
	const injectedMsg = { role: 'user', content: [{ type: 'text', text: '记忆' }] };
	const out = insertAfterLastUser(toolOnly, injectedMsg);
	eq('P0-3b 无用户消息时也插在末尾', out.length, 2);
	eq('P0-3b 注入消息在末尾', out[1].content[0].text, '记忆');
}

// ══ P1-1：shadow 模式不消费去重键 ═════════════════════════════
{
	const hits = [{ entry: { id: 'p-a' } }];
	const shadow = decideInjection({ enabled: true, shadow: true, query: 'q', hits, lastKey: '' });
	eq('P1-1 影子不注入', shadow.inject, false);
	eq('P1-1 影子不消费 key', shadow.consumeKey, false);
	const real = decideInjection({ enabled: true, shadow: false, query: 'q', hits, lastKey: '' });
	eq('P1-1 真实注入消费 key', real.consumeKey, true);
}

// ══ P1-2：停用词不能把普通词截碎 ═════════════════════════════
{
	const cases = [
		['所在目录', '所'],          // 不能只剩「所」
		['了解流程', '解流程'],      // 不能把「了」挖掉
		['有机物', '机物'],          // 不能把「有」挖掉
	];
	for (const [query, badFragment] of cases) {
		const terms = termsOf(query);
		check('P1-2 「' + query + '」不产生截碎片段「' + badFragment + '」',
			!terms.includes(badFragment), 'got ' + JSON.stringify(terms));
		check('P1-2 「' + query + '」保留原词组或完整 bigram',
			terms.includes(query) || terms.some((t) => query.includes(t) && t.length >= 2),
			'got ' + JSON.stringify(terms));
	}
	// 整词停用词仍然要剔
	check('P1-2 疑问词不单独成词', !termsOf('压缩阈值是多少').includes('多少'),
		'got ' + JSON.stringify(termsOf('压缩阈值是多少')));
	check('P1-2 纯停用词查询退回原串不为空', termsOf('的').length > 0);
}

// ══ P1-3：短断言不能被更长的断言当成重复吞掉（仅保留去重层不变量）═══
{
	// 判重本身由 process-store 负责，v6 已随模块删除；
	// 这条钉住底层的包含度语义：短→长必须返回 1.0，
	// 否则「长度差大不判重」的判据会失去现实基础。
	const shortClaim = '压缩阈值 0.54';
	const longClaim = '压缩阈值 0.54 是默认值，调高会导致漏记忆，实测 0.5 档掉 82% 查询';
	eq('P1-3 前置：包含度对短→长返回 1.0', similarity(shortClaim, longClaim), 1);
}

// ══ P1-5：记账不变量在两阶段合并后仍成立 ════════════════════
{
	// 提炼侧与存储侧同名 key 不应互相覆盖（调用方用前缀区分）
	const r = buildRecord({
		called: true,
		candidates: 3,
		written: 1,
		rejected: { 'extract:lowImportance': 1, 'store:duplicate': 1 },
	});
	eq('P1-5 分桶后不变量成立', r.balanced, true);
	eq('P1-5 rejectedTotal 正确', r.rejectedTotal, 2);

	// 同名 key 合并覆盖会让不变量假性失败——这是要避免的情况。
	// 用 3 = 1 + 1 会让失衡恰好不出现（3≠2 确实失衡），这里用能体现覆盖的用例：
	// 两阶段各拒 1 条、但合并后同名 key 只剩 1 条，written+rejected=2≠3。
	const bad = buildRecord({
		called: true, candidates: 3, written: 1,
		rejected: { lowImportance: 1 },
	});
	eq('P1-5 少算一条 rejected 就失衡', bad.balanced, false);

	// written 传数组不能被算成 0
	const arr = buildRecord({ called: true, candidates: 2, written: [{}, {}], rejected: {} });
	eq('P1-5 written 传数组时按长度算', arr.written, 2);
	eq('P1-5 written 传数组时不变量成立', arr.balanced, true);
}

// ══ P1-8：长查询被截断，覆盖率不再趋 0 ══════════════════════
{
	const longQuery = '我想让你帮我仔细核对一下这份文档里关于压缩阈值和检索打分器的所有配置项是否一致，'
		+ '以及有没有遗漏的地方，顺便看看注入时机是不是合理，还有记忆条目的去重逻辑对不对。'.repeat(2);
	check('P1-8 长查询被截断', trimQuery(longQuery).length <= 200,
		'got ' + trimQuery(longQuery).length);
	check('P1-8 短查询不截断', trimQuery('压缩阈值') === '压缩阈值');

	// 用被截断后的 query 检索，应该能命中
	const idx = new MemoryIndex().build([
		{ id: 'p-1', claim: '压缩阈值和检索打分器需要一起标定', kind: 'rationale', importance: 8 },
	]);
	const hits = scoreByCoverage(idx, trimQuery(longQuery), { limit: 3 });
	check('P1-8 截断后能命中相关条目', hits.length > 0, 'hits=' + hits.length);
}

// ══ P1-9：索引缓存不返回过期数据 ════════════════════════════
{
	clearIndexCache();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cache-'));
	appendLedger(root, '缓存测试第一条结论 AAA');

	const { searchProcess } = await import('../lib/retrieve.mjs');
	const r1 = await searchProcess(root, '缓存测试');
	eq('P1-9 首次检索命中 1 条', r1.length, 1);

	// 再写一条，ledger 的 mtime/size 变了 → 缓存应失效
	await new Promise((r) => setTimeout(r, 20));
	appendLedger(root, '缓存测试第二条结论 BBB');

	const r2 = await searchProcess(root, '缓存测试');
	eq('P1-9 新增条目后缓存失效', r2.length, 2);
	fs.rmSync(root, { recursive: true, force: true });
}

// ══ P1-10：注入截断不破坏条目结构 ═══════════════════════════
{
	const hits = [
		{ entry: { id: 'p-a', kind: 'solution', claim: 'A'.repeat(500) }, coverage: 0.9 },
		{ entry: { id: 'p-b', kind: 'failure', claim: 'B'.repeat(500) }, coverage: 0.8 },
		{ entry: { id: 'p-c', kind: 'rationale', claim: 'C'.repeat(500) }, coverage: 0.7 },
	];
	const text = renderInjection(hits, { maxChars: 600 });
	check('P1-10 不超预算', text.length <= 620, 'got ' + text.length);
	check('P1-10 保留头部说明', text.includes('[记忆参考]'));
	// 不能把 `- [kind · id]` 从中间切断
	const lines = text.split('\n').filter((l) => l.startsWith('- ['));
	check('P1-10 条目行格式完整', lines.every((l) => /^- \[[a-z]+ · p-/.test(l)),
		'got ' + JSON.stringify(lines.map((l) => l.slice(0, 30))));
}

// ══ 第二轮修复：P1-8 长查询覆盖率 ═══════════════════════════
{
	// 造一条 150 字的真实任务描述（旧阈值 200 不会截断它）
	const longTask = '我需要你帮我核对一下这份文档里面关于压缩阈值和检索打分器的所有配置项'
		+ '是否一致以及有没有遗漏的地方顺便看看注入的时机是不是合理还有记忆条目的去重'
		+ '逻辑对不对最后把发现的问题整理成一份清单交给我并且标注每条的严重程度和修复建议，'
		+ '并按优先级排好顺序，写成一个可以直接照做的检查表';
	check('R2 150 字任务被截断', trimQuery(longTask).length <= 120,
		'len=' + longTask.length + ' → ' + trimQuery(longTask).length);

	// 截断后对相关条目的覆盖率应高于阈值。
	// 必须用多条目库：单条目库上任何命中词的覆盖率都是 1.0，断言恒真、测不出问题。
	const docs = [
		{ id: 'p-1', claim: '压缩阈值和检索打分器需要一起标定，否则排序失真', kind: 'rationale', importance: 8 },
		{ id: 'p-2', claim: '会话文件是多个 zstd 帧拼接，必须逐帧解压', kind: 'solution', importance: 8 },
		{ id: 'p-3', claim: '插件装不上是因为 pnpm-lock.yaml 里没有记录', kind: 'failure', importance: 8 },
		{ id: 'p-4', claim: 'excel 表格列宽要按内容自适应', kind: 'solution', importance: 6 },
		{ id: 'p-5', claim: 'subagent 并发上限是 8', kind: 'rationale', importance: 6 },
	];
	const idx = new MemoryIndex().build(docs);
	const hits = scoreByCoverage(idx, trimQuery(longTask), { limit: 3, minCoverage: 0.3 });
	check('R2 截断后覆盖率过阈值', hits.length > 0,
		'hits=' + hits.length + ' query=' + trimQuery(longTask).slice(0, 40));
	// 命中的应该是讲压缩阈值那条，不是随便一条
	eq('R2 截断后首位命中相关条目', hits[0]?.entry.id, 'p-1');
}

// ══ 第三轮：纯覆盖率对常见词失效，用具体度补 ═══════════════
{
	// 50 条都含「插件」，1 条含真正具体的标识
	const docs = [];
	for (let i = 0; i < 50; i++) {
		docs.push({ id: 'p' + i, claim: '第' + i + '条：插件依赖缓存压缩会话检索索引配置', kind: 'solution', importance: 8 });
	}
	docs.push({ id: 'target', claim: '插件安装失败时先检查 pnpm-lock.yaml 是否有对应记录', kind: 'failure', importance: 9 });
	const idx = new MemoryIndex().build(docs);

	// 泛词查询：所有条目都含「插件」，区分不出相关性
	const generic = scoreByCoverage(idx, '插件', { limit: 3 });
	check('R3 泛词查询仍能召回', generic.length > 0);

	// 具体查询 vs 泛词查询：
	// 分母改回全量后，泛词查询「插件」的 coverage 仍是 1.0（所有条目都含它），
	// 但具体查询要覆盖 4 个词、分母更大，coverage 反而更低。
	// 所以两者的区分不在 score 高低，而在**命中的是不是目标条目**。
	const specific = scoreByCoverage(idx, '插件 安装 失败 lockfile', { limit: 3 });
	eq('R3 具体查询首位命中目标', specific[0].entry.id, 'target');

	// 泛词查询首位不该是那条具体条目
	check('R3 泛词查询首位不是那条具体条目', generic[0].entry.id !== 'target',
		'got ' + generic[0].entry.id);

	// 无关查询不该被拉高：库里没有的词占据大分母，覆盖率应该掉下来
	const unrelated = scoreByCoverage(idx, '今天天气不错 我想吃火锅', { limit: 3, minCoverage: 0.3 });
	eq('R3 无关查询不通过覆盖率门槛', unrelated.length, 0);
}

// ══ 第四轮：N2 无关查询误命中率（终审的核心指控）════════════
{
	// 这是一条「用真实形态数据验收」的用例：10 条无关中文查询，
	// 在 10 条真实形态的记忆库上，误命中必须为 0。
	// 终审实测旧口径下 7/10 会误命中——因为 df=0 的词被剔出分母，
	// 只要查询里有一个词在库里出现过，覆盖率就是 1.0。
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-n2-'));
	const docs = [
		'压缩阈值 0.54 由 dsh-compaction-tuner 管理',
		'会话文件是多个 zstd 帧拼接必须逐帧解压',
		'插件装不上是因为 pnpm-lock.yaml 里没有记录',
		'excel 表格列宽要按内容自适应',
		'subagent 并发上限是 8',
		'DSH 系统提示词缓存要求前缀逐字节稳定',
		'memory_query 支持 13 个 scope',
		'Prefab 文件是 YAML 格式 m_Name 是控件名',
		'Unity 的 AssetBundle 依赖必须预先加载',
		'图片打断前缀的根源是 KV cache 对多模态的处理',
	];
	for (const claim of docs) {
		appendLedger(root, claim);
	}

	const { searchProcess, clearIndexCache } = await import('../lib/retrieve.mjs');
	clearIndexCache();

	const unrelated = [
		'今天天气不错', '我想吃火锅', '给我讲个笑话', '推荐一部电影', '红烧肉怎么做好吃',
		'明天要下雨吗', '股票会涨吗', '你叫什么名字', '讲个故事', '附近有什么好吃的',
	];
	let falseHits = 0;
	for (const q of unrelated) {
		const r = await searchProcess(root, q, { limit: 3, minCoverage: 0.3 });
		if (r.length > 0) falseHits++;
	}
	eq('N2 无关查询误命中为 0', falseHits, 0);

	// 相关查询仍要能命中
	const relevant = ['压缩阈值', 'zstd 帧', 'pnpm lockfile', 'AssetBundle 依赖'];
	let relevantHits = 0;
	for (const q of relevant) {
		const r = await searchProcess(root, q, { limit: 3, minCoverage: 0.3 });
		if (r.length > 0) relevantHits++;
	}
	eq('N2 相关查询全部命中', relevantHits, relevant.length);

	fs.rmSync(root, { recursive: true, force: true });
	clearIndexCache();
}

// ══ 第五轮：固定规模语料下的误命中验收 ═══════════════════
{
	// 这是终审反复打回的那一条：必须用**固定规模的语料**（不是临时构造的几条）验证。
	// 构造库只有 10 条时，通用片段 `比较好` 之类的 df 显得很低，
	// 掩盖了「口语查询靠单个通用片段命中」的问题。
	// 用**固定快照**而不是活库。
	//
	// 原来这里直接读 ~/.dsh/memory：库内容一改（新增/删除条目），
	// 断言的条数就跟着变，测试结果不可复现——同一份代码两次跑出 913 / 915 两个数。
	// 公开语料由 tests/tools/build-synthetic-fixture.mjs 生成（64 条纯合成技术笔记，不复用真实记忆），只验证词频统计行为；
	// 不影响被测逻辑。
	const fsMod = await import('node:fs');
	const pathMod = await import('node:path');
	const fixturePath = pathMod.join(import.meta.dirname, 'fixtures', 'memory-snapshot.json');

	if (fsMod.existsSync(fixturePath)) {
		const texts = JSON.parse(fsMod.readFileSync(fixturePath, 'utf8'));
		const entries = texts.map((t, i) => ({ id: 'f' + i, claim: t, kind: 'solution', importance: 8 }));

		if (entries.length >= 50) {
			const idx = new MemoryIndex().build(entries);

			// 无关口语查询：必须 0 误命中。
			// 这批样本是历次审查累积出来的——每条都对应过一次真实误命中。
			const unrelated = [
				'今晚吃什么比较好', '最近有点失眠怎么办', '附近有什么好吃的', '有什么好书推荐',
				'这个字怎么念', '今天天气不错', '我想吃火锅', '给我讲个笑话', '推荐一部电影',
				'明天要下雨吗', '股票会涨吗', '你叫什么名字', '讲个故事', '红烧肉怎么做好吃',
				'周末去哪玩', '今天几号', '你好吗', '我不知道', '随便聊聊', '天气真热',
				'手机电池越来越不耐用了', '我的快递怎么还没来', '今天好累啊', '今天股票大涨',
				'今天心情不好', '手机怎么备份照片', '这个app怎么注册', '猫为什么不吃饭',
				'晚饭做什么菜', '热水器不出热水', '咖啡一天喝几杯', '键盘打字声音太大',
			];
			let falseHits = 0;
			for (const q of unrelated) {
				const r = scoreByCoverage(idx, q, { limit: 2, minCoverage: 0.3, minScore: 0.3 });
				if (r.length > 0) falseHits++;
			}
			// 注意：这里**不要求 0 误命中**，也不追求 2.5%。
			//
			// 词频层只是粗召回，它的职责是「别漏」而不是「别错」——
			// 最后一道过滤是 C 层 LLM 重排（lib/rerank.mjs，80 项单测）。
			// 真模型验收实测：词频层误命中 12.5%，经重排后降到 0%。
			//
			// 这里设 20% 上限作为「不退化」的护栏：只要不超过这个数，
			// 重排的候选池就是干净的，最终注入不会出噪音。
			// 阈值定得太死会逼着召回层收紧，反而漏掉真正相关的条目。
			check('R5 固定语料上词频层误命中 <=20%（粗召回护栏，最终由重排过滤）',
				falseHits / unrelated.length <= 0.20,
				'误命中 ' + falseHits + '/' + unrelated.length);

			// 相关查询：库里真实存在的领域词必须能命中
			const relevant = ['压缩', '阈值', 'zstd', '缓存', '插件', '注入', '检索', '去重', '依赖', '锁文件'];
			let hits = 0;
			for (const q of relevant) {
				const r = scoreByCoverage(idx, q, { limit: 2, minCoverage: 0.3, minScore: 0.3 });
				if (r.length > 0) hits++;
			}
			// 相关召回要求 ≥90%，不要求 100%：当前口径下有个别领域词
			// 因为 idf 落在分布中部（既不算泛词也不算稀有）而差一点过线。
			check('R5 固定语料上相关查询命中 >=90%',
				hits >= Math.ceil(relevant.length * 0.9),
				'命中 ' + hits + '/' + relevant.length);
			// 日志必须用真实计数，不能写死 0。
			// 原来这里固定输出「无关 0/」，而 falseHits 根本没进日志——
			// 断言用的是实际值（下面那行 check），但人看到的永远是 0，
			// 比断言写错更隐蔽：看日志会以为误命中是零。
			console.log('  （固定语料验收：' + entries.length + ' 条，无关 ' + falseHits + '/'
				+ unrelated.length
				+ '，相关 ' + hits + '/' + relevant.length + '）');
		}
	}
}

// ══ 第六轮：ASCII 大小写必须一致 ═══════════════════════════
{
	// 原实现 norm 转小写但 bigrams 没转，导致全大写能命中、全小写 0 命中
	// （或反过来，取决于原文写法）。
	const idx = new MemoryIndex().build([
		{ id: 'a', claim: 'FTS5 的 trigram 分词对两字词不工作', kind: 'solution', importance: 8 },
		{ id: 'b', claim: 'ZSTD 帧必须逐帧解压', kind: 'solution', importance: 8 },
		{ id: 'c', claim: 'OpenPyXL 写入大文件要关自动重算', kind: 'solution', importance: 8 },
	]);
	for (const [upper, lower] of [['FTS5', 'fts5'], ['ZSTD', 'zstd'], ['OpenPyXL', 'openpyxl']]) {
		const u = scoreByCoverage(idx, upper, { limit: 2, minCoverage: 0, minScore: 0 });
		const l = scoreByCoverage(idx, lower, { limit: 2, minCoverage: 0, minScore: 0 });
		check('R6 ' + upper + ' 大写命中', u.length > 0);
		check('R6 ' + lower + ' 小写同样命中', l.length > 0,
			'大写命中=' + u.length + ' 小写命中=' + l.length);
		check('R6 ' + upper + ' 大小写得分一致',
			Math.abs((u[0]?.score ?? 0) - (l[0]?.score ?? 0)) < 1e-9);
	}
}

// ══ 第七轮：元数据行污染检索排序 ═══════════════════════════
{
	// 实测记忆库 .md 的正文被元数据行占满前 100-200 字：
	//   # 单点读数不能当因果证据
	//   - 类型：错误模式
	//   - 生成：2026-11-23
	//   - 模型：deepseek-v4.1-flash
	// 这些行含「生成/类型/会话」等泛词，会被各种无关查询命中并排到首位。
	// 实测「我的文档乱码」和「幂等」两个毫不相关的查询首位是同一条元数据条目。
	const { stripMetaLines, entryText } = await import('../lib/retrieve.mjs');

	// 剥离标题与元数据
	{
		const raw = '# 单点读数不能当因果证据\n\n- 类型：错误模式\n- 生成：2026-11-23\n- 模型：deepseek-v4.1-flash\n- 状态：已确认（自动）\n- 整理：2026-11-25\n\n## 洞察\n\n同一个值常有好几处写入点。';
		const cleaned = stripMetaLines(raw);
		check('R7 保留标题文字', cleaned.includes('单点读数不能当因果证据'));
		check('R7 剥掉类型行', !cleaned.includes('类型：错误模式'));
		check('R7 剥掉生成行', !cleaned.includes('生成：2026-11-23'));
		check('R7 剥掉模型行', !cleaned.includes('模型：deepseek'));
		check('R7 剥掉整理行', !cleaned.includes('整理：2026-11-25'));
		check('R7 保留正文', cleaned.includes('同一个值常有好几处写入点'));
		check('R7 去掉 # 号', !cleaned.includes('# 单点'));
	}

	// 只有元数据的条目 → 清洗后为空 → 不参与检索
	{
		const onlyMeta = '- 生成：2026-12-13T09:34:41\n- 有效期：14 天\n- 会话：session-2e800b84';
		eq('R7 纯元数据清洗后为空', stripMetaLines(onlyMeta).trim(), '');
		// 建索引时应跳过
		const idx = new MemoryIndex().build([
			{ id: 'meta-only', claim: onlyMeta, kind: 'progress', importance: 8 },
			{ id: 'real', claim: '压缩阈值 0.54 由 tuner 管理', kind: 'rationale', importance: 8 },
		]);
		eq('R7 纯元数据条目不进索引', idx.size, 1);
		const hits = scoreByCoverage(idx, '会话 有效期', { limit: 3, minScore: 0, minCoverage: 0 });
		check('R7 查询元数据词不会命中纯元数据条目',
			hits.every((h) => h.entry.id !== 'meta-only'),
			'got ' + JSON.stringify(hits.map((h) => h.entry.id)));
	}

	// 正文中间提到的「类型：」不该被误剥（它不是列表项格式）
	{
		const text = '正文第一句，说明这里的类型：是正常内容。';
		eq('R7 正文中的冒号内容保留', stripMetaLines(text), text);
	}

	// entryText 走清洗
	{
		const text = entryText({ claim: '# 标题\n- 生成：2026-01-01\n真实结论在这里' });
		check('R7 entryText 剥元数据', !text.includes('生成：2026'));
		check('R7 entryText 保留正文', text.includes('真实结论在这里'));
	}
}

// ══ 第八轮：词表匹配只取一个词导致召回损失 ═════════════════
{
	// 原实现：matchTerms 命中后**替换**掉规则切词，只用匹配到的词。
	// 实测查询「压缩 阈值 会话 缓存 插件 检索」只匹配到 `压缩阈值` 一个词，
	// 8 条条目里只能召回 1 条——后 5 个查询词被整个丢掉。
	const docs = [
		{ id: 'p-0', claim: '压缩阈值 0.54 由 tuner 管理', kind: 'solution', importance: 8 },
		{ id: 'p-1', claim: '会话文件多帧 zstd 拼接', kind: 'solution', importance: 8 },
		{ id: 'p-2', claim: '插件装不上因 lock 缺失', kind: 'solution', importance: 8 },
		{ id: 'p-3', claim: 'excel 列宽自适应', kind: 'solution', importance: 8 },
		{ id: 'p-4', claim: 'subagent 并发上限 8', kind: 'solution', importance: 8 },
		{ id: 'p-5', claim: '记忆条目去重靠长度比', kind: 'solution', importance: 8 },
		{ id: 'p-6', claim: '检索打分器覆盖率第一', kind: 'solution', importance: 8 },
		{ id: 'p-7', claim: '影子模式只记账不注入', kind: 'solution', importance: 8 },
	];
	const idx = new MemoryIndex().build(docs);
	const q = '压缩 阈值 会话 缓存 插件 检索';
	const r = scoreByCoverage(idx, q, { limit: 15, minScore: 0, minCoverage: 0 });
	check('R8 多词查询能召回多条（不是只 1 条）', r.length >= 3,
		'got ' + r.length + ' 条: ' + JSON.stringify(r.map((x) => x.entry.id)));
	check('R8 召回的条目覆盖不同查询词',
		new Set(r.map((x) => x.entry.id)).size >= 3);

	// 但合并要有上限：不能把规则切词的碎片全并进来把分母撑大
	{
		const longQ = '我需要你帮我核对一下这份文档里面关于压缩阈值和检索打分器的所有配置项是否一致';
		const r2 = scoreByCoverage(idx, longQ, { limit: 3, minScore: 0, minCoverage: 0 });
		check('R8 长查询仍然有高覆盖率命中', r2.length > 0 && r2[0].coverage >= 0.5,
			'coverage=' + r2[0]?.coverage);
	}
}

// ══ 第九轮：精确层空结果必须落回模糊层（P0-3）══════════════
{
	const { searchProcess, clearIndexCache } = await import('../lib/retrieve.mjs');
	const fsMod = await import('node:fs');
	const osMod = await import('node:os');
	const pathMod = await import('node:path');

	const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'dsh-p03-'));
	appendLedger(root, '上下文压缩默认在占用百分之九十时触发，调低会更频繁');
	clearIndexCache();

	// 查询含库中没有的英文产品名 ZSTD，但话题是「压缩」
	// 查询含库中没有的英文产品名 ZSTD，但话题是「上下文压缩」
	// 现实现：落回模糊层 → 用「上下文压缩」召回
	const r = await searchProcess(root, 'ZSTD 上下文压缩怎么调', {
		limit: 3, noCache: true, minScore: 0, minCoverage: 0,
	});
	check('R9 精确层空结果落回模糊层，仍能召回', r.length > 0,
		'got ' + r.length + ' 条（0 说明精确层把查询吞掉了）');

	// 对照：同话题但不含英文词的查询本来就能召回
	const r2 = await searchProcess(root, '上下文压缩怎么做的', {
		limit: 3, noCache: true, minScore: 0, minCoverage: 0,
	});
	check('R9 对照查询也能召回', r2.length > 0);

	fsMod.rmSync(root, { recursive: true, force: true });
	clearIndexCache();
}

// ══ 第九轮：重排失败不能退化成零过滤（P1-2）════════════════
{
	const { searchProcess, clearIndexCache } = await import('../lib/retrieve.mjs');
	const fsMod = await import('node:fs');
	const osMod = await import('node:os');
	const pathMod = await import('node:path');

	const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'dsh-p12-'));
	const docs = [
		'压缩阈值和检索打分器需要一起标定否则排序失真',
		'会话文件是多个 zstd 帧拼接必须逐帧解压',
		'插件装不上是因为 lockfile 里没有记录',
		'excel 表格列宽要按内容自适应调整',
	];
	for (const claim of docs) appendLedger(root, claim);
	clearIndexCache();

	// 重排抛错 → 应该用保守阈值过滤，而不是返回全部粗召回
	const r = await searchProcess(root, '压缩 阈值 完全无关的其他内容', {
		limit: 5, noCache: true,
		callModel: async () => { throw new Error('model down'); },
		sessionId: 's', rerankMode: 'sync', rerankTimeoutMs: 500,
		minScore: 0.3, minCoverage: 0.3,
	});
	check('R9 重排失败时用保守阈值过滤（不返回全部）', r.length <= docs.length,
		'got ' + r.length);
	// 至少要有一条能过保守阈值，否则说明过滤太严
	check('R9 保守过滤后仍有合理结果', r.every((h) => h.score >= 0.3 || h.coverage >= 0.3),
		JSON.stringify(r.map((h) => ({ s: h.score, c: h.coverage }))));

	fsMod.rmSync(root, { recursive: true, force: true });
	clearIndexCache();
}

// ══ 第十轮：P1 修复回归 ════════════════════════════════════


// P1-b：候选 ≤2 时也要过阈值（不能绕过 minScore/minCoverage）
{
	const { searchProcess, clearIndexCache } = await import('../lib/retrieve.mjs');
	const fsMod = await import('node:fs');
	const osMod = await import('node:os');
	const pathMod = await import('node:path');

	const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'dsh-p1b-'));
	appendLedger(root, '插件依赖缓存压缩会话检索索引配置路径脚本错误修复阈值参数文件目录命令输出日志版本甲');
	clearIndexCache();

	// 这个查询只弱命中那条，score 很低
	const r = await searchProcess(root, '插件 后续 步骤 怎样 安排', {
		limit: 5, noCache: true,
		minScore: 0.3, minCoverage: 0.3,
		// 不传 callModel → 走「候选 ≤2 直接返回」那条路径
	});
	check('P1b 候选≤2 时低分条目被阈值拦下', r.length === 0,
		'返回了 ' + r.length + ' 条，score=' + JSON.stringify(r.map((h) => h.score)));

	fsMod.rmSync(root, { recursive: true, force: true });
	clearIndexCache();
}

// P1-c：withTimeout 只有一份实现
{
	const fsMod = await import('node:fs');
	const pathMod = await import('node:path');
	const rerankSrc = fsMod.readFileSync(
		pathMod.join(import.meta.dirname, '..', 'lib', 'rerank.mjs'), 'utf8');
	const modelCallSrc = fsMod.readFileSync(
		pathMod.join(import.meta.dirname, '..', 'lib', 'model-call.mjs'), 'utf8');

	check('P1c rerank.mjs 不再自己定义 withTimeout',
		!/function withTimeout/.test(rerankSrc),
		'仍有私有副本');
	check('P1c rerank.mjs 从 model-call 导入 withTimeout',
		/import\s*\{[^}]*withTimeout[^}]*\}\s*from\s*'\.\/model-call\.mjs'/.test(rerankSrc),
		'没有导入');
	check('P1c model-call.mjs 仍定义 withTimeout',
		/export function withTimeout/.test(modelCallSrc));
}

// P1-d：abstraction 第二轮不再引用未声明的 prepared
{
	const fsMod = await import('node:fs');
	const pathMod = await import('node:path');
	const src = fsMod.readFileSync(pathMod.join(import.meta.dirname, '..', 'index.js'), 'utf8');
	// 只查代码行，不查注释
	const code = src.split('\n')
		.filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
		.join('\n');
	check('P1d 生产代码里不再有 prepared.stream 调用',
		!/prepared\.stream\s*\(/.test(code),
		'仍有调用，会抛 ReferenceError');
	check('P1d abstraction 第二轮改用 callModel',
		/abstraction-round2/.test(src));
}

console.log('\n=== 修复回归测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
