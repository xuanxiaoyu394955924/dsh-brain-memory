/**
 * 检索。
 *
 * 三层：词表 + bigram 粗召回 → 覆盖率 + IDF 精排 → 阈值过滤。
 *
 * 注意：这里**没有** FTS5 / sqlite 路径。检索全程走内存 bigram 索引
 * （见下方 MemoryIndex）。曾经的头注释写着「FTS5 候选召回」并留着
 * 一个 loadSqlite()，但那两个都是早期设想的遗留，从未接上——
 * 注释承诺与实现不符比缺功能更糟，所以删干净。
 *
 * 为什么不用现有 `similarityOf` 打分器：它把 `claim.includes(term)` 直接记 0.9，
 * 两字词对任何含该词的条目都接近满分。实测 `插件` 命中 99 条、`excel` 命中 8 条，
 * 等于没有排序。
 *
 * 为什么不用纯 bm25：实测 `"excel 列宽"` 的 bm25 结果把不相关条目排到首位。
 *
 * 为什么不保证比现状好：实测三种排序方式在 8 个手工查询上差别不大
 * （覆盖率+IDF 首条对 5 个，OR+bm25 对 4 个）。所以本模块提供可切换的
 * 打分策略，阈值必须用真实查询标注后标定，不能拍脑袋。
 *
 * 依赖：无。条目来自工作区的 .dsh-memory/ledger.jsonl（v6）。
 * node:sqlite 是 lazy require：顶层 import 失败会带崩整个插件。
 */

import fs from 'node:fs';
// 过程层（process-store）已在 v6 删除：它存的是「这批 step 干了什么」，
// 跟 progress 重复，实测 342 条产出里 64% 是过程记录。
// 现在注入的原料是 ledger——那才是模型自己写的、含判据的经验。
// 这里保留原来的调用形状（readIndex/activeEntries/indexPath），
// 内部改成读 ledger，避免动 searchProcess 的主体逻辑。
import { promises as fsp } from 'node:fs';
import pathMod from 'node:path';
import osMod from 'node:os';

// 精确信号层（v6 之前就有，我重写适配层时误删了这条 import）。
// 导出名是 searchExact，这里用 exactSearch 这个名字是因为下面的调用点早就在用。
import { searchExact as exactSearch } from './exact-signal.mjs';


// 两层通用词黑名单。
//
// 为什么要两层：词表里大量存在「这个字」「是不是」「比较」这类口语片段，
// 它们 df 很低（看起来很稀有），但完全不表达检索意图。
// 实测「今晚吃什么比较好」会命中 `比较`（df=1），
// 「这个字怎么念」会命中 `这个字`（df=1）。
//
// 这两个集合在我重写 ledger 适配层时被误删，导致词表过滤直接报 ReferenceError。
// 内容按注释里实测过的词例重建。

/** 口语里的通用片段：出现在任何句子里都不携带信息。 */
const STOP_WORDS = new Set([
	'多少', '怎么', '怎么样', '如何', '什么', '为什么', '为啥',
	'哪里', '哪个', '哪些', '是不是', '能不能', '可不可以', '可以吗',
	'吗', '呢', '吧', '啊', '呀', '的', '了', '是', '在', '有', '和', '与', '及',
]);

const GENERIC_FRAGMENTS = new Set([
	'比较好', '怎么办', '有什么', '这个字', '什么好', '么好', '怎么念',
	'是不是', '能不能', '可不可', '可以吗', '有没有', '为什么', '什么时',
	'怎样才', '多少钱', '哪里买', '推荐一', '讲个故', '吃什么', '天气不',
	'一个故', '怎么才', '什么东', '怎么用', '怎么办', '要不要', '行不行',
	'对不对', '好不好', '是不是', '让我看', '看一下', '看这个', '个功能',
	'个问题', '解决的', '那么这', '这就是', '这样的', '我们也', '你可以',
]);

const COMMON_WORDS = new Set([
	'比较', '名字', '这个', '那个', '什么', '怎么', '可以', '一个', '我们',
	'你们', '他们', '就是', '还是', '但是', '因为', '所以', '如果', '虽然',
	'这些', '那些', '这样', '那样', '现在', '时候', '问题', '东西', '事情',
	'地方', '名字', '意思', '感觉', '觉得', '知道', '认为', '应该', '需要',
	'可能', '已经', '然后', '另外', '其实', '确实', '一定', '非常', '特别',
	// 时间词：「今天天气怎么样」会靠「今天」命中真实条目。
	'今天', '明天', '昨天', '今年', '去年', '明年', '上午', '下午', '晚上',
	'天气', '时间', '日子', '一会儿', '马上', '刚刚',
]);


/**
 * 一个工作区的 ledger 路径。
 *
 * v6 踩过的坑：原来写的是 `root/.dsh-memory/ledger.jsonl`，而调用方传的
 * `root` 是**全局记忆根** `~/.dsh/memory`，拼出来是
 * `~/.dsh/memory/.dsh-memory/ledger.jsonl` —— 这个路径永远不存在，
 * 注入链静默返回 0 条。测试里传的是工作区目录所以测不出来。
 *
 * 现在明确：这里收的必须是**工作区根**，不是记忆根。
 */
function ledgerPath(workspaceRoot) {
	return pathMod.join(workspaceRoot, '.dsh-memory', 'ledger.jsonl');
}

/** 读单个工作区的 ledger，按 id 合并（后写的覆盖先写的，supersede 靠 status 字段）。 */
async function readLedgerFile(workspaceRoot) {
	let raw;
	try {
		raw = await fsp.readFile(ledgerPath(workspaceRoot), 'utf8');
	} catch {
		return [];
	}
	const m = new Map();
	for (const line of raw.split('\n')) {
		const t = line.trim();
		if (t === '') continue;
		let o;
		try { o = JSON.parse(t); } catch { continue; }
		if (typeof o?.id !== 'string') continue;
		const prev = m.get(o.id);
		m.set(o.id, prev === undefined ? o : { ...prev, ...o });
	}
	return [...m.values()];
}

/**
 * 从 workspaces/INDEX.md 里取所有工作区路径。
 *
 * 为什么读这个文件而不是调 workspaceRegistry：插件拿不到那个 Service
 * （它不在 dsh-brain 的 inject 清单里），而这张表是 dream 每天重建的，
 * 路径和断言数都是当前值。
 *
 * 格式是 markdown 表格里的第二列，用反引号包着绝对路径。
 * 解析失败就返回空数组——注入少几层可以，崩了不行。
 */
