/**
 * 整体复核：模块间是否冲突/重复，以及固定语料端到端。
 *
 * 这不是单元测试，是集成检查。跑法同其他测试。
 *
 * v6 改动：外部 LLM 提炼链路（pipeline / extract / process-store / session-read）
 * 已整体删除，所以原来「会话 → 切片 → 提炼 → 存储」那条端到端链没有被测对象了。
 * 现在测的是 v6 的实际链路：ledger 落盘 → 检索 → 注入决策 → 记账汇总。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { searchProcess, renderInjection } from '../lib/retrieve.mjs';
import { buildRecord, appendReview, readReviewLog, summarize } from '../lib/review-log.mjs';
import { lastUserText, decideInjection } from '../lib/inject.mjs';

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

const ROOT = path.join(import.meta.dirname, '..');

/** v6 删掉的模块。任何地方再 import 它们都会在运行期抛 ERR_MODULE_NOT_FOUND。 */
const DELETED_MODULES = ['pipeline', 'extract', 'process-store', 'session-read'];

// ── 1. 模块边界：各模块不重复实现同一件事 ────────────────────
{
	// 自动发现 lib/ 下所有模块，不要手写清单。
	// 原来写死 6 个，而 lib/ 实际有十几个——多出来的从来没被这条检查覆盖过。
	// 实测往 rerank.mjs 塞一个与 review-log 同名的 `summarize` 导出，测试完全不报。
	const libDir = path.join(ROOT, 'lib');
	const libFiles = fs.readdirSync(libDir).filter((f) => f.endsWith('.mjs')).sort();
	// 阈值不给余量：v6 现存 13 个模块，少于 12 说明有文件被误删，
	// 多于 14 说明有人加了模块却没在这里确认（此时这里也该同步更新）。
	eq('lib/ 下模块数（v6 现存 13 个）', libFiles.length, 13);

	// 删掉的模块不能悄悄回来，也不能还留着文件（留文件会重新被 full scan 导入）
	for (const gone of DELETED_MODULES) {
		check('lib/ 下不再有 ' + gone + '.mjs',
			!libFiles.includes(gone + '.mjs'),
			'仍在：' + libFiles.join(', '));
	}

	const mods = {};
	for (const f of libFiles) {
		mods[f.replace(/\.mjs$/, '')] = await import('../lib/' + f);
	}

	// 每个模块导出的符号不应在另一个模块里重复出现（同名导出即重复实现）
	const seen = new Map();
	const dups = [];
	for (const [name, mod] of Object.entries(mods)) {
		for (const key of Object.keys(mod)) {
			if (seen.has(key)) dups.push(key + ' (' + seen.get(key) + ' & ' + name + ')');
			else seen.set(key, name);
		}
	}
	eq('模块间无同名导出（无重复实现）', dups, []);

	// v6 之前 KINDS / REWARDS 由 constants 定义、extract 和 process-store 各自 re-export。
	// 两个消费方都删了，这两个常量不再需要跨模块共享——它们已从 constants 移除。
	// 反过来说，如果谁把它们加回来又没有消费方，就会在这里暴露。
	check('constants 不再导出无人消费的 KINDS / REWARDS',
		!(('KINDS' in mods['constants']) || ('REWARDS' in mods['constants'])),
		'got ' + Object.keys(mods['constants']).join(','));

	// 注入标记必须还在：注入链靠它把消息标记成「插件产生」，缺了会自吞。
	eq('constants 仍导出 INJECT_KIND', mods['constants'].INJECT_KIND, 'brain:memory-inject');
	eq('constants 仍导出 BRAIN_KIND_PREFIX', mods['constants'].BRAIN_KIND_PREFIX, 'brain:');
}

// ── 2. 数据流：ledger → 检索 → 注入决策 → 记账 ───────────────
{
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'));
	const memoryRoot = tmp;
	const ledgerDir = path.join(memoryRoot, '.dsh-memory');
	fs.mkdirSync(ledgerDir, { recursive: true });

	// 造一份 ledger：一条相关、一条已被取代、一条低相关。
	const records = [
		{
			id: 'e2e-1',
			claim: '崩溃日志目录不是 dsh-desktop/logs，真实路径带 @deepseek-ai 前缀',
			when: '排查 DSH 崩溃日志位置时',
			topic: 'DSH 日志',
			status: 'active',
		},
		{
			// 文字必须和 query 高度重叠，否则「superseded 不参与检索」这条断言
			// 会因为没有命中路径而恒为真——去掉状态过滤也照样全绿（实测过）。
			id: 'e2e-2',
			claim: '崩溃日志目录 在哪：旧结论说 dsh-desktop/logs，已被推翻',
			when: '排查 DSH 崩溃日志目录在哪时（旧版）',
			topic: 'DSH 日志',
			status: 'superseded',
		},
	];
	fs.writeFileSync(
		path.join(ledgerDir, 'ledger.jsonl'),
		records.map((r) => JSON.stringify(r)).join('\n') + '\n',
		'utf8',
	);

	// 步骤 1：检索
	const hits = await searchProcess(memoryRoot, '崩溃日志 目录 在哪', { limit: 3, noCache: true });
	check('端到端 检索有命中', hits.length > 0, 'got ' + hits.length);
	eq('端到端 检索命中刚写的那条', hits[0]?.entry.id, 'e2e-1');
	check('端到端 superseded 不参与检索',
		!hits.some((h) => h.entry.id === 'e2e-2'),
		'命中了 ' + hits.map((h) => h.entry.id).join(','));

	// 步骤 2：渲染注入文本。结论和适用条件都要出现——
	// v6 的核心承诺是「给结论的同时给适用条件」，只渲染 claim 等于退化回 v5。
	const text = renderInjection(hits, { maxChars: 800 });
	check('端到端 注入文本含结论', text.includes('@deepseek-ai'));
	check('端到端 注入文本含适用条件（when）', text.includes('排查 DSH 崩溃日志位置时'),
		text.slice(0, 200));

	// 步骤 3：注入决策 + 去重
	const verdict = decideInjection({
		enabled: true, shadow: false, query: '崩溃日志 目录 在哪', hits, lastKey: '',
	});
	eq('端到端 决定注入', verdict.inject, true);
	check('端到端 决策带出非空去重键', verdict.key !== '');
	eq('端到端 重复不注入', decideInjection({
		enabled: true, shadow: false, query: '崩溃日志 目录 在哪', hits, lastKey: verdict.key,
	}).inject, false);
	// 影子模式：不注入，但也不能消费 key，否则真开启后首轮会被判成重复
	{
		const shadowVerdict = decideInjection({
			enabled: true, shadow: true, query: '崩溃日志 目录 在哪', hits, lastKey: '',
		});
		eq('端到端 影子模式不注入', shadowVerdict.inject, false);
		eq('端到端 影子模式不消费 key', shadowVerdict.consumeKey, false);
	}

	// 步骤 4：记账不变量。candidates 必须等于 written + rejected 之和。
	const record = buildRecord({
		called: true,
		model: 'fake-model',
		candidates: 3,
		written: 2,
		rejected: { lowImportance: 1 },
	});
	check('端到端 记账有 called 字段', record.called === true);
	check('端到端 记账有模型字段位', typeof record.model === 'string' && record.model !== '');
	check('端到端 记账判定为平衡', record.balanced === true,
		'candidates=' + record.candidates + ' written=' + record.written
			+ ' rejectedTotal=' + record.rejectedTotal);

	// 少算一个桶 -> 必须判失衡，不能静默通过
	const imbalanced = buildRecord({ called: true, candidates: 3, written: 1, rejected: {} });
	check('端到端 少算桶被判定失衡', imbalanced.balanced === false);

	// 步骤 5：落盘 + 读回 + 汇总
	await appendReview(memoryRoot, {
		called: true, model: 'fake-model', candidates: 3, written: 2,
		rejected: { lowImportance: 1 },
	});
	const log = await readReviewLog(memoryRoot);
	eq('端到端 记账读回 1 条', log.length, 1);
	eq('端到端 读回的记录保持平衡', log[0].balanced, true);
	const stats = summarize(log);
	eq('端到端 汇总 total', stats.total, 1);
	eq('端到端 汇总 called', stats.called, 1);
	eq('端到端 汇总 written', stats.written, 2);
	eq('端到端 汇总 imbalanced', stats.imbalanced, 0);

	fs.rmSync(tmp, { recursive: true, force: true });
}