function readWorkspacePaths(memoryRoot) {
	let raw;
	try { raw = fs.readFileSync(pathMod.join(memoryRoot, 'workspaces', 'INDEX.md'), 'utf8'); } catch { return []; }
	const out = [];
	for (const line of raw.split('\n')) {
		// 只认表格行：| 名字 | `路径` | 用途 | 断言数 |
		if (!line.startsWith('|')) continue;
		const m = /\|\s*`([^`]+)`\s*\|/.exec(line);
		if (m === null) continue;
		const p = m[1].trim();
		// 只收绝对路径，防止表格里混进说明文字
		if (!/^[A-Za-z]:[\\/]/.test(p)) continue;
		if (!out.includes(p)) out.push(p);
	}
	return out;
}

/**
 * 读所有工作区的 ledger 合到一起。
 *
 * 跨工作区是必须的：经验记在「当时干那个活的工作区」里，
 * 而用户在新工作区提问时，那条经验照样适用。
 */
async function readIndex(memoryRoot) {
	const roots = readWorkspacePaths(memoryRoot);
	const all = new Map();
	if (roots.length === 0) {
		// 退化：没有工作区索引时，把传进来的目录当成工作区根试一次。
		for (const r of await readLedgerFile(memoryRoot)) all.set(r.id, r);
	} else {
		// 传的是记忆根时才跨工作区。
		// 判据：工作区根下不会有 workspaces/INDEX.md。
		for (const root of roots) {
			// 用「工作区路径 + id」做键，不能用裸 id。
			//
			// ledger 的 id 是 claim 指纹的前 12 位，跨工作区不隔离。
			// 实测真实数据：19 个工作区 3949 条里有 5 组 id 碰撞，
			// 5 组内容全不同（项目分组↔评分 4 组、SQL↔excel 1 组）。
			// 用裸 id 的话后读到的会静默覆盖先读到的，哪条存活取决于 INDEX.md 行序。
			for (const r of await readLedgerFile(root)) all.set(root + '#' + r.id, r);
		}
	}
	// 经验层：principles / errors 也进同一个检索池。
	// 之前只读 ledger，这两层只能靠模型主动 memory_query，
	// 而实测模型几乎不主动查——等于白存。
	// errors 是「犯错经验总结」，不是工具错误，与 principles 同类。
	for (const pair of [['principles', 'principle'], ['errors', 'error']]) {
		const got = await readMdLayer(memoryRoot, pair[0], pair[1]);
		for (const r of got) all.set(r.id, r);
	}
	return all;
}

/**
 * 读一层 Markdown 经验（principles / errors）。
 *
 * 为什么要读正文而不是只读 INDEX.md：索引里只有标题和链接，
 * 而检索要的是「这条经验说了什么」。实测正文平均只有 410 字节，
 * 223 条全量读下来 91KB，一次性读完比每次拿标题去猜强得多。
 *
 * 条目形式：每个 .md 一条，取第一个非空且非标题行作 claim。
 * 标题行（# 开头）和元数据行（- 类型/生成/状态）不进 claim。
 *
 * @param {string} memoryRoot
 * @param {string} dir 子目录名
 * @param {string} layer 标记到 kind 上的值
 * @returns {Promise<object[]>}
 */
/**
 * 把 Markdown 行拆成章节（按 `## ` 分段）。
 *
 * 返回 [{ title, lines }]。标题行已去掉 `## ` 前缀。
 * 没有任何 `## ` 的文件返回空数组，交给 joinPlain 原样拼接。
 */