// ── 3. 与现有功能不冲突：新配置项不与旧配置重名 ──────────────
{
	const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');

	// 自动发现所有 inject* 配置项，而不是手写一份清单。
	//
	// 手写清单必然会过期：原来这里写死 6 个，后来加到 10 个
	// （injectMinScore / injectRerank / injectRerankMode / injectRerankTimeoutMs），
	// 新增的四个从来没被检查过重名。
	// 用 `^[ \t]+` 而不是 `^\t`：只认恰好一个 tab 时，缩进一改被检查项就整体消失，
	// 而阈值还停在旧值上（实测阈值 >=8、真实 10，中间 2 个名额的余量会让漏检静默通过）。
	const declared = [...src.matchAll(/^[ \t]+(inject[A-Za-z]*)\s*:\s*z\./gm)].map((m) => m[1]);
	const uniq = [...new Set(declared)];

	// 阈值与真实值绑死，不留余量。
	// 之前写 >=8 而实际是 10，少扫到 1-2 项仍然全绿——那正是要防的情况。
	check('inject* 配置项数量符合预期（11）', uniq.length === 11,
		'got ' + uniq.length + ': ' + uniq.join(','));

	// 每个声明过的名字都必须被发现（防止正则漏掉某种写法）
	{
		const loose = [...src.matchAll(/\b(inject[A-Za-z]*)\s*:\s*z\./g)].map((m) => m[1]);
		const looseUniq = [...new Set(loose)];
		check('严格扫描没有漏掉任何 inject* 配置',
			looseUniq.length === uniq.length,
			'宽松扫描 ' + looseUniq.length + ' 个：' + looseUniq.join(',')
				+ ' / 严格扫描 ' + uniq.length + ' 个：' + uniq.join(','));
	}

	for (const key of uniq) {
		const count = declared.filter((k) => k === key).length;
		eq('配置项 ' + key + ' 只声明一次', count, 1);
	}

	// 提炼侧的配置项必须已经清干净：v6 删了提炼链路，
	// 留着 extract* 开关等于给用户一个「配了也不生效」的键。
	// 自检节奏原来借的是 extractMinGapMs，现在已改名 selfCheckEveryTokens，
	// 所以不再需要任何例外。
	const extractCfg = [...new Set([...src.matchAll(/^[ \t]+(extract[A-Za-z]*)\s*:\s*z\./gm)]
		.map((m) => m[1]))];
	eq('没有任何残留的 extract* 配置项', extractCfg, []);

	// 注入消息的 source.kind 必须能被 lastUserText 排除，否则会自吞。
	// 这是**行为断言**而不是源码 grep：原来那条检查是
	// `sessionReadSrc.includes('USER_TEXT_KINDS')`，只证明某个标识符出现过，
	// 证明不了过滤真的生效。
	const constSrc = fs.readFileSync(path.join(ROOT, 'lib', 'constants.mjs'), 'utf8');
	const injectKindValue = (constSrc.match(/INJECT_KIND\s*=\s*'([^']+)'/) ?? [])[1];
	check('constants.mjs 定义了 INJECT_KIND', typeof injectKindValue === 'string' && injectKindValue !== '',
		'got ' + injectKindValue);
	check('INJECT_KIND 的值是 brain: 前缀',
		String(injectKindValue ?? '').startsWith('brain:'), 'got ' + injectKindValue);

	const injectMsg = { role: 'user', content: [{ type: 'text', text: '不要拿这条当用户问题' }],
		source: { kind: injectKindValue } };
	eq('注入消息不会被当作用户输入', lastUserText([injectMsg]), '');
	// 任何 brain: 前缀的 kind 都不该被当用户输入（不止当前这一个）
	eq('brain: 前缀的其他 kind 也被排除',
		lastUserText([{ role: 'user', content: [{ type: 'text', text: '噪音' }],
			source: { kind: 'brain:context-reminder' } }]), '');
	// agent-message 是子代理消息，实测 356 条，当用户输入会污染检索 query
	eq('agent-message 不会被当作用户输入',
		lastUserText([{ role: 'user', content: [{ type: 'text', text: '子代理说的' }],
			source: { kind: 'agent-message' } }]), '');
	// 真实用户消息必须能取到，否则整条注入链没有 query
	eq('真实用户消息能取到',
		lastUserText([{ role: 'user', content: [{ type: 'text', text: '帮我查日志' }],
			source: { kind: 'user' } }]), '帮我查日志');
	// 没有 source 的消息也算用户消息（调用方现造的 request input）
	eq('无 source 的消息算用户消息',
		lastUserText([{ role: 'user', content: [{ type: 'text', text: '现造的问题' }] }]),
		'现造的问题');
}

// ── 4. 删掉的模块没有人再引用 ────────────────────────────────
{
	// 这条防的是「删了文件但 import 还在」——那种代码在启动时就崩，
	// 而单测如果只 import 内层函数就发现不了（实测有过 1440 项全绿却一调用就报错）。
	const files = ['index.js', 'client.js',
		...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs'))
			.map((f) => path.join('lib', f)),
		...fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.mjs'))
			.map((f) => path.join('tests', f)),
	];

	const problems = [];
	for (const rel of files) {
		let src;
		try { src = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { continue; }
		for (const gone of DELETED_MODULES) {
			const re = new RegExp('from\\s+[\'\"][^\'\"]*' + gone + '\\.mjs[\'\"]');
			if (re.test(src)) problems.push(rel + ' -> ' + gone + '.mjs');
		}
	}
	eq('没有任何文件 import 已删模块', problems, []);
}

// ── 5. 固定记忆语料端到端 ─────────────────────────────────────
{
	// 用固定 fixture 而不是活会话目录/活记忆库。
	//
	// 原来这里扫 ~/.dsh/sessions 找第一个真实会话：目录一空（换机器、清理、
	// 归档）断言就整体消失，测试结论跟着机器状态变。
	// fixture 由 tests/tools/build-synthetic-fixture.mjs 生成：64 条纯合成技术笔记，
	// 验的是「检索能吃接近真实长度的中文条目」，不依赖具体是哪一台机器。
	const fixture = path.join(import.meta.dirname, 'fixtures', 'memory-snapshot.json');
	check('固定语料：有可用的记忆样本', fs.existsSync(fixture), fixture);
	if (!fs.existsSync(fixture)) {
		// 断言不能包在 if 里——那样无数据源时整体消失、套件仍报失败 0。
		// 这里只跳过依赖样本的那几条，上面那条已经判过一次失败。
	} else {
		const texts = JSON.parse(fs.readFileSync(fixture, 'utf8'));
		check('固定语料：样本非空', Array.isArray(texts) && texts.length >= 50,
			'got ' + (Array.isArray(texts) ? texts.length : typeof texts));

		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-real-'));
		const dir = path.join(tmp, '.dsh-memory');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'ledger.jsonl'),
			texts.map((t, i) => JSON.stringify({
				id: 'snap-' + i,
				claim: String(t).slice(0, 120),
				when: '处理同类问题时',
				topic: '历史断言',
				status: 'active',
			})).join('\n') + '\n', 'utf8');

		const t0 = Date.now();
		const hits = await searchProcess(tmp, 'Mem Reduct 工作集 阈值', { limit: 3, noCache: true });
		const ms = Date.now() - t0;
		check('固定语料：能检索', hits.length > 0, 'got ' + hits.length);
		// 首位必须真的是讲 Mem Reduct 的那条，否则「能检索」没有意义
		check('固定语料：首位命中 Mem Reduct 那条',
			String(hits[0]?.entry.claim ?? '').includes('Mem Reduct'),
			String(hits[0]?.entry.claim ?? '').slice(0, 60));
		check('固定语料：检索耗时 < 5s', ms < 5000, ms + 'ms');

		// 无关查询不该把这条顶上来（误命中是这套检索最大的已知弱点，
		// 见 PROJECT.md 里 0.25/0.35 阈值那组实测数据）
		const unrelated = await searchProcess(tmp, '完全无关的量子纠缠话题', { limit: 3, noCache: true });
		check('固定语料：无关查询不进首位',
			!String(unrelated[0]?.entry.claim ?? '').includes('Mem Reduct'),
			String(unrelated[0]?.entry.claim ?? '').slice(0, 60));

		const text = renderInjection(hits, { maxChars: 800 });
		check('固定语料：注入文本非空', text.length > 0);
		check('固定语料：注入文本不超预算', text.length <= 800 + 200, 'got ' + text.length);
		console.log('  （记忆样本：' + texts.length + ' 条 → 命中 ' + hits.length
			+ ' 条，耗时 ' + ms + 'ms，注入文本 ' + text.length + ' 字符）');

		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

console.log('\n=== 整体复核 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