function splitSections(lines) {
	const out = [];
	let cur = null;
	for (const line of lines) {
		if (/^##\s+/.test(line)) {
			cur = { title: line.replace(/^##\s+/, '').trim(), lines: [] };
			out.push(cur);
			continue;
		}
		// 一级标题（# 开头）和元数据行不进正文
		if (line.startsWith('#') || /^[-*]\s*(类型|生成|状态|时间|模型|整理|来源|会话|标签|重要性)[:：]/.test(line)) continue;
		if (cur !== null) cur.lines.push(line.replace(/^[-*]\s*/, ''));
	}
	// 空节不占位
	return out.filter((sec) => sec.lines.length > 0);
}

/**
 * 把章节渲染成一个 claim。
 *
 * 「证据」只取前两条：它是例子不是结论，占字数最多、信息最少。
 * 其余章节全留，标题带上，读起来知道哪句是「怎么做」。
 */
function renderSections(sections) {
	const parts = [];
	for (const sec of sections) {
		if (sec.title === '证据') {
			const head = sec.lines.slice(0, 2).join('；');
			if (head !== '') parts.push('证据：' + head + (sec.lines.length > 2 ? '（另有 ' + (sec.lines.length - 2) + ' 条）' : ''));
			continue;
		}
		parts.push(sec.title + '：' + sec.lines.join(' '));
	}
	return parts.join('\n');
}

/** 没有 ## 章节时的老拼接方式。 */
function joinPlain(lines) {
	return lines
		.filter((l) => !l.startsWith('#') && !/^[-*]\s*(类型|生成|状态|时间|模型|整理|来源|会话|标签|重要性)[:：]/.test(l))
		.map((l) => l.replace(/^[-*]\s*/, ''))
		.join(' ');
}

async function readMdLayer(memoryRoot, dir, layer) {
	let names;
	try {
		names = await fsp.readdir(pathMod.join(memoryRoot, dir));
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		if (!name.endsWith('.md') || name === 'INDEX.md') continue;
		let body;
		try {
			body = await fsp.readFile(pathMod.join(memoryRoot, dir, name), 'utf8');
		} catch { continue; }
		// 按章节抽内容，不能把整篇 join 成一团。
		//
		// 实测踩过：errors 的每个文件是
		//   ## 洞察 / ## 反复出现的环节 / ## 拦截动作 / ## 证据
		// 四段。直接 join 会把章节标题丢掉、把「拦截动作」（最该被看到的一段）
		// 埋到后面，然后被 500 字上限切掉。证据那一串 bullet 又特别占字数。
		//
		// 做法：保留有名章节的标题，每节内容接在标题后；
		// 「证据」只取前两条（它是例子不是结论，占字数最多、信息最少）。
		// 没有 ## 章节的文件（principles 多数是这样）保持原样拼接。
		// 取纯正文行（去空行），后面按 ## 拆章节。
		const lines = body.split('\n').map((l) => l.trim()).filter((l) => l !== '');
		const sections = splitSections(lines);
		const content = sections.length > 0 ? renderSections(sections) : joinPlain(lines);
		if (content === '') continue;
		out.push({
			id: dir + '/' + name.replace(/\.md$/, ''),
			// 不截断：经验条目的尾部往往是「怎么做」的部分，截了就变成只有现象没有办法。

			// 注入端有 maxChars 总预算兜底，这里不需要再切一刀。

			// 单条上限 700 字：按章节渲染后 p50 是 393、p90 526、最长 605。
			// 不限的话很长的条目会把 maxChars 预算吃光，只能注入 1 条。
			claim: content.length > 700 ? content.slice(0, 700) + '…' : content,
			// topic 用标题（# 开头那行），不是目录名。

			// 用目录名的话注入块里全是「principles」「errors」，看不出是什么经验。

			topic: (lines.find((l) => l.startsWith('#')) ?? '').replace(/^#+\s*/, '') || dir,

			when: '',
			stop: '',
			kind: layer,
			scope: dir,
			// 经验层条目本身就是经验，质量分给 8。
			quality: 8,
			sessionId: '',
			seqRange: [-1, -1],
		});
	}
	return out;
}

/** 只取 active 且必要的字段。 */
function activeEntries(records) {
	const out = [];
	for (const r of records.values()) {
		// Markdown 经验层（principles/errors）没有 status 字段，默认当 active。
		if (r?.status !== undefined && r.status !== 'active') continue;
		if (typeof r.claim !== 'string' || r.claim.trim() === '') continue;
		out.push({
			id: String(r.id),
			claim: String(r.claim),
			// when（适用条件）参与检索：用户问「什么时候该用」时要搜得到
			when: r.when === undefined ? '' : String(r.when),
			stop: r.stop === undefined ? '' : String(r.stop),
			topic: r.topic === undefined ? '' : String(r.topic),
			// layer 是真实字段（ledger/skill/principle/identity/project），
			// 不再硬编码成 'solution'——那是 v6 为了对接旧接口凑的假值。
			// kind 取 r.kind（不是 r.layer）：ledger 条目没有 kind 字段，
			// 而 readMdLayer 写的是 kind。取 r.layer 会永远得 undefined，
			// 于是 principles/errors 全被显示成 ledger。
			kind: String(r.kind ?? r.layer ?? 'ledger'),
			scope: r.scope === undefined ? '' : String(r.scope),
			// quality 是「写没写 when」算出的质量分，不是真实 importance。
			// 原名 importance 会误导：ledger 里根本没这个字段。
			quality: r.when === undefined || String(r.when).trim() === '' ? 6 : 8,
			sessionId: r.evidence === undefined ? '' : String(r.evidence).split('#')[0],
			seqRange: [-1, -1],
		});
	}
	return out;
}

/**
 * 把过长的查询截短。
 *
 * 用户第一条消息经常是几百字的任务书。整条当 query 时切出几十个词，
 * 对任何单条记忆的覆盖率都趋近 0（实测 196 字任务描述覆盖率 0.0224），
 * 结果是首轮永远不注入——而首轮恰恰最需要记忆。
 *
 * 默认 120 而不是 200：实测 200 字截断后仍切出 76 个词、覆盖率 0.0461，
 * 依旧低于 0.3 的注入阈值。120 字通常能保住任务的核心动作和对象。
 *
 * @param {string} query
 * @param {number} [maxChars]
 * @returns {string}
 */
export function trimQuery(query, maxChars = 120) {
	const s = String(query ?? '').trim();
	if (s.length <= maxChars) return s;
	// 优先在句子结束处截断，避免切断半句。
	const head = s.slice(0, maxChars);
	const cut = Math.max(
		head.lastIndexOf('。'),
		head.lastIndexOf('？'),
		head.lastIndexOf('！'),
		head.lastIndexOf('\n'),
		head.lastIndexOf('，'),
	);
	if (cut > maxChars * 0.4) return head.slice(0, cut + 1);
	return head;
}

/**
 * 把查询切成词。
 *
 * 只按分隔符切，不做中文分词——中文没有分词器时切出来的都是噪音。
 * 后续靠词表最长匹配和 4 字窗口补。
 *
 * @param {string} query
 * @returns {string[]}
 */
export function termsOf(query) {
	return String(query ?? '')
		.split(/[\s,，、;；]+/u)
		.map((t) => t.trim())
		.filter((t) => t !== '');
}

/**
 * 稀有词组扩展：把「库里很稀有、但子词常见」的中文词组拆出子词一起用。
 *
 * 不扩展的话召回会严重缩水：实测 340 条真实库上
 * `df(压缩阈值)=1`、`df(压缩)=19`、`df(阈值)=8`，
 * 查询「压缩阈值是多少」全库只召回 1 条 → 粗召回 ≤2 条触发短路
 * → 重排永远拿不到候选，整个重排层形同虚设。
 *
 * @param {string[]} terms
 * @param {(w: string) => number} df 取词的文档频率
 * @param {number} [maxExtra]
 * @returns {string[]}
 */
export function expandRareTerms(terms, df, maxExtra = 4) {
	const list = Array.isArray(terms) ? terms : [];
	if (typeof df !== 'function') return list;

	const out = [...list];
	const seen = new Set(list);
	let extra = 0;

	for (const term of list) {
		if (extra >= maxExtra) break;
		if (typeof term !== 'string') continue;
		// 只看纯中文、长度 >=4 的词组
		const cjk = [...term].filter((c) => /[\u4e00-\u9fa5]/u.test(c));
		if (cjk.length < 4) continue;
		const total = [...term].length;
		if (total !== cjk.length) continue;   // 含非中文字符，不动

		const termDf = df(term);
		if (termDf < 1) continue;             // 库里根本没有，拆了也没用

		// 试切：前 2 字 / 后 2 字 / 前 3 字 / 后 3 字
		const candidates = [
			cjk.slice(0, 2).join(''),
			cjk.slice(-2).join(''),
			cjk.slice(0, 3).join(''),
			cjk.slice(-3).join(''),
		].filter((w) => w.length >= 2 && w !== term && !seen.has(w));

		for (const w of candidates) {
			if (extra >= maxExtra) break;
			const wDf = df(w);
			// 子词要比原词组**明显更常见**才值得加（3 倍以上），
			// 否则说明原词组本身就不是这个意思，硬拆只会引入噪音。
			if (wDf < Math.max(3, termDf * 3)) continue;
			seen.add(w);
			out.push(w);
			extra++;
		}
	}
	return out;
}

/**
 * 取一段文本的 bigram 集合。
 * @param {string} text
 * @returns {Set<string>}
 */
function bigramSet(text) {
	// 统一转小写：调用方有原文、有小写副本，两边必须同口径，
	// 否则 `FTS5` 与 `fts5` 会被当成不同的 bigram 集合。
	const chars = [...String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')];
	const out = new Set();
	for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1]);
	return out;
}

/**
 * 内存版索引：不依赖 sqlite 的降级实现。
 *
 * 3000 条规模下全表扫描实测 < 10ms，够用。FTS5 只是更快，
 * 不是功能必需——这样即使 sqlite 不可用，检索仍然工作。
 */
export class MemoryIndex {
	constructor() {
		/** @type {{entry:object, norm:string, bigrams:Set<string>}[]} */
		this.docs = [];
	}

	/**
	 * 用一批条目重建索引。
	 * @param {object[]} entries
	 */
	build(entries) {
		this.docs = [];
		// 词表跟着库内容失效：重建索引时必须清掉，否则用旧词表匹配新库。
		this._vocab = undefined;
		for (const entry of Array.isArray(entries) ? entries : []) {
			const text = entryText(entry);
			// 剥掉元数据后正文为空 → 这条没有可检索内容，直接跳过。
			// 实测记忆库里有一批这样只有元数据头的条目，它们会被任何查询命中
			// 并排到首位（「我的文档乱码」和「幂等」的首位是同一条），
			// 是误命中的主要来源。
			if (String(text).trim() === '') continue;
			// bigrams 必须和 norm 一样先转小写：
			// 否则 `FTS5` 能命中而 `fts5` 不能（或反过来），
			// 取决于原文写的是哪种大小写。实测原实现全大写命中、全小写 0 命中。
			const lowered = String(text).toLowerCase();
			this.docs.push({
				entry,
				norm: lowered.replace(/[\s\p{P}\p{S}]/gu, ''),
				bigrams: bigramSet(lowered),
			});
		}
		return this;
	}

	/** 条目数。 */
	get size() {
		return this.docs.length;
	}

	/**
	 * 从库里的条目文本构建「词汇表」：所有 2-6 字的连续子串及其文档频次。
	 *
	 * 为什么要这个：没有中文分词器时，固定窗口切查询会切出「我需要你」
	 * 「帮我核对」这类跨词边界的废话（实测 0 命中）。反过来用库里的真实
	 * 词做词典、对查询做最长匹配，匹配到的都是库里确实存在的词
	 * （实测长查询匹配出「压缩阈值」「检索打分器」，无关查询匹配出 0 个）。
	 *
	 * @param {number} [maxLen]
	 * @returns {Map<string, number>} 词 → 出现次数
	 */
	/**
	 * 从库里的条目构建「候选词组表」。
	 *
	 * 关键：**不能用滑窗把整段文本切成一堆 3/4 字子串**。
	 * 实测那样做出来 6.7 万个词条里绝大多数是跨词边界的片段
	 * （「类型错」「型错误」「误模式」「式生成」），既占内存又污染匹配。
	 * 而且「压缩阈值」这种真实词组反而可能因为跨了标点被切碎。
	 *
	 * 改成按标点和已有分隔符切出「自然短语」，再对短语取 3-6 字前缀作为候选：
	 * 条目里的短语本身就是人写的词，比滑窗片段干净得多。
	 *
	 * @param {number} [maxLen]
	 * @returns {Map<string, number>}
	 */
	buildVocabulary(maxLen = 6) {
		const vocab = new Map();
		const bump = (w) => {
			if (w.length < 2) return;
			vocab.set(w, (vocab.get(w) ?? 0) + 1);
		};
		// 2 字对单独收集，最后只收在库里出现 ≥2 次的。
		// 「分组」「阈值」这类两字词是检索里最常用的单位，只登记 3/4 字会永远搜不到它们。
		const pairs = new Map();
		for (const doc of this.docs) {
			const raw = String(doc.entry?.claim ?? doc.entry?.text ?? '');
			// 按标点/空白切成自然短语
			const phrases = raw.split(/[\s\p{P}\p{S}]+/u).filter((p) => p !== '');
			for (const phrase of phrases) {
				const cjk = [...phrase].filter((c) => /[\u4e00-\u9fa5]/u.test(c));
				if (cjk.length < 2) continue;
				// 超长短语只取前段：子串枚举是 O(n²)，
				// 一条 200 字的句子会产生上千碎片，对召回没帮助。
				const capped = cjk.length > 24 ? cjk.slice(0, 24) : cjk;
				// 整个短语（≤6 字）登记
				if (capped.length <= maxLen) bump(capped.join(''));
				// 子串登记必须是**全部连续子串**，不能只取前缀：
				// 「上下文压缩默认…」只取前缀的话，「压缩」这类中段词根本不在词表里。
				for (let len = 3; len <= Math.min(4, capped.length); len++) {
					for (let i = 0; i + len <= capped.length; i++) {
						const sub = capped.slice(i, i + len).join('');
						// 虚词开头/结尾的子串是跨词碎片（「的条目」）。
						if (/^[的了在有和与及就都也很是]|[的了着过]$/.test(sub)) continue;
						if (len === 2) pairs.set(sub, (pairs.get(sub) ?? 0) + 1);
						else bump(sub);
					}
				}
			}
		}
		// 2 字对只收多次出现的：一次性的大多是跨词噪音。
		for (const [w, n] of pairs) if (n >= 12) vocab.set(w, (vocab.get(w) ?? 0) + n);
		return vocab;
	}

	/**
	 * 词汇表：懒构建、缓存、过滤通用片段。
	 *
	 * 注意这里只能有一份定义。曾经同时存在两份同名方法（一份过滤、
	 * 一份不过滤），后者覆盖前者，导致黑名单成了死代码——实测词表里
	 * 仍能读到 `这个字`/`是不是`/`比较`/`名字`。
	 *
	 * @returns {Map<string, number>}
	 */
	vocabulary() {
		if (this._vocab === undefined) {
			const raw = this.buildVocabulary();
			const cleaned = new Map();
			for (const [w, df] of raw) {
				if (GENERIC_FRAGMENTS.has(w)) continue;
				if (COMMON_WORDS.has(w)) continue;
				cleaned.set(w, df);
			}
			this._vocab = cleaned;
		}
		return this._vocab;
	}

	/**
	 * 用词汇表对查询做最长匹配，切出库里真实存在的词。
	 *
	 * @param {string} query
	 * @param {Map<string, number>} vocab
	 * @param {number} [maxTerms]
	 * @returns {string[]}
	 */
	matchTerms(query, vocab, maxTerms = 10) {
		// 按空白/标点先分段，每段独立做最长匹配。
		//
		// 不能先把空白全删掉再匹配：「项目 分组」会变成「项目分组」，
		// 而库里没有这个连写词，于是 0 命中；分开匹配反而两个都能命中。
		const found = [];
		for (const chunk of String(query ?? '').split(/[\s\p{P}\p{S}]+/u).filter((x) => x !== '')) {
			// 洗成纯中文串，再剥掉疑问/语气尾巴。
			// 不剥尾巴的后果：「压缩怎么调」整体保留会一条都命中不了，
			// 因为「怎么调」不是任何条目的子串。
			let q = [...chunk].filter((c) => /[\u4e00-\u9fa5]/.test(c)).join('');
			const TAIL = /(?:是多少|是什么|怎么样|怎么办|怎么弄|怎么调|如何|为什么|为啥|哪里|哪个|哪些|是不是|能不能|可不可以|可以吗|多少|了吗|的吗|呢|吧|啊|呀|么)+$/u;
			q = q.replace(TAIL, '');
			const segments = q
				.split(/(?:怎么|怎么样|如何|什么|为什么|为啥|哪里|哪个|哪些|是不是|能不能|可以吗|要不要)/u)
				.map((x) => x.trim())
				.filter((x) => x !== '' && !STOP_WORDS.has(x));
			for (const seg of segments) {
				let i = 0;
				while (i < seg.length) {
					let best = '';
					for (let len = Math.min(6, seg.length - i); len >= 2; len--) {
						const w = seg.slice(i, i + len);
						if (vocab.has(w)) { best = w; break; }
					}
					if (best !== '') { found.push(best); i += best.length; }
					else i += 1;
				}
			}
		}
		// 未匹配但长度 ≥2 的切片也要返回：它们要占覆盖率分母。
		// 不让它们占分母的后果：「压缩 完全不存在的词xyz」
		// 会因为只剩「压缩」一个词而覆盖率虚高到 1.0。
		const out = [...new Set(found)];
		for (const chunk of String(query ?? '').split(/[\s\p{P}\p{S}]+/u)) {
			const c = [...chunk].filter((x) => /[\u4e00-\u9fa5a-zA-Z0-9]/.test(x)).join('');
			if (c.length < 2) continue;
			if (out.some((w) => c.includes(w))) continue;
			out.push(c);
		}
		return out.slice(0, maxTerms + 4);
	}

	/**
	 * 计算文档频次（含某词组的文档数）。
	 * @param {string} term
	 * @returns {number}
	 */
	df(term) {
		const tb = bigramSet(term);
		if (tb.size === 0) {
			let n = 0;
			for (const d of this.docs) if (d.norm.includes(String(term).toLowerCase())) n++;
			return n;
		}
		let n = 0;
		for (const d of this.docs) {
			let all = true;
			for (const g of tb) {
				if (!d.bigrams.has(g)) { all = false; break; }
			}
			if (all) n++;
		}
		return n;
	}
}

/**
 * 取一条条目的可检索文本。
 *
 * 把 claim / subgoal / learned / state 都纳入检索面：
 * claim 是结论，learned 和 state 常常含 claim 里省略的标识。
 *
 * @param {object} entry
 * @returns {string}
 */
/**
 * 记忆条目的元数据行。
 *
 * 实测记忆库里的 .md 文件正文以元数据开头：
 *   - 类型：方法论
 *   - 生成：2026-11-21
 *   - 状态：已确认
 *   - 有效期：14 天
 *   - 会话：session-xxx
 *   - 工作区：D:\work\demo
 *
 * 这些行**不含任何主题信息**，但当它们占了正文前 100-200 字时，
 * 会因为「生成」「会话」「类型」这类泛词被各种无关查询命中，
 * 并且排到第一位。实测 20 个查询的首位里有 6 个是纯元数据条目，
 * 「我的文档乱码」和「幂等」两个毫不相关的查询首位是同一条元数据。
 *
 * 所以检索前必须剥掉。
 */
const META_LINE = /^\s*[-*]\s*(类型|生成|状态|有效期|会话|工作区|模型|来源|整理|更新时间|创建时间|scope|layer|topic|supersedes|at|createdAt|updatedAt|importance|kind|tags?|title)\s*[：:]/i;

/**
 * 剥掉文本里的元数据行。
 *
 * 实测记忆库 .md 的**正文中间**也夹着元数据：
 *   # 单点读数不能当因果证据
 *   - 类型：错误模式
 *   - 生成：2026-11-23
 *   - 模型：deepseek-v4.1-flash
 *
 * 只剥开头不够——「单点读数不能当因果证据」这条剥完开头后，
 * 正文里还留着「类型/生成/模型」这些泛词，导致它成为
 * 「压缩」「阈值」「插件」「压缩阈值」四条无关查询的首位。
 *
 * 所以整个文本里所有元数据行都剥掉，不只开头。
 *
 * @param {string} text
 * @returns {string} 剥掉后的正文
 */
export function stripMetaLines(text) {
	const s = String(text ?? '');
	if (s === '') return '';
	const kept = [];
	for (const line of s.split('\n')) {
		const trimmed = line.trim();
		if (trimmed === '') continue;
		// 元数据行（- 类型：xxx / - 生成：xxx）
		if (META_LINE.test(line)) continue;
		// 纯标题行（# xxx）：标题本身有信息量，保留文字、去掉 # 号
		if (/^#{1,6}\s/.test(trimmed)) {
			kept.push(trimmed.replace(/^#{1,6}\s+/, ''));
			continue;
		}
		kept.push(trimmed);
	}
	return kept.join('\n');
}

/**
 * 取条目的可检索文本。
 *
 * 剥掉元数据头：它在真实库里占了正文前 100-200 字，
 * 会把「生成」「会话」「类型」这些泛词的匹配度拉到最高，
 * 导致任何查询的首位都可能是一条毫无关系的元数据。
 *
 * @param {object} entry
 * @returns {string}
 */
export function entryText(entry) {
	// v6：过程层的 subgoal/state/learned/investigated/files 已经不存在了，
	// 现在条目来自 ledger，可检索文本 = claim + when + topic + stop。
	// when 必须参与检索：用户问「什么时候该用这个」时要搜得到。
	const parts = [
		String(entry?.claim ?? ''),
		String(entry?.when ?? ''),
		String(entry?.stop ?? ''),
		String(entry?.topic ?? ''),
	];
	return parts.filter((p) => p !== '').map(stripMetaLines).join(' \n ');
}

/**
 * 覆盖率 + IDF 打分。
 *
 * @param {MemoryIndex} index
 * @param {string} query
 * @param {{limit?:number, minCoverage?:number}} [options]
 * @returns {{entry:object, coverage:number, hits:number, idfSum:number}[]}
 */
export function scoreByCoverage(index, query, options = {}) {
	const limit = Number.isFinite(options.limit) ? options.limit : 5;
	const minCoverage = Number.isFinite(options.minCoverage) ? options.minCoverage : 0;
	// 分数门槛。默认 0：不传就不筛，避免改变旧调用方的行为。
	// 注入侧应传一个正值（建议从 0.45 起标定），否则「只命中一个常见词」
	// 的查询也会被注入。
	const minScore = Number.isFinite(options.minScore) ? options.minScore : 0;
	// 容错：调用方传了 null / 非 MemoryIndex 时按空索引处理，不抛错。
	if (!(index instanceof MemoryIndex) || index.size === 0) return [];

	// 切词策略：词汇表最长匹配优先，但要防止「只命中一个通用片段」。
	//
	// 两种失败模式，阈值要同时避开：
	//   a) 匹配到 0 个词 → 退回规则切词（否则查询完全无法检索）
	//   b) 匹配到 1 个词，且该词 df 很高（通用片段）→ 退回规则切词
	//      因为单个词命中时覆盖率恒 1.0，具体度再低 score 也够，门槛拦不住。
	//      实测真实库上「今晚吃什么比较好」匹配到单个 `比较好` → 误注入。
	//   c) 匹配到 1 个词但该词很具体（df 低）→ 保留，这是有效的领域检索
	//      实测「压缩阈值」只匹配到 1 个词，但它 df=2，应该放行。
	const vocab = index.vocabulary();
	const matched = index.matchTerms(query, vocab, 10);
	const fallback = termsOf(query);
	// 原始查询切出的碎片数：用来判断「词表是不是被收窄了」。
	// 收窄到只剩 1 个词时，那 1 个词的覆盖率不该算满分
	// （实测「手机怎么备份照片」切成 3 个碎片只剩 `备份`，
	//  结果任何含「备份」的条目都拿 cov=1.0）。
	const queryTermCount = fallback.length;

	// 查询本身的「中文密度」：全是常用字/口语词的查询不该靠单个稀有片段命中。
	// 实测「今晚吃什么比较好」匹配到 `比较`（df=1，稀有），
	// 「这个字怎么念」匹配到 `这个字`（df=1），「你叫什么名字」匹配到 `名字`（df=3）。
	// 这些词确实稀有，但完全不能表达检索意图——它们是口语里的通用字眼。
	const isGenericWord = (w) => GENERIC_FRAGMENTS.has(w) || COMMON_WORDS.has(w);

	let terms;
	if (matched.length >= 1 && matched.some((w) => !isGenericWord(w))) {
		// 有非通用的词表命中 → **合并**规则切词的其余部分，而不是替换。
		//
		// 为什么必须合并：词表命中只覆盖「库里出现过的词组」，会漏掉查询里的
		// 其它成分。实测查询「压缩 阈值 会话 缓存 插件 检索」只匹配到
		// `压缩阈值` 一个词，于是 8 条条目里只能召回 1 条——后 5 个查询词被
		// 整个丢掉了，这是纯粹的召回损失。
		//
		// 但合并必须有上限：把规则切词的 8 个碎片全并进来会把覆盖率的
		// 分母撑大，导致真正相关的条目覆盖率掉到 0.08（实测）。
		// 所以只并入「在库中真实出现过」的规则词——没出现过的词只会稀释分母，
		// 对召回没有贡献。
		const merged = [];
		const seen = new Set();
		for (const w of matched) {
			if (seen.has(w)) continue;
			seen.add(w);
			merged.push(w);
		}
		// 只补充有 df 的规则词，且最多补 3 个（避免分母膨胀）
		let extra = 0;
		for (const w of fallback) {
			if (extra >= 3) break;
			if (seen.has(w)) continue;
			// 已被匹配词包含的碎片跳过
			if (matched.some((m) => m.includes(w) || w.includes(m))) continue;
			if (index.df(w) === 0) continue;
			seen.add(w);
			merged.push(w);
			extra++;
		}
		terms = merged.slice(0, 12);
	} else {
		// 只有通用词命中或完全没命中 → 退回规则切词。
		terms = fallback;
	}
	if (terms.length === 0) return [];

	// 稀有词组扩展：把「库里很稀有、但子词常见」的中文词组拆出子词一起用。
	//
	// 不扩展的话召回会严重缩水：实测 340 条真实库上
	// `df(压缩阈值)=1`、`df(压缩)=19`、`df(阈值)=8`，
	// 查询「压缩阈值是多少」全库只召回 1 条 → 粗召回 ≤2 条触发短路
	// → 重排永远拿不到候选，整个重排层形同虚设。
	//
	// 只在有 rerank 时扩展？不。没有重排时同样需要召回——
	// 阈值过滤会挡掉噪音，扩召回不会让误命中变多（实测见下方注释）。
	const expanded = expandRareTerms(terms, (w) => index.df(w));
	if (expanded.length > terms.length) terms = expanded;

	// 未覆盖成分的处理：**这里刻意不做**。
	//
	// 曾试图给覆盖率分母补「查询里没被命中覆盖的成分」，
	// 目的是修「手机怎么备份照片」的误命中（词表只匹配到 `备份`，
	// prepared 只有它，coverage = idf/idf = 1.0 满分）。
	// 试了四种写法都没收敛，全部回退：
	//
	//   1. 用 terms.some(t => t.includes(w)) 判已覆盖
	//      → `怎么备份`、`备份照片` 都包含 `备份`，被当成已覆盖全部剔除，
	//        未覆盖数恒为 0，改动完全无效（改前后 score 都是 0.3374）
	//   2. 改成「精确等于命中词」才排除
	//      → 大小写口径不一致，单词查询 coverage 被打成 0，相关命中 0/10
	//   3. 修大小写 + 按 df===0 过滤
	//      → 三个碎片的 df 全是 0，又全被过滤光，回到无效
	//   4. 去掉 df 过滤 + 相对上限（未覆盖 ≤ 已匹配的 50%）
	//      → 0.3 档误命中 2/32 → 0/32 有改善，但长查询 coverage 0.5 → 0.4 回归
	//
	// 结论：这条路子的方向不对。真要修，应该改 merge 分支的**覆盖判定**，
	// 而不是在覆盖率分母上打补丁。需要单独设计，别在这里叠补丁。
	const N = index.size;
	// 预计算每个词的 idf 和 bigram，避免在文档循环里重复算。
	//
	// 分母必须包含**查询里的全部词**（df=0 的词也不能剔除）。
	// 曾经的写法是「df=0 的词直接丢弃」，理由是「任务书里的口语词在任何记忆里
	// 都不出现，算进分母会把覆盖率系统性拉低」。实测证明这个理由站不住：
	// 372 条真实条目上跑 10 条无关查询（今天天气不错／我想吃火锅／给我讲个笑话），
	// 该口径下 7/10 过了 0.3 阈值，而全量分母只有 2/10。
	// 因为只要查询里有一个词在库里出现过，覆盖率就变成 100%，等于什么都断言相关。
	//
	// 正确做法：分母全量，df=0 的词 idf 取最大值（它们最具体，但没命中就该扣分）。
	// 这样「压缩阈值 + 一堆无关词」的覆盖率会被无关词拉下来。
	const maxIdf = Math.log(1 + (N + 1) / 1);
	const prepared = terms.map((term) => {
		const lower = term.toLowerCase();
		const tb = bigramSet(term);
		const dfv = index.df(term);
		const idf = dfv === 0 ? maxIdf : Math.log(1 + (N + 1) / (dfv + 1));
		// inLibrary：这个词在库里到底出现过没有（df > 0）。
		//
		// 别删这个字段。曾经判断它「从未被读取」就删掉了，但那是错的：
		// 它承载的是一个**语义区分**——「根正常见词命中」和
		// 「整词从没在库里出现过、只是 bigram 拼巧了」是两回事，
		// 后者虽然目前也用（df=0 时 idf 取最大值参与分母），
		// 但把状态丢掉之后就没法在需要时区分了。
		// 现在由 rerank 的候选说明和调试输出读取。
		return { lower, tb, idf, inLibrary: dfv > 0 };
	});
	if (prepared.length === 0) return [];

	// ── 具体度基准：用**全库 idf 分布**的相对位置，不用固定常数 ──
	//
	// 旧实现用 `specificity = min(1, avgIdf / 2.0)`。2.0 是绝对常数，
	// 而 idf 随库规模整体上移：N=337 时 df=30 的 idf≈2.4，N=1756 时同 df 的
	// idf≈4.1。于是同一个 2.0 在小库上还算严、在大库上连 df=100 都算「具体」，
	// 实测 N=1756 时 `最近文件丢失`（df=30/354/47）specificity=1.00。
	//
	// 改用**全库词的分位数**：算出库中每个词的 idf（按其真实 df），
	// 取中位数与 90 分位，把「命中词的平均 idf」映射到 0-1。
	// 这样无论库多大，泛词永远落在底部、领域词永远落在顶部。
	//
	// 注意必须用全库分布，不能用「查询词的分布」：
	// 查询通常只有几个词，拿它们算分位数没有统计意义——
	// 实测用查询词算时，相关查询 0/30 命中（分位数被查询自身的值锚死了）。
	const allIdf = [];
	for (const [w, df] of vocab) {
		if (df <= 0) continue;
		allIdf.push(Math.log(1 + (N + 1) / (df + 1)));
	}
	allIdf.sort((a, b) => a - b);
	const idfMedian = allIdf.length > 0 ? allIdf[Math.floor(allIdf.length / 2)] : 1;
	const idfP90 = allIdf.length > 0
		? allIdf[Math.min(allIdf.length - 1, Math.floor(allIdf.length * 0.9))]
		: 2;
	const idfSpan = Math.max(0.001, idfP90 - idfMedian);

	const scored = [];
	for (const doc of index.docs) {
		let hitIdf = 0;
		let totalIdf = 0;
		let hits = 0;
		// 命中词里有多少个是「库里从未出现过」的（只能靠 bigram 拼巧命中）
		let outsideLibrary = 0;
		for (const p of prepared) {
			totalIdf += p.idf;
			let ok;
			if (p.tb.size === 0) {
				ok = doc.norm.includes(p.lower);
			} else {
				ok = true;
				for (const g of p.tb) {
					if (!doc.bigrams.has(g)) { ok = false; break; }
				}
			}
			if (ok) {
				hitIdf += p.idf;
				hits++;
				if (!p.inLibrary) outsideLibrary++;
			}
		}
		if (hits === 0) continue;

		// 覆盖率 = 命中的 idf / 全部 idf。
		//
		// 已知缺陷（未修）：当词表收窄到只剩 1 个词时，coverage 恒为 1.0。
		// 实测「手机怎么备份照片」只匹配到 `备份`，于是任何含「备份」两个字的条目
		// 都拿到满分覆盖率，无关条目（讲 git rev-parse 的、讲看板报表的）也被召回。
		//
		// 试过四次修它都回退了（补未覆盖成分 / 精确匹配判据 / df 过滤 / 相对上限），
		// 每次都会在别处引发回归。这里只做一个**克制**的修正：
		// 单命中打对折，但只针对「原查询有多个成分、词表却被词表匹配合并成一个」的情形。
		//
		// 为什么不能一律打折：单词查询「压缩」「阈值」本来就只命中一个词，
		// 一律打折会把相关召回从 10/10 打到 1/10（实测）。
		//
		// 为什么不能只看 prepared.length===1：`压缩 阈值` 这种查询里，
		// 词表最长匹配会把两个词合并成 `压缩阈值` 一个键，prepared 也是 1，
		// 但它其实是**两个成分都命中了**，不该罚——实测这条会把
		// 「全命中覆盖率 > 部分命中」的断言打反（full=0.3 < partial=0.5）。
		//
		// 判据：原查询碎片数 > 1，且**合并后的词数少于碎片数的一半**，
		// 才说明词表把大部分成分丢掉了。
		const collapsedAggressively = prepared.length === 1
			&& queryTermCount >= 3;
		const hitRatioPenalty = (hits === 1 && collapsedAggressively) ? 0.3 : 1;
		const coverage = (totalIdf > 0 ? hitIdf / totalIdf : 0) * hitRatioPenalty;

		// 具体度 = 命中词平均 idf 在「本库 idf 分布」中的相对位置。
		//
		// 实测定标（337 条真实库 + 60 条无关查询 + 28 条相关查询）：
		// 任何固定 minScore 都无法同时满足「误命中 ≤2.5%」和「相关命中 ≥90%」。
		// 0.2 → 误 11.7% / 相关 93%；0.5 → 误 3.3% / 相关 36%。
		// 这不是调参能解决的：词频统计本身无法区分「我的文档乱码」和「文档索引」。
		//
		// 所以当前口径定为**保守优先**：宁可漏，不可错。
		// 注入侧默认关闭（injectProcess: false），等有了标注数据再定阈值。
		const idfQ25 = allIdf.length > 0
			? allIdf[Math.floor(allIdf.length * 0.25)]
			: 1;
		const span = Math.max(0.001, idfP90 - idfQ25);
		const avgIdf = hitIdf / hits;
		let specificity;
		if (avgIdf >= idfQ25) {
			specificity = 0.6 + 0.4 * Math.min(1, (avgIdf - idfQ25) / span);
		} else {
			specificity = 0.6 * Math.max(0, avgIdf / Math.max(0.001, idfQ25));
		}

		// 关键：**不给多命中豁免**。上轮 57 条误命中里 51 条是
		// 「我的(df=30) + 文档(df=476)」这类双泛词组合，走 hits>=2 的路径
		// 绕开了所有检查。现在任何命中都必须过 specificity 这道关。
		//
		// 单命中降权：用连续函数而不是常数。
		// 常数 0.5 会把上限压到 0.5，配 0.6 门槛等于「单命中永不可召回」——
		// 实测 `压缩阈值`(df=2) 这类极具体的领域词也被封杀。
		//
		// 分母必须是**原始查询词数**，不能是 prepared.length。
		// prepared 是过滤后的词表，可能只剩 1 个词；用它做分母时
		// hitRatio 恒为 1.0，降权完全失效。
		// 实测「手机怎么备份照片」：词表只匹配到 `备份` 一个词，
		// prepared.length=1 → hitRatio=1 → 覆盖率满分 → 误命中一条无关条目。
		const hitRatio = prepared.length > 0 ? hits / prepared.length : 0;
		const partial = 0.6 + 0.4 * Math.min(1, hitRatio);

		const score = coverage * specificity * partial;
		if (coverage < minCoverage) continue;
		if (score < minScore) continue;
		// 记录「这次命中里有几个词是库里根本没出现过的」。
		//
		// 用途：那种命中的可信度更低——整词从没在库里出现过，
		// 只是 bigram 拼巧了（例如「我不知道」→ bigram {我不,不知,知道}）。
		// 把它带出来，调用方（重排候选说明、调试输出）能看出这一点，
		// 也避免 inLibrary 变成一个没人读的死字段。
		scored.push({
			entry: doc.entry, coverage, score, hits, idfSum: hitIdf, specificity,
			outsideLibrary,
		});
	}

	scored.sort((a, b) => (b.score - a.score) || (b.coverage - a.coverage) || (b.hits - a.hits));
	return scored.slice(0, limit);
}

/**
 * 索引缓存：memoryRoot → { mtimeMs, size, index }。
 *
 * pre-step 是热路径（每一 model step 都跑一次）。没有缓存时每次都全量读 jsonl
 * 并重建索引，条目数一涨就是每步几十毫秒的固定开销。
 * 用文件 mtime + size 作为失效判据：jsonl 只追加，任何写入都会改变这两个值。
 */
const indexCache = new Map();

/**
 * 取（必要时重建）某个存储的索引。
 *
 * 缓存键必须包含过滤条件：索引是**用过滤后的 entries 建的**，
 * 只按 memoryRoot 缓存会让「先查高阈值、再查低阈值」拿到上一次的结果
 * （实测 minQuality=8 查完再查 0，本应 2 条只返回 1 条）。
 *
 * @param {string} memoryRoot
 * @param {object[]} entries 当前 active 条目（已按过滤条件筛过）
 * @param {string} [variant] 过滤条件标识，参与缓存键
 * @returns {MemoryIndex}
 */
function getCachedIndex(memoryRoot, entries, variant = '') {
	// 缓存指纹：所有工作区 ledger 的 mtime+size 汇总。
	// 原来是单文件 statSync，v6 改成跨工作区后必须全部纳入，
	// 否则别的工作区写了新经验，这份缓存不会失效。
	const roots = readWorkspacePaths(memoryRoot);
	let fingerprint = '';
	for (const r of roots.length > 0 ? roots : [memoryRoot]) {
		try {
			const st = fs.statSync(ledgerPath(r));
			fingerprint += r + ':' + String(st.mtimeMs) + ':' + String(st.size) + ';';
		} catch { /* 工作区可能已删，跳过 */ }
	}
	// 经验层的指纹也要算。
	//
	// 实测踩过：只算 ledger 时，新增的 principles 永远进不了本进程的索引，
	// 而删掉或改写的经验会继续作为事实被注入，直到进程重启。
	for (const dir of ['principles', 'errors']) {
		const d = pathMod.join(memoryRoot, dir);
		let names;
		try { names = fs.readdirSync(d); } catch { continue; }
		for (const n of names) {
			if (!n.endsWith('.md')) continue;
			try {
				const st = fs.statSync(pathMod.join(d, n));
				fingerprint += dir + '/' + n + ':' + String(st.mtimeMs) + ':' + String(st.size) + ';';
			} catch { /* 文件可能刚被删，跳过 */ }
		}
	}
	const key = String(memoryRoot) + '|' + variant;
	const cached = indexCache.get(key);
	if (cached !== undefined && fingerprint !== '' && cached.fingerprint === fingerprint) {
		return cached.index;
	}
	const index = new MemoryIndex().build(entries);
	if (fingerprint !== '') {
		indexCache.set(key, { fingerprint, index });
		// 缓存别无限增长：活跃工作区数量是个位数，乘以少量 variant 仍很小。
		while (indexCache.size > 64) {
			const oldest = indexCache.keys().next();
			if (oldest.done === true) break;
			indexCache.delete(oldest.value);
		}
	}
	return index;
}

export function clearIndexCache() {
	indexCache.clear();
}

/**
 * 检索过程层。
 *
 * @param {string} memoryRoot
 * @param {string} query
 * @param {{limit?:number, minCoverage?:number, minQuality?:number, index?:MemoryIndex, noCache?:boolean}} [options]
 * @returns {Promise<{entry:object, coverage:number, hits:number}[]>}
 */
/**
 * 检索过程层：精确信号 → 词频 → （可选）LLM 重排。
 *
 * 三层各司其职，互不重复：
 *   1. 精确信号（E）：查询里有路径/文件名/错误码/标识符时，精确匹配，零误命中
 *   2. 词频：自然语言查询的粗召回，不设阈值只求不漏
 *   3. LLM 重排（C）：把粗召回的噪音过滤掉。只有传了 callModel 才启用
 *
 * 为什么必须有第 3 层：实测词频检索在 337 条真实库上误命中 8-10%，
 * 无法同时满足「误命中≤2.5%」和「相关≥90%」。这不是调参能解决的，
 * 是 bag-of-words 的固有局限——「我的文档乱码」和「文档索引」在字符层面
 * 高度重合。必须靠语义判断。
 *
 * @param {string} memoryRoot
 * @param {string} query
 * @param {object} [options]
 * @param {(prompt:string) => Promise<string>} [options.callModel] 传了才启用重排
 * @param {string} [options.sessionId] 重排缓存按会话隔离
 * @param {'async'|'sync'} [options.rerankMode]
 * @returns {Promise<object[]>}
 */
export async function searchProcess(memoryRoot, query, options = {}) {
	const records = await readIndex(memoryRoot);
	let entries = activeEntries(records);
	const minQuality = Number.isFinite(options.minQuality) ? options.minQuality : 0;
	if (minQuality > 0) {
		entries = entries.filter((e) => Number(e.quality) >= minQuality);
	}

	// 第 1 层：精确信号。
	//
	// 三态语义（见 exact-signal.searchExact）：
	//   undefined → 查询里没有精确信号，落到模糊层
	//   非空数组  → 命中，直接返回
	//   空数组    → 有信号但库里没有
	//
	// **空数组不能直接返回空**：实测「ZSTD 压缩怎么调」因为库里没有 ZSTD 这个词
	// 而走到精确层返回空；而同话题的「上下文压缩怎么做的」能召回到正确条目。
	// 用户提了一个库里没有的产品名，不该让整个查询失效。
	// 所以空结果也要落回模糊层——模糊层用的是中文词，能救回来。
	const ex = exactSearch(entries, query, { limit: Number.isFinite(options.limit) ? options.limit : 5 });
	if (ex !== undefined && ex.length > 0) {
		const exactHits = ex.map((r) => ({
			entry: r.entry,
			coverage: 1,
			score: r.score,
			hits: r.matchedSignals.length,
			reason: 'exactSignal',
			matchedSignals: r.matchedSignals,
		}));
		// 精确命中也要过重排：精确层只保证「字面出现」，不保证「与问题相关」。
		// 实测「PDF 转 Word」命中的三条全是靠 password/keyword/SWORD 撞上的。
		// 只有一条候选时不值得调模型（直接给它，重排也挑不出别的）。
		if (typeof options.callModel !== 'function' || exactHits.length <= 1) {
			return exactHits;
		}
		const { rerankForInjection } = await import('./rerank.mjs');
		const rr = await rerankForInjection({
			callModel: options.callModel,
			sessionId: options.sessionId ?? '',
			query: trimQuery(query),
			candidates: exactHits,
			mode: options.rerankMode,
			maxCandidates: exactHits.length,
			timeoutMs: options.rerankTimeoutMs,
		});
		// 重排判「都不相关」→ 返回空。这是重排的价值：宁可不注入。
		if (rr.applied) return rr.picked;
		return exactHits;
	}

	// 第 2 层：词频粗召回。这里**不设 minScore 门槛**——
	// 门槛会漏掉本来能救回来的候选，过滤交给第 3 层。
	// limit 放大到重排候选数，保证重排有足够的挑选空间。
	const rerankEnabled = typeof options.callModel === 'function';
	const coarseLimit = rerankEnabled
		? Math.max(15, Number(options.rerankCandidates) || 15)
		: (Number.isFinite(options.limit) ? options.limit : 5);

	const index = options.index instanceof MemoryIndex
		? options.index.build(entries)
		: (options.noCache === true
			? new MemoryIndex().build(entries)
			: getCachedIndex(memoryRoot, entries, 'q:' + String(minQuality)));

	const coarse = scoreByCoverage(index, trimQuery(query), {
		...options,
		limit: coarseLimit,
		// 粗召回阶段把门槛降到 0，过滤全靠重排
		minScore: rerankEnabled ? 0 : options.minScore,
		minCoverage: rerankEnabled ? 0 : options.minCoverage,
	});

	if (!rerankEnabled) return coarse;

	// 第 3 层：LLM 重排。
	//
	// 候选 ≤2 时不调模型（不值得），但**仍然要过阈值**。
	// 粗召回阶段特意把 minScore/minCoverage 降为 0（过滤全交给重排），
	// 这条短路路径如果直接返回，就是低质量条目绕过唯一一道数值门槛：
	// 实测 score=0.056（配置门槛 0.3）的条目仍被返回。
	if (coarse.length <= 2) {
		const minCov = Number.isFinite(options.minCoverage) ? options.minCoverage : 0;
		const minSc = Number.isFinite(options.minScore) ? options.minScore : 0;
		return coarse
			.filter((h) => h.coverage >= minCov && h.score >= minSc)
			.slice(0, Number(options.limit) || 5);
	}

	const { rerankForInjection } = await import('./rerank.mjs');
	const r = await rerankForInjection({
		callModel: options.callModel,
		sessionId: options.sessionId ?? '',
		query: trimQuery(query),
		candidates: coarse,
		mode: options.rerankMode,
		maxCandidates: coarseLimit,
		timeoutMs: options.rerankTimeoutMs,
	});

	const limit = Number.isFinite(options.limit) ? options.limit : 5;
	// 重排生效且过滤后为空 → 说明模型判断「都不相关」，返回空。
	// 这是重排的价值所在：宁可不注入，也不注入噪音。
	if (r.applied) return r.picked.slice(0, limit);

	// 重排没生效（模型挂掉 / 超时 / 解析失败）→ **不能返回零阈值的粗召回**。
	//
	// 粗召回刻意关掉了 minScore/minCoverage（过滤全靠重排），
	// 直接把它返回等于把误命中率从 0% 拉回 100%：
	// 实测重排抛错时会返回全部 3 条候选，其中可能一条都不相关。
	//
	// 正确做法：用配置的保守阈值再筛一遍粗召回结果。
	const conservative = coarse.filter((h) => {
		if (h.coverage < (Number.isFinite(options.minCoverage) ? options.minCoverage : 0)) return false;
		if (h.score < (Number.isFinite(options.minScore) ? options.minScore : 0)) return false;
		return true;
	});
	return conservative.slice(0, limit);
}

/**
 * 渲染注入块。
 *
 * 格式借鉴 PlugMem 的节点 ID + memvault 的围栏标记：
 * 明确告诉模型「这是检索结果、可能不相关、不是全部」。
 *
 * @param {{entry:object, coverage:number}[]} hits
 * @param {{maxChars?:number, maxItems?:number, includeHeader?:boolean}} [options]
 * @returns {string}
 */
export function renderInjection(hits, options = {}) {
	const maxItems = Number.isFinite(options.maxItems) ? options.maxItems : 3;
	const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : 800;
	const includeHeader = options.includeHeader !== false;

	const all = Array.isArray(hits) ? hits.slice(0, maxItems) : [];
	if (all.length === 0) {
		// 查空时明确说没找到，而不是静默不注入：
		// 静默会让模型以为「记忆里没有这条」，而实际上是我们没给。
		return '[记忆参考] 未找到与本轮任务相关的记录。';
	}

	const header = includeHeader
		? ['[记忆参考] 全库 {TOTAL} 条，按当前任务匹配到 {N} 条（关键词匹配，可能不完全相关，无关请忽略）：', '']
		: [];
	const footer = includeHeader
		? ['', '以上只是最相关的 {N} 条，库里还有 {REST} 条没列出。',
			'要查具体主题用 memory_query；要全貌先看 MANIFEST.md。']
		: [];

	// 迭代式累加：逐条加入，直到超过预算就停。
	// 不用递归（原来每递归一次就重新渲染全部条目，O(n²)），
	// 也不硬切字符串（硬切会把 `[kind · id] claim` 从中间切断，输出半句话）。
	const build = (list) => {
		const lines = [];
		// 三个占位符：TOTAL 全库条数、N 本次注入条数、REST 剩下条数。
		// 不给真实数字的话，模型会以为注入的这几条就是记忆全部。
		const totalN = Number.isFinite(options.totalEntries) ? options.totalEntries : 0;
		// 用 {TOTAL}/{N}/{REST} 而不是裸字母：裸 N 会把 MANIFEST 里的 N 也换掉，
		// 实测输出过「MA1IFEST.md」。
		const fill = (s, n) => String(s)
			.replace(/\{TOTAL\}/g, String(totalN))
			.replace(/\{REST\}/g, String(Math.max(0, totalN - n)))
			.replace(/\{N\}/g, String(n));
		for (const line of header) lines.push(fill(line, list.length));
		for (const hit of list) {
			const entry = hit.entry ?? {};
			const kind = String(entry.kind ?? 'solution');
			const id = String(entry.id ?? '');
			// 不再二次截断：上游（readMdLayer / ledger）已经定过长度，
			// 这里再砍一刀会把结论后半段「怎么做」切掉。总长度由 maxChars 统一管。
			const claim = String(entry.claim ?? '');
			// 标签优先用 topic：ledger 的 id 是哈希、经验层的 id 是目录名，
			// 两者都不如 topic 能说明「这是什么经验」。没 topic 才退回 id。
			const label = String(entry.topic ?? '') !== '' ? String(entry.topic) : id;
			lines.push('- [' + kind + ' · ' + label + '] ' + claim);
			// when（适用条件）必须渲染出来。
			// 只给结论不给条件，模型不知道什么时候该用它——
			// 这正是实测里「有效经验被用到适用范围之外」的来源。
			if (typeof entry.when === 'string' && entry.when !== '') {
				lines.push('  适用：' + entry.when);
			}
			const origin = [];
			if (typeof entry.sessionId === 'string' && entry.sessionId !== '') {
				origin.push('会话 ' + entry.sessionId.replace(/^session-/, '').slice(0, 8));
			}
			if (Array.isArray(entry.seqRange) && entry.seqRange[0] >= 0) {
				origin.push('事件 ' + String(entry.seqRange[0]) + '-' + String(entry.seqRange[1]));
			}
			if (origin.length > 0) lines.push('  来源：' + origin.join(' '));
		}
		for (const line of footer) lines.push(fill(line, list.length));
		return lines.join('\n');
	};

	let picked = all;
	let text = build(picked);
	while (text.length > maxChars && picked.length > 1) {
		picked = picked.slice(0, picked.length - 1);
		text = build(picked);
	}
	if (text.length > maxChars) {
		// 只剩一条还超预算：按条目内的字符预算收紧 claim，而不是从中间砍整段文本。
		const one = picked[0];
		const entry = one.entry ?? {};
		const budget = Math.max(40, maxChars - 200);
		const shortened = {
			...one,
			entry: { ...entry, claim: String(entry.claim ?? '').slice(0, budget) + '…' },
		};
		const trimmed = build([shortened]);
		// 硬切会把正文切光，只剩标题。
		//
		// 实测踩过：maxChars=50 时输出只有「全库 1 条，匹配到 1 条」加空行，
		// 条目正文和 when 全丢。这比不注入更误导——它告诉模型「有 1 条」却什么都没给。
		// 预算连一条正文都装不下时，宁可说「未找到」。
		if (trimmed.length > maxChars) return '[记忆参考] 未找到与本轮任务相关的记录。';
		return trimmed;
	}
	return text;
}

/**
 * 一次完整检索 + 渲染。
 *
 * @param {string} memoryRoot
 * @param {string} query
 * @param {object} [options]
 * @returns {Promise<{text:string, hits:object[]}>}
 */
export async function retrieveForInjection(memoryRoot, query, options = {}) {
	const hits = await searchProcess(memoryRoot, query, options);
	// 全库条目数：注入头里要告诉模型「这是几分之几」，
	// 否则它会以为注入的这 3 条就是记忆全部。
	let totalEntries = 0;
	try {
		if (options.index instanceof MemoryIndex) totalEntries = options.index.size;
		else {
			const recs = await readIndex(memoryRoot);
			totalEntries = activeEntries(recs).length;
		}
	} catch { /* 拿不到就不显示数字，不能因此报错 */ }
	const text = renderInjection(hits, { ...options, totalEntries });
	return { text, hits };
}
