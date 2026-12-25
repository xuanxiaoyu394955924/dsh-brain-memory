import { promises as fs } from 'node:fs';
// 同步文件 API 必须从 node:fs 本体取：`promises` 命名空间上没有 readdirSync/statSync，
// 调它会抛 TypeError。而这个错误如果被 catch 吞掉，表现是「提炼链静默不执行」——
// 实测 locateSessionFile 永远返回 undefined，runExtraction 一次都进不去。
import { readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

/** 插件自身所在目录：seeds/ 里的内置资产要按它定位。 */
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
import { createHash } from 'node:crypto';
import { scaffold, needsScaffold, PROJECT_TEMPLATE, installSeededSkills } from './lib/scaffold.mjs';
import { collectSettledInput, collectRecentClaims, collectTitleIndex, collectSessionDigest, recordUsage, readUsage, parseDreamCandidates } from './lib/dream.mjs';
import { readComparableEntries, closestEntry, similarityBounded as similarityOf } from './lib/dedupe.mjs';
import { buildReflectionPrompt, parseReflectionOps, buildAbstractPrompt, buildAbstractPromptWithDetail, parseDetailRequest, parseAbstractOps, ENTRY_DIRS } from './lib/reflect.mjs';
import { retrieveForInjection } from './lib/retrieve.mjs';
import { lastUserText, lastGoalText, decideInjection, appendMessage } from './lib/inject.mjs';
import { callModel, classifyResult } from './lib/model-call.mjs';
import { INJECT_KIND } from './lib/constants.mjs';
import { appendReview, readReviewLog, summarize } from './lib/review-log.mjs';
import {
	rebuildProgressIndex, readProgressIndex, searchProgressIndex,
	parseProgressEntry, appendProgressIndex,
} from './lib/progress-index.mjs';
import { isReadOnlyTool as isReadOnlyToolFn, computeReadOnlyDeny } from './lib/tool-classify.mjs';

/**
 * Layered memory for DSH.
 *
 * Governing rule: the injected system-prompt text must be a CONSTANT. The
 * provider caches on the request prefix, so one byte of drift re-bills the
 * whole context. Measured here: 86.2% cache hit over 6511 turns.
 *
 * Injected (stable):
 *   1. full text of <memory>/identity/IDENTITY.md
 *   2. the path of <memory>/MANIFEST.md
 *
 * Everything else loads on demand through tools. The per-workspace ledger is
 * written locally but never injected.
 */

const SECTION_NAME = 'brain:context';
/** How often the dream poller evaluates its conditions. */
const MANIFEST_NAME = 'MANIFEST.md';
const IDENTITY_REL = path.join('identity', 'IDENTITY.md');
/**
 * Built-in skill installed into skills/ when `contextBudget` is on.
 *
 * Kept here rather than in scaffold because it must be addable and removable at
 * runtime: scaffold only runs on first launch, so a switch would have no effect
 * on an existing install.
 */
const CONTEXT_BUDGET_SKILL = `# 上下文预算

一句话原则：**省的不是输出字数，是读进来的字节——每个字节都会驻留到会话结束。**

## 四条铁律

**1. 先定位后读取。** 任何大文件：Grep 拿行号 → Read 只读那一段（≤200 行）。用户明确要通读时才整读，且先报文件大小与预估 token。

**2. 单次返回有上限。** 单次工具返回目标 ≤20KB。超了就分段、收敛、或派子 agent。Glob 必带具体 pattern + limit≤50；Bash 长输出必加 head/wc。

**3. 不重复搬运。** Write 后靠路径引用，不重读；回复里不复述刚写的大段文本。用专用工具（Read/Grep/Glob），不用 shell 替代。

**4. 大活外包，回灌限额。** 大范围探索、多文件分析、批量处理 → 派子 agent。派单必须写明：只回结论+路径+关键数据，限 XXX 字，禁止粘贴原文/日志/代码全文。

## 执行度：把规则变成动作，不变成清单

自检清单会被静默跳过。改成下面三条硬动作，命中就执行：

1. **读取闸门**：任何读取前先问「能否 Grep 定位后只读一段」。答案为否且不整读报备 → 才读全文。
2. **超限截断**：工具返回如果明显超 20KB 或刷屏，立刻停止后续同类调用，先总结已得结论再继续。
3. **外包声明**：派子 agent 时，报告字数上限写进任务描述的第一行；没写等于没派。

机械化部分交给代码：能用 limit/head/slice 收敛的，不靠记忆；能用断言验证的，不靠肉眼。

## 排查上下文问题（固定四步）

1. 定位会话 jsonl → 2. 画 input_tokens 曲线找暴涨点 → 3. 工具返回字节数排行找元凶 → 4. 算 cacheRead/input 判断真实计费。

结论区分「窗口占用」与「真实计费」。只读解析，不改会话文件。

## 批量读图：图片不进主会话

**核心事实**：图片一旦进入主会话上下文，就会打断前缀缓存。
缓存只能命中到第一张图之前的纯文本，图片及其之后的内容**每次请求都全价重算**。
实测一个 241 张图 / 122.5 MB 的会话，缓存命中率长期只有个位数。

所以读图不是「小心点读」，是**图片根本不该出现在主会话里**。

### 硬规则

1. **一张图一个子代理。** 主会话只发任务、收文字结论，自己从不调读图工具。
   子代理回传的只有结论（关键数值、判定、问题点），图片 attachment 不跟着回来。
2. **派单必须写明**：只回文字结论，不要返回图片本身、不要返回图片引用。
3. **单个会话读图总量设上限。** 超过二三十张就该换会话——图片会一直驻留到会话结束。
4. **能先筛就别先读。** 先用脚本按尺寸/比例/文件大小把候选砍掉一大半，再让子代理看图确认。
5. **子代理模型挑支持图片的便宜档。** 读图是纯体力活，不值得用最贵的模型；
  · 需要读图时，挑已配置的、支持图片的便宜模型调用，不要默认假设本机装有特定免费模型。
   具体可选模型随时会变，用之前先查当前 profile 里配了什么。
6. **不要给整张大网格图让子代理逐格看。** 缓存命中不了、token 暴涨；
   正确做法是代码先判定，只对少量抽样行看图确认。

### 筛图链路（省掉 80% 的读图量）

   原始素材（上万张）
     ↓ 脚本按硬指标筛：比例、面积、尺寸、排除目录
   候选（约 20%）
     ↓ 子代理逐张看，只回文字结论
   命中项

按竖屏比例（1.38–2.65）加面积下限（≥0.4M）从 22614 张筛到 4869 张（21.5%），
再交子代理确认，实测命中率 62.5% —— 比全量读图省掉近八成。

筛图脚本放各工作区自己的 probe/ 下，不要塞进本技能。

### 例外

用户自己在主会话发的截图绕不过去——那张图必然进上下文。
只能少发大图，或者接受那一次全量重算。
`;

/** File name of the built-in skill inside skills/. */
// Skills are directories now: skills/<name>/SKILL.md. Writing the old flat
// 上下文预算.md would sit beside the directory and shadow it in listings.
const CONTEXT_BUDGET_DIR = '上下文预算';

const KNOWLEDGE_SIGNAL =
	/必须|不能|不要|禁止|注意|切记|务必|原则|约定|规则|口径|根因|结论|教训|只能|一定要|应当|不得|坑|踩过|导致|否则|正确做法|建议/;

const NARRATION_SIGNAL = /已(完成|生成|运行|保存|修改|更新|修复|安装|按)|执行完毕|测试通过|搞定/;

const SELF_TALK_SIGNAL =
	/(?:^|[。！？\n])\s*(?:我|让我|咱们)(?:需要|要|应该|会|先|再|就|来|给出|写|梳理|继续|看|检查|确认|建议|想|决定|给)|我需要|我要|让我|我应该|我先|我给出|我建议|我想|我决定|我继续|我来|写下|梳理清楚|重新组织|这轮|刚才|之前每次|尽量|试试|看看/;

const EN_SELF_TALK = /^(?:Let me|I'll|I will|Actually|Now let|So |That |Wait|Hmm|Okay|Here)/i;

const USER_TALK_SIGNAL =
	/要不要我|要我|问用户|用户要不要|用户需要我|用户想|给用户|告诉用户|给结论|给建议|给方案|给完整|选哪个|选择哪个|不要太长|简洁|先给结论|直接告诉|直接给|下面给|我按|按这个顺序|我建议按|给一个|给出结论|给出完整/;

/**
 * 从 markdown 里读出所有二级章节名。不预设列表——用户随时可能加新章节。
 */
/**
 * 记一笔「章节认领失败」，用来发现文档结构缺口。
 *
 * 想法来自一条 dream 脑洞：如果某一类内容长期没有章节可归，
 * 说明这份文档本来就缺一节，而不是写的人老写错。
 * 所以拒绝的时候不要只报错，要留下痕迹——攒够次数就能看出来。
 *
 * 存成 jsonl，一行一次，便于统计；不设上限但按天滚动，老记录归档。
 */
/**
 * 位置类断言会过期。
 *
 * 想法来自一条 dream 脑洞：「我知道它在哪」这类知识天然会漂，
 * 把它当缓存条目——写下找到时文件的 mtime，文件一变就该重新找。
 *
 * 只在写入时显式传 locateFile 才记，不靠猜（关键词判「这是位置记忆」换环境就失效）。
 * 返回 undefined 表示新鲜或不是位置类；否则返回失效原因与确认提示。
 */
async function checkLocate(entry) {
	const loc = entry?.locates;
	if (loc === undefined || typeof loc.file !== 'string' || loc.file === '') return undefined;
	const st = await fs.stat(loc.file).catch(() => null);
	if (st === null) {
		return { why: '文件已不存在', file: loc.file };
	}
	if (Math.round(st.mtimeMs) !== Math.round(Number(loc.mtime ?? 0))) {
		// 报「文件现在是什么时候改的」，不是「当初什么时候记的」。
		// 本地时区格式化：toISOString 是 UTC，直接切 10 位会差一天。
		const d = new Date(st.mtimeMs);
		const pad = (n) => String(n).padStart(2, '0');
		const when = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
			+ ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
		return { why: '文件在 ' + when + ' 改过', file: loc.file };
	}
	return undefined;
}
async function noteSectionMiss(root, want, claim) {
	try {
		const file = path.join(root, 'identity', 'section-miss.jsonl');
		const row = {
			at: Date.now(),
			want: String(want ?? ''),
			hint: String(claim ?? '').slice(0, 60),
		};
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.appendFile(file, JSON.stringify(row) + '\n', 'utf8');
	} catch {
		// 统计失败不能挡住主流程
	}
}
function listSections(body) {
	return [...String(body).matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
}

/**
 * 把一行插到指定章节的末尾（该章节最后一条之后）。
 * 章节不存在时返回 undefined，由调用方决定是拒绝还是新建。
 */
function insertIntoSection(body, section, line) {
	const lines = String(body).split('\n');
	const start = lines.findIndex((l) => l.trim() === '## ' + section);
	if (start < 0) return undefined;
	// 找下一章节起点，或文件末尾
	let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
	if (end < 0) end = lines.length;
	// 从后往前找该段最后一条非空行，插在它后面
	let at = end - 1;
	while (at > start && lines[at].trim() === '') at--;
	const before = lines.slice(0, at + 1);
	const after = lines.slice(at + 1);
	return [...before, line, ...after].join('\n');
}

/**
 * 在文件末尾新建一个章节。
 */
function appendSection(body, section, line) {
	const base = String(body).trimEnd();
	return base + '\n\n## ' + section + '\n\n' + line + '\n';
}
function readVolatile(value, fallback) {
	if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
		const snapshot = value.get();
		return snapshot === undefined ? fallback : snapshot;
	}
	return value === undefined || value === null ? fallback : value;
}

/** Shared runtime state for auto model resolution (populated inside apply). */
const modelRuntime = {
	llm: undefined,
	/** Most recently active session id (for background tasks that follow the session model). */
	lastSessionId: '',
	/** last model actually used per session id: { provider, model } */
	lastBySession: new Map(),
	/** cached available model list for auto-pick */
	cache: undefined,
	cacheAt: 0,
};

/**
 * Resolve an effective { provider, model } when config leaves one or both empty.
 *
 * Order:
 *   1. Explicit config value when non-empty.
 *   2. Current session's last assistant message model (fills missing half).
 *   3. Available models from ctx.llm (flash / cheap class preferred for background tasks).
 *
 * Returns undefined when no usable model exists, so callers can skip cleanly
 * instead of calling a hardcoded provider that is not installed.
 */
async function resolveModelTarget(preferredProvider, preferredModel, sessionId) {
	let p = String(preferredProvider ?? '').trim();
	let m = String(preferredModel ?? '').trim();
	if (p !== '' && m !== '') return { provider: p, model: m };

	const sid = String(sessionId ?? '');
	// Only follow the session model when neither half is pinned. If the user pinned
	// just a provider (or just a model), filling the other half from the session
	// could produce a combination that provider does not support; the pool lookup
	// below picks a valid match instead.
	if (sid !== '' && p === '' && m === '') {
		const last = modelRuntime.lastBySession.get(sid);
		if (last !== undefined) {
			p = String(last.provider ?? '');
			m = String(last.model ?? '');
		}
	}
	if (p !== '' && m !== '') return { provider: p, model: m };

	const llm = modelRuntime.llm;
	if (llm !== undefined && typeof llm.listProviders === 'function') {
		const now = Date.now();
		if (modelRuntime.cache === undefined || now - modelRuntime.cacheAt > 300_000) {
			const list = [];
			try {
				const providers = llm.listProviders() ?? [];
				for (const prov of providers) {
					const pid = String(prov?.id ?? prov?.name ?? prov ?? '');
					if (pid === '' || typeof llm.listModels !== 'function') continue;
					let models = [];
					try { models = await llm.listModels(pid); } catch { continue; }
					for (const item of Array.isArray(models) ? models : []) {
						const mid = String(item?.id ?? item?.name ?? item ?? '');
						if (mid !== '') list.push({ provider: pid, model: mid });
					}
				}
				if (list.length > 0) {
					modelRuntime.cache = list;
					modelRuntime.cacheAt = now;
				}
			} catch { /* enumeration unavailable: fall through */ }
		}
		const pool = modelRuntime.cache ?? [];
		// Narrow by explicitly requested half. If the user pinned a provider or model
		// that is not in the available list, return undefined instead of pairing it
		// with an unrelated provider/model from the pool.
		const byProvider = p !== '' ? pool.filter((x) => x.provider === p) : pool;
		if (p !== '' && byProvider.length === 0) return undefined;
		const byModel = m !== '' ? byProvider.filter((x) => x.model === m) : byProvider;
		if (m !== '' && byModel.length === 0) return undefined;
		const candidates = byModel;
		const flash = candidates.find((x) => /flash/i.test(x.model))
			?? candidates.find((x) => /mini|lite|fast/i.test(x.model));
		const chosen = flash ?? candidates[0];
		if (chosen !== undefined) {
			if (p === '') p = chosen.provider;
			if (m === '') m = chosen.model;
		}
	}

	if (p === '' || m === '') return undefined;
	return { provider: p, model: m };
}

/**
 * Single-flight wrapper: concurrent callers share one in-flight promise; the slot
 * is cleared on settle (success or failure) so the next call starts fresh.
 */
function singleFlight() {
	let inflight = null;
	return (fn) => {
		if (inflight !== null) return inflight;
		inflight = Promise.resolve().then(fn).finally(() => { inflight = null; });
		return inflight;
	};
}

/**
 * Wait for a promise at most `ms`; resolve with `sentinel` on timeout and `false`
 * on rejection. The underlying promise keeps running (used for background scans).
 */
function withSoftTimeout(promise, ms, sentinel) {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) { settled = true; resolve(sentinel); }
		}, ms);
		if (typeof timer.unref === 'function') timer.unref();
		Promise.resolve(promise).then(
			(value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
			() => { if (!settled) { settled = true; clearTimeout(timer); resolve(false); } },
		);
	});
}

export const name = 'brain';

/**
 * Host-side Remote service read by the client badge.
 *
 * The HTTP route under /api never became reachable in this host build (404 even
 * for the host's own /api/sessions, with a valid signed cookie), so the badge
 * talks to this service instead. A Remote service is the transport the host
 * provides for exactly this: client code calls a Host method with no HTTP
 * surface and no authentication handshake of its own.
 */

import z from '@deepseek-ai/schemastery';

export const Config = z.object({
	enabled: z.boolean().default(true).volatile(),
	inject: z.boolean().default(true).volatile(),
	/**
	 * Install the built-in context-budget skill into skills/ on startup.
	 *
	 * Off removes the file again, so the switch is honest in both directions
	 * rather than leaving an orphaned skill the user believed they disabled.
	 */
	contextBudget: z.boolean().default(true).volatile(),
	/** Days after which a handoff is reported as stale when read. */
	handoffTtlDays: z.natural().default(14).volatile(),
	// identity 层（PROFILE.md）默认允许 memory_write 写入：用户希望不调设置也能让模型
	// 记录档案事实。介意模型写档案时可显式关闭；文件默认随首调/压缩注入，写太杂会稀释注意力。
	identityWritable: z.boolean().default(true).volatile(),

	// ── dream ──
	dream: z.boolean().default(false).volatile(),
	ideas: z.boolean().default(false).volatile(),
	/** Accumulated importance needed to fire one dream run. */
	importanceThreshold: z.natural().default(50).volatile(),
	/** Skip a run when fewer new claims than this accumulated: too little to distil. */
	dreamMinClaims: z.natural().default(3).volatile(),
	/** Only dream when the user has been idle this long. */
	idleMinutes: z.natural().default(10).volatile(),
	/** Skip when nothing was written in this many hours. */
	activeWithinHours: z.natural().default(24).volatile(),
	/**
	 * 会话索引最多容许多旧（小时）。
	 *
	 * dream 跑前会比对「最新会话文件」与「最新索引文件」的 mtime，
	 * 差超过这个值就自动跑一次 scan-sessions.mjs。
	 * 全量扫 1709 个会话要 44 秒，设 24 小时就够了。
	 */
	sessionIndexMaxAgeHours: z.natural().default(24).volatile(),
	/**
	 * dream 是否在「窗口内没有变更」时也照常整理老材料。
	 *
	 * 默认 false：平时只处理新变更，整理老材料属于维护动作，
	 * 不该混进每次增量调用（会读同一批老文件，成本翻几倍）。
	 * 想让它通读一遍存量时设 true。
	 */
	forceDream: z.boolean().default(false).volatile(),
	/** Poll interval in seconds. Short values are for testing; 300 is the sane default. */
	pollSeconds: z.natural().default(300).volatile(),
	/** Hard cap on how far back one window may reach, in days. */
	windowMaxDays: z.natural().default(30).volatile(),
	/** Hard cap on settled-memory bytes fed into one run. */
	inputBudgetKB: z.natural().default(80).volatile(),
	/**
	 * Model used for dream / reflect / abstraction.
	 * Empty string = auto: follow the current session's last model, or the first
	 * available flash-class model from ctx.llm. Never hardcode the name of a
	 * local provider — a fresh install may not have it.
	 */
	dreamProvider: z.string().default('').volatile(),
	dreamModel: z.string().default('').volatile(),
	dreamMaxTokens: z.natural().default(8000).volatile(),
	candidatesPerRun: z.natural().default(3).volatile(),
	/** Similarity at or above this drops a candidate as a duplicate. */
	dupDropThreshold: z.number().default(0.55).volatile(),
	/** Similarity at or above this annotates the candidate as a near-duplicate. */
	dupWarnThreshold: z.number().default(0.38).volatile(),
	/** Days a pending candidate stays visible before it is archived. 0 disables. */
	candidateTtlDays: z.natural().default(30).volatile(),
	/**
	 * Auto-accept new candidates instead of queueing them for review.
	 * On: the user only reads what was produced, and the queue never grows.
	 * Off: every candidate waits for accept/reject.
	 */
	autoAccept: z.boolean().default(false).volatile(),
	/** How many days of output the "recent" view covers. */
	recentDays: z.natural().default(7).volatile(),

	// ── process memory: retrieval injection ──
	/**
	 * 每步自动注入检索到的过程层记忆。
	 * 默认开启：不调设置时插件的主要功能（按当前目标召回相关记忆）即可运作。
	 * 开启后会调用重排模型过滤候选，带来额外 token 消耗（重排过滤/影子模式可关）。
	 */
	injectProcess: z.boolean().default(true).volatile(),
	/** 注入的最小覆盖率。0.5 会挡掉 82% 的真实查询，标定前不要往上调。 */
	injectMinCoverage: z.number().default(0.3).volatile(),
	/**
	 * 注入的最小分数（coverage × 具体度）。
	 * 为什么不只看 coverage：查询只有一个常见词（如「插件」）时任何含该词的
	 * 条目 coverage 都是 1.0，纯 coverage 门槛等于全放行。
	 * 0.3 是初始值，需用真实查询标注后校准。
	 * （实测：340 条真实库 + 32 条无关查询，0.3 档误命中 1/32、相关召回 9/10。）
	 */
	injectMinScore: z.number().default(0.3).volatile(),
	/** 单次注入最多几条。 */
	injectMaxItems: z.natural().default(3).volatile(),
	/** 单次注入的字符上限。 */
	injectMaxChars: z.natural().default(800).volatile(),
	/**
	 * 注入时要求的最低质量分。
	 *
	 * 实际语义（原名 injectMinImportance 会误导）：ledger 条目里根本没有
	 * importance 字段，分数是「有没有写 when」算出来的：写了记 8，
	 * 没写记 6。所以这个值实际是「只要写了 when 就放行」的开关。
	 * 想真按重要性排序，得先把真实 importance 传进来。
	 */
	injectMinQuality: z.natural().default(6).volatile(),
	/**
	 * 影子模式：照常检索并记账，但不真正注入，也不调用重排模型。
	 * 默认关闭：默认直接生效（真正注入 + 模型重排）。想观察命中效果时再打开。
	 */
	injectShadow: z.boolean().default(false).volatile(),
	/**
	 * 是否把工作区的 PROJECT.md 也当注入原料。
	 * 原来代码里一直按 `?? true` 读，但 schema 里没声明，
	 * 用户在面板上看不到、也关不掉。
	 */
	injectProject: z.boolean().default(true).volatile(),

	// ── process memory: LLM rerank ──
	/**
	 * 用 LLM 重排检索结果。
	 * 词频检索在真实库上误命中 8-10%，实测无法靠调阈值解决；
	 * 重排是不引入新依赖的语义过滤手段。仅在开启注入过程记忆时生效。
	 */
	injectRerank: z.boolean().default(true).volatile(),
	/**
	 * 重排模式。
	 *   sync （默认）：当场等结果（上限 rerankTimeoutMs，超时退回粗筛门槛），当前查询立即生效。
	 *   async       ：只在查询文本与上一轮完全相同时命中缓存；新查询本轮直接用未过滤粗筛，
	 *                 同时在后台另跑一次重排模型调用。多话题对话下容易「每轮白烧一次模型又不生效」，
	 *                 所以不作为默认。
	 */
	injectRerankMode: z.union([z.const('async'), z.const('sync')]).default('sync').volatile(),
	/** 重排模型：留空 = 自动（优先当前会话最近使用的模型；否则可用列表里的 flash/mini/lite/fast 档，再否则第一个可用模型）。 */
	rerankProvider: z.string().default('').volatile(),
	rerankModel: z.string().default('').volatile(),
	rerankMaxTokens: z.natural().default(2000).volatile(),
	/** 送给重排的候选条数。15 条约 8K 字符 ≈ 4K token。 */
	rerankCandidates: z.natural().default(15).volatile(),
	/**
	 * 重排超时（毫秒）。sync 模式卡在 pre-step 上，超时后按「重排失败」
	 * 退回粗筛门槛，不让用户一直等。默认 15000：4 秒对慢模型/推理模型太短，
	 * 外层超时后内层调用仍会跑完、白白消耗 token；15 秒给足余量，
	 * 同时把这个值传给内层 callModel，使两层共享同一截止时间。
	 */
	rerankTimeoutMs: z.natural().default(15000).volatile(),
	/**
	 * 单次模型调用的超时（毫秒）。dream / reflect 都用它。
	 * 原来代码里按 `?? 120000` 读，但 schema 里没声明。
	 */
	modelCallTimeoutMs: z.natural().default(120000).volatile(),

	// ── 经验自检 ──
	/**
	 * 上下文每增加这么多 token，就提醒一次「有没有值得记的经验」。
	 *
	 * 为什么按 token 而不是按时间：时间是坏的判据。
	 * 用户可能挂机 30 分钟（没有新内容），也可能一口气干 10 分钟（大量新内容），
	 * 按时间会「该提醒时不提醒、不该提醒时乱提醒」。
	 * 而上下文增长量直接反映「这轮干了多少活」。
	 *
	 * 默认 40K：一次压缩的余量是 60K token，所以压缩前至少会触发一次。
	 * 压缩前那一次由 ctxPresaveText 保证（见那里的注释），不依赖这个值。
	 */
	selfCheckEveryTokens: z.natural().default(40000).volatile(),

	// ── reflection ──
	/** Periodic self-review: merge duplicates, drop redundancy, fix classifications. */
	reflect: z.boolean().default(false).volatile(),
	/** Hours between reflection runs. */
	reflectEveryHours: z.natural().default(24).volatile(),
	/** Do not run until at least this many stored entries exist. */
	reflectMinEntries: z.natural().default(8).volatile(),
	/** Cap on how many entries one run may send to the model. */
	reflectBatchSize: z.natural().default(40).volatile(),
	/** Output budget for one reflection call. Reasoning models need real headroom. */
	reflectMaxTokens: z.natural().default(16000).volatile(),
	/**
	 * Remind about progress every N thousand tokens of *new* context. 0 disables.
	 *
	 * Measured from the last reminder or compaction, not from session start: the
	 * opening injection is not something the user can be helped by being told
	 * about. A value of 0 turns the reminder off entirely.
	 */
	ctxRemindEveryKB: z.natural().default(100).volatile(),
	// 压缩前预警在「还没观测到本机真实压缩线」时的兜底基准比例（默认 0.8，与宿主默认一致）。
	// 观测到真实压缩后自动改用观测值；预警线 = 基准 − min(60K token 占比, 基准×0.25)。
	presaveAtRatio: z.number().min(0).max(1).default(0.8).volatile(),
	/** Similarity pair threshold that puts an entry into the batch at all. */
	reflectPairThreshold: z.number().default(0.28).volatile(),
	/**
	 * Max entries the abstraction pass may write per run. 0 disables the pass.
	 *
	 * Kept low on purpose: abstractions are few and a quota forces the model to
	 * invent "correct but useless" statements to fill it.
	 */
	abstractPerRun: z.natural().default(2).volatile(),
}).default({});

/**
 * Plugin config, captured during apply.
 *
 * Module-scope helpers (listCandidates, index rebuilds) need settings such as the
 * candidate TTL, but Cordis hands config only to apply(). Stashing it here keeps
 * those helpers usable without threading a config argument through every call.
 */
let pluginConfig = {};

/**
 * Outcome of the most recent reflection attempt, so the command handler can say
 * what actually happened instead of one vague sentence covering four cases.
 */
let lastReflectResult = { kind: 'none', note: '' };

/**
 * Context-growth reminder.
 *
 * Appends a message to the next-step inbox through tools/post-execute, so
 * nothing in the prompt prefix changes and the tool result itself is left
 * untouched. Triggered by growth since the last reminder or compaction, which
 * is why the opening injection never counts: being told 'you have used 40k' the
 * moment a session starts helps nobody.
 */
const ctxWatch = new Map();
/**
 * 三个按 sessionId 记的 Map 都只增不减（ctxWatch / lastRatioSeen / presaveWarned）。
 * DSH 长跑会开很多会话，不设上限就是慢速内存泄漏。
 * 超过上限时丢掉最早插入的那些：Map 保证迭代顺序即插入顺序，
 * 而丢掉的代价只是「那个老会话下次提醒晚一拍」，没有正确性问题。
 */
const TRACK_MAX = 200;
function trimMap(m) {
	while (m.size > TRACK_MAX) {
		const first = m.keys().next();
		if (first.done === true) break;
		m.delete(first.value);
	}
}
/**
 * Re-insert a key at the end so it is the last to be evicted.
 *
 * The one-shot marker sets (profile/memo/nudge/selfcheck) are bounded by
 * TRACK_MAX = 200 with insertion-order eviction. A long-lived host runs many
 * sessions, so the oldest session's marker gets dropped while that session is
 * still active — and the next tool call injects the same 1.5K memo again.
 * Measured: 1003 project-memo injections in 897 sessions, 370 of them
 * duplicates (≈65.7M carried tokens, ≈¥1.70). Touching the key on every
 * access keeps active sessions at the tail instead of evicting them.
 */
function touchSet(set, key) {
	if (!set.has(key)) return;
	if (typeof set.add === 'function') {
		set.delete(key);
		set.add(key);
	} else {
		const value = set.get(key);
		set.delete(key);
		set.set(key, value);
	}
}
/** Set once, when the reminder path first runs, so the trace line is not repeated. */
let ctxGuardProbed = false;

/**
 * 注入去重：sessionId → 上一次注入的命中 id 集合。
 * 用 id 集合而不是 query 字符串——query 每步都在变，字符串去重永远不命中。
 * （lastUserText / injectionKey / decideInjection 在 lib/inject.mjs，便于单测。）
 */
/**
 * 注入去重：sessionId → 最近注入过的命中 id 集合（数组，最新的在末尾）。
 *
 * 为什么存数组而不是单个值：只存最近一次会在话题交替时反复注入。
 * 实测 A→B→A 交替 5 步，A 的记忆被注入了 3 次——纯噪音且白占上下文。
 */
const lastInjectedKey = new Map();

/**
 * 上一次检索用的 query。同一条用户消息只检索一次。
 *
 * 为什么：pre-step 每个 step 都会触发，而一轮对话有 20-40 个 step。
 * 不挡的话同一条消息要检索 20-40 次，每次都走一遍跨 19 个工作区的词频计算。
 * 开了重排更糟：每步一次 LLM 调用，一轮就是几十次。
 */
const lastSearchQuery = new Map();

/**
 * 会话级的「当前目标」缓存。
 *
 * 为什么要缓存：pre-step 的 payload.messages 只有本步新领取的消息，
 * 实测没有历史 assistant 文本——lastGoalText 恰恰要 assistant 写的「目标：...」行。
 * 所以改从 session/event 监听 assistant/message 事件缓存下来。
 */
const sessionGoalCache = new Map();

/**
 * 记住「这个会话看过文件、没找到目标行」的时间。
 *
 * 为什么要有它：pre-step 每个 step 都触发，而 goalFromSessionFile
 * 实测要解 1.7MB、16000 帧（约 46ms）。没有目标行时不记负结果，
 * 一轮 20-40 个 step 就会反复解同一个文件。
 */
const sessionGoalMissAt = new Map();
const GOAL_MISS_TTL_MS = 60000;

/**
 * 已经注入过过程层记忆的会话。
 * memoryNudge 用它避免同一会话同时收到「记忆参考」和「去查记忆」两条提醒。
 */
const processInjectedSessions = new Set();

/** 待自检的会话：回合结束时标记，下一步的 pre-step 把提示放进去。 */
const pendingSelfCheck = new Set();
/** 每个会话上一次做经验自检时的上下文 token 数。用来算「这段长了多少」。 */
const selfCheckAtTokens = new Map();



/** Read current context occupancy for one session, or undefined when unknown. */
function ctxPressureOf(host, session) {
	if (host?.tokenMeter === undefined) return undefined;
	try {
		const p = host.tokenMeter.contextPressure(session);
		const used = Number(p?.pressureTokens ?? 0);
		return Number.isFinite(used) && used > 0 ? used : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 压缩前预警：算出当前上下文占窗口的比例。
 *
 * 压缩阈值由宿主 compaction-basic 的 thresholdRatio 决定（默认 0.8，本机改过），
 * 那个值插件读不到，所以这里用 config.presaveAtRatio 自己定一条线。
 * 目的是在压缩真的发生之前给模型一个窗口，把要紧的东西先写进记忆——
 * 压缩之后原文就被摘要替换了，那时再想捞已经晚了。
 */
/**
 * 压缩前预警的文案。比例达到线以上才出，同一个档位只提醒一次。
 *
 * 分两档：接近线时提醒「开始留心」，更近时提醒「马上要压缩了」。
 * 只提醒一次是因为重复提醒会一直占上下文，反而加速压缩。
 */
function ctxPresaveText(ratio, session, windowTokens) {
	// 只接受 0<ratio<=1 的有限值。NaN 会让下面的 `ratio0 + 1e-9 < at` 判 false
	// 从而穿过防护（NaN 和任何数比较都是 false），1.5 这种超界值也不该预警。
	if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) return undefined;
	// 预警线跟着观测到的压缩线走：预留 min(60K token 占比, base×25%)，触发线不低于 10%。
	// 观测值优先级高于配置：配置是拍脑袋，观测是这台机器真正发生的事。
	const ratio0 = ratio;
	// 没观测到压缩前用配置的兜底基准（schema 默认 0.8，与宿主默认压缩线一致）。
	const rawBase = observedCompactRatio ?? Number(readVolatile(pluginConfig?.presaveAtRatio, 0.8));
	const base = Number.isFinite(rawBase) && rawBase > 0 && rawBase <= 1 ? rawBase : 0.8;
	// 余量按固定 token 折算比例，但封顶 base 的 25%：在 64K/128K 窗口上若直接扣
	// 60K/128K（46.9%），base=0.42 会把预警线压到 5%（上下文刚开始就喊快压缩）。
	// 现在小窗口最多提前 25%，大窗口按绝对 60K 余量走，且触发线不低于 10%。
	const PRESAVE_RESERVE_TOKENS = 60_000;
	const cap2 = Number(windowTokens ?? 0);
	const reserveRatio = cap2 > 0 ? Math.min(PRESAVE_RESERVE_TOKENS / cap2, base * 0.25) : 0.1;
	const at = Math.max(base - reserveRatio, 0.1);
	// 留一点容差：算出来是 0.46500000000000004 时，真到 0.465 反而不触发。
	if (!(at > 0) || ratio0 + 1e-9 < at) return undefined;
	const key = String(session?.id ?? 'default');
	// 原来档2用 at+0.10，而 at 本身就比压缩线早 12 个点，
	// 档2 只剩压缩线前 2 个点——一轮之后压缩就到了，说了等于没说。
	// 现在改成在余量走过一半时进档2，那才是真的「该收尾了」。
	const tier = ratio >= at + reserveRatio / 2 ? 2 : 1;
	const seen = presaveWarned.get(key) ?? 0;
	if (seen >= tier) return undefined;
	// 从 0 直接跳到 tier2 时，也要说一次话（seen=0 < tier=2 成立）。
	presaveWarned.set(key, tier);
	trimMap(presaveWarned);
	const pct = String(Math.round(ratio * 100));
	// 用「距压缩线还剩多少 token」表达紧迫度，比百分比直观，也不依赖轮次。
	const leftK = cap2 > 0 ? Math.round((base - ratio) * cap2 / 1000) : undefined;
	const leftText = leftK !== undefined && leftK > 0 ? '，距压缩线约 ' + String(leftK) + 'K token' : '';
	if (tier === 1) {
		return '上下文已用到约 ' + pct + '%' + leftText + '。'
			+ '压缩会把原文换成摘要，此后就查不回来了——'
			+ '现在就该把要紧的结论写进记忆（memory_write）或进度（memory_progress），'
			+ '不要攒到最后。'
			+ '写经验时别忘了 when（什么情况下适用）——'
			+ '没写条件的经验下次会被用到不该用的地方。';
	}
	// 档2改成硬要求，且交接单必须自带时间戳：读的人才知道这份还新不新。
	const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
	return '上下文约 ' + pct + '%' + leftText + '，马上要压缩。'
		+ '\n\n这件事现在做，别跳过：调 memory_handoff 写一份交接单，'
		+ '开头注明「写于 ' + stamp + '，上下文 ' + pct + ' %」。'
		+ '\n不写就继续干，压缩一发生这段原文就没了，续接时没人知道做到哪、试过什么。'
		+ '\n\n同时检查一遍：这段有没有「下次还会踩的坑」或「定下来的参数/口径」？'
		+ '\n有就用 memory_write 写一条带 when 的经验；没有就不写，不要凑数。';
}

/** 上下文窗口大小（token）。只为给预警线算固定余量用，取不到就返回 undefined。 */
function ctxWindowTokens(host, session) {
	if (host?.tokenMeter === undefined) return undefined;
	try {
		const p = host.tokenMeter.contextPressure(session);
		const cap = Number(p?.contextWindow ?? 0);
		return Number.isFinite(cap) && cap > 0 ? cap : undefined;
	} catch {
		return undefined;
	}
}

function ctxPressureRatio(host, session) {
	if (host?.tokenMeter === undefined) return undefined;
	try {
		const p = host.tokenMeter.contextPressure(session);
		const used = Number(p?.pressureTokens ?? 0);
		const cap = Number(p?.contextWindow ?? 0);
		if (!(used > 0) || !(cap > 0)) return undefined;
		return used / cap;
	} catch {
		return undefined;
	}
}

/**
 * Decide whether this step should carry a reminder; returns the text or undefined.
 *
 * Growth is measured from a per-session baseline that resets on compaction (a
 * drop in occupancy) and after each reminder.
 */
/**
 * Sessions whose PROJECT.md memo was already injected. Declared here, before
 * ctxReminderText, because compaction resets it below.
 */
/** sessionId -> recall text parked by a compaction, flushed on the next tool call. */
const compactionRecallPending = new Map();
const projectMemoInjected = new Set();
/** sessionId -> 已经给这个会话发过用户档案了。新会话必须补一次，不能等压缩。 */
const profileInjected = new Set();
/** sessionId -> 已发过压缩前预警的占用比例档位，避免同一档反复提醒。 */
const presaveWarned = new Map();
/**
 * 观测到的压缩触发比例。
 *
 * 宿主的 thresholdRatio 插件读不到（ctx 只暴露 tokenMeter，compaction 的配置不在里面），
 * 而且它可被 profile 改成任意值（本机某个 preset 用 0.54，默认 0.8）。
 * 写死任何数字都会在换了配置后失准。
 *
 * 所以改成观测：压缩发生的瞬间，上一拍的占用比例就是真实阈值。
 * 没有观测值之前先用保守默认值，观测到之后一直用实测值。
 */
let observedCompactRatio;
/** sessionId -> 该会话上一拍的占用比例，用来在压缩时回看。 */
const lastRatioSeen = new Map();

function ctxReminderText(everyKB, session, used) {
	if (!(everyKB > 0) || used === undefined) return undefined;
	const key = String(session?.id ?? 'default');
	const st = ctxWatch.get(key);
	if (st === undefined) {
		// First sighting sets the baseline: what is already there is the session's
		// starting context, not growth, and must not count toward the threshold.
		ctxWatch.set(key, { baseline: used, lastSeen: used });
		trimMap(ctxWatch);
		return undefined;
	}
	// 原来这里用「占用下降」当压缩信号，是错的：占用会因为会话重建、
	// 工具返回被裁剪等原因掉下去，并不是压缩。误判一次就把
	// observedCompactRatio 写成一个离谱的小值（实测 0.25），
	// 于是 19% 就开始喊「快到压缩线了」。
	//
	// 真正的信号只有 compaction/end 事件，在 session/event 钩子里观测。
	// 这里只保留「压缩后重置基线」的行为，且要求下降幅度足够大，
	// 避免小波动反复触发 PROJECT.md 重注入。
	if (used < st.lastSeen) {
		const dropped = st.lastSeen > 0 ? used / st.lastSeen : 1;
		// 真压缩是把几万 token 换成几千，比例远小于 0.5。
		const looksLikeCompaction = dropped < 0.5;
		st.baseline = used;
		st.lastSeen = used;
		if (looksLikeCompaction) {
			// 压缩可能把 PROJECT.md 从可见上下文里抹掉了，下一轮补一次。
			projectMemoInjected.delete(String(session?.id ?? ''));
		}
		return undefined;
	}
	st.lastSeen = used;
	const grownKB = (used - st.baseline) / 1024;
	if (grownKB < everyKB) return undefined;
	st.baseline = used;
	return '上下文自上次提醒后新增约 ' + String(Math.round(grownKB)) + 'K。' +
		'这一段如果有明确进展或结论，现在用 memory_progress 记一条，别等压缩之后只剩梗概。';
}

function dshHome() {
	const fromProfile = process.env.DSH_PROFILE_DIR;
	if (typeof fromProfile === 'string' && fromProfile !== '') {
		const home = path.dirname(path.dirname(fromProfile));
		if (home !== '') return home;
	}
	const env = process.env.DSH_HOME;
	if (typeof env === 'string' && env !== '') return env;
	return path.join(os.homedir(), '.dsh');
}

function globalMemoryRoot() {
	return path.join(dshHome(), 'memory');
}

function identityPath() {
	return path.join(globalMemoryRoot(), IDENTITY_REL);
}

function manifestPath() {
	return path.join(globalMemoryRoot(), MANIFEST_NAME);
}

/**
 * Workspace roots, read from the DSH registry.
 *
 * The registry is the only source. An earlier version also scanned hard-coded
 * directories on failure, which silently found nothing on any other machine and
 * made every workspace-aware tool look empty. An explicit environment override
 * is the supported escape hatch instead.
 */
async function workspaceRoots() {
	const out = [];
	const registry = path.join(dshHome(), 'storages', 'workspace.json');
	const raw = await readText(registry);
	if (raw !== undefined) {
		try {
			const parsed = JSON.parse(raw);
			const table = parsed?.tables?.workspaces ?? {};
			for (const row of Object.values(table)) {
				const dir = typeof row?.path === 'string' ? row.path : typeof row?.root === 'string' ? row.root : undefined;
				if (dir !== undefined && dir !== '') out.push(dir);
			}
		} catch {
			// fall through to the directory scan
		}
	}
	if (out.length === 0) {
		// Escape hatch for hosts whose registry is unreadable: an explicit,
		// machine-specific list supplied through the environment. Never a guess.
		const extra = String(process.env.DSH_WORKSPACE_ROOTS ?? '')
			.split(path.delimiter)
			.map((s) => s.trim())
			.filter((s) => s !== '');
		for (const base of extra) {
			let names = [];
			try {
				names = await fs.readdir(base, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of names) {
				if (entry.isDirectory()) out.push(path.join(base, entry.name));
			}
		}
	}
	return [...new Set(out)];
}

/**
 * Every dream output still awaiting a decision. One implementation shared by the
 * tool and the HTTP API, so the badge count and the CLI listing cannot disagree.
 */
async function listCandidates(root, ttlDays) {
	const ttl = Number(ttlDays ?? 0);
	const out = [];
	for (const dir of ['principles', 'errors', 'ideas']) {
		let names = [];
		try {
			names = (await fs.readdir(path.join(root, dir))).filter((n) => n.endsWith('.md'));
		} catch {
			continue;
		}
		for (const n of names) {
			const body = await readText(path.join(root, dir, n));
			if (body === undefined || !body.includes('状态：候选')) continue;
			const title = body.match(/^# (.+)$/m)?.[1]?.trim() ?? n;
			const type = body.includes('类型：脑洞') ? 'idea' : body.includes('类型：错误模式') ? 'mistake' : 'principle';
			const date = body.match(/- 生成：(.+)$/m)?.[1]?.trim() ?? '';
			// The file has a blank line between the heading and the text, so the
			// separator must allow whitespace, not just newlines. Without the /m-style
			// handling this silently produced an empty summary in the list.
			const insight = (body.match(/## 洞察[\s\n]+([\s\S]*?)(?:\n## |\s*$)/) || [])[1]?.trim() ?? '';
			// mtime is the honest "when was this produced" signal: the generated date
			// in the body is day-granular, so ten candidates from one day all look
			// identical in the list.
			const stat = await fs.stat(path.join(root, dir, n)).catch(() => undefined);
			const mtime = stat === undefined ? 0 : stat.mtimeMs;
			// Stale candidates are archived instead of shown forever: a queue nobody
			// drains stops being read at all. ttlDays is passed in because this helper
			// is module scope and cannot see the plugin config.
			if (ttl > 0 && mtime > 0 && Date.now() - mtime > ttl * 86_400_000) {
				const archive = path.join(root, 'archive', 'expired');
				await fs.mkdir(archive, { recursive: true });
				await fs.rename(path.join(root, dir, n), path.join(archive, n)).catch(() => {});
				continue;
			}
			// Ideas carry the subject they are about; without it a brainstorm entry is
			// unreadable months later.
			const scope = (body.match(/^- 针对：(.+)$/m) || [])[1]?.trim() ?? '';
			out.push({
				dir,
				file: n,
				name: n.replace(/\.md$/, ''),
				title,
				type,
				date,
				scope,
				mtime,
				// Keep the full text; the panel truncates for display and expands on click.
				insight,
				body,
			});
		}
	}
	// Newest first: the just-produced entries are the ones worth reviewing.
	out.sort((a, b) => b.mtime - a.mtime);
	return out;
}

/**
 * Accept or reject a set of candidates in one pass.
 *
 * Accept flips the status line in place; reject moves the file out of the review
 * queue into archive/rejected. Indexes are rebuilt once at the end rather than per
 * file, because rebuild reads every file in the directory.
 *
 * @returns {Promise<number>} how many entries actually changed
 */
async function reviewMany(root, names, action) {
	let changed = 0;
	const touched = new Set();
	for (const name of names) {
		for (const dir of ['principles', 'errors', 'ideas']) {
			const file = path.join(root, dir, name + '.md');
			const body = await readText(file);
			if (body === undefined) continue;
			if (action === 'accept') {
				await writeText(file, body.replace(/^- 状态：候选.*$/m, '- 状态：已确认'));
			} else {
				const archive = path.join(root, 'archive', 'rejected');
				await fs.mkdir(archive, { recursive: true });
				await fs.rename(file, path.join(archive, name + '.md'));
			}
			touched.add(dir);
			changed += 1;
			break;
		}
	}
	const titles = { principles: '方法论索引', errors: '错误模式索引', ideas: '脑洞索引' };
	for (const dir of touched) {
		await refreshDreamIndex(root, dir, titles[dir]).catch(() => {});
	}
	return changed;
}

/**
 * Rebuild the index of one dream-output directory (principles / errors / ideas).
 * These directories only ever grow via dream, so their table is pure derivation.
 */
async function refreshDreamIndex(root, dirName, title) {
	const dir = path.join(root, dirName);
	let names = [];
	try {
		names = (await fs.readdir(dir)).filter((n) => n.endsWith('.md') && n !== 'INDEX.md').sort();
	} catch {
		return;
	}
	const rows = [];
	for (const n of names) {
		const body = await readText(path.join(dir, n));
		if (body === undefined) continue;
		const t = (body.match(/^# (.+)$/m) || [])[1] ?? n.replace(/\.md$/, '');
		const state = body.includes('状态：已确认') ? '已确认' : body.includes('状态：候选') ? '候选' : '—';
		const at = (body.match(/- 生成：(.+)$/m) || [])[1] ?? '';
		rows.push({ file: n, title: t.trim(), state, at: at.trim().slice(0, 10) });
	}
	const lines = [
		'# ' + title,
		'',
		'由 dream 产出，状态为「候选」的需要用 memory_review 采纳或丢弃。',
		'',
		'| 标题 | 状态 | 生成日期 | 文件 |',
		'|---|---|---|---|',
		...rows.map((r) => '| ' + r.title + ' | ' + r.state + ' | ' + r.at + ' | [' + r.file + '](' + r.file + ') |'),
		'',
	];
	await writeText(path.join(dir, 'INDEX.md'), lines.join('\n'));
}


/**
 * Rebuild workspaces/INDEX.md from the workspace memory directories on disk.
 *
 * The index used to be a one-shot hand-generated file, so any workspace added
 * afterwards (or any topic written later) silently diverged from it. Rebuilding
 * from disk means the table can never disagree with reality.
 */
async function refreshWorkspaceIndex(root) {
	const roots = await workspaceRoots();
	const rows = [];
	for (const ws of roots) {
		const md = path.join(ws, '.dsh-memory');
		let topics = [];
		try {
			topics = (await fs.readdir(path.join(md, 'topics'))).filter((n) => n.endsWith('.md'));
		} catch {
			topics = [];
		}
		// A workspace with only PROJECT.md still belongs in the index; skipping on
		// topics.length === 0 hid every freshly scaffolded workspace.
		const hasProject = await fs.access(path.join(md, 'PROJECT.md')).then(() => true, () => false);
		if (topics.length === 0 && !hasProject) continue;
		let sections = 0;
		for (const t of topics) {
			const body = await readText(path.join(md, 'topics', t));
			if (body !== undefined) sections += (body.match(/^## /gm) || []).length;
		}
		// Purpose lives on line 3 of the workspace's own INDEX.md.
		let purpose = '（待补充）';
		let sessions = 0;
		const idx = await readText(path.join(md, 'INDEX.md'));
		if (idx !== undefined) {
			const line = idx.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
			if (line.length > 0) purpose = line[0];
			const block = idx.match(/## 会话清单[\s\S]*/);
			if (block !== null) sessions = block[0].split('\n').filter((l) => l.startsWith('- ')).length;
		}
		// The path and the ledger count are what make this table actionable: the
		// reader can locate the project instead of guessing where it lives, and
		// knows whether looking anything up is worth the call.
		const ledgerRaw = await readText(path.join(md, 'ledger.jsonl'));
		const ledger = ledgerRaw === undefined ? 0 : ledgerRaw.split('\n').filter((l) => l.trim() !== '').length;
		rows.push({ name: path.basename(ws), path: ws, purpose, ledger });
	}
	rows.sort((a, b) => b.ledger - a.ledger);
	const lines = [
		'# 工作区索引',
		'',
		'每个工作区的积累在它自己的 \`.dsh-memory/ledger.jsonl\`，用 memory_recall 查，不要直接读文件。',
		'路径列是项目根目录，方便直接定位；断言数是该工作区已积累的条数。',
		'',
		'| 工作区 | 路径 | 用途 | 断言 |',
		'|---|---|---|---|',
		...rows.map((r) => '| ' + r.name + ' | \`' + r.path + '\` | ' + r.purpose + ' | ' + String(r.ledger) + ' |'),
		'',
	];
	// Without this the table was assembled and thrown away, so the file on disk
	// stayed at the scaffold template: no paths, no counts. Every caller that told
	// the model 'read workspaces/INDEX.md to find a project' pointed at a file
	// that never matched reality.
	await writeText(path.join(root, 'workspaces', 'INDEX.md'), lines.join('\n'));
}

/**
 * Rebuild one workspace's own INDEX.md from its topics/ directory.
 *
 * The purpose line is preserved: it is human-written context, not derivable from
 * file names. Everything else (topic table, sizes) is regenerated.
 */
async function refreshWorkspaceOwnIndex(ws) {
	const md = path.join(ws, '.dsh-memory');
	let topics = [];
	try {
		topics = (await fs.readdir(path.join(md, 'topics'))).filter((n) => n.endsWith('.md')).sort();
	} catch {
		return;
	}
	// Same rule as the global index: a workspace with only PROJECT.md still
	// gets its own INDEX.md rebuilt, otherwise the file it does have is invisible.
	const hasProject = await fs.access(path.join(md, 'PROJECT.md')).then(() => true, () => false);
	if (topics.length === 0 && !hasProject) return;

	const indexPath = path.join(md, 'INDEX.md');
	const existing = await readText(indexPath);
	// 同样的静默降级：INDEX.md 存在但读不到时，purpose 会被重置成「（待补充）」、
	// 会话清单整段丢失，然后整篇重写。读不到就跳过这一轮，等下次重建。
	if (existing === undefined) {
		const onDisk = await fs.access(indexPath).then(() => true, () => false);
		if (onDisk) return;
	}
	// Keep the purpose line (first non-heading line) and the session block.
	let purpose = '（待补充）';
	let sessions = '';
	if (existing !== undefined) {
		const lines = existing.split('\n');
		const idx = lines.findIndex((l) => l.trim() !== '' && !l.trim().startsWith('#'));
		if (idx >= 0) purpose = lines[idx].trim();
		const block = existing.match(/## 会话清单[\s\S]*/);
		if (block !== null) sessions = block[0].trim();
	}

	const rows = [];
	for (const t of topics) {
		const body = await readText(path.join(md, 'topics', t));
		if (body === undefined) continue;
		const n = (body.match(/^## /gm) || []).length;
		rows.push({ file: t, name: t.replace(/\.md$/, ''), sections: n, kb: Math.ceil(Buffer.byteLength(body) / 1024) });
	}
	rows.sort((a, b) => b.sections - a.sections);
	const out = [
		'# ' + path.basename(ws),
		'',
		purpose,
		'',
		...(hasProject ? ['## 项目事实', '', '[PROJECT.md](PROJECT.md) — 项目背景、关键文件位置、数据口径、项目参数', ''] : []),
		'## 主题索引',
		'',
		'| 主题 | 章节 | 大小 |',
		'|---|---|---|',
		...rows.map((r) => '| [' + r.name + '](topics/' + r.file + ') | ' + String(r.sections) + ' | ' + String(r.kb) + ' KB |'),
		'',
	];
	if (sessions !== '') out.push(sessions, '');
	await writeText(path.join(md, 'INDEX.md'), out.join('\n'));
}

/**
 * Rebuild skills/INDEX.md from the files actually on disk. The index used to be
 * generated once by hand, so every later write silently diverged from it.
 */
async function refreshSkillIndex(root) {
	const dir = path.join(root, 'skills');
	// Two layouts coexist: skills/<name>/SKILL.md (a skill is a directory, its
	// scripts live beside the doc) and the old flat skills/<name>.md. Read both so
	// a half-migrated tree still indexes.
	let names = [];
	try {
		names = (await fs.readdir(dir, { withFileTypes: true }))
			.filter((e) => (e.isDirectory() && !e.name.startsWith('.')) || (e.isFile() && e.name.endsWith('.md') && e.name !== 'INDEX.md' && !e.name.includes('.bak')))
			.map((e) => e.name)
			.sort();
	} catch {
		return;
	}
	const rows = [];
	for (const n of names) {
		const isDirSkill = !n.endsWith('.md');
		const rel = isDirSkill ? n + '/SKILL.md' : n;
		const body = await readText(path.join(dir, rel));
		if (body === undefined) continue;
		const title = (body.match(/^# (.+)$/m) || [])[1] ?? n.replace(/\.md$/, '');
		const count = body.split('\n').filter((l) => l.startsWith('- ')).length;
		// A skill whose scripts/ folder exists is runnable; flag it in the index so
		// the model can tell an executable skill from a bare note.
		const hasScripts = isDirSkill && await fs.access(path.join(dir, n, 'scripts')).then(() => true, () => false);
		rows.push({ file: rel, title: title.trim(), count, hasScripts, kb: Math.ceil(Buffer.byteLength(body) / 1024) });
	}
	const lines = [
		'# 能力经验索引',
		'',
		'一行一个能力域。任务涉及某个能力域时，先读对应文件，命中经验则采纳并在回复里说明依据。',
		'',
		'**命名统一用下划线。写新技能前先看本表，已有同主题的合并，不要新建近似文件。**',
		'',
		'| 能力域 | 文件 | 条目 | 大小 |',
		'|---|---|---|---|',
		...rows.map((r) => '| ' + r.title + (r.hasScripts ? ' ⚙' : '') + ' | [' + r.file + '](' + r.file + ') | ' + String(r.count) + ' | ' + String(r.kb) + ' KB |'),
		'',
	];
	await writeText(path.join(dir, 'INDEX.md'), lines.join('\n'));
}

/** Minimal HTML escaping for the candidate viewer. */

function memoryRoot(cwd) {
	return path.join(cwd, '.dsh-memory');
}

function ledgerPath(cwd) {
	return path.join(memoryRoot(cwd), 'ledger.jsonl');
}

/**
 * Turn a workspace name or path into an absolute path that has a ledger.
 *
 * Accepts what a human would write after reading workspaces/INDEX.md: the
 * display name ("某项目") or the full path. Returns undefined when nothing
 * matches, so the caller can point at the index rather than silently returning
 * an empty result that looks like "no memory here".
 */
async function resolveWorkspace(wanted) {
	const target = String(wanted).trim();
	if (target === '') return undefined;
	// A path that already exists settles it.
	try {
		const st = await fs.stat(target);
		if (st.isDirectory()) return target;
	} catch {
		// Not a path — fall through to name matching.
	}
	// Exact match only. A substring match silently picks one of several similar
	// names, and returning the wrong project's assertions is worse than telling
	// the caller the name does not exist.
	const roots = await workspaceRoots().catch(() => []);
	for (const ws of roots) {
		if (path.basename(ws) === target) return ws;
	}
	return undefined;
}

async function readText(file) {
	try {
		return await fs.readFile(file, 'utf8');
	} catch {
		return undefined;
	}
}

async function appendText(file, text) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.appendFile(file, text, 'utf8');
}

/**
 * Record that reflection touched this entry.
 *
 * Idempotent: an already-stamped entry keeps its first stamp, because the age
 * of the entry is what the reader needs, not the age of the latest tidy-up.
 */
function markReflected(body) {
	const stamp = new Date().toISOString().slice(0, 10);
	if (/^- 整理：/m.test(body)) return body;
	return body.replace(/^(- 状态：.+)$/m, '$1\n- 整理：' + stamp);
}

/**
 * Rewrite source references when an entry is moved, merged away, or archived.
 *
 * 「提炼自」 and 「来源条目」 store real paths (fixed 2026-12-23). Later
 * reflection runs that move or merge the cited entry used to leave those paths
 * dangling: 4 files / 8 refs pointed at files that no longer existed. Every
 * relocation records old → new relative path here, and all live entries are
 * scanned once. Only source-reference lines are touched, never body prose.
 *
 * @param {string} root memory root
 * @param {Map<string,string>} mapping old relative path -> new relative path
 * @returns {Promise<number>} files rewritten
 */
async function rewriteSourceRefs(root, mapping) {
	if (mapping.size === 0) return 0;
	let changed = 0;
	for (const dir of ['principles', 'errors', 'ideas']) {
		let names = [];
		try {
			names = (await fs.readdir(path.join(root, dir))).filter((n) => n.endsWith('.md') && n !== 'INDEX.md');
		} catch {
			continue;
		}
		for (const n of names) {
			const file = path.join(root, dir, n);
			const body = await readText(file);
			if (body === undefined) continue;
			const lines = body.split('\n');
			let dirty = false;
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i];
				let next = line;
				if (line.startsWith('- 提炼自：')) {
					const prefix = '- 提炼自：';
					const parts = line.slice(prefix.length).split('、');
					const mapped = parts.map((x) => mapping.get(x.trim()) ?? x);
					next = prefix + mapped.join('、');
				} else {
					// 「- <path> — <title>」 lines
					const m = /^- (.+?\.md) — /.exec(line);
					if (m !== null && mapping.has(m[1])) next = '- ' + mapping.get(m[1]) + ' — ' + line.slice(('- ' + m[1] + ' — ').length);
				}
				if (next !== line) { lines[i] = next; dirty = true; }
			}
			if (dirty) {
				await writeText(file, lines.join('\n'));
				changed += 1;
			}
		}
	}
	return changed;
}

/** Relative path (posix) of an absolute file under the memory root. */
function relToRoot(root, file) {
	return path.relative(root, file).split(path.sep).join('/');
}


// ---------------------------------------------------------------------------
// PROJECT.md: per-workspace project facts.
//
// topics/ held this once but nothing ever wrote to it (only readText call
// sites), so it rotted. PROJECT.md is written by memory_write(layer: 'project')
// and injected after tool calls. The auto markers keep model writes out of the
// user's half of the file.
// ---------------------------------------------------------------------------
const AUTO_BEGIN = '<!-- auto:begin -->';
const AUTO_END = '<!-- auto:end -->';

/**
 * PROJECT.md 摘要，每次会话只注入一次（压缩后重新注入一次）。
 *
 * 走 additionalContexts 而不是 systemPrompt.section：section 的文本必须是常量
 * （见文件头的 governing rule），而这份内容按工作区变、按内容变。
 * 只注入一次而不是每轮：同一份项目事实重复灌进上下文只会挤占预算。
 */

/**
 * Index of this session's progress notes and its latest handoff.
 *
 * Injected after a compaction so the model knows what it already recorded.
 * Index only -- timestamp, tag, path -- never the bodies: a session can hold
 * 127 of them, and dumping bodies would cost more than the compaction saved.
 *
 * Directory naming is not uniform in the wild: some are `session-<id>`, older
 * ones are the bare id, and sub-agents use their own name. Try each, then fall
 * back to the `- 会话：` field inside the file, which cannot be wrong.
 */
async function compactionRecall(exec) {
	const session = exec?.agent?.session;
	const id = String(session?.id ?? '');
	if (id === '') return undefined;
	const root = globalMemoryRoot();
	const want = new Set([id, 'session-' + id]);
	const out = [];

	// --- progress ---
	const pRoot = path.join(root, 'progress');
	let pDir;
	for (const c of [id, 'session-' + id]) {
		const d = path.join(pRoot, c);
		if (await fs.access(d).then(() => true, () => false)) { pDir = d; break; }
	}
	if (pDir !== undefined) {
		const names = (await fs.readdir(pDir).catch(() => []))
			.filter((n) => n.endsWith('.md'))
			.sort()
			.reverse();
		const picked = [];
		// 只给标签没用：实测一个会话写了 93 条进度，压缩后模型看到的是
		// 「- 12-04 08:23 某项目还原」，一个字结论都没有，于是继续从零查。
		// 改成带正文首句，压缩后才真的知道「之前试过什么」。
		//
		// 去重也换了口径：原来按 tag 去重，同一主题只留最新一条，
		// 但同一主题在不同阶段结论不同（侦察期/解析期/生成期），
		// 丢掉早期的等于丢掉最贵的探索结果。改成按天保留每天最新一条。
		const seenDay = new Set();
		for (const n of names) {
			if (picked.length >= 10) break;
			const body = await readText(path.join(pDir, n));
			if (body === undefined) continue;
			// The session field is authoritative; a stray file in the wrong dir is skipped.
			const owner = /^- 会话：(.+)$/m.exec(body)?.[1]?.trim() ?? '';
			if (owner !== '' && !want.has(owner)) continue;
			const day = n.slice(0, 10);
			if (seenDay.has(day)) continue;
			seenDay.add(day);
			const tag = /^- 标签：(.+)$/m.exec(body)?.[1]?.trim() ?? '';
			// 正文：跳过标题行和元数据行（- 时间/标签/会话），取第一条真正的结论。
			const note = body.split('\n')
				.map((l) => l.trim())
				.find((l) => l !== '' && !l.startsWith('#') && !/^- (时间|标签|会话)[:：]/.test(l)) ?? '';
			const head = n.replace(/\.md$/, '').slice(0, 16).replace('T', ' ');
			const body1 = note.length > 0 ? note.slice(0, 220) : tag;
			picked.push('- ' + head + '  ' + body1);
		}
		if (picked.length > 0) {
			out.push('本会话已记录的进展（压缩前的结论，别从头再试一遍）:\n' + picked.join('\n'));
		}
	}

	// --- handoff ---
	const hDir = path.join(root, 'handoff');
	const hFile = path.join(hDir, 'session-' + id + '.md');
	const hAlt = path.join(hDir, id + '.md');
	for (const f of [hFile, hAlt]) {
		const body = await readText(f).catch(() => undefined);
		if (body === undefined || body.trim() === '') continue;
		const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? path.basename(f, '.md');
		const goal = /^## 目标\s*\n+([^\n]+)/m.exec(body)?.[1]?.trim() ?? '';
		out.push('本会话有一份交接单：' + title + (goal !== '' ? '（目标：' + goal.slice(0, 60) + '）' : '')
			+ '\n  用 memory_handoff read 取全文。');
		break;
	}

	// 用户档案：原来在系统提示里，改一个字就让所有会话缓存全毁，
	// 现在压到这里补——压缩本来就把前缀重建了，顺手带上不额外花钱。
	// 放在最前面，因为它是最基础的一段背景。
	const profile = await readText(path.join(root, 'identity', 'PROFILE.md')).catch(() => undefined);
	const profileBlock = profile !== undefined && profile.trim() !== ''
		? '## 用户档案\n\n' + profile.trim()
		: undefined;

	const sections = [];
	if (profileBlock !== undefined) sections.push(profileBlock);
	if (out.length > 0) sections.push(out.join('\n\n'));
	if (sections.length === 0) return undefined;
	return (profileBlock !== undefined ? '压缩后重发用户档案与进度记录：\n\n' : '压缩后提醒——你之前留下的记录：\n\n') + sections.join('\n\n');
}
/**
 * 用户档案：新会话的第一次工具调用时补一次。
 *
 * PROFILE 已经不在系统提示里了，新会话如果不主动补，模型要等到第一次
 * 压缩才知道用户是谁——那可能已经是几十轮之后。
 * 之后靠 compactionRecall 在每次压缩后刷新。
 */
async function profileFirstNote(exec) {
	if (!readVolatile(pluginConfig?.inject, true)) return undefined;
	const session = exec?.agent?.session;
	const id = String(session?.id ?? '');
	if (id === '') return undefined;
	if (profileInjected.has(id)) { touchSet(profileInjected, id); return undefined; }
	profileInjected.add(id);
	trimMap(profileInjected);
	const body = await readText(path.join(globalMemoryRoot(), 'identity', 'PROFILE.md')).catch(() => undefined);
	if (body === undefined || body.trim() === '') return undefined;
	return '## 用户档案\n\n' + body.trim();
}

async function projectMemoNote(exec) {
	// pluginConfig is the module-level copy apply() fills in; the bare `config`
	// name only exists inside apply(), so referencing it here was always undefined.
	if (!readVolatile(pluginConfig?.inject, true)) return undefined;
	if (!readVolatile(pluginConfig?.injectProject, true)) return undefined;
	const session = exec?.agent?.session;
	const id = String(session?.id ?? '');
	if (id === '') return undefined;
	if (projectMemoInjected.has(id)) { touchSet(projectMemoInjected, id); return undefined; }
	const cwd = session?.header?.cwd;
	if (typeof cwd !== 'string' || cwd === '') return undefined;
	// Reserve the marker BEFORE the first await. Parallel tool calls in one step
	// run this hook concurrently: with the marker added only after reading the
	// file, every concurrent call saw "not injected yet" and injected the same
	// 1.5K memo again (observed 4 copies at the same millisecond). On a read
	// failure the reservation is released so a later tool call can retry.
	projectMemoInjected.add(id);
	trimMap(projectMemoInjected);
	const file = await locateProjectFile(cwd).catch(() => undefined);
	if (file === undefined) { projectMemoInjected.delete(id); return undefined; }
	const raw = await readText(file).catch(() => undefined);
	if (raw === undefined || raw.trim() === '') { projectMemoInjected.delete(id); return undefined; }
	const lines = raw.trimEnd().split('\n');
	let body = lines.length > MEMO_MAX_LINES
		? lines.slice(0, MEMO_MAX_LINES).join('\n') + '\n\n> 只注入前 ' + String(MEMO_MAX_LINES) + ' 行，全文见 ' + file
		: raw.trimEnd();
	// Byte ceiling too: a 120-line table can still be far past the budget.
	if (Buffer.byteLength(body, 'utf8') > MEMO_MAX_BYTES) {
		while (Buffer.byteLength(body, 'utf8') > MEMO_MAX_BYTES && body.includes('\n')) {
			body = body.slice(0, body.lastIndexOf('\n'));
		}
		body += '\n\n> 内容过长已截断，全文见 ' + file;
	}
	return '当前工作区的项目事实（' + file + '）：\n\n' + body;
}
/** Line ceiling for PROJECT.md; longer files are truncated at injection. */
const MEMO_MAX_LINES = 120;
/**
 * Byte ceiling, paired with the line limit.
 *
 * Reasoning: Claude's CLAUDE.md limit is 200 lines or 25KB, whichever first.
 * Ours is 120 lines; at a realistic Chinese line width (~60 chars, 3 bytes
 * each) that is about 21.6KB, so 25KB is the ceiling that actually binds only
 * when lines are unusually long (long tables). Measured on this machine: the
 * largest of 17 PROJECT.md files is 2494 bytes, median ~280 -- well under it.
 */
const MEMO_MAX_BYTES = 25600;



/** Append into the auto段, leaving everything outside it untouched. */
function applyProjectNote(existing, claim) {
	const text = String(existing ?? '');
	const start = text.indexOf(AUTO_BEGIN);
	const end = text.indexOf(AUTO_END);
	if (start >= 0 && end > start) {
		const inner = text.slice(start + AUTO_BEGIN.length, end).replace(/^\s*\n/, '').trimEnd();
		const merged = inner === '' ? claim : inner + '\n' + claim;
		return text.slice(0, start) + AUTO_BEGIN + '\n' + merged + '\n' + AUTO_END + text.slice(end + AUTO_END.length);
	}
	// 半个标记或没有标记：清掉残留标记后重建，避免文件里出现两套标记。
	const block = AUTO_BEGIN + '\n' + claim + '\n' + AUTO_END;
	const cleaned = text.split(AUTO_BEGIN).join('').split(AUTO_END).join('').trim();
	if (cleaned === '') return block + '\n';
	return block + '\n\n' + cleaned + '\n';
}

/** Walk up from a workspace looking for an existing PROJECT.md. */
async function locateProjectFile(startCwd) {
	let dir = path.resolve(startCwd);
	for (let i = 0; i < 12; i += 1) {
		const candidate = path.join(dir, '.dsh-memory', 'PROJECT.md');
		try {
			await fs.access(candidate);
			return candidate;
		} catch {
			// keep walking
		}
		const parent = path.dirname(dir);
		// Stop at the volume root: a PROJECT.md there would swallow every workspace.
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}
async function writeText(file, text) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temp = file + '.tmp-' + String(process.pid);
	await fs.writeFile(temp, text, 'utf8');
	await fs.rename(temp, file);
}

function fingerprint(text) {
	return createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
}

async function readLedger(cwd) {
	const raw = await readText(ledgerPath(cwd));
	const records = new Map();
	if (raw === undefined) return records;
	for (const line of raw.split('\n')) {
		const trimmed = line.trim();
		if (trimmed === '') continue;
		let record;
		try {
			record = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (typeof record?.id !== 'string') continue;
		const previous = records.get(record.id);
		records.set(record.id, previous === undefined ? record : { ...previous, ...record });
	}
	return records;
}

async function appendClaim(cwd, record) {
	await appendText(ledgerPath(cwd), JSON.stringify(record) + '\n');
}

/**
 * 从会话文件里找最后一个「目标：...」行。
 *
 * 这是缓存没中时的兜底（方案 B）。文件是多帧 zstd，
 * 必须逐帧解：整块 zstdDecompressSync 只能解出第一帧（实测 187 字节）。
 *
 * 只读最后几帧：目标行在最近的 assistant 消息里，不必解全部。
 *
 * @param {string} sessionId
 * @returns {Promise<string>} 没有则返回空串
 */
async function goalFromSessionFile(sessionId) {
	if (sessionId === '') return '';
	const sessionsDir = path.join(dshHome(), 'sessions');
	let wsDirs;
	try { wsDirs = await fs.readdir(sessionsDir); } catch { return ''; }
	const want = new Set([sessionId, 'session-' + sessionId]);
	let file;
	for (const ws of wsDirs) {
		for (const id of want) {
			const f = path.join(sessionsDir, ws, id, 'session.v4.jsonl.zstd');
			if (await fs.access(f).then(() => true, () => false)) { file = f; break; }
		}
		if (file !== undefined) break;
	}
	if (file === undefined) return '';
	let buf;
	try { buf = await fs.readFile(file); } catch { return ''; }
	// 掃员 zstd 帧起点（magic 28 B5 2F FD），取最后若干帧
	const starts = [];
	for (let i = 0; i <= buf.length - 4; i++) {
		if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i);
	}
	if (starts.length === 0) return '';
	const tailStart = starts[Math.max(0, starts.length - 300)];
	let text = '';
	const zlibMod = await import('node:zlib').catch(() => undefined);
	if (zlibMod?.zstdDecompressSync === undefined) return '';
	for (let k = starts.indexOf(tailStart); k < starts.length; k++) {
		const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
		try { text += zlibMod.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8'); } catch { /* 帧坏了跳下一个 */ }
	}
	// 从后往前找最后一个「目标：...」
	let found = '';
	for (const line of text.split('\n')) {
		const t = line.trim();
		if (t === '') continue;
		try {
			const o = JSON.parse(t);
			if (o?.type !== 'assistant/message') continue;
			const content = Array.isArray(o?.data?.message?.content) ? o.data.message.content : [];
			const txt = content.map((b) => String(b?.text ?? '')).join(' ');
			const mm = /^目标：\s*(.+)$/m.exec(txt);
			if (mm !== null && mm[1].trim() !== '') found = mm[1].trim().slice(0, 120);
		} catch { /* 没关系 */ }
	}
	return found;
}

export function apply(ctx, config) {
	// 记忆根。apply 内的 runDream / computeImportance / runReflection
	// 等好几个函数均依赖它，所以必须放在 apply 作用域最外层。
	// 之前它被删掉过，为此 5 个地方（接口/工具/scaffold）
	// 各自自补了一份声明——漏了这一个就抛 root is not defined。
	const root = globalMemoryRoot();
	config = config ?? {};
	pluginConfig = config;

	// Capture the llm service once, during plugin apply. Calling ctx.inject from
	// an async callback (a timer, a hook) does not take effect; the service must
	// be resolved in the synchronous apply scope and held here.
	let llmService;
	/** Last resolved dream/reflect/abstraction target, for usage & review bookkeeping. */
	let lastDreamTarget = { provider: '', model: '' };
	async function dreamTarget() {
		const t = await resolveModelTarget(
			readVolatile(config?.dreamProvider, ''),
			readVolatile(config?.dreamModel, ''),
			modelRuntime.lastSessionId || null,
		);
		if (t !== undefined) lastDreamTarget = t;
		return t;
	}
	try {
		ctx.inject(['llm'], (scoped) => {
			llmService = scoped.llm;
			modelRuntime.llm = scoped.llm;
		});
	} catch (error) {
		console.error('[brain] llm 服务不可用: ' + String(error));
	}

	// tokenMeter 同理，必须 inject 主动等它出现。
	// 原来是在 tools/post-execute 里直接 ctx.get('tokenMeter')，拿到的是 undefined——
	// 这个服务在 apply 时还没发布。结果上下文提醒和压缩前预警整条链路静默失效，
	// trace 里只有一句 `ctx-guard: tokenMeter MISSING, feature inactive`，界面不报错。
	// 这和下面 webServer 那段注释记的是同一个坑，当时只修了 webServer 没修这里。
	let tokenMeterService;
	try {
		ctx.inject(['tokenMeter'], (scoped) => {
			tokenMeterService = scoped.tokenMeter;
			if (tokenMeterService === undefined || typeof tokenMeterService.contextPressure !== 'function') {
				// 拿到了服务但接口不对：这是版本不匹配，早点说出来，
				// 否则又是「静默不工作」那种难查的问题。
				void trace('tokenMeter injected but contextPressure missing; ctx features stay off');
			}
		});
	} catch (error) {
		console.error('[brain] tokenMeter 服务不可用: ' + String(error));
	}

	/**
	 * Startup self-check.
	 *
	 * Declared AFTER llmService on purpose: an earlier version fired before the
	 * variable existed and reported 0 providers even on a healthy host. Adapters
	 * also register asynchronously, so this retries until something appears rather
	 * than sampling once at a fixed delay and calling it truth.
	 */
	ctx.effect(
		() => {
			// An async interval callback has no built-in "still running" guard.
			// If listModels() takes longer than the 3s interval, a second tick starts
			// and both write the startup line (observed: two lines 9ms apart on
			// 2026-12-25). `done` makes the self-check fire exactly once.
			let done = false;
			const timer = setInterval(() => {
				if (done) return;
				void (async () => {
					try {
						if (llmService === undefined) return;
						const providers = typeof llmService.listProviders === 'function' ? llmService.listProviders() : [];
						if (providers.length === 0) return; // retry: adapters may still be registering
						let total = 0;
						for (const p of providers) {
							const list = await llmService.listModels(p.id).catch(() => []);
							total += Array.isArray(list) ? list.length : 0;
						}
						if (done) return;
						done = true;
						await trace('startup: ' + String(providers.length) + ' provider(s), ' + String(total) + ' model(s)');
						clearInterval(timer);
					} catch {
						// a failed self-check must never disturb the host
					}
				})();
			}, 3000);
			if (typeof timer.unref === 'function') timer.unref();
			return () => clearInterval(timer);
		},
		'dsh-brain: startup self-check',
	);
	let currentSection = '';
	/**
	 * Rebuild every index from disk. Indexes are derived data, never authoritative:
	 * keeping them in sync by hand means they drift silently the first time nobody
	 * remembers to update them.
	 */
	async function refreshAllIndexes(root) {
		const failures = [];
		try {
			await refreshWorkspaceIndex(root);
		} catch (error) {
			failures.push('workspaces: ' + String(error));
		}
		for (const ws of await workspaceRoots()) {
			try {
				await refreshWorkspaceOwnIndex(ws);
			} catch (error) {
				failures.push(path.basename(ws) + ': ' + String(error));
			}
		}
		try {
			await refreshSkillIndex(root);
		} catch (error) {
			failures.push('skills: ' + String(error));
		}
		for (const [dir, title] of [['principles', '方法论索引'], ['errors', '错误模式索引'], ['ideas', '脑洞索引']]) {
			try {
				await refreshDreamIndex(root, dir, title);
			} catch (error) {
				failures.push(dir + ': ' + String(error));
			}
		}
		if (failures.length > 0) await trace('index rebuild issues: ' + failures.join(' | '));
	}

	// Coalesce bursts: a session that writes five claims should rebuild once.
	let indexTimer = null;
	function scheduleIndexRebuild(root) {
		if (indexTimer !== null) return;
		indexTimer = setTimeout(() => {
			indexTimer = null;
			void refreshAllIndexes(root).catch(() => {});
		}, 2000);
		if (typeof indexTimer.unref === 'function') indexTimer.unref();
	}

	/**
	 * Append one line to memory/dream-trace.log. The host console is invisible to
	 * the user, so every decision point of a dream run is written to a file that
	 * can simply be read afterwards.
	 */
	async function trace(message) {
		try {
			// One file per day. The old single file was trimmed to its last 1500 lines
		// at 512 KB, and because the overwhelming majority of lines are "skip"
		// noise, that trim discarded exactly the rare "fire" records worth keeping.
		const day = new Date().toISOString().slice(0, 10);
		const file = path.join(globalMemoryRoot(), 'traces', 'dream-' + day + '.log');
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.appendFile(file, new Date().toISOString() + '  ' + message + '\n', 'utf8');
			// No size cap: one file covers one day, so growth is bounded by nature.
			// Trimming inside a day would delete today's evidence to save a few KB.
		} catch {
			// tracing must never break the run it observes
		}
	}

	async function buildSection() {
		if (!readVolatile(config?.enabled, true) || !readVolatile(config?.inject, true)) return '';
		const identity = await readText(identityPath());
		const manifest = await readText(manifestPath());
		// Both files are required. Return undefined (not a partial string) on a read
		// failure so refreshSection keeps the previous section instead of adopting a
		// truncated one on first run or right after re-enabling.
		if (identity === undefined || identity.trim() === '' || manifest === undefined || manifest.trim() === '') return undefined;
		const parts = [];
		parts.push(identity.trim());
		parts.push([
			'## 记忆系统（全文，不是指路）',
			'',
			manifest.trim(),
			'',
			'以上是记忆系统的完整说明，不是索引。照着它做。',
		].join('\n'));
		parts.push([
			'## 上下文与读图',
			'',
			'完整规则在 skills/上下文预算/SKILL.md，动手前读一次。两条最要紧的：',
			'',
			'  · 大文件先 grep 定位再只读那一段，不整读；单次工具返回目标 ≤20KB',
			'  · 读图一律派子代理，一张一个，只要文字结论——图片进了主会话会打断前缀缓存，',
			'    之后每次请求都全价重算（实测 241 张图的会话命中率长期个位数）',
		].join('\n'));
		return parts.join('\n\n');
	}

	let sectionFingerprint = '';
	/** refreshSection 累计失败次数与最近一次原因，只用于诊断。 */
	let sectionFailures = 0;
	let lastSectionError = '';
	let refreshChain = Promise.resolve();
	/**
	 * Serialize refreshes: turn-stopping, agent/created and /memory refresh can call
	 * this concurrently. Without a chain an older call could finish after a newer
	 * switch-off and write the old section back.
	 */
	function refreshSection() {
		refreshChain = refreshChain.then(() => refreshSectionOnce()).catch(() => {});
		return refreshChain;
	}
	async function refreshSectionOnce() {
		try {
			// Explicit switch-off clears the section and bypasses the completeness check
			// below; otherwise the old section would be kept forever. Checked before
			// syncContextBudgetSkill so a disabled plugin does not touch skill files.
			const isDisabled = () => !readVolatile(config?.enabled, true) || !readVolatile(config?.inject, true);
			if (isDisabled()) {
				if (currentSection !== '') {
					sectionFingerprint = '';
					currentSection = '';
					void trace('section cleared (inject disabled)');
				}
				return;
			}
			if (await syncContextBudgetSkill(root).catch(() => false)) {
				await refreshSkillIndex(root).catch(() => {});
			}
			const next = await buildSection();
			// Re-check after awaits: the switch may have been turned off while reading.
			if (isDisabled()) {
				if (currentSection !== '') {
					sectionFingerprint = '';
					currentSection = '';
					void trace('section cleared (inject disabled)');
				}
				return;
			}
			// identity/manifest missing or unreadable → buildSection returns undefined.
			// Keep the previous section: a transient read failure must not wipe the
			// injected prefix. Only an explicit switch-off clears it (handled above).
			if (next === undefined || next === '') return;
			// Rebuilding a byte-identical string every turn is pure waste, and the
			// rebuild is called on every turn-stopping. Compare first: an unchanged
			// section means the cached one is still correct.
			if (next === currentSection) return;
			// No lost-section check here: buildSection returns undefined on any read
			// failure, so a partial section cannot be produced. The old keyword check
			// permanently rejected legitimate edits (e.g. removing a heading).
			sectionFingerprint = String(next.length) + ':' + next.slice(0, 120);
			currentSection = next;
		} catch (error) {
			// 不清空。一次瞬时读盘错误不能让整段注入消失。
			sectionFailures += 1;
			lastSectionError = String((error && error.message) || error);
			console.error('[brain] refresh failed (keeping previous section, ' + String(currentSection.length) + ' chars): ' + lastSectionError);
			void trace('section refresh FAILED, kept previous (' + String(currentSection.length) + ' chars): ' + lastSectionError);
		}
	}

	ctx.effect(
		() =>
			ctx.systemPrompt.section({
				name: SECTION_NAME,
				order: 12100,
				text: () => currentSection,
			}),
		'dsh-brain: memory section',
	);

	/**
	 * First-run scaffolding. A fresh machine has no MANIFEST, so every prompt
	 * would point at nothing. Create the tree deterministically here instead of
	 * letting the model improvise a layout nobody can search.
	 */
	// A failed scaffold retries on the next session instead of being written off
	// for the life of the process: the usual causes (transient lock, unwritable
	// directory that later gets permissions) are fixable without a restart.
	let scaffoldFailures = 0;
	const SCAFFOLD_MAX_RETRY_PER_SESSION = 3;

	/**
	 * Make sure one workspace has its memory directory.
	 * Idempotent: creates only what is missing, never touches existing files.
	 */
	async function ensureWorkspaceMemory(cwd) {
		if (typeof cwd !== 'string' || cwd === '') return false;
		const dir = path.join(cwd, '.dsh-memory');
		try {
			await fs.access(path.join(dir, 'INDEX.md'));
			return false;
		} catch {
			// 必须自己建目录：注册表里的工作区可能连 .dsh-memory 都没有（本机就有
			// 空目录（如 D:\notes\用户 这种），直接 writeFile 会 ENOENT，然后被
			// 上层的 catch 吞成一行 trace，看起来像「工作区记忆坏了」。
			// 实测这类报错一天 40 次，全是这个原因。
			// topics/ 已弃用（内容并入 PROJECT.md，细节留在 skills/），这里不再创建它。
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(
				path.join(dir, 'INDEX.md'),
				'# ' + path.basename(cwd) + '\n\n（待补充：这个工作区是干什么的）\n\n## 主题索引\n\n| 主题 | 章节 | 大小 |\n|---|---|---|\n',
				'utf8',
			);
			return true;
		}
	}


	/**
	 * Add or remove the built-in context-budget skill to match the switch.
	 *
	 * Only ever touches its own file: a user's edited version keeps its content
	 * unless they turn the switch off, and turning it back on restores the
	 * shipped text. Nothing else in skills/ is read or written.
	 */
	async function syncContextBudgetSkill(root) {
		const on = readVolatile(config?.contextBudget, true);
		const file = path.join(root, 'skills', CONTEXT_BUDGET_DIR, 'SKILL.md');
		const existing = await readText(file);
		if (on) {
			if (existing === undefined) {
				await fs.mkdir(path.dirname(file), { recursive: true });
				// 目录里已有内容（用户或模型补充过）就不要用出厂文本盖掉。
				if (existing === undefined) await writeText(file, CONTEXT_BUDGET_SKILL);
				await trace('context-budget skill installed');
				return true;
			}
			return false;
		}
		if (existing !== undefined) {
			await fs.rm(file, { force: true });
			await trace('context-budget skill removed (switch off)');
			return true;
		}
		return false;
	}

	async function ensureScaffold(cwd) {
		const root = globalMemoryRoot();
		if (scaffoldFailures >= SCAFFOLD_MAX_RETRY_PER_SESSION) return;
		try {
			if (await needsScaffold(root)) {
				const agents = path.join(path.dirname(root), 'AGENTS.md');
				const result = await scaffold({
					memoryRoot: root,
					agentsFile: agents,
					workspaces: typeof cwd === 'string' ? [cwd] : [],
					pluginDir: PLUGIN_DIR,
				});
				await trace('scaffold: created ' + Object.keys(result.actions).length + ' file(s)');
			}
			// Keep the built-in skill in sync with its switch on every launch, so a
			// toggle takes effect without the user touching the filesystem.
			if (await syncContextBudgetSkill(root)) {
				await refreshSkillIndex(root).catch(() => {});
			}
			// 会话分析技能带脚本，全新环境必须装：没有它 sessions-index 永远是空的。
			// 这里单独走一次：即使 needsScaffold 为 false（目录都在），
			// 也要把缺失的内置技能补上。
			const seededInstalled = await installSeededSkills(root, PLUGIN_DIR).catch(() => []);
			if (seededInstalled.length > 0) {
				await trace('seeded skills installed: ' + seededInstalled.join(', '));
				await refreshSkillIndex(root).catch(() => {});
			}
			// Every registered workspace gets a memory directory, not just the one the
			// current session happens to sit in: the others are still addressable by
			// memory tools and would otherwise stay invisible.
			let created = 0;
			const roots = await workspaceRoots();
			for (const ws of roots) {
				try {
					if (await ensureWorkspaceMemory(ws)) created++;
				} catch (error) {
					await trace('workspace memory failed for ' + ws + ': ' + String((error && error.message) || error));
				}
			}
			if (created > 0) await trace('workspace memory: created ' + String(created) + ' of ' + String(roots.length));
			scaffoldFailures = 0;
		} catch (error) {
			scaffoldFailures++;
			// Loud enough to diagnose, quiet enough not to break the session. The
			// message carries the retry budget so a permanent failure is obvious.
			const msg = 'scaffold failed (' + String(scaffoldFailures) + '/' + String(SCAFFOLD_MAX_RETRY_PER_SESSION) + '): ' + String((error && error.message) || error);
			await trace(msg);
			console.error('[dsh-brain] ' + msg);
			if (scaffoldFailures >= SCAFFOLD_MAX_RETRY_PER_SESSION) {
				await trace('scaffold: giving up for this process; will retry after restart');
			}
		}
	}


	/**
	 * 造一个「收 prompt 返回文本」的模型调用器。
	 *
	 * 提炼（M2）和重排（M9）都用它：两者都是「给一段文本、要一段文本」，
	 * 差别只在 prompt 内容和 maxTokens。共用一份实现避免两处各写一遍流式解析
	 * （那样改一处忘另一处，就会出现「提炼能用、重排不能用」这类问题）。
	 *
	 * 注意 maxTokens 是每次调用可变的：提炼要 16000，重排只要 2000。
	 * 所以它是工厂的参数而不是闭包里的常量。
	 *
	 * 现在它只是 lib/model-call.mjs 的一层薄包装：流式解析、finish 检查、
	 * 超时、reasoning 判错全在那边统一实现。改造前插件里有 4 处各写一遍
	 * 同样的循环，改一处忘一处的后果是「某个功能偶尔返回空字符串」。
	 */
	function makeTextCallModel(llm, defaults) {
		const baseProvider = String(defaults?.provider ?? '');
		const baseModel = String(defaults?.model ?? '');
		const baseMaxTokens = Number(defaults?.maxTokens) || 2000;
		return async (prompt, overrides) => {
			const provider = String(overrides?.provider ?? baseProvider);
			const model = String(overrides?.model ?? baseModel);
			const maxTokens = Number(overrides?.maxTokens) || baseMaxTokens;
			const result = await callModel(llm, {
				provider, model, maxTokens,
				prompt,
				label: String(overrides?.label ?? 'brain-call'),
				timeoutMs: overrides?.timeoutMs,
			});
			// 每次调用的 token 用量交给调用方。
			//
			// 为什么用回调而不是返回值：`callModel` 的契约是「收 prompt 返回文本」，
			// 上游把它当字符串用。改返回值会波及所有调用点。
			// 用回调把 usage 侧路送出去，成本最小，也不破坏既有契约。
			//
			// `onUsage` 缺省时什么也不做——不是所有调用方都需要记账。
			if (typeof overrides?.onUsage === 'function' && result?.usage !== undefined) {
				try {
					overrides.onUsage({
						provider, model,
						usage: result.usage,
						reasoningChars: Number(result.reasoningChars) || 0,
					});
				} catch { /* 记账失败不能影响主流程 */ }
			}
			// 「模型把预算全花在思考上」要当成错误抛出：
			// 它和「模型确实没什么可说」是两种完全不同的故障，
			// 混在一起会让后续诊断走错方向。
			if (classifyResult(result) === 'allReasoning') {
				throw new Error('model spent all budget on reasoning ('
					+ String(result.reasoningChars) + ' chars)');
			}
			return result.text;
		};
	}

	// Compaction is exactly when a session loses its own history, so the index of
	// what it wrote down has to come back with it. session/event is the only way
	// to reach a compaction event: ctx.on('compaction/end', ...) receives only
	// { compactionId, turn } and has no session on it.
	ctx.on('session/event', (session, event) => {
		const sid0 = String(session?.id ?? '');
		if (sid0 === '') return;
		modelRuntime.lastSessionId = sid0;

		// 真人用户发新消息时作废旧目标。
		// 实测踩过：目标缓存不过期也不清空，
		// 用户换了话题 query 还是上一轮的旧目标。
		if (event?.type === 'user/message' && event?.data?.source?.kind === 'user') {
			sessionGoalCache.delete(sid0);
			sessionGoalMissAt.delete(sid0);
			return;
		}

		// 监听 assistant 消息，把里面的「目标：...」行缓存下来。
		// pre-step 的 payload.messages 看不到历史 assistant 文本，
		// 只能在这里提前捕获。
		if (event?.type === 'assistant/message') {
			const msg = event?.data?.message;
			const src = msg?.source;
			if (src?.kind === 'model' && src.provider !== undefined && src.model !== undefined) {
				modelRuntime.lastBySession.set(sid0, { provider: String(src.provider), model: String(src.model) });
				if (modelRuntime.lastBySession.size > 500) {
					modelRuntime.lastBySession.delete(modelRuntime.lastBySession.keys().next().value);
				}
			}
			const content = Array.isArray(msg?.content) ? msg.content : [];
			const text = content.map((b) => String(b?.text ?? '')).join(' ').trim();
			if (text !== '') {
				const m = /^目标：\s*(.+)$/m.exec(text);
				if (m !== null) {
					const goal = m[1].trim();
					if (goal !== '') {
						sessionGoalCache.set(sid0, { goal: goal.slice(0, 120), at: Date.now() });
						trimMap(sessionGoalCache);
					}
				}
			}
			return;
		}

		if (event?.type !== 'compaction/end') return;
		const sid = sid0;
		// 这里才是唯一可信的压缩信号：回看压缩前最后一拍的占用比例，
		// 那个值就是这台机器真实的压缩线。
		// 之前靠「占用下降」猜，被会话重建等非压缩因素带偏过。
		try {
			const prev = lastRatioSeen.get(sid);
			if (prev !== undefined && prev > 0 && prev <= 1) {
				// 夹在合理区间：压缩不可能发生在 30% 以下，也不可能超过窗口。
				const sane = Math.min(Math.max(prev, 0.3), 0.98);
				observedCompactRatio = observedCompactRatio === undefined
					? sane
					: observedCompactRatio * 0.7 + sane * 0.3;
				presaveWarned.delete(sid);
				// 压缩后必须重置自检基线。
				// 实测踩过：基线停在压缩前接近压缩线的值（如 580K），
				// 压缩后只剩 200K，要再涨 80K 才触发——
				// 但涨到 600K 又会压缩，永远够不到。该会话自检永久停用。
				selfCheckAtTokens.delete(sid);
				// 删掉基线后，下一次 turn-stopping 会把压缩后的值当新基线（不触发），
				// 再涨一个 step 才触发——比「永远够不到」好。
				void trace('compaction observed: prevRatio=' + prev.toFixed(3)
					+ ' observed=' + observedCompactRatio.toFixed(3));
			}
		} catch { /* 观测失败不影响主流程 */ }
		if (!readVolatile(config?.enabled, true) || !readVolatile(config?.inject, true)) return;
		void compactionRecall({ agent: { session } })
			.then((text) => {
				if (text === undefined) return;
				// Parked for the next step's inbox; the model reads it then.
				compactionRecallPending.set(sid, text);
				trimMap(compactionRecallPending);
			})
			.catch(() => {});

		// 压缩后异步提炼：把这一窗历史提炼成过程层条目。
	});

/**
 * 只读模式：主会话禁掉写文件与执行 shell 的能力，逼它委派给子代理。
 *
 * 背景：AGENTS.md 里「复杂问题开子模型」是文字约束，实测某个长会话
 * 数千次工具调用里只派了极少数子代理，而且全是因为读图不得不派。
 * 文字约束干不过「我自己做更快」。
 *
 * 机制照 dsh-browser-toggle：按会话 tools.restrict({ deny })，
 * 用 deny 不用 allow —— allow 漏一个就砍掉必要能力（记忆工具必须留着）。
 *
 * 只禁「改」，不禁「读」和「记」：
 *   read/grep/glob 保留，memory_* 全部保留，subagent 保留。
 * 这个环境里所有操作都走 run_code，所以禁 run_code 等于全禁，只禁其中的写工具。
 */
const readOnlySessions = new Set();
/** sessionId -> { tools, agent, dispose }，用于运行时升降级。 */
const restrictHandles = new Map();

/**
 * 应用只读限制。
 *
 * 语义从 deny 改成 **allow**：先枚举当前全部工具，只放行「判为只读的 + 记忆写入 + 委派」，
 * 其余一律 deny。
 *
 * 为什么必须用 allow：原来的 deny 列表只写了 9 个名字，其中
 * `ops_edit_file` / `ops_write` / `ops_append` / `bash` 在当前环境**根本不存在**，
 * 而真实存在的 `apply_patch` / `plugin_manager`（能装插件 = 执行任意代码）/
 * `unity_eval`（能跑 C#）/ `schedule_create` / `working_directory` 等 34 个写工具
 * 全部漏在 deny 外——「只读模式」实际上并不只读。
 *
 * deny 语义天生不安全：新增一个写工具，默认就是放行的。
 * allow 语义下新增工具默认被禁，漏掉最多是不方便，不会误改。
 */
async function applyReadOnly(entry, enabled) {
	if (entry === undefined) return '没有会话句柄';
	// restrict() 与 dispose() 会同步触发 tools/change，不加这个标记会递归到自己。
	if (entry.applying === true) return '正在切换中';
	entry.applying = true;
	try {
		if (entry.dispose !== undefined) {
			try { entry.dispose(); } catch { /* best effort */ }
			entry.dispose = undefined;
		}
		if (!enabled) return 'off';

		// 枚举可以被 restriction 命名的工具。
		//
		// 用 tools.names(scope).restrictable，而不是 getAll(scope)：
		// PTC preset 下 getAll 只返回 run_code（程序入口），把它放进 deny 会被
		// restrict() 直接拒绝（"cannot name reserved PTC program entry"）——
		// 而且 name 的报错被这个 catch 吃掉 → 只读模式在 PTC 下完全没生效。
		// names().restrictable 是「限制前所有继承工具」的名字集合（native 和 PTC 都适用，
		// 不含 run_code），在 PTC 下用它算 deny，PTC 的程序内绑定也会被真的过滤掉。
		let all = [];
		try {
			const names = typeof entry.tools.names === 'function' ? entry.tools.names(entry.agent) : undefined;
			const restrictable = names?.restrictable;
			if (restrictable !== undefined && typeof restrictable[Symbol.iterator] === 'function') {
				all = [...restrictable].map((n) => String(n ?? '')).filter((n) => n !== '');
			}
			if (all.length === 0) {
				const defs = typeof entry.tools.getAll === 'function' ? entry.tools.getAll(entry.agent) : undefined;
				if (Array.isArray(defs)) all = defs.map((t) => String(t?.name ?? '')).filter((n) => n !== '');
			}
		} catch { all = []; }
		// 拿不到清单时退回旧行为（fail-open），至少不让会话崩掉
		if (all.length === 0) {
			all = ['write', 'edit', 'apply_patch', 'ops_bash', 'pwsh', 'run_code'];
		}
		// run_code 是 PTC 程序入口：restrict() 不认它作 filter 名字（会抛）。
		// 排除它。PTC 下的禁用靠 deny 里的原生工具名过滤 bindings（已验证生效）。
		const deny = computeReadOnlyDeny(all).filter((n) => n !== 'run_code');
		if (deny.length === 0) return 0;
		entry.dispose = entry.tools.restrict({ deny });
		void trace('readonly ON, denied ' + String(deny.length) + ': ' + deny.join(','));
		return deny.length;
	} catch (error) {
		// Fail-open：限制失败也不能弄死会话。
		void trace('readonly apply failed: ' + String((error && error.message) || error));
		return String((error && error.message) || error);
	} finally {
		entry.applying = false;
	}
}
	ctx.on('agent/created', (payload) => {
		// 只读模式：按会话限制工具面。放在最前面，先限制再干活。
		try {
			const agent = payload?.agent;
			const sid = String(agent?.session?.id ?? '');
			const tools = agent?.ctx?.tools;
			if (sid !== '' && tools !== undefined && typeof tools.restrict === 'function') {
				const entry = { tools, agent, dispose: undefined, applying: false };
				restrictHandles.set(sid, entry);
				// 这个 Map 持有整个 agent 对象。不清理的话每个会话留一条，
				// 长跑下去是实打实的内存泄漏（agent 上有 session、ctx、tools 整棵树）。
				// 用 trimMap 兜底：超出上限按插入顺序淘汰最旧的。
				trimMap(restrictHandles);
				if (readOnlySessions.has(sid)) void applyReadOnly(entry, true);
			}
		} catch { /* 限制失败不影响主流程 */ }
		const cwd = payload?.agent?.session?.header?.cwd;
		void ensureScaffold(cwd).then(() => refreshSection());
		// Keep the workspace table honest without the user ever running maintenance:
		// one rebuild per session start is enough to absorb new workspaces and topics.
		scheduleIndexRebuild(globalMemoryRoot());
	});

	// -------------------------------------------------------------------------
	// Dream: once per watermark, only when explicitly enabled.
	//
	// Trigger needs BOTH a turn count and a context-size floor, so a long
	// session does not dream after 25 trivial turns. The watermark only
	// advances after a real artifact is written; a dry run does not consume it.
	// -------------------------------------------------------------------------

	/**
	 * Undo the most recent reflection batch.
	 *
	 * Reverses every op recorded under the same timestamp: moved files go back,
	 * merged survivors are restored to their pre-merge body, and the absorbed file
	 * returns from the archive. Reversal runs in reverse order so a merge that
	 * consumed a file dropped earlier still restores cleanly.
	 *
	 * @returns {Promise<{ok: boolean, undone: number, note: string}>}
	 */
	async function undoReflection() {
		const logPath = path.join(root, 'reflect.log.jsonl');
		const raw = await readText(logPath);
		if (raw === undefined || raw.trim() === '') return { ok: false, undone: 0, note: '没有自省记录。' };
		const rows = raw.split('\n').filter((l) => l.trim() !== '').map((l) => {
			try { return JSON.parse(l); } catch { return undefined; }
		}).filter((r) => r !== undefined);
		if (rows.length === 0) return { ok: false, undone: 0, note: '自省记录为空。' };

		// Group by the run they came from: ops from one pass share a close timestamp.
		const lastAt = Number(rows[rows.length - 1].at ?? 0);
		const batch = rows.filter((r) => lastAt - Number(r.at ?? 0) < 60_000 && r.undo !== undefined);
		if (batch.length === 0) return { ok: false, undone: 0, note: '最近一批没有可回滚的记录（旧版日志不含还原信息）。' };

		let undone = 0;
		const failures = [];
		for (const r of batch.slice().reverse()) {
			const u = r.undo;
			try {
				if (u.kind === 'remove-file') {
					// Abstraction created a new file rather than editing one, so undoing
					// it means deleting that file. No original existed to restore.
					// Guard: only delete when the file still has the content this record
					// created. A later merge/edit would otherwise be silently destroyed
					// by undoing an older batch. Old records have no sha → still delete
					// (that was the pre-guard behaviour).
					if (typeof u.sha === 'string' && u.sha !== '') {
						const current = await readText(u.file);
						if (current === undefined) { failures.push(r.note + ': 文件已不存在，跳过'); continue; }
						if (fingerprint(current) !== u.sha) { failures.push(r.note + ': 内容已被后续改动，拒绝删除'); continue; }
					}
					await fs.rm(u.file, { force: true }).catch(() => {});
				} else if (u.kind === 'restore') {
					await fs.mkdir(path.dirname(u.to), { recursive: true });
					// Never overwrite a file that already exists at the restore target:
					// if a later batch re-created it, overwriting loses that newer copy.
					if (await fs.access(u.to).then(() => true, () => false)) {
						failures.push(r.note + ': 还原目标已存在，跳过');
						continue;
					}
					await fs.rename(u.from, u.to);
					// A move also rewrote the old「类型」line. Undoing the move must put the
					// old label back, otherwise the file returns to its old directory with
					// a type that describes the new one.
					if (typeof u.prevDir === 'string') {
						const labelBack = { principles: '方法论', errors: '错误模式', ideas: '脑洞' }[u.prevDir];
						const back = labelBack === undefined ? undefined : await readText(u.to);
						if (back !== undefined && labelBack !== undefined) {
							await writeText(u.to, back.replace(/- 类型：.+$/m, '- 类型：' + labelBack));
						}
					}
					if (u.refs !== undefined && typeof u.refs === 'object') {
						const back = new Map(Object.entries(u.refs).map(([oldRel, newRel]) => [newRel, oldRel]));
						await rewriteSourceRefs(root, back);
					}
					undone += 1;
				} else if (u.kind === 'unmerge') {
					if (typeof u.keepBodyBefore === 'string' && u.keepBodyBefore !== '') {
						// keepBodyBefore predates the merge, so it also predates the stamps
						// the merge added — restoring it verbatim undoes both, which is what
						// "undo" has to mean here.
						await writeText(u.keepPath, u.keepBodyBefore);
					}
					await fs.mkdir(path.dirname(u.to), { recursive: true });
					if (await fs.access(u.to).then(() => true, () => false)) {
						failures.push(r.note + ': 还原目标已存在，跳过');
						continue;
					}
					await fs.rename(u.from, u.to);
					if (u.refs !== undefined && typeof u.refs === 'object') {
						const back = new Map(Object.entries(u.refs).map(([oldRel, newRel]) => [newRel, oldRel]));
						await rewriteSourceRefs(root, back);
					}
					undone += 1;
				}
			} catch (error) {
				failures.push(r.note + ': ' + String((error && error.message) || error));
			}
		}

		// Drop the reversed rows so a second undo steps further back instead of
		// replaying the same batch.
		const keepRows = rows.filter((r) => batch.indexOf(r) < 0);
		await writeText(logPath, keepRows.map((r) => JSON.stringify(r)).join('\n') + (keepRows.length ? '\n' : ''));

		for (const d of ENTRY_DIRS) {
			await refreshDreamIndex(root, d, d === 'errors' ? '错误模式索引' : d === 'ideas' ? '脑洞索引' : '方法论索引').catch(() => {});
		}
		await trace('undo reflection: reversed ' + String(undone) + ' op(s)' + (failures.length ? ', ' + String(failures.length) + ' failed' : ''));
		return {
			ok: failures.length === 0,
			undone,
			note: failures.length === 0 ? '' : failures.slice(0, 3).join('; '),
		};
	}

	/**
	 * The abstraction pass: name a shared failure mode that the individual entries
	 * only show one instance of.
	 *
	 * Runs after tidying, on a catalog of titles rather than full text. Two guards
	 * keep it honest:
	 *   · every output must cite at least two real entry indices (no invention)
	 *   · the prompt names the "correct but useless" failure and demands a
	 *     verifiable action, because that is exactly how this pass degrades
	 */
	async function runAbstraction(root, options = {}) {
		// 调用方想知道“模型到底调没调过”（为了 review-log 的 called 字段准确）。
		const signalCall = () => { if (typeof options.onModelCall === 'function') options.onModelCall(); };
		try {
			if (llmService === undefined) return 0;
			const maxN = Number(readVolatile(config?.abstractPerRun, 2));
			if (!(maxN > 0)) return 0;

			// Build a numbered catalog: title + one line of insight. Full bodies stay
			// out; a shared cause is visible from titles, and full text would blow the
			// budget while inviting the model to summarise instead of abstract.
			const catalog = [];
			let next = 1;
			for (const dir of ['principles', 'errors']) {
				let names = [];
				try {
					names = (await fs.readdir(path.join(root, dir))).filter((n) => n.endsWith('.md') && n !== 'INDEX.md');
				} catch {
					continue;
				}
				for (const n of names) {
					const body = await readText(path.join(root, dir, n));
					if (body === undefined) continue;
					if (body.includes('状态：候选')) continue;  // unconfirmed material is not evidence yet
					// 排除本 pass 自己的产物，否则会无限自我增殖：
					// abstraction 写出的条目状态是「已确认（提炼）」、不含「候选」，
					// 下一轮会被读回来当原料，再抽象一层。实测连跑三轮，
					// principles 目录每轮稳定新增 1 个文件，标题层层派生。
					//
					// 判据用「状态：已确认（提炼）」这一行，不用「- 提炼自：」：
					// 后者是正文内容，用户手写的条目也可能提到它（会误杀），
					// 而且半角冒号/全角空格/无 "- " 前缀等写法都能绕过（会漏挡）。
					// 状态行是机器写的固定格式，更可靠。
					if (/^-?\s*状态[:：]\s*已确认[（(]提炼[)）]/m.test(body)) continue;
					const title = (body.match(/^# (.+)$/m) || [])[1]?.trim() ?? n.replace(/\.md$/, '');
					const insight = (body.match(/## 洞察[\s\n]+([\s\S]*?)(?:\n## |\s*$)/) || [])[1]?.trim() ?? '';
					// file: 第二轮要按名字读原文，漏了它 path.join 会拿到 undefined
					// 并抛 TypeError（实测「abstraction failed: The "path" argument
					// must be of type string. Received undefined」，被外层 catch 吞掉）。
					catalog.push({ idx: next++, dir, file: n, path: dir + '/' + n, title, insight: insight.replace(/\s+/g, ' ').slice(0, 80) });
				}
			}
			if (catalog.length < 4) {
				await trace('abstraction skipped: only ' + String(catalog.length) + ' entry(ies)');
				return 0;
			}

			const listing = catalog.map((c) => String(c.idx) + '. [' + (c.dir === 'errors' ? '错' : '法') + '] ' + c.title + (c.insight === '' ? '' : ' — ' + c.insight)).join('\n');
			// 第一轮: titles only + 允许请求明细
			const firstPrompt = buildAbstractPrompt(listing, { maxN })
				+ '\n\n## 要不要看原文\n\n如果某几条光看标题判断不了，就先只回你要看哪几条: {"need":[3,7]}。最多 6 条。\n不需要就直接给 items。';
			const prompt = firstPrompt;

			const absTarget = await dreamTarget();
			if (absTarget === undefined) {
				await trace('abstraction skipped: no available model (configure dreamProvider/dreamModel)');
				return 0;
			}
			const provider = absTarget.provider;
			const model = absTarget.model;
			// 统一走 lib/model-call.mjs：流式解析、finish 检查、reasoning 判错都在那边。
			// 改造前这里自己写了一遍循环，和 dream/reflect/提炼三处重复。
			signalCall(); const abstractResult = await callModel(llmService, {
				provider,
				model,
				maxTokens: Number(readVolatile(config?.reflectMaxTokens, 16000)),
				prompt,
				label: 'abstraction',
				timeoutMs: Number(readVolatile(config?.modelCallTimeoutMs, 120000)),
			});
			let reply = abstractResult.text;
			const abstractUsage = abstractResult.usage;
			// Record spend like the other passes. This is a full extra model call,
			// so leaving it unrecorded made the usage view understate self-review
			// by however often abstraction actually ran.
			await recordUsage(path.join(root, 'dream-usage.jsonl'), {
				at: Date.now(),
				kind: 'abstract',
				provider,
				model,
				importedClaims: 0,
				settledKB: 0,
				skippedFiles: 0,
				inputTokens: Number(abstractUsage?.inputTokens ?? 0),
				outputTokens: Number(abstractUsage?.outputTokens ?? 0),
				cacheReadTokens: Number(abstractUsage?.cacheReadTokens ?? 0),
				totalTokens: Number(abstractUsage?.totalTokens ?? 0),
				candidates: 0,
				dropped: 0,
			}).catch(() => {});
			if (reply.trim() === '') {
				await trace('abstraction returned empty reply');
				return 0;
			}

			// Round two: the model may have asked to see some entries first. It has no
			// tools here, so the caller fetches whatever it named and re-asks.
			const wanted = parseDetailRequest(reply, catalog);
			if (wanted.length > 0) {
				const details = [];
				for (const idx of wanted) {
					const c = catalog.find((x) => x.idx === idx);
					if (c === undefined) continue;
					const body = await readText(path.join(root, c.dir, c.file));
					if (body !== undefined) details.push(String(idx) + '. ' + c.title + '\n' + body.slice(0, 1200));
				}
				if (details.length > 0) {
					const second = buildAbstractPromptWithDetail(listing, { maxN }, details.join('\n\n'));
					// 第二轮同样走统一封装。
					// 这里原来是 `prepared.stream(...)`——但 prepared 在第一轮改成
					// callModel 后已经不存在了，实测会抛 ReferenceError 并被外层
					// catch 吞成一行 trace，表现为「abstraction 从来不产出」。
					signalCall();
					const round2 = await callModel(llmService, {
						provider,
						model,
						maxTokens: Number(readVolatile(config?.reflectMaxTokens, 16000)),
						prompt: second,
						label: 'abstraction-round2',
						timeoutMs: Number(readVolatile(config?.modelCallTimeoutMs, 120000)),
					});
					const reply2 = round2.text;
					const usage2 = round2.usage;
					if (reply2.trim() !== '') reply = reply2;
					await recordUsage(path.join(root, 'dream-usage.jsonl'), {
						at: Date.now(), kind: 'abstract', round: 2, ok: true,
						provider, model,
						importedClaims: 0, settledKB: 0, skippedFiles: 0,
						inputTokens: Number(usage2?.inputTokens ?? 0),
						outputTokens: Number(usage2?.outputTokens ?? 0),
						cacheReadTokens: Number(usage2?.cacheReadTokens ?? 0),
						totalTokens: Number(usage2?.totalTokens ?? 0),
						candidates: 0, dropped: 0,
					}).catch(() => {});
					await trace('abstraction round2: read ' + String(wanted.length) + ' entr(ies)');
				}
			}
			const parsed = parseAbstractOps(reply, catalog);
			if (parsed.error !== undefined) {
				await trace('abstraction unusable: ' + parsed.error + ' raw=' + JSON.stringify(reply.slice(0, 140)));
				return 0;
			}
			if (parsed.ops.length === 0) {
				await trace('abstraction: nothing worth naming this round');
				return 0;
			}

			// Compare new abstractions against everything already stored (and against
			// earlier items of this same batch). Before this, only the exact filename
			// was checked, so two runs produced 《校验器先证明会报错》 and
			// 《校验器先证明它会红》 saying the same thing under different titles.
			// Uses the same thresholds as dream's candidate dedupe.
			const abstractExisting = await readComparableEntries([root]).catch(() => []);
			const ABS_DUP_DROP = Number(readVolatile(config?.dupDropThreshold, 0.55));
			const ABS_DUP_WARN = Number(readVolatile(config?.dupWarnThreshold, 0.38));
			const written = [];
			for (const op of parsed.ops) {
				const dir = op.kind === 'mistake' ? 'errors' : 'principles';
				const slug = String(op.title).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
				const file = path.join(root, dir, slug + '.md');
				if (await readText(file) !== undefined) continue;  // never overwrite
				// Title + insight is what a reader compares: title alone misses a
				// renamed duplicate (0.63 for the pair above), and body alone is
				// diluted by metadata/sources.
				const probe = String(op.title) + '\n' + String(op.body) + '\n' + String(op.check ?? '');
				const near = closestEntry(probe, abstractExisting);
				if (near.entry !== null && near.score >= ABS_DUP_DROP) {
					await trace('abstraction skipped duplicate: "' + op.title + '" ~ "' + near.entry.title + '" (' + near.score.toFixed(2) + ')');
					continue;
				}
				const nearNote = near.entry !== null && near.score >= ABS_DUP_WARN
					? '- 近似已有：' + near.entry.title + '（相似度 ' + near.score.toFixed(2) + '）'
					: '';
				// The index in op.from is only a handle for THIS run: the catalog is
				// renumbered every time, so writing the number into a file produced
				// 「-164 改动过的地方…」 that could never be looked up again (and
				// the source's title may differ from the catalog title anyway).
				// Store the real path relative to the memory root; it stays valid
				// across runs and survives a move between dirs as long as we look
				// the title up when backfilling old records.
				const cited = op.from.map((i) => catalog.find((x) => x.idx === i)).filter((c) => c !== undefined);
				const sources = cited.map((c) => '- ' + c.path + ' — ' + c.title);
				const body = [
					'# ' + op.title,
					'',
					'- 类型：' + (op.kind === 'mistake' ? '错误模式' : '方法论'),
					'- 生成：' + new Date().toISOString().slice(0, 10),
					'- 模型：' + model,
					'- 状态：已确认（提炼）',
					...(nearNote === '' ? [] : [nearNote]),
					'- 提炼自：' + cited.map((c) => c.path).join('、'),
					'',
					'## 洞察',
					'',
					op.body,
					'',
					...(op.check === '' ? [] : ['## 怎么验证', '', op.check, '']),
					'## 来源条目',
					'',
					...sources,
					'',
				].join('\n');
				await writeText(file, body);
				abstractExisting.push({ dir, file: slug + '.md', title: op.title, text: body });
				// Log the substance, not just the name: the whole point of this pass
				// is that a human re-reads what was abstracted and judges whether it
				// is an insight or a platitude. A bare filename cannot be reviewed.
				written.push({ title: op.title, body: op.body, from: op.from, sources: cited.map((c) => c.path), file });
				await trace('abstraction wrote: ' + op.title
					+ ' | 自 ' + cited.map((c) => c.path).join(',')
					+ ' | ' + op.body.slice(0, 160));
				// Also append to the same log the reflection panel reads. The trace
				// log is for debugging; this one is what the user actually looks at,
				// and an abstraction the user never sees is an abstraction they
				// cannot judge or undo.
				await fs.appendFile(
					path.join(root, 'reflect.log.jsonl'),
					JSON.stringify({
						at: Date.now(),
						op: 'abstract',
						note: op.title + '（提炼自 ' + cited.map((c) => c.path).join('、') + '）— ' + op.body.slice(0, 120),
						undo: { kind: 'remove-file', file, sha: fingerprint(body) },
					}) + '\n',
					'utf8',
				);
			}
			if (written.length > 0) await refreshDreamIndex(root, 'principles', '方法论索引').catch(() => {});
			return written;
		} catch (error) {
			await trace('abstraction failed: ' + String((error && error.message) || error));
			return 0;
		}
	}




	/**
	 * One complete self-review pass.
	 *
	 * The local similarity check runs first and decides what is worth sending: a
	 * hundred stored entries would cost far more tokens than the review is worth,
	 * and most of them share nothing with anything. Only entries that collide with
	 * at least one other entry enter the batch, plus a classification sample.
	 *
	 * Ops are applied here, not handed back to the user: the whole point of this
	 * pass is that nobody should have to adjudicate merges by hand. Every applied
	 * op is appended to reflect.log.jsonl so a bad decision can be traced later.
	 */
	// 把一次 reflect 记进提炼账本 suffix。
	// 为什么要单独包一个函数：reflect 有 6 个返回点（早退/空回复/调用失败/解析失败/无可整理/整理完成），
	// 每个点都要记，否则又变回「哪里出错看不出」。
	// 字段映射到 review-log 的不变式：candidates = written + rejectedTotal。
	async function recordReflect(input) {
		try {
			await appendReview(root, {
				kind: 'reflect',
				called: input.called === true,
				sessionId: '',
				batchIndex: -1,
				model: input.model || lastDreamTarget.model || String(readVolatile(config?.dreamModel, '')) || 'auto',
				provider: input.provider || lastDreamTarget.provider || String(readVolatile(config?.dreamProvider, '')) || 'auto',
				promptChars: Number(input.promptChars) || 0,
				promptTokens: Number(input.promptTokens) || 0,
				rawOutputChars: Number(input.rawOutputChars) || 0,
				parseOk: input.parseOk === true,
				candidates: Number(input.candidates) || 0,
				written: Number(input.written) || 0,
				rejected: input.rejected ?? {},
				error: input.error ?? null,
				note: input.note ?? null,
			});
		} catch { /* 账本写失败不能影响主流程 */ }
	}

	async function runReflection() {
		if (llmService === undefined) {
			lastReflectResult = { kind: 'skip', note: 'llm 服务不可用' };
			await trace('reflection skipped: llm service unavailable');
			await recordReflect({ called: false, error: 'llm service unavailable', note: 'skip: llm 不可用' });
			return 0;
		}
		const entries = await readComparableEntries([root]);
		const minEntries = Number(readVolatile(config?.reflectMinEntries, 8));
		if (entries.length < minEntries) {
			lastReflectResult = { kind: 'skip', note: '存量 ' + String(entries.length) + ' 条，少于门槛 ' + String(minEntries) + ' 条' };
			await trace('reflection skipped: ' + String(entries.length) + ' entries < ' + String(minEntries));
			await recordReflect({ called: false, note: 'skip: 存量 ' + String(entries.length) + ' < ' + String(minEntries) });
			return 0;
		}

		// Tag every entry with the index the model will use as its handle.
		const indexed = entries.map((e, i) => ({
			idx: i + 1,
			dir: e.dir,
			file: e.file,
			title: e.title,
			text: e.text,
			insight: ((e.text.match(/## 洞察[\s\n]+([\s\S]*?)(?:\n## |\s*$)/) || [])[1] || '').trim(),
		}));

		// Pre-filter: anything that resembles something else, plus every idea (the
		// classification pass needs to see them all, however isolated they look).
		const threshold = Number(readVolatile(config?.reflectPairThreshold, 0.28));
		const interesting = new Set();
		for (let i = 0; i < indexed.length; i++) {
			for (let j = i + 1; j < indexed.length; j++) {
				if (similarityOf(indexed[i].text, indexed[j].text) >= threshold) {
					interesting.add(indexed[i].idx);
					interesting.add(indexed[j].idx);
				}
			}
		}
		for (const e of indexed) if (e.dir === 'ideas') interesting.add(e.idx);
		const batch = indexed.filter((e) => interesting.has(e.idx)).slice(0, Number(readVolatile(config?.reflectBatchSize, 40)));
		if (batch.length < 2) {
			// Nothing is similar enough to tidy, but abstraction does not depend on
			// similarity at all — it reads the whole catalog. Skipping the second
			// pass here was the same mistake as the empty-ops branch above.
			await trace('reflection: only ' + String(batch.length) + ' entry(ies) worth tidying, trying abstraction');
			let abstracted = [];
			let abstractModelCalled = false;
			try {
				abstracted = await runAbstraction(root, { onModelCall: () => { abstractModelCalled = true; } });
			} catch (error) {
				await trace('abstraction wrapper caught: ' + String((error && error.stack) || error));
			}
			lastReflectResult = abstracted.length > 0
				? { kind: 'done', note: '没有可整理的重复项，但提炼出 ' + String(abstracted.length) + ' 条：\n' + abstracted.map((a) => '  · ' + a.title + '\n    ' + a.body.slice(0, 100)).join('\n') }
				: { kind: 'skip', note: '只有 ' + String(batch.length) + ' 条值得复查，凑不出一组，也没有可提炼的共性' };
			// called 必须反映“模型到底有没有被调用”——抽象阶段可能调了模型，
			// 不能因为 batch 小就记 false。
			await recordReflect({ called: abstractModelCalled, note: 'batch=' + String(batch.length) + ' 只试抽象', candidates: abstracted.length, written: abstracted.length });
			return abstracted.length;
		}

		const counts = {};
		for (const d of ENTRY_DIRS) counts[d] = indexed.filter((e) => e.dir === d).length;
		const prompt = buildReflectionPrompt(batch, {
			describe: ENTRY_DIRS.map((d) => d + ' ' + String(counts[d]) + ' 条').join('、') + '，本轮送审 ' + String(batch.length) + ' 条',
		});

		await trace('reflection calling model, batch=' + String(batch.length));
		let reply = '';
		let reflectUsage;
		const refTarget = await dreamTarget();
		if (refTarget === undefined) {
			lastReflectResult = { kind: 'error', note: '没有可用的自省模型：请在设置里选择模型，或先配置任意 provider' };
			await trace('reflection skipped: no available model');
			await recordReflect({ called: false, note: 'no available model' });
			return 0;
		}
		const provider = refTarget.provider;
		const model = refTarget.model;
		try {
			// A reasoning model spends its budget thinking before it writes anything.
			// 4000 was entirely consumed by reasoning-delta in the observed failure,
			// leaving zero output tokens. Headroom is cheap; a wasted run is not.
			// Count what the stream actually carried: when a reply comes back empty,
			// the difference between "no chunks at all" and "chunks but no text" is
			// the whole diagnosis, and neither showed up in the old log line.
			// 用 onChunk 挂在统一封装上做统计，解析逻辑不重复。
			const chunkKinds = new Map();
			const reflectResult = await callModel(llmService, {
				provider,
				model,
				maxTokens: Number(readVolatile(config?.reflectMaxTokens, 16000)),
				prompt,
				label: 'reflect',
				timeoutMs: Number(readVolatile(config?.modelCallTimeoutMs, 120000)),
				onChunk: (chunk) => {
					const kind = String(chunk?.type ?? 'unknown');
					chunkKinds.set(kind, (chunkKinds.get(kind) ?? 0) + 1);
				},
			});
			reply = reflectResult.text;
			reflectUsage = reflectResult.usage;
			const reasoningChars = reflectResult.reasoningChars;
			if (reply.trim() === '') {
				// A silent empty stream is a failure, not "nothing to tidy": say so, and
				// let the caller report it instead of leaving the user guessing.
				const kinds = [...chunkKinds.entries()].map(([k, n]) => k + 'x' + String(n)).join(',') || 'no chunks at all';
				// The observed failure was reasoning-only: the model thought until the
				// budget ran out and never wrote an answer. Say that plainly so the fix
				// (raise maxTokens) is obvious instead of looking like a broken model.
				const reason = reasoningChars > 0 && reply === ''
					? '模型把额度全用在思考上（' + String(reasoningChars) + ' 字推理，0 字正文）。把「自省输出上限」调大即可。'
					: '模型返回了空内容（收到：' + kinds + '）';
				lastReflectResult = { kind: 'error', note: reason };
				await trace('reflection returned empty reply, chunks=[' + kinds + '], reasoningChars=' + String(reasoningChars) + ', usage=' + JSON.stringify(reflectUsage ?? null));
				await recordReflect({ called: true, parseOk: false, error: reason, note: 'empty reply' });
				return 0;
			}
			await trace('reflection reply ' + String(reply.length) + ' chars, head=' + JSON.stringify(reply.slice(0, 120)));
		} catch (error) {
			lastReflectResult = { kind: 'error', note: '模型调用失败：' + String((error && error.message) || error).slice(0, 80) };
			await trace('reflection model call failed: ' + String((error && error.message) || error));
			await recordReflect({ called: true, parseOk: false, error: 'model call failed: ' + String((error && error.message) || error), note: 'model call failed' });
			return 0;
		}

		// Record spend alongside dream's, tagged so the two can be told apart.
		await recordUsage(path.join(root, 'dream-usage.jsonl'), {
			at: Date.now(),
			kind: 'reflect',
			provider,
			model,
			importedClaims: 0,
			settledKB: 0,
			skippedFiles: 0,
			inputTokens: Number(reflectUsage?.inputTokens ?? 0),
			outputTokens: Number(reflectUsage?.outputTokens ?? 0),
			cacheReadTokens: Number(reflectUsage?.cacheReadTokens ?? 0),
			totalTokens: Number(reflectUsage?.totalTokens ?? 0),
			candidates: 0,
			dropped: 0,
			reviewed: batch.length,
		}).catch(() => {});

		const parsed = parseReflectionOps(reply, batch);
		if (parsed.error !== undefined) {
			lastReflectResult = { kind: 'error', note: '模型输出解析失败：' + parsed.error };
			await trace('reflection output unusable: ' + parsed.error + ' raw=' + JSON.stringify(reply.slice(0, 160)));
			// Account for the call even though it produced nothing usable: the tokens
			// were spent, and leaving them out made the usage panel under-report by
			// exactly the failed runs, which are the ones worth noticing.
			await recordUsage(path.join(root, 'dream-usage.jsonl'), {
				at: Date.now(), kind: 'reflect', ok: false,
				provider,
				model,
				importedClaims: 0, settledKB: 0, skippedFiles: 0,
				inputTokens: Number(reflectUsage?.inputTokens ?? 0),
				outputTokens: Number(reflectUsage?.outputTokens ?? 0),
				cacheReadTokens: Number(reflectUsage?.cacheReadTokens ?? 0),
				totalTokens: Number(reflectUsage?.totalTokens ?? 0),
				candidates: 0, dropped: 0, reviewed: batch.length,
			}).catch(() => {});
			await recordReflect({ called: true, parseOk: false, error: parsed.error, note: 'parse failed', promptChars: prompt.length, rawOutputChars: reply.length });
			return 0;
		}
		if (parsed.ops.length === 0) {
			// "Nothing to tidy" is not "nothing to abstract". Tidying only looks at
			// similarity groups, so it can legitimately find nothing while the
			// catalog still holds an unnamed shared cause. Run the second pass
			// anyway, then report on both.
			let abstracted = [];
			let abstractModelCalled = false;
			try {
				abstracted = await runAbstraction(root, { onModelCall: () => { abstractModelCalled = true; } });
			} catch (error) {
				await trace('abstraction wrapper caught: ' + String((error && error.stack) || error));
			}
			lastReflectResult = {
				kind: 'clean',
				note: abstracted.length > 0
					? '整理了 0 项，但提炼出 ' + String(abstracted.length) + ' 条：\n' + abstracted.map((a) => '  · ' + a.title + '\n    ' + a.body.slice(0, 100)).join('\n')
					: '模型看过 ' + String(batch.length) + ' 条，认为不需要整理',
			};
			await trace('reflection: nothing to tidy');
			await recordReflect({
				called: abstractModelCalled, parseOk: true, note: 'no tidy ops',
				candidates: parsed.ops.length + abstracted.length,
				written: abstracted.length,
				promptChars: prompt.length, rawOutputChars: reply.length,
			});
			return 0;
		}

		const byIdx = new Map(batch.map((e) => [e.idx, e]));
		const applied = [];
		const logPath = path.join(root, 'reflect.log.jsonl');
		// Every entry carries enough to reverse it: the original path, where the file
		// was moved to, and for merge the previous body of the survivor. Without that
		// an "undo" can only guess, and a wrong merge silently loses information.
		const record = async (op, note, undo) => {
			applied.push({ op, note });
			await fs.appendFile(logPath, JSON.stringify({ at: Date.now(), op, note, undo }) + '\n', 'utf8').catch(() => {});
		};

		for (const op of parsed.ops) {
			try {
				if (op.op === 'drop') {
					const e = byIdx.get(op.idx);
					if (e === undefined) continue;
					const archive = path.join(root, 'archive', 'reflected');
					await fs.mkdir(archive, { recursive: true });
					const stamp = String(Date.now());
					const moved = path.join(archive, stamp + '-' + e.file);
					await fs.rename(path.join(root, e.dir, e.file), moved);
					await rewriteSourceRefs(root, new Map([[e.dir + '/' + e.file, relToRoot(root, moved)]]));
					await record('drop', e.title + ' — ' + op.reason, {
						kind: 'restore',
						from: moved,
						to: path.join(root, e.dir, e.file),
						refs: { [e.dir + '/' + e.file]: relToRoot(root, moved) },
					});
					continue;
				}

				if (op.op === 'merge') {
					const keep = byIdx.get(op.keep);
					const absorb = byIdx.get(op.absorb);
					if (keep === undefined || absorb === undefined) continue;
					const keepPath = path.join(root, keep.dir, keep.file);
					let body = await readText(keepPath);
					if (body === undefined) continue;
					const bodyBefore = body;
					// Keep the survivor's own evidence; append the absorbed one's insight
					// so information is not lost by the merge.
					if (absorb.insight !== '' && !body.includes(absorb.insight.slice(0, 40))) {
						body = body.replace(/\n## 证据/, '\n（合并自「' + absorb.title + '」：' + absorb.insight.slice(0, 160) + '）\n\n## 证据');
					}
					if (op.title !== '') body = body.replace(/^# .+$/m, '# ' + op.title);
					// Stamp the edit so the "recent output" view does not present a
					// reorganised old entry as a brand-new one. Without this, every
					// reflection run makes five old files look freshly produced.
					body = markReflected(body);
					await writeText(keepPath, body);
					const archive = path.join(root, 'archive', 'reflected');
					await fs.mkdir(archive, { recursive: true });
					const stamp2 = String(Date.now());
					const movedAbsorb = path.join(archive, stamp2 + '-' + absorb.file);
					await fs.rename(path.join(root, absorb.dir, absorb.file), movedAbsorb);
					await rewriteSourceRefs(root, new Map([[absorb.dir + '/' + absorb.file, relToRoot(root, movedAbsorb)]]));
					await record('merge', keep.title + ' <- ' + absorb.title + ' — ' + op.reason, {
						kind: 'unmerge',
						keepPath,
						keepBodyBefore: bodyBefore,
						from: movedAbsorb,
						to: path.join(root, absorb.dir, absorb.file),
						refs: { [absorb.dir + '/' + absorb.file]: relToRoot(root, movedAbsorb) },
					});
					continue;
				}

				if (op.op === 'move') {
					const e = byIdx.get(op.idx);
					if (e === undefined) continue;
					const toDir = op.to;
					if (ENTRY_DIRS.indexOf(toDir) < 0) continue;
					const from = path.join(root, e.dir, e.file);
					const dest = path.join(root, toDir, e.file);
					await fs.mkdir(path.dirname(dest), { recursive: true });
					let body = await readText(from);
					if (body === undefined) continue;
					// Rename overwrites an existing destination silently: a move onto a
					// same-named entry would destroy it. Refuse instead of losing data.
					if (from !== dest && await fs.access(dest).then(() => true, () => false)) {
						await trace('reflection move skipped: destination exists ' + toDir + '/' + e.file);
						continue;
					}
					const labelOf = { principles: '方法论', errors: '错误模式', ideas: '脑洞' };
					// Move the file FIRST, then rewrite the type line in the destination.
					// Writing dest first and renaming over it afterwards was the original
					// bug: rename replaced the edited copy with the untouched source, so
					// the directory changed but the 「类型」 line stayed stale.
					if (from !== dest) await fs.rename(from, dest);
					body = body.replace(/- 类型：.+$/m, '- 类型：' + labelOf[toDir]);
					await writeText(dest, body);
					await rewriteSourceRefs(root, new Map([[e.dir + '/' + e.file, toDir + '/' + e.file]]));
					await record('move', e.title + ' ' + e.dir + ' -> ' + toDir + ' — ' + op.reason, {
						kind: 'restore',
						from: dest,
						to: from,
						prevDir: e.dir,
						refs: { [e.dir + '/' + e.file]: toDir + '/' + e.file },
					});
				}
			} catch (error) {
				await trace('reflection op failed: ' + JSON.stringify(op) + ' ' + String((error && error.message) || error));
			}
		}

		for (const d of ENTRY_DIRS) {
			await refreshDreamIndex(root, d, d === 'errors' ? '错误模式索引' : d === 'ideas' ? '脑洞索引' : '方法论索引').catch(() => {});
		}
		lastReflectResult = { kind: 'done', note: '整理 ' + String(applied.length) + ' 项（共看 ' + String(batch.length) + ' 条）' };
		await trace('reflection applied ' + String(applied.length) + ' op(s) from ' + String(batch.length) + ' entry(ies)');

		// Second pass: look ACROSS entries for a shared failure mode. Tidying works
		// on similarity groups, so entries that share nothing lexically never meet
		// there — yet those are exactly the ones whose common cause is worth naming.
		// Wrapped on purpose: abstraction is an extra pass that runs AFTER tidying
		// has already written its results. A failure here must not turn a
		// successful tidy-up into "失败" for the user — that once hid a real bug
		// behind a misleading error, because the files were written correctly.
		let abstractedCount = 0;
		try {
			const abstracted = await runAbstraction(root);
			abstractedCount = Array.isArray(abstracted) ? abstracted.length : 0;
		} catch (error) {
			await trace('abstraction wrapper caught: ' + String((error && error.stack) || error));
			lastReflectResult = { kind: 'done', note: '整理 ' + String(applied.length) + ' 项（提炼阶段出错，详见日志）' };
		}

		// 这一轮的账：送审 parsed.ops.length，实际应用 applied.length。
		// candidates 计算→written 只计真正落盘的。
		// 未落地的 op 计入 rejected，保持 candidates = written + rejectedTotal。
		const failedOps = Math.max(0, parsed.ops.length - applied.length);
		await recordReflect({
			called: true, parseOk: true, note: 'applied ' + String(applied.length) + ' op(s)',
			candidates: parsed.ops.length + abstractedCount,
			written: applied.length + abstractedCount,
			rejected: failedOps > 0 ? { opFailed: failedOps } : {},
			promptChars: prompt.length, rawOutputChars: reply.length,
		});
		return applied.length;
	}

	const dreamStatePath = () => path.join(globalMemoryRoot(), 'dream.state.json');

	async function readDreamState() {
		const raw = await readText(dreamStatePath());
		if (raw === undefined) return {};
		try {
			return JSON.parse(raw);
		} catch {
			return {};
		}
	}

	async function writeDreamState(state) {
		await writeText(dreamStatePath(), JSON.stringify(state, null, 2) + '\n');
	}

	/**
	 * Count files edited since a cutoff, across every place real work leaves a trace.
	 * Indexes and archives are excluded on purpose: they change without new knowledge.
	 */
	async function countRecentEdits(roots, sinceMs) {
		const out = { topics: 0, handoffs: 0, skills: 0, identity: 0 };
		const isFresh = async (file) => {
			const st = await fs.stat(file).catch(() => undefined);
			return st !== undefined && st.isFile() && st.mtimeMs >= sinceMs;
		};
		// topics/ 已弃用（内容并入 PROJECT.md），继续读它会让这一项恒为 0，
		// 连带把 dream 的触发评分系统性低估。改数 PROJECT.md。
		for (const ws of roots) {
			const pfile = path.join(ws, '.dsh-memory', 'PROJECT.md');
			if (await isFresh(pfile)) out.topics += 1;
		}
		const countIn = async (dir, key) => {
			let entries = [];
			try {
				entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of entries) {
				// skills 是目录（<名字>/SKILL.md）；只数 .md 会让技能计数恒为 0，
				// 连带把 dream 的触发评分和注入摘要都算少。
				const rel = e.isDirectory() ? path.join(e.name, 'SKILL.md') : e.name;
				if (!rel.endsWith('.md')) continue;
				if (e.name === 'INDEX.md') continue;
				if (await isFresh(path.join(root, dir, rel))) out[key] += 1;
			}
		};
		await countIn('handoff', 'handoffs');
		await countIn('skills', 'skills');
		await countIn('identity', 'identity');
		return out;
	}
	/**
	 * 会话索引自动刷新。
	 *
	 * 为什么需要它：`collectSessionDigest` 从 sessions-index 里按 lastActiveAt 过滤。
	 * 那个索引只能手动跑 scan-sessions.mjs 生成，而模型不会主动去跑。
	 * 实测：停在 11-28 不动的 16 天里，Dream 拿到的会话原料恒为 0 。
	 *
	 * 节流：索引比最新会话旧超过阈值才刷。全量扫 1709 个会话要 44 秒，
	 * 每次 dream 都扫一遍太伤。模板件原子写入的同事状态下，
	 * 两次 dream 间隔只有几分钟，那时索引本就是新的。
	 *
	 * 失败不打断 dream：索引只是原料之一，刷不了也要能继续跑。
	 *
	 * @param {object} [opts]
	 * @param {number} [opts.maxAgeHours] 索引最多容许多旧（小时）
	 * @returns {Promise<boolean>} 是否真的跑了一次扫描
	 */
	const runSessionIndexRefresh = singleFlight();
	/**
	 * Single-flight wrapper: concurrent callers (dream tick + memory_query) share one
	 * scan instead of spawning several 40s child processes.
	 */
	async function refreshSessionIndex(opts = {}) {
		return runSessionIndexRefresh(() => refreshSessionIndexOnce(opts));
	}
	async function refreshSessionIndexOnce(opts = {}) {
		const maxAgeHours = Number(readVolatile(config?.sessionIndexMaxAgeHours, 24));
		const idxDir = path.join(root, 'sessions-index');
		const sessionsDir = path.join(dshHome(), 'sessions');
		// 最新会话文件的 mtime 对比索引目录最新 mtime：
		// 用“最新会话文件”而不是“最新索引文件”，因为后者的 mtime
		// 在没新会话时不会变，对每次调用都会说“该刷了”。
		// 会话文件是两层结构：<workspace>/<session-id>/session.v4.jsonl.zstd。
		// 只读一层 readdir 指向 sessions 目录会一个 .zstd 都找不到，
		// 导致 sessionsNewest 恒为 0、刷新永远不会触发。
		let sessionsNewest = 0;
		const statSession = (f) => {
			try {
				const st = statSync(f);
				if (st.mtimeMs > sessionsNewest) sessionsNewest = st.mtimeMs;
			} catch { /* skip */ }
		};
		try {
			for (const ws of await fs.readdir(sessionsDir)) {
				const wsPath = path.join(sessionsDir, ws);
				try {
					for (const sid of await fs.readdir(wsPath)) {
						const f = path.join(wsPath, sid, 'session.v4.jsonl.zstd');
						if (existsSync(f)) statSession(f);
					}
				} catch { /* 不是目录，跳过 */ }
			}
		} catch { return false; }
		if (sessionsNewest === 0) return false;

		let idxNewest = 0;
		try {
			const names = await fs.readdir(idxDir);
			for (const n of names) {
				if (!n.endsWith('.json')) continue;
				try {
					const st = await fs.stat(path.join(idxDir, n));
					if (st.mtimeMs > idxNewest) idxNewest = st.mtimeMs;
				} catch { /* skip */ }
			}
		} catch { /* 索引目录还没建过 */ }
		const stale = idxNewest === 0 || (sessionsNewest - idxNewest) > maxAgeHours * 3_600_000;
		if (!stale) return false;

		// 脚本在技能目录下；命令行与插件共用 Node 可执行文件。
		const script = path.join(root, 'skills', 'DSH_拆会话分析', 'scripts', 'scan-sessions.mjs');
		const hasScript = await fs.access(script).then(() => true, () => false);
		if (!hasScript) return false;
		try {
			const { spawn } = await import('node:child_process');
			const code = await new Promise((resolve) => {
				const child = spawn(process.execPath, [script], {
					stdio: 'ignore',
					env: { ...process.env, DSH_HOME: dshHome(), ELECTRON_RUN_AS_NODE: '1' },
					windowsHide: true,
				});
				const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(-1); }, 180_000);
				child.on('exit', (c) => { clearTimeout(timer); resolve(c ?? 0); });
				child.on('error', () => { clearTimeout(timer); resolve(-1); });
			});
			await trace('session-index refresh: exit=' + String(code) + ' sessionsNewest=' + String(Math.round(sessionsNewest)));
			return code === 0;
		} catch { return false; }
	}


	/**
	 * One dream run: gather settled memory, ask the configured model for a few
	 * evidence-backed candidates, write them as PENDING (never as accepted
	 * knowledge), and append a usage record the settings panel can total up.
	 */
	async function runDream({ claims, since }) {
		// 会话索引自动刷新。
		//
		// 实测踩过：sessions-index 停在 11-28 16 天没动，
		// 导致 collectSessionDigest 恒返回 0 行、dream 拿不到会话原料。
		// 它只能手动跑，而模型不会主动去跑。
		// 主调用点已改到 dreamTick 的门禁之前（否则索引旧时根本进不了这里），
		// 这里保留一次作为其他调用点的兼容兜底。
		await refreshSessionIndex().catch(() => {});
		const budgetKB = Number(readVolatile(config?.inputBudgetKB, 80));
		const hours = Number(readVolatile(config?.activeWithinHours, 24));
		// since=0 means "never ran before": fall back to the active window instead of epoch.
		const sinceMs = Number.isFinite(Number(since)) && Number(since) > 0
			? Number(since)
			: Date.now() - hours * 3_600_000;
		const settled = await collectSettledInput(root, budgetKB * 1024, sinceMs);
		// Nothing changed since the last run: calling the model would burn tokens
		// re-deriving the same conclusions from the same材料.
		//
		// 判据必须是「时间窗内有没有变更」，不能是 `items.length === 0`。
		// 改成优先级之后，老文件永远能填满预算，items 再也不会是 0——
		// 用旧判据的话，即使一整天什么都没写，dream 也会照常调模型，
		// 而且读的是同一批 stale 文件（实测真实库 178 个老文件 / 200KB，
		// 原来一次 31-35KB，改完变成每次 200KB，成本涨 6 倍）。
		const hasFresh = settled.items.some((it) => it.fresh === true);
		if (!hasFresh && claims.length === 0 && settled.items.length === 0) {
			await trace('dream skipped: nothing new since ' + new Date(sinceMs).toISOString());
			return 0;
		}
		// 没有新变更、但预算里只有老材料时，默认也不调模型：
		// 整理老材料是「维护」，该由独立的整理节奏驱动，不该混进每次增量。
		// 需要时可以通过 `forceDream` 显式全量整理。
		if (!hasFresh && claims.length === 0 && readVolatile(config?.forceDream, false) !== true) {
			await trace('dream skipped: no changes in window since '
				+ new Date(sinceMs).toISOString()
				+ '（' + String(settled.items.length) + ' 个老文件待整理，需要时设 forceDream=true）');
			return 0;
		}
		// Titles of everything already stored, always sent. Cheap, and it is what
		// lets the model notice a near-duplicate or build on an older idea.
		const titleIndex = await collectTitleIndex(root);

		const evidence = claims.slice(0, 60).map((c) => '- [' + c.workspace + '] ' + c.claim + '（' + c.topic + '）').join('\n');
		const corpus = settled.items.map((i) => '### ' + i.file + '\n' + i.text).join('\n\n');
		// Titles already in memory. The model sees what exists and writes around it
		// instead of restating a duplicate; bodies stay out to keep the budget for
		// material that actually changed.
		const indexText = titleIndex
			.map((g) => '**' + g.dir + '**（' + String(g.titles.length) + ' 条）\n' + g.titles.map((t) => '- ' + t).join('\n'))
			.join('\n\n');
		const wantIdeas = readVolatile(config?.ideas, false);
		const maxN = Number(readVolatile(config?.candidatesPerRun, 3));
		// 时间窗内动过的会话，一行一条。dream 原来只看已提炼的条目，从不回看原料，
		// 等于只整理结果。这里是它的原料入口。
		//
		// **当前只给摘要，没有「原文按需再要」机制**——之前这句注释写着
		// 「只给摘要，原文按需再要」，但实现里只发一次请求、prompt 里没有任何
		// detail 请求协议，也不存在第二轮调用（`buildAbstractPromptWithDetail`
		// 只用在 abstraction 那条链路上）。注释已按实际行为改正。
		// 要做真正的两阶段，得先让模型能返回「我要 #N 的原文」，再补一轮。
		// Claude 的 Dreams 是「调用方挑 1-100 个会话」而不是「全自动扫」。
		// 这里取 100（官方上限），并且按信息量挑，不是按时间。
		const digest = await collectSessionDigest(root, sinceMs, 100).catch(() => ({ rows: [], total: 0 }));
		const digestRows = digest.rows ?? [];
		const digestText = digestRows.length === 0 ? '' : digestRows
			.map((d) => '- [' + new Date(d.at).toISOString().slice(0, 10) + '] ' + d.cwd.slice(-30)
				+ '（' + String(d.turns) + '轮）' + d.first)
			.join('\n');

		const prompt = [
			'你在回顾一个长期项目的沉淀记忆，产出三类洞察。',
			'',
			'## 语言要求（硬性）',
			'',
			'用平实的中文说人话。title 和 body 都不许出现：',
			'- 自造抽象名词：闭环、抓手、势能、心智、韧性、组合拳',
			'- 工程隐喻：骨架、血肉、呼吸、长出来、落地、打通、跑通',
			'- 动词硬凑成名词：做一次可见性校验 → 打开看一眼确认一下',
			'- 名词堆叠当概念：证据等级标签 → 给每条标上来源可靠程度',
			'技术术语本身可以用（API、缓存、索引、SQL），要禁的是把普通事包装成术语。',
			'写完自检一遍：这句话说给不懂技术的人听，他能听懂吗？',
			'',
			'## 三类洞察',
			'',
			'**principle（方法论）**：可复用的原则、纪律、判断标准。不要复述具体做了什么。最多 3 条。',
			'',
			'**mistake（错误模式）**：这是重点。不要重复记录"某次做错了什么"——那类具体错误已经在断言里了。最多 3 条。',
			'你要回答的是更狠的问题：**为什么同类的低级错误会反复出现？**',
			'具体要求：',
			'- 找出多个具体错误背后共同的失效环节（判断习惯、信息获取顺序、验证缺口、过度自信、跳过检查等）',
			'- 抽象成一条可检验的"元规律"，而不是"下次要小心"这种废话',
			'- 必须指出：这个环节在本项目里为什么容易被漏掉（结构性原因，不是态度问题）',
			'- 最好附带一个可执行的拦截动作（什么信号出现时就该停手）',
			'反例（不要这样写）："要更仔细地检查图片"',
			'好例子："批量改文字时总顺手动了图，因为两个字段在同一段 JSON 里且命名相似 —— 拦截动作：批量替换前先 grep 出所有含 image 的行并排除"',
			wantIdeas ? [
				'**idea（脑洞）**：一条天马行空的联想。最多 1 条。',
				'',
				'它不需要可执行，不需要正确，更不需要马上能落地。',
				'看到上面的经历，联想到别的领域、别的做法、别的可能性都行。',
				'技术点子、产品想法、抽象一点的思考都可以——这里是开放的，不是归纳经验。',
				'',
				'好例子（这种程度才算开了脑洞）：',
				'  「如果每个会话结束时自动生成本次踩坑的一页速查表，下次开工先把那页塞进去会怎样」',
				'  「能不能反过来做：不检测缓存有没有失效，而是让失效本身在界面上显形」',
				'  「记忆条目如果按被引用次数排序，长期不用的会不会自己沉下去」',
				'',
				'不要写成工作改进措施（那是 principle），也不要写成教训（那是 mistake）。',
				'**最重要的是：想不出来就真的不要写。** 宁可这一轮没有 idea，也不要凑一条四平八稳的废话。',
				'硬凑出来的「可以考虑优化一下 X」比空着更糟。',
				'',
				'scope 字段说明这个联想是从哪里来的，方便以后回看：',
				'  - 从哪条经历联想到的，或「无特定对象」',
			].join('\n') : '',
			'',
			'## 硬性要求',
			'',
			'1. 除了 idea，每条都要引用证据（上面列表里的原文片段），没有证据的不要写。',
			'   idea 例外：脑洞本来就超出已有证据的范围，硬要求引用只会逼它写废话。',
			'   但 idea 的 scope 要交代它从哪条经历联想出来的。',
			'2. 最多 ' + String(maxN) + ' 条，其中 mistake 优先——如果发现明显的重复错误模式，它比 principle 更值得写。',
			'3. 没有值得提炼的就输出空数组。',
			'',
			'## idea 的产出规则（单独一条，不与上面竞争）',
			'',
			'实测问题：因为 mistake 优先且 idea 允许留空，连续多轮一条 idea 都没产出。',
			'所以 idea 单独判断，不占 mistake/principle 的名额：',
			'  · 有就在数组里加一条 kind=idea 的元素；没有就不加。不要另加字段，',
			'    输出必须始终是那一个 JSON 数组，多一个字段整轮就解析失败。',
			'  · 判断标准是「联想够不够远」，不是「实不实用」。实用的是 principle，',
			'    联想到别的领域/玩法/做法才算 idea。',
			'  · 只要有一点真的联想，就写下来；只有完全想不出来时才留空。',
			'',
			'输出格式（严格 JSON 数组）：',
			'**只能输出这一个数组，前后不要加任何解释**。整个回复会被当作 JSON 解析，多一个字就整轮作废。',
			'[{"kind":"principle|mistake|idea","title":"不超过20字","body":"不超过200字","evidence":["引用1","引用2"],"scope":"仅 idea 需要：针对什么"}]',
			'mistake 类型额外加两个字段：',
			'"pattern":"反复出现的环节是什么","intercept":"什么信号出现时该停手"',
			'',
			'## 记忆里已有什么',
			'',
			'下面是已入库的标题。**写之前先看一眼**：如果新发现和某条标题说的是同一件事，',
			'要么别写，要么写成对它的补充；不要换个说法再存一遍。',
			'',
			'idea 尤其要多看这里——已经想过什么，才好在它上面接着想，而不是原地重复。',
			'',
			'如果索引里有 `imported` 一项，那是用户从旧环境迁进来的记忆，原文未做改动。',
			'**不要把 imported 里的整篇内容当成素材读进去**——那里可能是几十 KB 的设计稿或长笔记。',
			'看到标题觉得相关时，用 Read 只取需要的那一段；判断不出就不用管它。',
			'只有当某条 imported 的内容明显能补足你正要写的条目时，才值得去读。',
			'',
			indexText,
			'',
			'## 近期新增断言',
			evidence,
			'',
			'## 沉淀记忆',
			corpus,
			'',
			'## 这段时间动过的会话',
			'',
			'下面是按信息量挑出的 ' + String(digestRows.length) + ' 个会话（时间窗内共 '
				+ String(digest.total ?? digestRows.length) + ' 个），一行一条：日期 + 工作区 + 轮数 + 用户第一句话。',
			'**这不是全部**，只是轮数最多的那些。没列出来的不代表没发生过。',
			'',
			'这些会话没有被提炼过，是原料。看到哪条明显有值得沉淀的，就据此产出候选。',
			'',
			'**该看的**：踩过的坑、被纠正过的做法、定下来的参数或约定、反复出现的同类问题。',
			'**该忽略的**：一次性的调试过程、纯粹的文件增删、没得出任何结论的探索、例行确认。',
			'',
			'摘要只有一句话，细节靠你自己的判断——不要凭空补全摘要里没有的内容。',
			'拿不准某条值不值得写，就不要写。宁可少一条，不要凑数。',
			digestText,
		].filter((s) => s !== '').join('\n');

		let result;
		let usedProvider = lastDreamTarget.provider || 'auto';
		let usedModel = lastDreamTarget.model || 'auto';
		try {
			const target = await dreamTarget();
			if (target === undefined) throw new Error('没有可用的 dream 模型：请在设置里选择模型，或先配置任意 provider');
			const provider = target.provider;
			const model = target.model;
			usedProvider = provider;
			usedModel = model;
			// llmService was captured during apply; ctx.llm here would be the raw
			// Cordis proxy without prepareCall, which is what silently failed before.
			if (llmService === undefined) throw new Error('llm 服务未捕获，插件加载时 inject 失败');
			await trace('calling ' + provider + '/' + model);
			// 统一走 lib/model-call.mjs。
			// 注意 prepared.config 是 NORMALIZED 形式（默认值已填充），
			// 派发时会逐字段比对，所以必须复用它——这一点由 callModel 内部保证
			// （它用的是 prepared.config），调用方不用操心。
			const dreamResult = await callModel(llmService, {
				provider,
				model,
				maxTokens: Number(readVolatile(config?.dreamMaxTokens, 8000)),
				prompt,
				label: 'dream',
				timeoutMs: Number(readVolatile(config?.modelCallTimeoutMs, 120000)),
			});
			result = { text: dreamResult.text, usage: dreamResult.usage };
			// Log what actually came back: a run that "succeeds" with zero tokens and
			// zero candidates means the stream yielded nothing, not that the model
			// had nothing to say.
			await trace('llm returned ' + String(dreamResult.text.length) + ' chars, usage='
				+ JSON.stringify(dreamResult.usage ?? null) + ', head='
				+ JSON.stringify(dreamResult.text.slice(0, 120)));
		} catch (error) {
			await trace('llm call failed: ' + String(error?.stack ?? error));
			console.error('[brain] dream 调用失败: ' + String(error?.stack ?? error));
			return 0;
		}

		let candidates = [];
		try {
			// Tolerate a fenced block or stray prose around the array: the model is
			// told to emit bare JSON, but wrapping it in ```json costs nothing to
			// strip and saves an otherwise wasted run.
			const fenced = result.text.match(/```(?:json)?\s*([\s\S]*?)```/);
			const source = fenced === null ? result.text : fenced[1];
			// 输出被 maxTokens 截断时数组还没闭合，这个正则匹不到。
			// 实测踩过：一次 dream 输出 8000 token 到上限被截断，
			// 前面数据都是对的，却却因为缺一个 `]` 整轮作废。
			const parsedDream = parseDreamCandidates(source);
			candidates = parsedDream.candidates;
			if (parsedDream.salvaged) {
				await trace('output rescued; salvaged ' + String(candidates.length) + ' items');
			}
		} catch {
			await trace('output not JSON: ' + String(result.text ?? '').slice(0, 200));
			console.error('[brain] dream 产出不是合法 JSON，已丢弃。');
			// Record the spend even on failure: the tokens were consumed, and leaving
			// them out is why the usage panel could show almost nothing spent on a day
			// when every run failed.
			await recordUsage(path.join(root, 'dream-usage.jsonl'), {
				at: Date.now(), kind: 'dream', ok: false,
				provider: usedProvider,
				model: usedModel,
				importedClaims: 0, settledKB: 0, skippedFiles: 0,
				inputTokens: Number(result.usage?.inputTokens ?? 0),
				outputTokens: Number(result.usage?.outputTokens ?? 0),
				cacheReadTokens: Number(result.usage?.cacheReadTokens ?? 0),
				totalTokens: Number(result.usage?.totalTokens ?? 0),
				candidates: 0, dropped: 0,
			}).catch(() => {});
			return 0;
		}

		const written = [];
		let dropped = 0;
		await trace('parsed ' + String(Array.isArray(candidates) ? candidates.length : 0) + ' candidate(s) from model output');

		// Everything already stored, so a new candidate can be compared before it is
		// written. Without this the store grows by near-duplicates and the user is
		// asked to spot them by memory, which nobody can do.
		const existing = await readComparableEntries([root]).catch(() => []);
		const DUP_DROP = Number(readVolatile(config?.dupDropThreshold, 0.55));
		const DUP_WARN = Number(readVolatile(config?.dupWarnThreshold, 0.38));
		for (const c of Array.isArray(candidates) ? candidates : []) {
			const title = String(c?.title ?? '').trim();
			const body = String(c?.body ?? '').trim();
			const ev = Array.isArray(c?.evidence) ? c.evidence.filter((e) => String(e).trim() !== '') : [];
			// Evidence is the guard against invented insights — but an idea is
			// explicitly exempt (the prompt says so): it reaches beyond the evidence
			// by nature. Requiring it there just made every idea get dropped here
			// silently, so the idea rule never produced anything.
			const rawKind = String(c?.kind ?? 'principle');
			const kind = rawKind === 'idea' ? 'idea' : rawKind === 'mistake' ? 'mistake' : 'principle';
			if (title === '' || body === '') continue;
			if (kind !== 'idea' && ev.length === 0) continue;
			if (kind === 'idea' && !wantIdeas) continue;
			// An idea without a scope is unusable: nobody can tell what it is about.
			const scope = String(c?.scope ?? '').trim();
			if (kind === 'idea' && scope === '') {
				dropped += 1;
				await trace('drop idea without scope: "' + title + '"');
				continue;
			}
			const dirName = kind === 'idea' ? 'ideas' : kind === 'mistake' ? 'errors' : 'principles';
			const dir = path.join(root, dirName);

			// Deduplicate before writing. The comparison includes the title so that
			// "same substance, different heading" is caught too.
			const probe = title + '\n' + body;
			const near = closestEntry(probe, existing);
			if (near.entry !== null && near.score >= DUP_DROP) {
				dropped += 1;
				await trace('drop duplicate: "' + title + '" ~ "' + near.entry.title + '" (' + near.score.toFixed(2) + ')');
				continue;
			}
			const nearNote = near.entry !== null && near.score >= DUP_WARN
				? '- 近似已有：' + near.entry.title + '（相似度 ' + near.score.toFixed(2) + '）'
				: '';

			const slug = title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40);
			const file = path.join(dir, slug + '.md');
			const label = kind === 'idea' ? '脑洞' : kind === 'mistake' ? '错误模式' : '方法论';
			const pattern = String(c?.pattern ?? '').trim();
			const intercept = String(c?.intercept ?? '').trim();
			const bodyParts = [
				'# ' + title,
				'',
				'- 类型：' + label,
				'- 生成：' + new Date().toISOString().slice(0, 10),
				'- 模型：' + usedModel,
				'- 状态：' + (readVolatile(config?.autoAccept, false) ? '已确认（自动）' : '候选（待确认）'),
			];
			if (nearNote !== '') bodyParts.push(nearNote);
			bodyParts.push(
				'',
				'## 洞察',
				'',
				body,
				'',
			);
			if (kind === 'idea' && scope !== '') bodyParts.push('- 针对：' + scope);
			if (kind === 'mistake' && pattern !== '') bodyParts.push('## 反复出现的环节', '', pattern, '');
			if (kind === 'mistake' && intercept !== '') bodyParts.push('## 拦截动作', '', intercept, '');
			bodyParts.push('## 证据', '', ...ev.map((e) => '- ' + String(e).trim()), '');
			const header = bodyParts.join('\n');
			await writeText(file, header);
			// Feed it back so two candidates in the SAME batch cannot duplicate each other.
			existing.push({ dir: dirName, file: slug + '.md', title, text: header });
			written.push({ kind, title, file });
		}

		await recordUsage(path.join(root, 'dream-usage.jsonl'), {
			at: Date.now(),
			kind: 'dream',
			provider: usedProvider,
			model: usedModel,
			importedClaims: claims.length,
			settledKB: Math.round(settled.usedBytes / 1024),
			skippedFiles: settled.skipped.length,
			inputTokens: Number(result.usage?.inputTokens ?? 0),
			outputTokens: Number(result.usage?.outputTokens ?? 0),
			cacheReadTokens: Number(result.usage?.cacheReadTokens ?? 0),
			totalTokens: Number(result.usage?.totalTokens ?? 0),
			candidates: written.length,
			dropped: Number(dropped),
		});
		console.error('[brain] dream 完成：产出 ' + String(written.length) + ' 条候选，用量 ' + String(result.usage?.totalTokens ?? 0) + ' tokens');
		return written.length;
	}

	/**
	 * Dream trigger.
	 *
	 * Fires on accumulated IMPORTANCE, not on turns or wall-clock. A session full
	 * of mundane turns never triggers; a session that produced ten real lessons
	 * does. Two extra gates keep it from firing into the void: the user must be
	 * idle, and something must actually have been written recently.
	 */
	let lastActivityAt = Date.now();
	let dreamRunning = false;

	// Turn-stopping only records activity. All the decision-making happens in the
	// poller below: checking "is the user idle?" from inside the turn hook is
	// impossible, because the hook itself is the activity it would be measuring.
	ctx.on('agent/turn-stopping', () => {
		lastActivityAt = Date.now();
	});

	/**
	 * Compute the current importance score and the window it covers.
	 *
	 * Both the poller and /memory dream call this, so the number the user reads is
	 * produced by exactly the same code that decides whether to run. Duplicating the
	 * formula is what made the status panel report 36 while the poller computed 0.
	 */
	async function computeImportance(now) {
		const maxDays = Number(readVolatile(config?.windowMaxDays, 30));
		const state = await readDreamState();
		const lastRunAt = Number(state.lastRunAt ?? 0);
		const floorSince = now - maxDays * 86_400_000;
		const activeHours = Number(readVolatile(config?.activeWithinHours, 24));
		const since = Math.max(lastRunAt > 0 ? lastRunAt : now - activeHours * 3_600_000, floorSince);
		const roots = await workspaceRoots();
		const claims = await collectRecentClaims(roots, since);
		const weightOf = (topic) => {
			const t = String(topic ?? '');
			if (/铁律|口径/.test(t)) return 9;
			if (/坑|根因|教训/.test(t)) return 8;
			if (/算法|决策|结构/.test(t)) return 7;
			if (/交付|约定/.test(t)) return 5;
			if (/批次|记录/.test(t)) return 3;
			return 5;
		};
		const claimScore = claims.reduce((n, c) => n + (Number(c.weight) > 0 ? Number(c.weight) : weightOf(c.topic)), 0);
		const changed = await countRecentEdits(roots, since);
		const editScore = changed.topics * 5 + changed.handoffs * 8 + changed.skills * 6 + changed.identity * 5;
		return { total: claimScore + editScore, claimScore, editScore, claims, changed, since, lastRunAt, roots };
	}

	async function dreamTick() {
		if (!readVolatile(config?.enabled, true) || !readVolatile(config?.dream, false)) {
			await trace('skip: disabled');
			return;
		}
		if (dreamRunning) {
			await trace('skip: already running');
			return;
		}
		try {
			const now = Date.now();
			const idleMs = Number(readVolatile(config?.idleMinutes, 10)) * 60_000;
			if (now - lastActivityAt < idleMs) {
				await trace('skip: idle ' + String(Math.round((now - lastActivityAt) / 60_000)) + 'm < ' + String(idleMs / 60_000) + 'm');
				return;
			}

			// 先刷新会话索引，再算 material。
			// 实测踩过：刷新只在 runDream 开头，而进 runDream 前要先过「material>=3」门——
			// 索引旧 → sessionCount=0 → material 不够 → 不进 runDream → 索引永远不刷新。死锁。
			// 先刷，约 40 秒，但只有「落后 24h 以上」才真刷。
			await refreshSessionIndex().catch(() => {});
			const info = await computeImportance(now);
			const { claims, since, total } = info;
			const state0 = await readDreamState();
			const threshold = Number(readVolatile(config?.importanceThreshold, 50));
			if (total < threshold) {
				await trace('skip: importance ' + String(total) + ' < ' + String(threshold));
				return;
			}
			// 防「材料不够硬凑」：产出候选要有足够原料。
			// 注意原料有两个来源，以前只数了第一个：
			//   1. ledger 里新增的断言（claims）
			//   2. 时间窗内动过的会话摘要（collectSessionDigest）
			// 只数断言会让第二种原料形同虚设——只改了代码、没写断言的那一天，
			// 哪怕有几十个会话可供提炼，dream 还是被挡住。
			const minClaims = Number(readVolatile(config?.dreamMinClaims, 3));
			// root 是 runDream 里的局部变量，这里要自己取一次。
			const gateRoot = globalMemoryRoot();
			const digestForGate = await collectSessionDigest(gateRoot, since, 100).catch(() => ({ rows: [] }));
			const sessionCount = (digestForGate.rows ?? []).length;
			// 会话按「一条抵一条」算：一个有实质内容的会话，信息量不低于一条断言。
			const material = claims.length + sessionCount;
			if (material < minClaims) {
				await trace('skip: material ' + String(material) + ' (' + String(claims.length) + ' claims + '
					+ String(sessionCount) + ' sessions) < ' + String(minClaims));
				return;
			}
			await trace('fire: importance ' + String(total) + ' >= ' + String(threshold) + ', llm=' + (llmService === undefined ? 'MISSING' : 'ok'));

			// No separate cooldown check: the window already starts at lastRunAt, so a
			// run that just happened leaves almost nothing to count.
			const state = state0;
			dreamRunning = true;
			state.lastImportance = total;
			// lastRunAt is written only after a run produces something, so a failed
			// call retries on the next tick instead of going quiet for a whole day.
			await writeDreamState(state);
			const ok = await runDream({ claims, since });
			await trace('runDream returned ' + String(ok));
			// Advance the watermark only when a real run produced something. An empty
			// run that still advanced it would silently skip everything it failed to
			// distil, and the next window would start from a lie.
			if (ok > 0) {
				const after = await readDreamState();
				after.lastRunAt = Date.now();
				after.lastImportance = total;
				await writeDreamState(after);
				await trace('watermark advanced to now');
			} else {
				await trace('no candidates produced; watermark unchanged');
			}
			dreamRunning = false;
		} catch (error) {
			dreamRunning = false;
			console.error('[brain] dream failed: ' + String(error));
		}
	}

	// Reflection has its own poller, separate from dream: it answers a different
	// question and must not be gated on new claims arriving.
	ctx.effect(
		() => {
			const tick = async () => {
				try {
					if (!readVolatile(config?.enabled, true) || !readVolatile(config?.reflect, false)) return;
					const state = await readDreamState();
					const last = Number(state.lastReflectAt ?? 0);
					const everyMs = Math.max(1, Number(readVolatile(config?.reflectEveryHours, 24))) * 3_600_000;
					if (Date.now() - last < everyMs) return;
					const all = await readComparableEntries([root]).catch(() => []);
					if (all.length < Number(readVolatile(config?.reflectMinEntries, 8))) return;
					// Mark the attempt BEFORE the call so a crash cannot loop forever.
					const st = await readDreamState();
					st.lastReflectAt = Date.now();
					await writeDreamState(st);
					await runReflection();
				} catch (error) {
					await trace('reflection tick failed: ' + String((error && error.message) || error));
				}
			};
			const timer = setInterval(() => { void tick(); }, 10 * 60_000);
			if (typeof timer.unref === 'function') timer.unref();
			return () => clearInterval(timer);
		},
		'dsh-brain: reflection poller',
	);

	// Poll every pollSeconds (default 300). unref() so a pending timer never holds
	// the host open. pollSeconds is volatile: re-read it periodically and rebuild
	// the timer so changing it in the settings panel takes effect without a reload.
	ctx.effect(
		() => {
			const readPoll = () => {
				const n = Number(readVolatile(config?.pollSeconds, 300));
				return Number.isFinite(n) ? Math.max(10, n) : 300;
			};
			let used = readPoll();
			let timer = setInterval(() => { void dreamTick(); }, used * 1000);
			if (typeof timer.unref === 'function') timer.unref();
			const watcher = setInterval(() => {
				const next = readPoll();
				if (next === used) return;
				used = next;
				clearInterval(timer);
				timer = setInterval(() => { void dreamTick(); }, used * 1000);
				if (typeof timer.unref === 'function') timer.unref();
			}, 5000);
			if (typeof watcher.unref === 'function') watcher.unref();
			return () => { clearInterval(timer); clearInterval(watcher); };
		},
		'dsh-brain: dream poller',
	);

	ctx.on('agent/turn-stopping', async (payload) => {
		// Refresh even when disabled: refreshSection clears the injected section when
		// enabled/inject is off, so turning the switch off takes effect on this turn.
		await refreshSection().catch(() => {});
		if (!readVolatile(config?.enabled, true)) return;
		// 回合结束时的经验自检。
		//
		// 原来这里是「启动一次外部 LLM 提炼」，v6 删掉了那条链路：
		// 实测 79 次调用烧了 346 万 token，产出 64% 是过程记录。
		//
		// 现在只做一件事：提醒模型「有没有值得记的经验」。
		// 关键是明确说「没有就不要写」——v5 的教训是逼模型产出，
		// 它就会把工具调用流水硬凑成条目。
		//
		// 节奏按**上下文增长量**而不是时间：
		// 时间是坏判据——挂机 30 分钟没新内容，一口气干 10 分钟却大量新内容。
		// 上下文长度直接反映「这段干了多少活」，而且压缩本身就是上下文驱动的。
		//
		// 压缩前那一次不靠这里：ctxPresaveText 在压缩线前 60K token 就会发警报，
		// 并且档位 2 直接要求写交接单——那条路径独立于这里。
		const session = payload?.agent?.session;
		if (session === undefined) return;
		const sid = String(session.id ?? '');
		if (sid === '') return;
		// 读不到 tokenMeter 就不提醒：没有上下文量就无法判断「该不该提醒」，
		// 盲目放行会变成每回合都弹一次噪音。
		// 必须用 apply 时捕获的 tokenMeterService，不能用 ctx.get。
		// 注释里写着：ctx.get('tokenMeter') 在异步回调里拿到的是 undefined——
		// 这个服务在 apply 时还没发布。结果自检从来不会触发。
		const used = ctxPressureOf({ tokenMeter: tokenMeterService ?? ctx.get('tokenMeter') }, session);
		// used 可能是 undefined（tokenMeter 拿不到或接口不对）。
		// 绝不能把它存进 Map：Map.get 对存了 undefined 的键返回也是 undefined，
		// 于是 lastUsed === undefined 永远成立、每次都只「重设基线」，自检永远不触发。
		// 直接返回：没有可用量度就不要乱记基线。
		if (used === undefined) return;
		const lastUsed = selfCheckAtTokens.get(sid);
		if (lastUsed !== undefined) touchSet(selfCheckAtTokens, sid);
		const step = Number(readVolatile(config?.selfCheckEveryTokens, 40000));
		// 第一次（没有记录）不提醒：刚开始干活时还没有东西可记。
		// 当然如果开局就已经很长（恢复旧会话），也不该立刻提醒。
		if (lastUsed === undefined) {
			selfCheckAtTokens.set(sid, used);
			trimMap(selfCheckAtTokens);
			return;
		}
		if (Number.isFinite(step) && step > 0 && used - lastUsed < step) return;
		selfCheckAtTokens.set(sid, used);
		trimMap(selfCheckAtTokens);
		pendingSelfCheck.add(sid);
		trimMap(pendingSelfCheck);
	});


	/**
	 * One-shot reminder to consult accumulated memory before building.
	 *
	 * Observed failure: a session made 4477 tool calls, wrote 126 handoffs, and
	 * called memory_query zero times — it only ever wrote memory, never read it.
	 * The rule "read the index before starting" existed in AGENTS.md and was
	 * simply never acted on, so a rule alone is not enough.
	 *
	 * Fires on the first write-ish tool call, once per session. The ledger count
	 * is included because the model cannot see it, and "this project already has
	 * 285 assertions" is what makes a lookup worth doing.
	 */
	const memoryNudged = new Set();
	// Trigger on the first non-read-only call rather than a fixed list of write
	// tools. The session that prompted this ran 4477 calls, nearly all of them
	// run_code, which no write-tool list would have caught.
	//
	// 只读判定抽到 lib/tool-classify.mjs：那里有单测覆盖各种工具名，
	// 判错的两个方向都有代价（写操作漏判 / 只读误判成写都要弹噪音）。
	const isReadOnlyTool = isReadOnlyToolFn;
	const MEMORY_READS = /memory_query|memory_recall|principles[\\/]INDEX|errors[\\/]INDEX/;

	async function memoryNudge(exec) {
		const session = exec?.agent?.session;
		const id = String(session?.id ?? '');
		if (id === '') return undefined;
		if (memoryNudged.has(id)) { touchSet(memoryNudged, id); return undefined; }
		// 已经在注入过程层记忆的会话不再发「去查记忆」的提醒：
		// 两条都是记忆系统的 user/notice，同时出现会让模型看到两段彼此竞争的内容。
		if (processInjectedSessions.has(id)) return undefined;
		// DSH 0.3 的 tools/post-execute 的 exec 只有 name/arguments，没有 call 嵌套。
		// 旧写法 exec?.call?.arguments 恒为 {}，MEMORY_READS 短路永远不命中。
		const name = String(exec?.name ?? exec?.toolName ?? '');
		if (name === '' || isReadOnlyTool(name)) return undefined;
		memoryNudged.add(id);
		// 和 ctxWatch 那几个一样按会话只增不减，加同样的上限。
		trimMap(memoryNudged);
		if (MEMORY_READS.test(JSON.stringify(exec?.arguments ?? {}))) return undefined;

		const lines = ['动手前先查既有积累，避免重复探索：'];
		let anywhere = false;
		const cwd = session?.header?.cwd;
		if (typeof cwd === 'string' && cwd !== '') {
			const ledger = ledgerPath(cwd);
			const raw = await readText(ledger);
			if (raw !== undefined) {
				// Count active records, not lines: a superseded claim is still a line
				// but is no longer knowledge, and quoting it inflated the number.
				const records = new Map();
				for (const line of raw.split('\n')) {
					const t = line.trim();
					if (t === '') continue;
					try {
						const o = JSON.parse(t);
						if (typeof o.id === 'string' && typeof o.status === 'string') records.set(o.id, o);
					} catch {
						continue;
					}
				}
				const n = [...records.values()].filter((r) => r.status === 'active').length;
				if (n > 0) {
					anywhere = true;
					lines.push('  · 本工作区已有 ' + String(n) + ' 条断言 → memory_recall(query: "关键词")');
				}
			}
		}
		const globalRoot = globalMemoryRoot();
		for (const part of [['principles', '方法论'], ['errors', '错误模式'], ['skills', '能力经验']]) {
			const dir = path.join(globalRoot, part[0]);
			const count = await fs.readdir(dir).then((ns) => ns.filter((x) => x.endsWith('.md') && x !== 'INDEX.md').length).catch(() => 0);
			if (count > 0) {
				anywhere = true;
				lines.push('  · 全局' + part[1] + ' ' + String(count) + ' 条 → ' + path.join(dir, 'INDEX.md'));
			}
		}
		if (!anywhere) return undefined;
		// Cross-workspace lookups need the index first: memory_recall only takes a
		// workspace name, so without this hint the model would have to guess one.
		const wsIndex = path.join(globalRoot, 'workspaces', 'INDEX.md');
		const wsCount = await fs.readdir(path.join(globalRoot, 'workspaces')).then((ns) => ns.filter((x) => x.endsWith('.md') && x !== 'INDEX.md').length).catch(() => 0);
		if (wsCount > 0) {
			lines.push('  · 别的项目有 ' + String(wsCount) + ' 个工作区 → 先看 ' + wsIndex + ' 再 memory_recall(workspace: "名称")');
		}
		lines.push('');
		lines.push('查到相关的就采纳并说明依据；没有相关的再自行推导。');
		return lines.join('\n');
	}

	/**
	 * 过程层检索注入（agent/pre-step）。
	 *
	 * 为什么不用 tools/post-execute：一个 turn 的第一步是模型读用户消息后直接回复，
	 * 没有工具调用，post-execute 不触发。而「用户一提问就给出相关记忆」正是最需要注入的时机。
	 *
	 * 为什么注入的 message 要打标记：注入进去的 message 会进会话记录成为 user/message。
	 * 如果不标记，提炼器读会话时会把注入内容当成用户的真实输入，形成自吞循环。
	 * 标记用 source.kind = 'brain:memory-inject'，提炼侧（session-read.renderBatch）
	 * 已经把这类 kind 列入噪音名单，直接过滤。
	 *
	 * 影子模式：injectShadow 为真时照常检索并记账，但不真正注入。
	 * 这是为了在阈值标定前拿到「本该注入什么」的真实数据，而不污染模型上下文。
	 */
	ctx.on('agent/pre-step', async (payload, next) => {
		const decision = await next();
		try {
			// 官方模式的第二条约束：reject 的步骤不该被塞东西。
			// 它意味着这一步不进入模型请求，注入进去也没人看。
			if (decision?.kind === 'reject') return decision;
			if (!readVolatile(config?.enabled, true)) return decision;
			const agent = payload?.agent;
			const session = agent?.session;
			const sid = String(session?.id ?? '');
			// 经验自检提示：turn-stopping 标记过就放一句，放完即清。
			//
			// 为什么放在 injectProcess 检查之前：注入是可选功能，
			// 而「有没有值得记的经验」跟注入开不开无关。
			//
			// 为什么明确说「没有就不用写」：v5 的教训——
			// 逼模型产出时它会拿工具调用流水硬凑条目。
			if (pendingSelfCheck.has(sid)) {
				pendingSelfCheck.delete(sid);
				return {
					kind: 'enter',
					messages: [{
						role: 'user',
						content: [{
							type: 'text',
							text: '回顾刚才那一段：有没有「下次还会踩的坑」或「定下来的参数/口径」？'
								+ '有就用 memory_write 写一条，说清什么情况下适用（when）。'
								+ '没有就不用写，不要凑数。'
								+ '（这条提示是上一段结束时标记的，现在才送到。）'
								+ '\n\n另外，用一行写清【当前目标】：正在做什么事，带具体文件名/功能名。'
								+ '格式：目标：<动词> <对象>。例：目标：改 lib/retrieve.mjs 的注入阈值'
						}],
						source: { kind: 'brain:memory-selfcheck', form: 'notice', summary: '经验自检' },
					}, ...(decision?.messages ?? [])],
				};
			}
			if (!readVolatile(config?.injectProcess, true) || !readVolatile(config?.inject, true)) return decision;

			if (sid === '') return decision;

			// 命中去重：同一批命中不重复注入。
			// 去重键用命中的 id 集合，不用 query 字符串——
			// 不同问题可能命中相同条目，用 query 去重挡不住。
			// 检索 query 的来源：优先用模型自己写的「目标：...」，
			// 没有则退回用户原话。
			// 目标行的来源优先级：
			//   1. 缓存（session/event 监听 assistant/message 时存下的）——快
			//   2. 从消息里找（仅当 payload.messages 含历史时有用）
			//   3. 从会话文件里解析（缓存没中时的兜底，需解 zstd）
			//   4. 用户原话
			const cachedGoal = sessionGoalCache.get(sid);
			let goalText = cachedGoal?.goal ?? '';
			if (goalText === '') goalText = lastGoalText(payload?.messages);
			if (goalText === '') {
				// 负缓存：刚查过文件、没目标行就别每步重解。
				const missAt = sessionGoalMissAt.get(sid);
				if (missAt === undefined || Date.now() - missAt > GOAL_MISS_TTL_MS) {
					goalText = await goalFromSessionFile(sid).catch(() => '');
					if (goalText === '') {
						sessionGoalMissAt.set(sid, Date.now());
						trimMap(sessionGoalMissAt);
					}
				}
			}
			// 缓存命中也回写一次：下次还能用，不需再解文件。
			if (goalText !== '' && cachedGoal === undefined) {
				sessionGoalCache.set(sid, { goal: goalText, at: Date.now() });
				trimMap(sessionGoalCache);
			}
			const query = goalText !== '' ? goalText : lastUserText(payload?.messages);
			if (query === '') return decision;
			// 同一条用户消息只检索一次。
			//
			// pre-step 每个 step 都会触发，而一轮对话 20-40 个 step。
			// 不挡的话同一条消息要跨 19 个工作区计算 20-40 遍词频，
			// 开了重排就是 20-40 次 LLM 调用——这就是「每步注入冗余」的实质成本。
			//
			// 守卫的键必须包含回合号，不能只用 query。
			//
			// 实测踩过：用户连续两次发「继续」，第二次因为 query 相同被永久挡掉——
			// 而且不分回合，这条消息之后再也不会注入。「继续」这类词恰恰是最常重复的。
			//
			// 用回合号 + query 做键：同一回合里的 20-40 个 step 只检索一次，
			// 下一回合即使说了一样的话也会重新检索。
			const turnNo = Number(payload?.turn ?? -1);
			const searchKey = String(turnNo) + '|' + query;
			if (lastSearchQuery.get(sid) === searchKey) return decision;

			// 记录必须在检索成功之后——检索报错也占位的话，
			// 这条消息的注入机会就永远作废了。

			const root = globalMemoryRoot();

			// 一次读出，避免同一个值在不同分支读到不同快照（配置可能热更新）。
			const maxItems = Number(readVolatile(config?.injectMaxItems, 3));
			const maxChars = Number(readVolatile(config?.injectMaxChars, 800));
			const minCoverage = Number(readVolatile(config?.injectMinCoverage, 0.3));
			const minScore = Number(readVolatile(config?.injectMinScore, 0.3));
			const minQuality = Number(readVolatile(config?.injectMinQuality, 6));

			// 重排：只有「真要注入」且 llm 可用时才启用。
			//
			// 为什么影子模式下不重排：影子模式只记账不注入，重排的结果没人用。
			// 而 sync 重排每步要调一次 LLM（实测 5801 条用户消息 × 4K token），
			// 在影子期白烧钱且毫无收益。
			const shadow = readVolatile(config?.injectShadow, false) === true;
			const rerankOn = readVolatile(config?.injectRerank, true) === true
				&& llmService !== undefined
				&& !shadow;
			const rerankMode = readVolatile(config?.injectRerankMode, 'sync') === 'sync' ? 'sync' : 'async';
			// 注入链的 token 消耗单独记账，不和 dream 混在一起。
			// 这里只有重排会调模型，所以记的就是重排成本。
			const injectUsage = { calls: 0, input: 0, output: 0, cacheRead: 0, total: 0 };
			let rerankCall;
			let rProviderUsed = '';
			let rModelUsed = '';
			if (rerankOn) {
				const rt = await resolveModelTarget(
					readVolatile(config?.rerankProvider, ''),
					readVolatile(config?.rerankModel, ''),
					sid,
				).catch(() => undefined);
				if (rt !== undefined) {
					rProviderUsed = rt.provider;
					rModelUsed = rt.model;
					const rMaxTokens = Number(readVolatile(config?.rerankMaxTokens, 2000));
					const rawRerank = makeTextCallModel(llmService, {
						provider: rt.provider, model: rt.model, maxTokens: rMaxTokens,
					});
					const rerankTimeout = Number(readVolatile(config?.rerankTimeoutMs, 15000));
					// 把 usage 侧路送出来，不改 makeTextCallModel 的返回值契约。
					// 同时把超时传给内层 callModel：否则外层 4s 超时后内层仍跑满 120s，白烧 token。
					rerankCall = (prompt, ov) => rawRerank(prompt, {
						...ov,
						timeoutMs: rerankTimeout,
						onUsage: (info) => {
							injectUsage.calls += 1;
							const u = info.usage ?? {};
							injectUsage.input += Number(u.inputTokens ?? 0);
							injectUsage.output += Number(u.outputTokens ?? 0);
							injectUsage.cacheRead += Number(u.cacheReadTokens ?? 0);
							injectUsage.total += Number(u.totalTokens ?? 0);
						},
					});
				} else {
					await trace('process-inject rerank skipped: no available model');
				}
			}

			const result = await retrieveForInjection(root, query, {
				limit: maxItems,
				minCoverage,
				minScore,
				minQuality,
				maxItems,
				maxChars,
				callModel: rerankCall,
				sessionId: sid,
				rerankMode,
				rerankCandidates: Number(readVolatile(config?.rerankCandidates, 15)),
				rerankTimeoutMs: Number(readVolatile(config?.rerankTimeoutMs, 15000)),
			}).catch(() => undefined);
			if (result === undefined) return decision;
			// 检索真的成功了才记住这个键。
			// 报错 / 返回 undefined 时不记，下一步还能重试。
			lastSearchQuery.set(sid, searchKey);
			trimMap(lastSearchQuery);

			const verdict = decideInjection({
				enabled: true,
				shadow,
				query,
				hits: result.hits,
				recentKeys: lastInjectedKey.get(sid) ?? [],
			});

			// 记账：影子模式与真实注入都记，用来对比「本该注入」和「实际注入」。
			await trace('process-inject sid=' + sid.slice(0, 8)
				+ ' hits=' + String(result.hits.length)
				+ ' verdict=' + verdict.reason
				+ ' query="' + query.slice(0, 40) + '"').catch(() => {});

			// 注入链消耗记账：kind='inject'，与 dream 分开。
			// 只在真调过模型时记（重排关闭时 calls=0），
			// 否则会把「没调模型的检索」也算成成本。
			if (injectUsage.calls > 0) {
				await recordUsage(path.join(root, 'dream-usage.jsonl'), {
					kind: 'inject',
					at: Date.now(),
					sessionId: sid,
					provider: rProviderUsed || 'auto',
					model: rModelUsed || 'auto',
					inputTokens: injectUsage.input,
					outputTokens: injectUsage.output,
					cacheReadTokens: injectUsage.cacheRead,
					totalTokens: injectUsage.total,
					calls: injectUsage.calls,
					hits: result.hits.length,
					query: query.slice(0, 60),
				}).catch(() => {});
			}

			// 影子模式只记账，不消费 key——否则关掉影子后首轮注入会被挡掉。
			if (!verdict.inject) return decision;

			const { randomUUID } = await import('node:crypto');
			const message = Object.freeze({
				id: randomUUID(),
				role: 'user',
				content: [{ type: 'text', text: result.text }],
				source: { kind: INJECT_KIND, form: 'notice', summary: '记忆参考' },
			});
			const messages = appendMessage(decision?.messages, message);
			// 先确认插入成功，再消费去重键。
			// 反过来（先消费再插入）会出现：插入失败但 key 已被记下，
			// 下一步同样的命中被判 duplicate，从此这一步彻底不再尝试注入。
			if (messages === decision?.messages) return decision;

			if (verdict.key !== '') {
				// 保留最近 5 次：太短会在话题交替时重复注入，太长会挡住真正该注入的新内容。
				const prev = lastInjectedKey.get(sid) ?? [];
				const next = [...prev.filter((k) => k !== verdict.key), verdict.key].slice(-5);
				lastInjectedKey.set(sid, next);
				trimMap(lastInjectedKey);
				// 记下这个会话已经拿到过记忆参考，让 memoryNudge 让位。
				processInjectedSessions.add(sid);
				trimMap(processInjectedSessions);
			}
			return { ...decision, messages };
		} catch (error) {
			// 注入失败绝不能影响这一步本身。
			await trace('process-inject failed: ' + String((error && error.message) || error)).catch(() => {});
			return decision;
		}
	});

	// Attach the context-growth reminder as an extra inbox item after a tool runs.
	// Chosen over a prompt section because a section edit invalidates the whole
	// prefix cache, and that cost scales with context size — exactly when the
	// reminder is most needed. An appended message costs only its own tokens.
	ctx.on('tools/post-execute', async (exec, _result, next) => {
		const downstream = await next();
		try {
			if (!readVolatile(config?.enabled, true)) {
				// Drop any parked reminders rather than replaying them later when re-enabled.
				const sidOff = String(exec?.agent?.session?.id ?? '');
				pendingSelfCheck.delete(sidOff);
				compactionRecallPending.delete(sidOff);
				return downstream;
			}
			const everyKB = Number(readVolatile(config?.ctxRemindEveryKB, 100));
			// 0 disables the context-growth reminder only. The memory nudge is a
			// different feature on the same hook, so it must still get its chance.
			// The project memo rides on this same hook, so the growth-reminder-off
			// path must still reach it. Collect into parts and emit once.
			// Record the pressure ratio on every path (including ctxRemindEveryKB=0):
			// compaction/end uses lastRatioSeen to learn the real compaction threshold.
			{
				const s0 = exec?.agent?.session;
				const m0 = tokenMeterService ?? ctx.get('tokenMeter');
				const r0 = ctxPressureRatio({ tokenMeter: m0 }, s0);
				if (r0 !== undefined) {
					lastRatioSeen.set(String(s0?.id ?? 'default'), r0);
					trimMap(lastRatioSeen);
				}
			}
			const early = [];
			const earlyNudge = await memoryNudge(exec).catch(() => undefined);
			const earlyProfile = await profileFirstNote(exec).catch(() => undefined);
			const earlyMemo = await projectMemoNote(exec).catch(() => undefined);
			// A compaction parked an index of this session's own notes; deliver it
			// once, on the first tool call after the compaction.
			const sid = String(exec?.agent?.session?.id ?? '');
			const injectOn = readVolatile(config?.inject, true);
			const earlyRecall = injectOn ? compactionRecallPending.get(sid) : undefined;
			if (earlyRecall !== undefined || !injectOn) compactionRecallPending.delete(sid);
			if (!(everyKB > 0)) {
				if (earlyProfile !== undefined) early.push(earlyProfile);
				if (earlyNudge !== undefined) early.push(earlyNudge);
				if (earlyMemo !== undefined) early.push(earlyMemo);
				if (earlyRecall !== undefined) early.push(earlyRecall);
				// 压缩前预警不归 everyKB 管。原来这里直接 return，等于把 ctxRemindEveryKB
				// 设成 0 就把预警一起关掉了——两个独立功能被一个开关劫持。
				// 只有真的一条都没有时才提前返回，否则继续往下走预警逻辑。
				if (early.length === 0) {
					const presaveEarly = ctxPresaveText(
						ctxPressureRatio({ tokenMeter: tokenMeterService ?? ctx.get('tokenMeter') }, exec?.agent?.session),
						exec?.agent?.session,
						ctxWindowTokens({ tokenMeter: tokenMeterService ?? ctx.get('tokenMeter') }, exec?.agent?.session));
					if (presaveEarly === undefined) return downstream;
					early.push(presaveEarly);
				}
				const { randomUUID } = await import('node:crypto');
				return {
					...downstream,
					additionalContexts: [Object.freeze({
						id: randomUUID(),
						role: 'user',
						content: [{ type: 'text', text: early.join('\n\n') }],
						source: { kind: 'brain:memory-nudge', form: 'notice', summary: '记忆提醒' },
					}), ...(downstream?.additionalContexts ?? [])],
				};
			}
			const session = exec?.agent?.session;
			const meter = tokenMeterService ?? ctx.get('tokenMeter');
			// Log only when the meter is unavailable: a healthy path writes nothing,
			// because a line per tool call would grow without bound. Missing meter
			// is the one failure that silently disables the whole feature.
			if (meter === undefined && !ctxGuardProbed) {
				ctxGuardProbed = true;
				await trace('ctx-guard: tokenMeter MISSING, feature inactive');
			}
			const used = ctxPressureOf({ tokenMeter: meter }, session);
			const pressureRatio = ctxPressureRatio({ tokenMeter: meter }, session);
			if (pressureRatio !== undefined) {
				lastRatioSeen.set(String(session?.id ?? 'default'), pressureRatio);
				trimMap(lastRatioSeen);
			}
			const text = ctxReminderText(everyKB, session, used);
			// 压缩前预警：原文一旦被压缩就换成摘要，那时候再想捞回来已经晚了。
			// 所以要在接近阈值时先给模型一个机会把要紧的东西写进记忆。
			const presave = ctxPresaveText(
				ctxPressureRatio({ tokenMeter: meter }, session),
				session,
				ctxWindowTokens({ tokenMeter: meter }, session),
			);
			const nudge = earlyNudge;
			if (text === undefined && presave === undefined && nudge === undefined && earlyMemo === undefined && earlyRecall === undefined && earlyProfile === undefined) return downstream;
			const parts = [];
			if (presave !== undefined) parts.push(presave);
			if (text !== undefined) parts.push(text);
			// earlyProfile was computed above but never pushed in this branch, so with
			// the default ctxRemindEveryKB=100 the profile was never injected at all.
			if (earlyProfile !== undefined) parts.push(earlyProfile);
			if (nudge !== undefined) parts.push(nudge);
			if (earlyMemo !== undefined) parts.push(earlyMemo);
			if (earlyRecall !== undefined) parts.push(earlyRecall);
			if (parts.length === 0) return downstream;
			const { randomUUID } = await import('node:crypto');
			const notice = Object.freeze({
				id: randomUUID(),
				role: 'user',
				content: [{ type: 'text', text: parts.join('\n\n') }],
				source: { kind: 'brain:context-reminder', form: 'notice', summary: nudge !== undefined && text === undefined ? '记忆提醒' : '上下文新增提醒' },
			});
			return { ...downstream, additionalContexts: [notice, ...(downstream?.additionalContexts ?? [])] };
		} catch (error) {
			// A failed reminder must never disturb the tool result it rides on, but a
			// silent catch made a wiring mistake indistinguishable from "no growth
			// yet". Log the reason once so the difference is visible.
			if (!ctxGuardProbed) {
				ctxGuardProbed = true;
				await trace('ctx-guard failed: ' + String((error && error.message) || error)).catch(() => {});
			}
			return downstream;
		}
	});

	ctx.inject(['tools'], (scoped) => {
		scoped.tools.register({
			name: 'memory_query',
			description:
				'跨层检索记忆：工作区详情、能力经验、方法论、交接单、当前工作区账本。返回是临时查阅结果——查到后要把结论写进回复正文。',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: '关键词；留空则列索引。' },
					scope: {
						type: 'string',
						enum: ['all', 'workspace', 'skills', 'principles', 'errors', 'ideas', 'handoff', 'progress', 'session', 'ledger', 'audit', 'manifest', 'imported'],
						description: '检索范围，默认 all。注意 all **不含** progress（那是任务流水不是记忆）——要查进度需显式传 progress。',
					},
					limit: { type: 'number', description: '最多返回条数，默认 8。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const cwd = exec?.agent?.session?.header?.cwd;
				const query = String(args?.query ?? '').trim();
				const scope = String(args?.scope ?? 'all');
				const limit = Number(args?.limit) > 0 ? Number(args.limit) : 8;
				const root = globalMemoryRoot();
				const lower = query.toLowerCase();

				if (scope === 'audit') {
					// Skills rot silently: a note that was true last month can steer a
					// later session wrong, and nothing surfaces it. Report the ones that
					// cannot be acted on so the model can rebuild them instead of
					// re-deriving the whole procedure each time.
					const sdir = path.join(globalMemoryRoot(), 'skills');
					let entries = [];
					try { entries = await fs.readdir(sdir, { withFileTypes: true }); } catch { entries = []; }
					// _ 开头是归档目录（_backup 放旧备份），不是技能，不该计入总数。
					const snames = entries
						.filter((e) => (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')) || (e.isFile() && e.name.endsWith('.md') && e.name !== 'INDEX.md'))
						.map((e) => e.name);
					const thin = [];
					const noScript = [];
					for (const n of snames) {
						const isDir = !n.endsWith('.md');
						const rel = isDir ? path.join(n, 'SKILL.md') : n;
						const b = await readText(path.join(sdir, rel));
						if (b === undefined) continue;
						// 只数「- 」会把有序列表（1. …）和加粗小标题（**1. …**）的技能全判成空的，
						// 误报率实测 47%，连 AGENTS.md 的必读技能都被报「大概率不完整」。
						const bullets = (b.match(/^(?:[-*] |\d+[.、)] |#{1,6} )/gm) || []).length;
						const chars = b.replace(/\s/g, '').length;
						// 有脚本 = 本技能 scripts/ 下有文件，**或者**正文引用的 scripts/xxx 在
						// 别的技能目录里找得到。「上下文预算」就是后者：它引用 DSH_拆会话分析的
						// session-dump.mjs，只查本目录会误报「讲操作但没脚本」。
						const sdir2 = path.join(sdir, n, 'scripts');
						let hasScript = isDir && await fs.readdir(sdir2).then((ns) => ns.length > 0, () => false);
						if (!hasScript) {
							const refs = [...b.matchAll(/scripts[\\/]([A-Za-z0-9_.-]+\.(?:mjs|js|py|sh|ps1))/g)].map((m) => m[1]);
							for (const ref of new Set(refs)) {
								if (await fs.access(path.join(sdir, n, 'scripts', ref)).then(() => true, () => false)) { hasScript = true; break; }
								let found = false;
								for (const other of snames) {
									if (other === n || other.endsWith('.md')) continue;
									if (await fs.access(path.join(sdir, other, 'scripts', ref)).then(() => true, () => false)) { found = true; break; }
								}
								if (found) { hasScript = true; break; }
							}
						}
						// Not every skill is a procedure. "The MCP endpoint is at X" and
						// "the compaction parameters are A/B/C" are facts worth keeping and
						// have nothing to automate. Only a skill that tells you to DO a
						// sequence should carry a script.
						// 行首一个双字词不算操作类：「运行环境是 Node 20」「备份目录在 H:/bak」
						// 都是事实陈述。要求动词后面跟动作宾语。
						const procedural = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*|\d+[.、)]\s*|[-*][ \t]+|\*\*\d*[.、)]?\s*)?(步骤|按以下)/m.test(b)
							|| /(运行|执行|备份|复制|扫描|清理|跑)(一下|这个|以下|\s*scripts|[：:]\s*\S)/.test(b)
							|| /(执行|运行|跑一下)\s*(以下|这个|脚本|命令)/.test(b);
						// 一句话的行为纪律本身是完整的（「只能改指定的 N 个」看一眼就能照做），
						// 不该因为字数少就报「大概率不完整」。只有它讲的是「怎么做一件事」
						// 却又没给出做法时，才算缺东西。
						// 两类豁免要分开，否则判据会被泛词吃穿：
						//  · 一句话纪律（「只能改指定的 N 个」）看一眼就能照做
						//  · 真·可执行证据：反引号代码、调用形态、盘符路径
						// 「怎么」「直接」「用 X」这类中文泛词几乎每篇都有，不能当证据。
						const isShortRule = /(只能|不得|必须|不要|禁止|一律|绝不|严禁)/.test(b) && bullets <= 3 && chars < 300;
						const hasHowTo = /(`[^`]+`|\w+\s*\([^)]*\)|\.dsh\b|[A-Za-z]:[\\/]|https?:\/\/)/.test(b);
						const isRule = isShortRule || hasHowTo;
						// 150 太低：实测 189 字的纯结论条目（只有两句判断、没有任何可照做的)
						// 会漏过去。250 是「两三条 bullet 讲清一件事」的量级。
						const tooThin = chars < 250 && !hasScript && !isRule;
						const leanThin = !tooThin && chars < 500 && bullets <= 2 && !hasScript && !isRule;
						if (tooThin) thin.push(n + (isDir ? '/' : '.md') + '（' + String(chars) + ' 字，严重）');
						else if (leanThin) thin.push(n + (isDir ? '/' : '.md') + '（' + String(chars) + ' 字，偏薄）');
						// 两栏独立判定：又薄又没脚本的技能两处都该看到。
						if (procedural && !hasScript) noScript.push(n + (isDir ? '/' : '.md'));
					}
					const out = [];
					out.push('技能体检：共 ' + String(snames.length) + ' 个');
					out.push('');
					out.push('## 太薄，大概率不完整（' + String(thin.length) + ' 个）');
					out.push(thin.length === 0 ? '无' : thin.map((x) => '- ' + x).join('\n'));
					out.push('');
					out.push('## 讲操作但没有 scripts/ 脚本（' + String(noScript.length) + ' 个）');
					out.push(noScript.length === 0 ? '无' : noScript.map((x) => '- ' + x).join('\n'));
					out.push('');
					out.push('讲的是机制/事实、没有操作步骤的，不用配脚本。');
					out.push('');
					out.push('上榜的都用 layer:\'skill\' 重写一遍：补定位步骤 + 在 scripts/ 下放真脚本并在正文引用它。');
					out.push('代码不要贴进 markdown——写入校验只认 scripts/xxx 引用。');
					out.push('不要照抄原文——原文如果错了，抄一遍还是错的。先自己验证再写。');
					return out.join('\n');
				}
				if (scope === 'manifest') {
					const m = await readText(manifestPath());
					return m ?? '没有找到 MANIFEST。';
				}

				if (scope === 'ledger') {
					if (typeof cwd !== 'string') return '当前会话没有工作区路径。';
					const records = await readLedger(cwd);
					const all = [...records.values()].filter((r) => r.status === 'active');
					const tokens = lower === '' ? [] : lower.split(/\s+/).filter((t) => t !== '');
					const hits = tokens.length === 0
						? all
						: all.filter((r) => {
							const hay = (String(r.claim ?? '') + ' ' + String(r.topic ?? '')).toLowerCase();
							return tokens.some((t) => hay.includes(t));
						});
					if (hits.length === 0) {
						if (all.length === 0) return '该工作区账本为空。';
						return '账本 ' + String(all.length) + ' 条，无匹配。主题：' + [...new Set(all.map((r) => r.topic))].join('、');
					}
					return hits.slice(0, limit).map((r) => {
						const mark = r.confidence === 'confirmed' ? '' : '[待确认] ';
						return mark + String(r.claim) + '\n  主题 ' + String(r.topic) + ' · ' + String(r.source ?? '无来源') + ' · ' + String(r.id);
					}).join('\n\n');
				}

				const dirs = [];
				if (scope === 'all' || scope === 'workspace') {
					dirs.push(['workspace', path.join(root, 'workspaces')]);
				}
				if (scope === 'all' || scope === 'skills') dirs.push(['skill', path.join(root, 'skills')]);
				if (scope === 'all' || scope === 'principles') dirs.push(['principle', path.join(root, 'principles')]);
				if (scope === 'all' || scope === 'errors') dirs.push(['mistake', path.join(root, 'errors')]);
				// 'all' used to leave handoff out, so the one layer a fresh session needs
				// most was also the one it could not find without naming the scope.
				if (scope === 'all' || scope === 'handoff') dirs.push(['handoff', path.join(root, 'handoff')]);
				if (scope === 'all' || scope === 'ideas') dirs.push(['idea', path.join(root, 'ideas')]);
				if (scope === 'imported') dirs.push(['imported', path.join(root, 'imported')]);

				const results = [];
				// Workspace memory lives in <workspace>/.dsh-memory/{PROJECT.md,INDEX.md,topics/*.md},
				// so the workspace scope must walk two levels instead of one flat dir.
				const targets = [];
				// 会话索引：sessions-index/<id>.json，由 skills/DSH_拆会话分析/scripts/scan-sessions.mjs
				// 生成。947 个会话约 451KB，几百字节一条，用来回答「哪个会话干过这事」。
				// 只给概览，不给原文——原文要按需解压。
				if (scope === 'session') {
					const sIdx = path.join(root, 'sessions-index');
					let sFiles = [];
					try { sFiles = (await fs.readdir(sIdx)).filter((n) => n.endsWith('.json')); } catch { sFiles = []; }
					if (sFiles.length === 0) {
						// Fresh install with dream off never ran the scanner, so scope:'session'
						// used to always answer "no index". Build it on demand instead, but do
						// not block the tool call for the full scan (up to 180s): wait at most
						// 20s, then let the shared background scan finish and tell the user to retry.
						const built = await withSoftTimeout(refreshSessionIndex(), 20000, 'timeout');
						if (built === true) {
							try { sFiles = (await fs.readdir(sIdx)).filter((n) => n.endsWith('.json')); } catch { sFiles = []; }
						}
						if (sFiles.length === 0) {
							return built === 'timeout'
								? '会话索引正在生成（首次扫描可能需要几十秒），请稍后重试。'
								: '没有会话索引。先跑 skills/DSH_拆会话分析/scripts/scan-sessions.mjs 生成。';
						}
					}
					// 要看子 agent 会话就传 all=1；它是指令不是关键词，得先摘掉再搜。
					const wantSub = /(?:^|\s)all=1(?=\s|$)/.test(query);
					const low = query.replace(/(?:^|\s)all=1(?=\s|$)/g, ' ').trim().toLowerCase();
					const rows = [];
					let subCount = 0;
					for (const f of sFiles) {
						const body = await readText(path.join(sIdx, f));
						if (body === undefined) continue;
						if (low !== '' && !body.toLowerCase().includes(low)) continue;
						let o; try { o = JSON.parse(body); } catch { continue; }
						// 默认只列主会话。948 个索引里 664 个是子 agent 的一次性任务
						// （delegationDepth=1/2），全列出来会把「14 天 44 个真人会话」报成 728 个。
						const depth = Number(o.delegationDepth ?? 0);
						if (depth > 0) { subCount++; if (!wantSub) continue; }
						const when = o.createdAt > 0 ? new Date(o.createdAt).toISOString().slice(0, 10) : '?';
						const first = (o.users ?? [])[0] ?? '';
						const tag = depth > 0 ? ' [子' + String(depth) + ']' : '';
						rows.push(when + ' ' + String(o.cwd ?? '').slice(-28) + '  ' + String(first).slice(0, 70) + tag + '  [' + String(o.id ?? f).slice(0, 20) + ']');
						if (rows.length >= limit) break;
					}
					if (rows.length === 0) {
						return subCount > 0
							? '主会话里没有匹配「' + query + '」。另有 ' + String(subCount) + ' 个子 agent 会话，加 all=1 查看。'
							: '会话索引里没有匹配「' + query + '」。';
					}
					return rows.join('\n') + (wantSub || subCount === 0 ? '' : '\n（只列主会话，另有 ' + String(subCount) + ' 个子 agent 会话，加 all=1 查看）');
				}

				// progress **只**在显式 scope:'progress' 时读，不进 'all'。
				//
				// 理由：progress 不是记忆，是任务进行中的临时状态
				// （progress/<会话>/*.md，实测 1321 条、227 个会话）。
				// 其他层（principles/errors/skills/handoff/ideas）是沉淀下来的知识，
				// 价值随时间保留；progress 的价值只在「接着做那个没做完的任务」时存在。
				//
				// 把它放进 'all'，等于把「搜全部记忆」变成「搜全部记忆和全部草稿」。
				// 想找历史结论却翻出一堆中间快照，是噪音不是信息。
				//
				// 要查进度有两种正确方式：
				//   · memory_query({ scope: 'progress' })                  列出最近的进度
				//   · memory_query({ scope: 'progress', query: '关键词' })  在进度里搜
				// 接着做未完成任务时，读那个会话的 handoff 更合适。
				if (scope === 'progress') {
					let entries = await readProgressIndex(root);
					if (entries === undefined) {
						// 没有索引：重建一次（1321 个文件约 150ms），之后都走索引
						const built = await rebuildProgressIndex(root).catch(() => undefined);
						entries = built?.entries;
					}
					if (entries !== undefined) {
						const found = searchProgressIndex(entries, query, Math.max(limit, 60));
						for (const e of found.hits) {
							// 命中之后才读正文——这才是索引的意义
							const body = await readText(path.join(root, 'progress', e.f));
							if (body === undefined) continue;
							targets.push({
								kind: 'progress',
								file: path.join(root, 'progress', e.f),
								base: e.f.replace(/\.md$/, ''),
								body,
							});
						}
					}
				}
				for (const [kind, dir] of dirs) {
					if (kind === 'workspace') {
						const indexFile = path.join(root, 'workspaces', 'INDEX.md');
						const indexBody = await readText(indexFile);
						if (indexBody !== undefined) targets.push({ kind, file: indexFile, base: '工作区索引', body: indexBody });
						// Resolve workspace roots from the registry rather than from a link
						// written into INDEX.md: the index is human-facing prose and its
						// formatting changes, the registry is the authority on where a
						// workspace actually lives.
						const listed = await workspaceRoots();
						for (const base2 of listed) {
							const mdDir = path.join(base2, '.dsh-memory');
							const idx = await readText(path.join(mdDir, 'INDEX.md'));
							const wsName = path.basename(base2);
							if (idx !== undefined) targets.push({ kind, file: path.join(mdDir, 'INDEX.md'), base: wsName + '/INDEX', body: idx, ws: wsName });
							// PROJECT.md holds the project facts; without it here, a query for
							// "where is this file" could never reach the one file that has it.
							const projectBody = await readText(path.join(mdDir, 'PROJECT.md'));
							if (projectBody !== undefined) {
								targets.push({ kind, file: path.join(mdDir, 'PROJECT.md'), base: wsName + '/PROJECT', body: projectBody });
							}
							let topicFiles = [];
							try {
								topicFiles = await fs.readdir(path.join(mdDir, 'topics'));
							} catch {
								topicFiles = [];
							}
							for (const tf of topicFiles) {
								if (!tf.endsWith('.md')) continue;
								const body = await readText(path.join(mdDir, 'topics', tf));
								if (body === undefined) continue;
								targets.push({ kind, file: path.join(mdDir, 'topics', tf), base: wsName + '/' + tf.replace(/\.md$/, ''), body, ws: wsName });
							}
						}
						continue;
					}
					// 技能是目录（<名字>/SKILL.md），其余层是扁平 .md。只读 .md 会让
					// scope:'skills' 和 'all' 一条技能都读不到，整个能力经验层静默失效。
					let entries2 = [];
					try {
						entries2 = await fs.readdir(dir, { withFileTypes: true });
					} catch {
						continue;
					}
					for (const e2 of entries2) {
						const entry = e2.isDirectory() ? path.join(e2.name, 'SKILL.md') : e2.name;
						if (!entry.endsWith('.md')) continue;
						if (entry === 'INDEX.md') continue;
						if (e2.name.startsWith('.')) continue;
						const body = await readText(path.join(dir, entry));
						if (body === undefined) continue;
						targets.push({ kind, file: path.join(dir, entry), base: e2.name.replace(/\.md$/, ''), body });
					}
				}

				// Multi-token query is OR across tokens: asking for "deploy rollback" should
				// not require one line to contain the whole phrase.
				const tokens = lower === '' ? [] : lower.split(/\s+/).filter((t) => t !== '');
				const matchesToken = (text) => tokens.some((t) => text.toLowerCase().includes(t));

				for (const t of targets) {
					const isIndex = t.base.endsWith('INDEX') || t.base === '工作区索引';
					// An index file is a directory listing, not a memory body: surface it
					// only when the caller asked for a listing (empty query).
					if (isIndex && tokens.length > 0) continue;
					if (tokens.length > 0 && !matchesToken(t.base) && !matchesToken(t.body)) continue;
					const lines = t.body.split('\n');
					// progress 的前 4 行全是元数据（时间/标签/会话），正文一行都露不出来——
					// 查询省了 token 但等于什么都没说。空查询时跳过这些样板行，取真正的正文。
					const isMeta = (l) => /^#\s/.test(l) || /^-\s*(时间|标签|会话|工作区)[:：]/.test(l);
					const bodyLines = lines.filter((l) => l.trim() !== '' && !isMeta(l));
					const hitLines = tokens.length === 0
						? (bodyLines.length > 0 ? bodyLines.slice(0, 4) : lines.slice(0, 3))
						: lines.filter((l) => matchesToken(l) && !isMeta(l)).slice(0, 4);
					const score = tokens.length === 0
						? 0
						: tokens.reduce((n, tok) => n + (t.body.toLowerCase().split(tok).length - 1), 0)
							+ (matchesToken(t.base) ? 5 : 0);
					results.push({ kind: t.kind, base: t.base, file: t.file, hitLines, score, fullBody: t.body });
				}

				if (results.length === 0) {
					return query === '' ? '没有可读的记忆文件。' : '「' + query + '」没有命中。可先查 MANIFEST 看现有分层。';
				}

				results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
				// progress 的标签是「在推什么」的自然分组。同一标签的旧记录没有新信息，
				// 只留最新一条：原来 200 条里大量是同一件事的连续快照，
				// 全列出来既占预算又看不出重点。只在空查询时做，带关键词时保持原样。
				let deduped = results;
				if (tokens.length === 0) {
					const seenTag = new Set();
					deduped = results.filter((r) => {
						if (r.kind !== 'progress') return true;
						const m = /- 标签[:：]\s*(.+)/.exec(r.fullBody ?? '');
						const tag = (m?.[1] ?? r.base).trim();
						if (seenTag.has(tag)) return false;
						seenTag.add(tag);
						return true;
					});
				}
				const shown = deduped.slice(0, limit);
				const blocks = shown.map((r) => {
					const head = '[' + r.kind + '] ' + r.base + '  (' + r.file + ')';
					const body = r.hitLines.length === 0
						? '  （命中但无摘要行，读全文）'
						: r.hitLines.map((l) => '  ' + l.trim().slice(0, 160)).join('\n');
					return head + '\n' + body;
				});
				const hiddenByTag = results.length - deduped.length;
				const more = shown.length < deduped.length
					? '\n\n还有 ' + String(deduped.length - shown.length) + ' 条未列出，缩小关键词。'
						+ (hiddenByTag > 0 ? '（另有 ' + String(hiddenByTag) + ' 条同标签旧记录已折叠）' : '')
					: (hiddenByTag > 0 ? '\n\n（另有 ' + String(hiddenByTag) + ' 条同标签旧记录已折叠）' : '');
				return blocks.join('\n\n') + more;
			},
		});

		scoped.tools.register({
			name: 'memory_write',
			description:
				'写入一条可复用记忆。收尾时出现以下任一情况就必须写：找到根因、用户纠正了我的做法或口径、确定了参数/规则/约定、做法可复用到其他项目、用户明确表达偏好。' +
				'判据：能说清「什么情况下必须这么做/这么做会出错」才算；只能说「我做了什么」是过程流水，不写。' +
				'已完成/已修复/临时决定/文件绝对路径都不写。' +
				'每轮结束若无内容可写，回复「本轮无新增可复用知识」，不要沉默跳过。' +
				'硬约束：单条 ≤120 字、只含一个可判真假的事实、topic 必填（不能用「未归类」）。' +
				'layer 选择：默认是 ledger（只当前工作区）；跨项目可复用的做法、对外部工具的机制理解必须显式写 layer:"skill"；用户偏好用 workspace 指向 identity。',
			parameters: {
				type: 'object',
				properties: {
					claim: { type: 'string', description: '断言本体，陈述句。ledger/skill/principle/identity 层 ≤120 字；project 层 ≤200 字。' },
					topic: { type: 'string', description: '主题，如 部署/回滚口径。project 层可不填。identity 层必须是「章节/主题」，如 偏好/交付、硬件/显卡；章节从 PROFILE.md 现场读，不会写死。' },
					layer: {
						type: 'string',
						enum: ['ledger', 'skill', 'principle', 'identity', 'project'],
						description: '写哪一层。ledger=当前工作区断言（默认）；skill=能力经验（讲操作步骤的必须引用 scripts/xxx 真实脚本；只讲机制或参数的事实类不需要脚本）；principle=方法论；identity=用户本人的事实与偏好（topic 必须写成「章节/主题」，章节须已存在或加 newSection:true 新建）；project=当前工作区的项目事实（文件位置、数据口径、项目参数），写进 .dsh-memory/PROJECT.md，topic 可不填，允许写文件路径但必须说明用途。写 profile 或 current，用 topic 指定）。',
					},
					supersedes: { type: 'string', description: '推翻旧断言时填旧 id。' },
					when: {
						type: 'string',
						description: '这条经验在什么情况下适用（≥6 字）。不能写「任何时候」「需要时」这类空话。'
							+ '例：「写静态检查、扫描源码符号时」「Docker 构建缓存不生效时」。'
							+ '为什么必填：实测记忆导致失败的案例里，一大类是把有效经验用到了适用范围之外——'
							+ '没写条件，模型只能猜该不该用。',
					},
					stop: {
						type: 'string',
						description: '可选。什么信号出现时说明这条经验不再适用、该停手重查（≥6 字）。'
							+ '例：「扫出的符号数明显少于预期」「同一错误连续出现两次」。',
					},
					evidence: {
						type: 'string',
						description: '可选。这条经验来自哪次会话，格式 session-xxx 或 session-xxx#seq起-seq止。'
							+ '为什么要填：以后这条经验细节不够、和别的冲突、或来自失败任务时，'
							+ '需要能回到原文核实，否则只能盲信。'
							+ '（叫 evidence 不叫 source：source 已被「谁写的」占用。）',
					},
					locateFile: {
						type: 'string',
						description: '这条断言是关于某个文件「在哪/什么结构」时，填那个文件的绝对路径。会记下它当时的 mtime，文件一改这条就标为失效，提醒重新确认。不填则不带时效。',
					},
					newSection: {
						type: 'boolean',
						description: '仅 identity 层：topic 指定的章节不存在时，置 true 表示确认新建该章节。',
					},
				},
				required: ['claim'],
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				// root 用于 identity / skill / principle 三个分支的路径拼接，
				// 原来漏了这一行——project 层走 cwd 没事，另三层直接抛错。
				const root = globalMemoryRoot();
				const cwd = exec?.agent?.session?.header?.cwd;
				const claim = String(args?.claim ?? '').trim();
				const topic = String(args?.topic ?? '').trim();
				const layer = String(args?.layer ?? 'ledger');
				if (claim === '') return '断言为空，未写入。';
				// project 层收项目事实（含路径），长度和必填规则都不同于断言层。
				const isProject = layer === 'project';
				// A skill carries a code block and its location steps; 120 characters
				// cannot hold either, so the skill layer gets the room it needs.
				const lenLimit = isProject ? 200 : (layer === 'skill' ? 4000 : 120);
				if (claim.length > lenLimit) {
					return (isProject ? '项目事实 ' : (layer === 'skill' ? '技能 ' : '断言 ')) + String(claim.length)
						+ ' 字，超过 ' + String(lenLimit) + ' 字上限，请拆分。';
				}

				if (isProject) {
					// 纪律归 AGENTS.md，不归 PROJECT.md。判据是「违反后结果直接无效」——
					// 但「W_ASM 权重必须 >= 战力一半」这类调参经验也含「必须」，
					// 所以要求同时出现数据特征（数字/路径/等号）才算事实。
					const discipline = /(必须|禁止|不许|不得|一定要|绝对不要|严禁|不要|切勿|务必)/;
					const dataLike = /[A-Z]:\\|\d|版本\s*[:：=]?\s*[Vv]?\d|口径|系数\s*=|字段\s*[:：=]|列名\s*[:：=]|行号\s*[:：=]|算法\s*[:：=]|公式\s*=|阈值\s*[:：=]/;
					if (discipline.test(claim) && !dataLike.test(claim)) {
						return '这像行为纪律，请写进 <工作区>/AGENTS.md；PROJECT.md 只放项目事实（背景、文件位置、数据口径）。';
					}
					if (/^(我是|用户是|我叫)/.test(claim)) {
						return '用户身份请用 layer: "identity" 写入 PROFILE.md。';
					}
					// 写了路径就必须说用途，否则过两天没人知道这文件是干什么的。
					if (/[A-Z]:\\|\/[a-z]+\//i.test(claim) && !/(脚本|文件|表|文档|工具|用来|负责|存放|包含|目录)/.test(claim)) {
						return '写了路径但没说用途，补一句「这个文件是做什么的」。';
					}
				}
				if (!isProject && (topic === '' || topic === '未归类')) return '缺少有效 topic，未写入。';
				// Reject process chatter. These are sentences ABOUT the conversation
				// ("conclusion can be drawn now") rather than reusable facts, and a
				// real ledger had accumulated them because nothing checked.
				const chatter = /(已经给过|结论可以下|不用重复|继续推进|接下来|先看看|让我|我刚才|上面说的|下一步)/;
				if (!isProject && chatter.test(claim) && !/[=＝]|必须|不能|应当|报错|报错码|参数|字段/.test(claim)) {
					return '这条像对话过程，不像可复用结论。过程流水不写入；如果是具体约定或参数，写清「什么情况下必须怎么做」。';
				}

				// ── when：适用条件，必填 ──────────────────────────────
				//
				// 依据 WikiTrace 的实测：记忆导致的失败里，很大一类是
				// 「本来有效的经验被用到了适用范围之外」。不写条件，模型只能猜。
				// 所以这一项不接受省略，也不接受「任何时候」这类等于没写的话。
				//
				// 例外：identity 层写的是用户本人的事实（「我住某地」），
				// 本来就不需要适用条件；project 层是项目事实，也不需要。
				if (!isProject && layer !== 'identity') {
					const when = String(args?.when ?? '').trim();
					if (when === '') {
						return '缺少 when（这条经验在什么情况下适用）。\n'
							+ '正例：「写静态检查、扫描源码符号时」「Docker 构建缓存不生效时」\n'
							+ '反例：「任何时候」「需要时」——这类等于没写条件。\n'
							+ '为什么必须有：实测记忆导致的失败里，一大类是把有效经验用到了不该用的地方。';
					}
					// 空话检测：这些词等于没写条件
					if (/^(任何时候|总是|一般情况|需要时|必要时|适当时候?|看情况|视情况|随时)/.test(when)) {
						return '「' + when + '」等于没写条件。\n'
							+ '换成具体的场景：「在做什么事的时候，遇到什么情况」。\n'
							+ '正例：「Docker 构建缓存不生效、要查 layer 复用情况时」。';
					}
					if (when.length < 6) {
						return 'when 只有 ' + String(when.length) + ' 字，太短说不清条件（≥6 字）。'
							+ '写清「在做什么事的时候」，比如「扫描源码符号时」。';
					}
				}

				// ── stop：何时该停手，可选项，填了就要有意义 ────────────
				if (!isProject && layer !== 'identity') {
					const stop = String(args?.stop ?? '').trim();
					if (stop !== '' && stop.length < 4) {
						return 'stop 只有 ' + String(stop.length) + ' 字，太短（≥4 字或干脆不填）。'
							+ '写清「出现什么信号说明这条经验不管用了」。';
					}
				}

				// ── source：原文链接，可选项，填了要能解析 ──────────────
				//
				// 不做强制：模型经常说不出精确的 seq 范围，
				// 强制会让它编一个假的，那比不填更糟。
				// 只校验格式：填了就得是可用的形状。
				const evidenceRef = String(args?.evidence ?? '').trim();
				if (evidenceRef !== '') {
					if (!/^session-[\w-]+(#\d+-\d+)?$/.test(evidenceRef)) {
						return 'evidence 格式不对：「' + evidenceRef + '」。\n'
							+ '应为 session-xxx 或 session-xxx#123-456（事件 seq 范围）。\n'
							+ '不知道精确范围就只填 session-xxx，别编。';
					}
				}

				if (layer === 'identity') {
					// 2026-12-03 解除禁止：PROFILE 已经从系统提示挪到压缩后注入，
					// 改它不再毁缓存，所以不再需要拦。但「能写」不等于「什么都往里写」，
					// 判据写在返回的提示里，由调用方自己对照。
					// 默认开启（identityWritable 默认 true）；介意模型写档案时可显式关闭。
					if (!readVolatile(config?.identityWritable, true)) {
						return '未写入：用户档案（PROFILE.md）写入已被「允许写入用户档案」开关关闭（identityWritable: false）。';
					}
					// 只写 PROFILE.md。原来还会按 topic 里有没有「当前」分流到 CURRENT.md，
					// 那条路径 2026-11-27 删掉了：CURRENT.md 从不被注入、也从没被写过，
					// 内容停在 2026-11-17。要表达「现在在推什么」，用 memory_progress，
					// 它按会话自然累积，查 memory_query(scope:'progress') 就能看到。
					const target = 'PROFILE.md';
					const file = path.join(root, 'identity', target);
					// 和 project/principle 两支同样的防护：文件存在但读不到时不要用空模板覆盖。
					// 这个文件直接进系统提示，覆盖一次等于丢掉用户档案。
					const existsOnDisk = await fs.access(file).then(() => true, () => false);
					const rawExisting = await readText(file);
					if (existsOnDisk && rawExisting === undefined) {
						return 'identity/' + target + ' 存在但读不到（可能被占用），未写入，避免覆盖原内容。';
					}
					const existing = rawExisting ?? ('# 用户档案\n');
					if (existing.includes(claim)) return '已存在相同内容，未重复写入。';
					// 必须指明章节。原来无条件追加到文件末尾，两次把内容挂到了
					// 「## 投资」下面（一条 API 心得、三条项目分组口径）。
					// 章节名从文件里现读，不预设列表——用户随时可能自己加一节。
					const sections = listSections(existing);
					const want = String(topic ?? '').split('/')[0].trim();
					if (want === '' || want === '未归类') {
						await noteSectionMiss(root, '(未指明)', claim);
						return '写入用户档案必须指明章节：把 topic 写成「章节/主题」，如 偏好/交付 或 硬件/显卡。'
							+ '\n现有章节：' + (sections.length > 0 ? sections.join('、') : '（无）')
							+ '\n要新建章节，把 topic 写成「新章节名/主题」并加 newSection: true。';
					}
					const known = sections.find((s) => s === want || s.includes(want) || want.includes(s));
					if (known === undefined && readVolatile(args?.newSection, false) !== true) {
						await noteSectionMiss(root, want, claim);
						return '章节「' + want + '」不存在。现有章节：' + (sections.length > 0 ? sections.join('、') : '（无）')
							+ '\n确认要新建这一节，再调一次并加 newSection: true。'
							+ '\n（新建章节前先想清楚：这条是不是该写进某个工作区的 PROJECT.md，而不是用户档案。）';
					}
					// claim 里可能已经自带日期，重复加会变成「（2026-12-03）（2026-12-03）」。
					const bare = claim.replace(/[（(]\d{4}-\d{2}-\d{2}[）)]\s*$/, '').trim();
					const line = '- ' + bare + '（' + new Date().toISOString().slice(0, 10) + '）';
					const updated = known !== undefined
						? insertIntoSection(existing, known, line)
						: appendSection(existing, want, line);
					await writeText(file, updated.endsWith('\n') ? updated : updated + '\n');
					const landedAt = updated.split('\n').findIndex((l) => l.includes(claim.slice(0, 20))) + 1;
					const where = known !== undefined ? known : want + '（新建）';
					void landedAt;
					// The identity file feeds the injected system prompt, so a stale cached
					// section means the model keeps seeing the old profile.
					// PROFILE 已不在系统提示里，改它不会影响缓存，所以不需要 refreshSection。
					// 保留调用是无害的：refreshed 内容没变时它直接返回。
					await refreshSection().catch(() => {});
					return '已写入 identity/' + target + ' 的「## ' + where + '」段。';
				}

				if (layer === 'skill' || layer === 'principle') {
					const dir = layer === 'skill' ? 'skills' : 'principles';
					// One naming rule everywhere: lowercase-safe, underscores only. Mixed
					// separators previously produced VBA-Excel.md and VBA_Excel.md as two
					// separate skills for the same subject. Defined before the checks
					// below, which need it.
					const slug = topic.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/-+/g, '_').replace(/^_+|_+$/g, '');
					// 「..」「.」「////」和空白会算出空名或越界名，path.join 之后
					// 能写到 skills/ 外面去。CON/PRN 之类是 Windows 保留设备名。
					if (slug === '' || /^\.+$/.test(slug) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(slug)) {
						return '「' + topic + '」不能作为文件名，换个 topic。';
					}
					// A skill that is only prose gets re-derived every time. Measured on
					// this machine: 42 skills, 1 with runnable code, and the one about
					// zstd frame layout was wrong as well as thin, so a later session
					// followed it and failed.
					//
					// Code does NOT live in the markdown. A skill is a directory:
					//   skills/<name>/SKILL.md          -- what it does, how to call it
					//   skills/<name>/scripts/*.mjs     -- the runnable part
					// so the check is that SKILL.md names a script that exists.
					if (layer === 'skill') {
						const dirName = slug === undefined ? '' : slug;
						// Two kinds of skill, and only one of them needs a script:
						//  · 事实类 -- "参数是 A/B/C"、"端点在这个地址" -- nothing to run
						//  · 操作类 -- "先把 X 复制出去再结束进程" -- a procedure, and a
						//    procedure written as prose gets re-derived or mis-remembered
						// So: require a script only when the text describes doing something.
						// 只要真正的祈使动作。「配置文件在 X」是事实，不是步骤。
						// markdown 正文普遍写成「## 步骤」「1. 复制」，只匹配行首动词会全漏。
						// 什么算「操作步骤」：只认明确的步骤段落，或引用 scripts/ 的句子。
						// 不再因断言里偶然出现的「跑/执行」单词就判成步骤（实测会误伤 skill 层写入）。
						const procedural = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*|\d+[.、)]\s*|[-*][ \t]+|\*\*\d*[.、)]?\s*)?(步骤|按以下)/m.test(claim)
							|| /(运行|执行|备份|复制|扫描|清理|跑)\s*scripts[\\/]/.test(claim)
							|| /(执行|运行|跑一下)\s*(以下|这个|脚本|命令)/.test(claim);
						// 只认「scripts/ 后面跟真实扩展名」，正文里提到 scripts 这个词不算引用。
						// Windows 下人和模型都写 scripts\\x.py，只认正斜杠会漏。
						const scriptRef = procedural ? /scripts[\\/]([A-Za-z0-9_.-]+\.(mjs|js|py|sh|ps1)(?![A-Za-z0-9]))/.exec(claim) : 'skip';
						if (scriptRef === null) {
							return '这条讲的是操作步骤，但没有引用脚本。正文里写 scripts/xxx.mjs（真实文件名），'
								+ '脚本放 skills/<名字>/scripts/ 下，不要塞进 markdown。'
								+ '如果它其实只是机制/事实而非步骤，把措辞改掉再写一次。';
						}
						if (scriptRef !== 'skip') {
							// 脚本可以放在别的技能目录里（比如「上下文预算」引用
							// DSH_拆会话分析 的 session-dump.mjs），只要 skills/*/scripts/ 下找得到。
							const localScript = path.join(root, 'skills', dirName, 'scripts', scriptRef[1]);
							const foundLocal = await fs.access(localScript).then(() => true, () => false);
							if (!foundLocal) {
								let foundElsewhere = false;
								try {
									const sibs = await fs.readdir(path.join(root, 'skills'), { withFileTypes: true });
									for (const s of sibs) {
										if (!s.isDirectory() || s.name === dirName) continue;
										const cand = path.join(root, 'skills', s.name, 'scripts', scriptRef[1]);
										if (await fs.access(cand).then(() => true, () => false)) { foundElsewhere = true; break; }
									}
								} catch { foundElsewhere = false; }
								if (!foundElsewhere) {
									return '技能引用的脚本不存在：' + scriptRef[1]
										+ '。先把脚本写到 skills/' + dirName + '/scripts/ 下，或放到 skills/*/scripts/ 里再引用。';
								}
							}
						}
						// 盘符、URL、通用路径形态都算定位信息——只认「路径/目录」这些字样
						// 会把「端点在 C:/x」判成没写位置。
						const locatable = /(路径|目录|文件|位于|端点|地址|~\/|\.dsh|[A-Za-z]:[\\/]|https?:\/\/|命令|参数)/;
						if (locatable.test(claim) === false) {
							return '技能缺定位信息：没写从哪找到输入（路径/目录/端点/命令/参数），下次不知道怎么用。';
						}
					}
					// skills 是目录（SKILL.md + scripts/），principles 是单文件追加。
					const isSkillDir = layer === 'skill';
					const file = isSkillDir
						? path.join(root, dir, slug, 'SKILL.md')
						: path.join(root, dir, slug + '.md');
					if (isSkillDir) await fs.mkdir(path.dirname(file), { recursive: true });
					const existing = await readText(file);
					if (isSkillDir) {
						// A skill is a document, not a bullet log: last write wins.
						if (existing !== undefined && existing.includes(claim)) return '已存在相同内容，未重复写入。';
						if (existing !== undefined) {
							const stamp = new Date().toISOString().replace(/[:.]/g, '-');
							await writeText(file + '.bak-' + stamp, existing);
						}
						await writeText(file, claim.endsWith('\n') ? claim : claim + '\n');
						scheduleIndexRebuild(root);
						return '已写入 ' + dir + '/' + slug + '/SKILL.md。';
					}
					// principles stay append-only bullet logs.
					// 同 layer:'project' 那支的防护：readText 把读失败吞成 undefined，
					// 文件存在但读不到（被编辑器锁住等）会被当成「没有文件」，
					// 然后用空模板覆盖——原有内容全丢。这里必须区分两种情况。
					const existsOnDisk = await fs.access(file).then(() => true, () => false);
					if (existsOnDisk && existing === undefined) {
						return '文件存在但读不到（可能被其他程序占用），未写入，避免覆盖原内容。';
					}
					const base = existing ?? ('# ' + topic + '\n');
					if (base.includes(claim)) return '已存在相同内容，未重复写入。';
					const line = '- ' + claim + '（' + new Date().toISOString().slice(0, 10) + '）';
					await writeText(file, base.trimEnd() + '\n' + line + '\n');
					scheduleIndexRebuild(root);
					return '已写入 ' + dir + '/' + slug + '.md。';
				}

				if (layer === 'project') {
					// 项目事实写进 <工作区>/.dsh-memory/PROJECT.md 的 auto 段。
					// 段外是用户区，永不触碰。路径唯一、内容可读、按行比对去重。
					if (typeof cwd !== 'string' || cwd === '') return '当前会话没有工作区路径，无法写 PROJECT.md。';
					const located = await locateProjectFile(cwd);
					const file = located ?? path.join(cwd, '.dsh-memory', 'PROJECT.md');
					// readText swallows every error into undefined, so a file locked by an
					// editor would look like "no file" and get overwritten with a blank
					// template. Probe existence separately to tell the two apart.
					const existsOnDisk = await fs.access(file).then(() => true, () => false);
					const before = await readText(file);
					if (existsOnDisk && before === undefined) {
						return 'PROJECT.md 存在但读不到（可能被其他程序占用），未写入。';
					}
					const base = before ?? PROJECT_TEMPLATE(path.basename(located !== undefined ? path.dirname(path.dirname(located)) : cwd));
					// 整行比对去重：子串匹配会让「分组脚本」被「某项目分组脚本是 VBA 写的」挡掉。
					const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
					const target = norm(claim);
					if (base.split('\n').some((line) => norm(line) === target)) return '这条已经在 PROJECT.md 里了。';
					const next = applyProjectNote(base, claim);
					if (next.trimEnd().split('\n').length > MEMO_MAX_LINES) {
						return 'PROJECT.md 写入后将超过 ' + String(MEMO_MAX_LINES) + ' 行，请先精简再写。';
					}
					if (Buffer.byteLength(next, 'utf8') > MEMO_MAX_BYTES) {
						return 'PROJECT.md 写入后将超过 ' + String(MEMO_MAX_BYTES) + ' 字节，请先精简再写。';
					}
					// 乐观锁：读完之后被别人改过就拒绝，避免覆盖。
					const now = await readText(file);
					if ((now ?? '') !== (before ?? '')) return 'PROJECT.md 刚被修改过，请重新读取后再写。';
					if (before !== undefined) {
						const stamp = new Date().toISOString().replace(/[:.]/g, '-');
						await writeText(file + '.bak-' + stamp, before);
					}
					await writeText(file, next);
					// 写完清掉定位与内容缓存，否则下一次注入还是旧内容。
					projectMemoInjected.delete(String(exec?.agent?.session?.id ?? ''));
					return '已写入 ' + file;
				}
				if (typeof cwd !== 'string') return '当前会话没有工作区路径，无法写账本。';
				const records = await readLedger(cwd);
				const active = [...records.values()].filter((r) => r.status === 'active');
				// 先看是不是在替换旧条目。
				// supersedes 指向旧条时，新断言大概率和它相似（就是改口径），
				// 若不跳过下面的重复校验，会被「用 supersedes 指这条」自己挡死。
				const supersedesId = typeof args?.supersedes === 'string' ? args.supersedes : '';
				const replacing = supersedesId !== '';
				if (replacing) {
					// supersedes 必须指向实际存在的旧条目；否则新条目无人取代，旧定论还在。
					const target = active.find((r) => r.id === supersedesId);
					if (target === undefined) {
						return 'supersedes 指向的 ' + supersedesId + ' 不存在或已被取代；不能像这样写。';
					}
					// 命中已有相同文本：新 id 会等于旧 id，写入后新记录会被 supersede 记录同 id 合并掉。
					if (fingerprint(claim) === supersedesId) {
						return '新断言和被取代的断言文本相同（id 也一样），不能用 supersedes 覆盖自己；改一下措辞再写。';
					}
				} else {
					const dup = active.find((r) => r.claim === claim);
					if (dup !== undefined) return '已存在相同断言 ' + String(dup.id) + '，未重复写入。';
					for (const r of active) {
						if (similarityOf(claim, String(r.claim ?? '')) >= 0.82) {
							return '和已有断言 ' + r.id + ' 几乎一样（「' + String(r.claim).slice(0, 40) + '…」）。'
								+ '要改口径就用 supersedes 指这条，不要新写一条。';
						}
					}
				}
				const sameTopic = active.filter((r) => r.topic === topic);

				const id = fingerprint(claim);
				const now = Date.now();
				// 位置类断言记下「当时文件长什么样」。文件变了就说明位置可能漂了，
				// 查询时提醒重新确认——见 checkLocate。
				let locates;
				const locatePath = String(args?.locateFile ?? '').trim();
				if (locatePath !== '') {
					const lst = await fs.stat(locatePath).catch(() => null);
					if (lst === null) {
						return 'locateFile 指向的文件不存在：' + locatePath + '。确认路径后再写，或先不填这条参数。';
					}
					locates = { file: locatePath, mtime: Math.round(lst.mtimeMs), size: lst.size };
				}
				const record = {
					id,
					claim,
					topic,
					scope: 'project:' + path.basename(cwd),
					confidence: 'confirmed',
					status: 'active',
					// when：适用条件。identity/project 层不适用（那是事实不是经验）。
					when: (!isProject && layer !== 'identity')
						? String(args?.when ?? '').trim() : undefined,
					// stop：何时该停手。空则不写这个字段。
					stop: (!isProject && layer !== 'identity' && String(args?.stop ?? '').trim() !== '')
						? String(args.stop).trim() : undefined,
					// evidence：原文链接。空则不写。
					evidence: String(args?.evidence ?? '').trim() !== ''
						? String(args.evidence).trim() : undefined,
					supersedes: typeof args?.supersedes === 'string' ? args.supersedes : undefined,
					source: 'tool:memory_write',
					createdAt: now,
					at: now,
					hits: 0,
					lastHitAt: 0,
					gen: 1,
					locates,
				};
				await appendClaim(cwd, record);
				if (typeof args?.supersedes === 'string' && args.supersedes !== '') {
					await appendClaim(cwd, { id: args.supersedes, status: 'superseded', supersededBy: id, at: now });
				}
				// 写入记账：kind='write'。
				//
				// memory_write 不调模型，所以这条记的不是 token，
				// 而是「写了多少条、多长、带不带 when」——用来看使用强度和质量。
				// 和 dream / inject 放同一个文件，靠 kind 字段分开统计。
				const usageRoot = globalMemoryRoot();
				await recordUsage(path.join(usageRoot, 'dream-usage.jsonl'), {
					kind: 'write',
					at: now,
					layer,
					topic,
					chars: claim.length,
					hasWhen: String(args?.when ?? '').trim() !== '',
					isSupersede: typeof args?.supersedes === 'string' && args.supersedes !== '',
				}).catch(() => {});
				return '已写入断言 ' + id + '（主题 ' + topic + '）。该主题现有 ' + String(sameTopic.length + 1) + ' 条。';
			},
		});

		scoped.tools.register({
			name: 'memory_readonly',
			description: '开关只读模式（实验）：开启后主会话失去写文件与执行 shell 的能力，只能读、记记忆、或派子代理干活。用于任务反复出错、上下文又高时强制换挡。',
			parameters: {
				type: 'object',
				properties: {
					on: { type: 'boolean', description: 'true 开启只读，false 关闭。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const sid = String(exec?.agent?.session?.id ?? '');
				if (sid === '') return '拿不到会话 id，无法切换。';
				const on = args?.on === true;
				if (on) readOnlySessions.add(sid); else readOnlySessions.delete(sid);
				const entry = restrictHandles.get(sid);
				if (entry === undefined) {
					return '已记录状态，但当前会话没有可用的限制句柄（插件可能刚启动）。下次会话生效。';
				}
				const applied = await applyReadOnly(entry, on);
				if (on && typeof applied !== 'number') {
					return '只读模式已开启，但本次限制没有生效（' + String(applied) + '）。'
						+ '\n本次会话的工具面未被收紧，不要假定自己在只读模式。';
				}
				return on
					? '只读模式已开启（已限制 ' + String(applied) + ' 个写类工具）。'
						+ '\n现在只能读文件、写记忆、或派子代理干活。要改代码必须委派。'
						+ '\n（记忆工具不受影响。关闭：memory_readonly({ on: false })）'
					: '只读模式已关闭，全部工具恢复。';
			},
		});
		scoped.tools.register({
			name: 'memory_handoff',
			description:
				'写会话交接单，供新会话接力。' +
				'何时写：大阶段完成、用户明确说要交接/换会话、会话已很长准备放弃。' +
				'一个会话最多一张，再次写入覆盖同一份——不要每完成一小步就写一条（曾有会话写了 123 张碎片，把统计搞乱）。' +
				'必须填：目标、已完成、未完成、下一步、踩过的坑（坑最有价值）。' +
				'要与 memory_progress 区分：任务进行中用 progress；阶段结束要交代时才用 handoff；不确定先写 progress。' +
				'必须用本工具，不要用 write 写到工作区根目录，否则新会话找不到且过期机制失效。',
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['write', 'list', 'read'], description: '写、列、读。' },
					title: { type: 'string', description: '交接单显示标题，如「爬虫项目文档手册」。不影响文件名，同一会话始终覆盖同一份。' },
					goal: { type: 'string', description: '任务目标（write 必填）。' },
					context: { type: 'string', description: '背景：项目是什么、交付标准、为什么要做。' },
					paths: { type: 'string', description: '关键路径表。一行一条，格式「用途 | 路径」。' },
					chain: { type: 'string', description: '执行/构建顺序及依赖。写清顺序错了会怎样。' },
					done: { type: 'string', description: '已完成项，分号分隔。' },
					todo: { type: 'string', description: '未完成项，分号分隔。可加优先级前缀如「P1:」。' },
					decision: { type: 'string', description: '关键决策及理由。' },
					pitfalls: { type: 'string', description: '踩过的坑与纪律。这是最有价值的部分，务必填。' },
					blocker: { type: 'string', description: '当前卡点。' },
					next: { type: 'string', description: '下一步动作。' },
					body: { type: 'string', description: '自由正文。模板装不下的内容整段放这里，原样保留。' },
					name: { type: 'string', description: 'read/list 时按名字过滤。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const cwd = exec?.agent?.session?.header?.cwd;
				const dir = path.join(globalMemoryRoot(), 'handoff');
				const action = String(args?.action ?? 'list');
				let names = [];
				try {
					names = (await fs.readdir(dir)).filter((n) => n.endsWith('.md'));
				} catch {
					names = [];
				}
				const ttlDays = Number(readVolatile(config?.handoffTtlDays, 14)) || 14;
				const ageOf = (body) => {
					const m = body.match(/^- 生成：(.+)$/m) ?? body.match(/^更新时间：(.+)$/m);
					if (m === null) return undefined;
					const parsed = Date.parse(m[1].trim());
					return Number.isFinite(parsed) ? (Date.now() - parsed) / 86_400_000 : undefined;
				};

				if (action === 'list') {
					if (names.length === 0) return '没有交接单。';
					const rows = [];
					for (const n of names) {
						const body = await readText(path.join(dir, n));
						const age = body === undefined ? undefined : ageOf(body);
						const goalLine = body?.match(/## 目标\n(.+)/)?.[1]?.trim() ?? '';
						const stale = age !== undefined && age > ttlDays;
						rows.push(
							'- ' + n +
							(age === undefined ? '（无时间戳）' : stale ? '  ⚠ 已超 ' + ttlDays + ' 天，可能过期' : '  ' + Math.floor(age) + ' 天前') +
							(goalLine === '' ? '' : '\n  ' + goalLine.slice(0, 60)),
						);
					}
					return rows.join('\n');
				}
				if (action === 'read') {
					const name = String(args?.name ?? '').trim();
					if (name === '') return '请给出 name。';
					const body = await readText(path.join(dir, name.endsWith('.md') ? name : name + '.md'));
					if (body === undefined) return '找不到 ' + name + '。';
					const age = ageOf(body);
					if (age !== undefined && age > ttlDays) {
						return [
							'⚠ 这张交接单已经 ' + Math.floor(age) + ' 天（阈值 ' + ttlDays + ' 天），状态可能已经变了。',
							'读下面的内容前先确认：目标是否还在做、未完成项是否已解决、卡点是否还存在。',
							'如果已经完成或废弃，告诉用户，不要按旧状态继续干。',
							'',
							'---',
							'',
							body,
						].join('\n');
					}
					return body;
				}
				const goal = String(args?.goal ?? '').trim();
				if (goal === '') return 'write 需要 goal。';
				const sessionId = String(exec?.agent?.session?.id ?? 'session').replace(/[\\/:*?"<>|]/g, '_');
				const wanted = String(args?.title ?? '').trim().replace(/[\\/:*?"<>|]/g, '-');
				// One handoff per session, always. Keying the filename on the title let a
				// single session scatter 123 fragments across the directory, which then
				// counted as 123 separate pieces of work.
				const file = path.join(dir, sessionId + '.md');
				const now = new Date();
				const split = (v) => String(v).split(/[;；]/).map((s) => '- ' + s.trim()).join('\n');
				const field = (key) => String(args?.[key] ?? '').trim();
				// paths is "用途 | 路径" per line; render as a table when it parses,
				// otherwise keep it verbatim so nothing gets mangled.
				const renderPaths = (raw) => {
					const rows = raw.split('\n').map((l) => l.trim()).filter((l) => l !== '');
					if (rows.length === 0) return '';
					const parsed = rows.every((r) => r.split('|').length >= 2);
					if (!parsed) return rows.join('\n');
					return ['| 用途 | 路径 |', '|---|---|', ...rows.map((r) => {
						const [k, ...rest] = r.split('|');
						return '| ' + k.trim() + ' | ' + rest.join('|').trim() + ' |';
					})].join('\n');
				};
				const sections = [
					'# ' + (wanted === '' ? '交接单 ' + sessionId : wanted),
					'',
					'- 生成：' + now.toISOString(),
					'- 有效期：' + String(ttlDays) + ' 天',
					'- 会话：' + sessionId,
					typeof cwd === 'string' ? '- 工作区：' + cwd : '',
					'',
					'## 目标\n' + goal,
				];
				if (field('context') !== '') sections.push('## 背景\n' + field('context'));
				if (field('paths') !== '') sections.push('## 关键路径\n' + renderPaths(field('paths')));
				if (field('chain') !== '') sections.push('## 执行顺序\n' + field('chain'));
				if (field('done') !== '') sections.push('## 已完成\n' + split(args.done));
				if (field('todo') !== '') sections.push('## 未完成\n' + split(args.todo));
				if (field('decision') !== '') sections.push('## 关键决策\n' + field('decision'));
				if (field('pitfalls') !== '') sections.push('## 坑与纪律\n' + field('pitfalls'));
				if (field('blocker') !== '') sections.push('## 卡点\n' + field('blocker'));
				if (field('next') !== '') sections.push('## 下一步\n' + field('next'));
				if (field('body') !== '') sections.push('## 补充\n' + field('body'));
				await writeText(file, sections.filter((s) => s !== '').join('\n') + '\n');
				return '已写交接单 ' + file;
			},
		});

		scoped.tools.register({
			name: 'memory_review',
			description:
				'列出待确认的记忆候选（dream 产出），或对某条候选做采纳/丢弃。采纳后进入正式知识库，丢弃后归档。',
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['list', 'accept', 'reject'], description: '列表、采纳、丢弃。' },
					name: { type: 'string', description: 'accept/reject 时的文件名（不含 .md）。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args) => {
				const action = String(args?.action ?? 'list');
				const root = globalMemoryRoot();
				if (action === 'list') {
					// Same reader the badge and the HTML viewer use, so all three always
					// agree on what is pending and how it summarises.
					const all = await listCandidates(root, Number(readVolatile(pluginConfig?.candidateTtlDays, 30)));
					if (all.length === 0) return '没有待确认的候选。';
					const labelOf = (t) => t === 'idea' ? '脑洞' : t === 'mistake' ? '错误模式' : '方法论';
					const rootDir = globalMemoryRoot();
					return [
						'待确认候选 ' + String(all.length) + ' 条',
						'',
						...all.map((c) => '[' + labelOf(c.type) + '] ' + c.title + '  （' + c.date + '）'
							+ '\n  ' + String(c.insight ?? '').slice(0, 200)
							+ '\n  → 采纳：memory_review action=accept name=' + c.name
							+ '\n  → 丢弃：memory_review action=reject name=' + c.name),
					].join('\n\n');
				}
				const name = String(args?.name ?? '').trim();
				if (name === '') return '请给出 name。';
				for (const dir of ['principles', 'errors', 'ideas']) {
					const file = path.join(root, dir, name + '.md');
					const body = await readText(file);
					if (body === undefined) continue;
					if (action === 'accept') {
						await writeText(file, body.replace(/^- 状态：候选.*$/m, '- 状态：已确认'));
						return '已采纳：' + name + '。它现在算正式知识，memory_query 会带出来。';
					}
					const archive = path.join(root, 'archive', 'rejected');
					await fs.mkdir(archive, { recursive: true });
					await fs.rename(file, path.join(archive, name + '.md'));
					return '已丢弃并归档：' + name + '。';
				}
				return '找不到候选 ' + name + '。';
			},
		});

		scoped.tools.register({
			name: 'memory_progress',
			description:
				'长任务中途记录进度，防止上下文压缩丢信息。' +
				'何时写：任务在本会话已跨多个阶段且还要继续，下轮接着干需要知道「做到哪/发现什么/下一步」时写一条。' +
				'何时不写：一轮能完成的小事、只是聊天查资料、内容已在回复正文讲清且下轮无需回溯。' +
				'写法：一句话讲清「做完什么/发现什么/下一步」，一条只记一件事，不写长篇。' +
				'不是交接单：进度可多条按时间追加；交接单是阶段成果，一个会话只有一张。' +
				'不参与 dream 统计，不注入提示词。',
			parameters: {
				type: 'object',
				properties: {
					action: { type: 'string', enum: ['write', 'list', 'read'], description: '写、列、读。' },
					note: { type: 'string', description: '进度要点，写清做完了什么、发现了什么、下一步是什么。' },
					tag: { type: 'string', description: '可选标签，如「发布V5」「文档核验」，便于检索。' },
					name: { type: 'string', description: 'read 时指定文件名。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const ownId = String(exec?.agent?.session?.id ?? 'unknown').replace(/[\\/:*?"<>|]/g, '_');
				// Reading another session's progress is the point of keeping it: after a
				// crash or in a new session, "where did I leave off" lives in the previous
				// session's directory. Session titles change; ids do not.
				const wantSession = String(args?.session ?? '').trim().replace(/[\\/:*?"<>|]/g, '_');
				const sessionId = wantSession === '' ? ownId : wantSession;
				const dir = path.join(globalMemoryRoot(), 'progress', sessionId);
				const action = String(args?.action ?? 'list');
				if (wantSession !== '' && action !== 'write') {
					const exists = await fs.access(dir).then(() => true).catch(() => false);
					if (!exists) {
						const all = await fs.readdir(path.join(globalMemoryRoot(), 'progress')).catch(() => []);
						return '找不到会话 ' + wantSession + ' 的进度。现有会话目录：\n' + all.slice(0, 20).join('\n');
					}
				}
				let names = [];
				try {
					names = (await fs.readdir(dir)).filter((n) => n.endsWith('.md')).sort();
				} catch {
					names = [];
				}
				if (action === 'list') {
					if (names.length === 0) return '没有进度日志。';
					return names.map((n) => '- ' + n).join('\n');
				}
				if (action === 'read') {
					const name = String(args?.name ?? '').trim();
					if (name === '') return '请给出 name。';
					const body = await readText(path.join(dir, name.endsWith('.md') ? name : name + '.md'));
					return body ?? ('找不到 ' + name + '。');
				}
				const note = String(args?.note ?? '').trim();
				if (note === '') return 'note 为空，未写入。';
				const at = new Date();
				const stamp = at.toISOString().replace(/[:.]/g, '-');
				const file = path.join(dir, stamp + '.md');
				const tag = String(args?.tag ?? '').trim();
				await writeText(file, [
					'# 进度 ' + stamp,
					'',
					'- 时间：' + at.toISOString(),
					tag === '' ? '' : '- 标签：' + tag,
					'- 会话：' + sessionId,
					'',
					note,
					'',
				].filter((s) => s !== '').join('\n'));
				// 同步更新汇总索引。失败不影响写入——索引是派生数据，
				// 下次查询发现对不上会重建。这里吞掉异常是对的：
				// 为了「索引没更新」而让「进度没写进去」失败是本末倒置。
				try {
					const rel = sessionId + '/' + stamp + '.md';
					await appendProgressIndex(globalMemoryRoot(), parseProgressEntry(
						await readText(file) ?? '', sessionId, rel,
					));
				} catch { /* 索引失败不影响主流程 */ }
				return '已记录进度：progress/' + sessionId + '/' + stamp + '.md';
			},
		});

		scoped.tools.register({
			name: 'memory_dream',
			description:
				'把一次会话的沉淀写成方法论或脑洞。先读会话摘要，再产出 1-3 条候选，由用户决定是否保留。不做则返回空。',
			parameters: {
				type: 'object',
				properties: {
					kind: {
						type: 'string',
						enum: ['principle', 'mistake', 'idea'],
						description: 'principle=方法论，mistake=错误模式（反复犯的错背后的元规律），idea=发散脑洞。',
					},
					pattern: { type: 'string', description: 'mistake 专用：反复出现的环节是什么。' },
					intercept: { type: 'string', description: 'mistake 专用：什么信号出现时该停手。' },
					title: { type: 'string', description: '候选标题。' },
					body: { type: 'string', description: '候选内容，结论式，不超过 300 字。' },
					scope: { type: 'string', description: 'source 说明，如 session id。' },
				},
				required: ['kind', 'title', 'body'],
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const rawKind = String(args?.kind ?? 'principle');
				const kind = rawKind === 'idea' ? 'idea' : rawKind === 'mistake' ? 'mistake' : 'principle';
				if (kind === 'idea' && !readVolatile(config?.ideas, false)) {
					return '脑洞开关未开启，未写入。';
				}
				if (!readVolatile(config?.dream, false)) return 'dream 开关未开启，未写入。';
				const title = String(args?.title ?? '').trim();
				const body = String(args?.body ?? '').trim();
				if (title === '' || body === '') return '标题或内容为空。';
				if (body.length > 300) return '内容 ' + String(body.length) + ' 字，超过 300 字上限。';

				const dirName = kind === 'idea' ? 'ideas' : kind === 'mistake' ? 'errors' : 'principles';
				const dir = path.join(globalMemoryRoot(), dirName);
				const slug = title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40);
				const file = path.join(dir, slug + '.md');
				const date = new Date().toISOString().slice(0, 10);
				const label = kind === 'idea' ? '脑洞' : kind === 'mistake' ? '错误模式' : '方法论';
				const parts = [
					'# ' + title,
					'',
					'- 类型：' + label,
					'- 生成：' + date,
					'- 来源：' + (String(args?.scope ?? '').trim() || String(exec?.agent?.session?.id ?? '未知')),
					'- 状态：候选（待确认）',
					'',
					'## 洞察',
					'',
					body,
					'',
				];
				const pattern = String(args?.pattern ?? '').trim();
				const intercept = String(args?.intercept ?? '').trim();
				if (kind === 'mistake' && pattern !== '') parts.push('## 反复出现的环节', '', pattern, '');
				if (kind === 'mistake' && intercept !== '') parts.push('## 拦截动作', '', intercept, '');
				const bodyText = parts.join('\n');
				await writeText(file, bodyText);
				// Session bookkeeping lives under its own key: mixing it into the top
				// level made dream.state.json unreadable and let stale session ids pile
				// up next to real fields like lastRunAt.
				const state = await readDreamState();
				const key = String(exec?.agent?.session?.id ?? '');
				if (key !== '') {
					state.sessions = state.sessions ?? {};
					state.sessions[key] = { ...(state.sessions[key] ?? {}), lastDreamAt: Date.now() };
					// Keep the map from growing forever across discarded sessions.
					const ids = Object.keys(state.sessions);
					if (ids.length > 20) {
						for (const old of ids.slice(0, ids.length - 20)) delete state.sessions[old];
					}
					await writeDreamState(state);
				}
				return '已写入 ' + dirName + '/' + slug + '.md（候选，待确认）。';
			},
		});

		scoped.tools.register({
			name: 'memory_recall',
			description: '（兼容旧接口）检索当前工作区账本。',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: '关键词。' },
					topic: { type: 'string', description: '只查某个主题。' },
					workspace: { type: 'string', description: '工作区名称或路径。不传则查当前工作区。名称见 workspaces/INDEX.md。' },
					includeTentative: { type: 'boolean', description: '是否含待确认，默认含。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const sessionCwd = exec?.agent?.session?.header?.cwd;
				// Default to the session's own workspace; an explicit name lets the model
				// reach another project's ledger after reading workspaces/INDEX.md,
				// instead of being locked out of every ledger but its own.
				const wanted = String(args?.workspace ?? '').trim();
				let cwd = sessionCwd;
				if (wanted !== '') {
					const resolved = await resolveWorkspace(wanted);
					if (resolved === undefined) return '找不到工作区「' + wanted + '」。现有工作区见 ' + path.join(globalMemoryRoot(), 'workspaces', 'INDEX.md');
					cwd = resolved;
				}
				if (typeof cwd !== 'string' || cwd === '') return '当前会话没有工作区路径，请用 workspace 参数指定一个工作区。';
				const records = await readLedger(cwd);
				const all = [...records.values()].filter((r) => r.status === 'active');
				if (all.length === 0) return '工作区 ' + cwd + ' 的断言账本还是空的。';
				const query = String(args?.query ?? '').trim().toLowerCase();
				const topic = String(args?.topic ?? '').trim();
				const withTentative = args?.includeTentative !== false;
				// Log every lookup: query, scope, and how many came back. Without this
				// there is no way to see whether retrieval works — the hits counter
				// only proves a record was returned, not what was asked for.
				const traceLookup = async (hits) => {
					try {
						await fs.appendFile(
							path.join(globalMemoryRoot(), 'search-trace.jsonl'),
							JSON.stringify({ at: Date.now(), tool: 'memory_recall', query: String(args?.query ?? ''), workspace: path.basename(cwd), topic: String(args?.topic ?? ''), hits }) + '\n',
							'utf8',
						);
					} catch {
						// tracing must never break the lookup it observes
					}
				};
				// Score instead of filter. A plain substring test failed on the exact
				// case that matters: querying "zstd" did not find a claim written as
				// "session.v4.jsonl.zstd" because punctuation split the term, and
				// querying "宝石" missed claims that only said "钻石". Bigram overlap
				// tolerates both, and ranking lets the best few surface instead of
				// dumping everything that touched a common character.
				const scored = [];
				for (const r of all) {
					if (!withTentative && r.confidence !== 'confirmed') continue;
					if (topic !== '' && r.topic !== topic) continue;
					if (query === '') {
						scored.push({ r, score: 1 });
						continue;
					}
					const claim = String(r.claim ?? '').toLowerCase();
					const tp = String(r.topic ?? '').toLowerCase();
					// A multi-word query must not be scored as one bigram string: "项目 评分"
					// then matches neither word well. Score each term and keep the best.
					const terms = query.split(/[\s,，、]+/).filter((x) => x !== '');
					// 完全包含时给 1.0 是旧做法，`retrieve.mjs` 的头注释批判过它：
					// 「两字词对任何含该词的条目都接近满分，等于没有排序」。
					// 这里保留「包含即高分」，但必须过长度比——
					// 否则一条无关长条目只因含某个子串就拿满分
					// （实测 query='旧值' 打到一条不相干长条目，score=1.000）。
					const containsFull = claim.includes(query) || tp.includes(query);
					// 短查询被长条目包含时不给满分，按长度比折算。
					// 这里的 `similarityOf` 就是 `similarityBounded`（导入时重命名）。
					// 曾经写成裸的 `similarityBounded`，而它没被导入——
					// 任何带非空 query 的 memory_recall 都会抛 ReferenceError。
					const ratioOk = similarityOf(query, claim) > 0
						|| similarityOf(query, tp) > 0;
					let s = containsFull && ratioOk ? 1 : 0;
					for (const term of terms) {
						const t = Math.max(
							similarityOf(term, claim),
							similarityOf(term, tp) * 0.8,
							claim.includes(term) || tp.includes(term) ? 0.9 : 0,
						);
						if (t > s) s = t;
					}
					if (s >= 0.4) scored.push({ r, score: s });
				}
				scored.sort((a, b) => b.score - a.score);
				const hits = scored.map((x) => x.r);
				await traceLookup(hits.length);
				if (hits.length === 0) {
					return '没有匹配。现有主题：' + [...new Set(all.map((r) => r.topic))].join('、');
				}
				// Record that these were actually retrieved. Without this the hits/
				// lastHitAt fields stay at zero forever and nothing can tell a
				// frequently useful assertion from one nobody ever reads.
				// Fire-and-forget: a failed write must not lose the answer.
				const nowHit = Date.now();
				for (const r of hits.slice(0, 20)) {
					await appendClaim(cwd, { id: r.id, hits: Number(r.hits ?? 0) + 1, lastHitAt: nowHit }).catch(() => {});
				}
				// 位置类断言可能已经漂了：文件改过就标出来，并说明怎么确认。
				// 只标注不拦截——mtime 变化不等于位置真的变了（可能只是加了几行数据），
				// 一律拦截会让每次改文件都触发一轮无用确认。
				const blocks = [];
				for (const r of hits.slice(0, 20)) {
					const mark = r.confidence === 'confirmed' ? '' : '[待确认] ';
					let line = mark + String(r.claim) + '\n  主题 ' + String(r.topic) + ' · ' + String(r.source ?? '无来源') + ' · ' + String(r.id);
					const stale = await checkLocate(r);
					if (stale !== undefined) {
						line += '\n  ⚠ 位置可能已失效（' + stale.why + '）';
						line += '\n     确认方式：读 ' + stale.file + ' 看是否仍是这个位置，确认后调 memory_confirm(id=\'' + String(r.id) + '\', verdict=\'' + 'confirmed' + '\') 刷新';
					}
					blocks.push(line);
				}
				return blocks.join('\n\n');
			},
		});

		scoped.tools.register({
			name: 'memory_confirm',
			description: '把待确认断言标为已确认或已作废。',
			parameters: {
				type: 'object',
				properties: {
					id: { type: 'string', description: '断言 id；省略则列出待确认。' },
					verdict: { type: 'string', enum: ['confirmed', 'refuted'], description: '确认或作废。' },
				},
				additionalProperties: false,
			},
			output: {
				schema: { type: 'string' },
				render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
			},
			execute: async (args, exec) => {
				const cwd = exec?.agent?.session?.header?.cwd;
				if (typeof cwd !== 'string') return '当前会话没有工作区路径。';
				const records = await readLedger(cwd);
				const id = String(args?.id ?? '').trim();
				if (id === '') {
					const pending = [...records.values()].filter((r) => r.status === 'active' && r.confidence === 'tentative');
					if (pending.length === 0) return '没有待确认的断言。';
					return pending.map((r) => String(r.id) + '  ' + String(r.claim)).join('\n');
				}
				const target = records.get(id);
				if (target === undefined) return '找不到断言 ' + id + '。';
				const verdict = args?.verdict === 'refuted' ? 'refuted' : 'confirmed';
				const patch = verdict === 'refuted'
					? { id, status: 'refuted', at: Date.now() }
					: { id, confidence: 'confirmed', status: 'active', at: Date.now() };
				// 位置类断言被确认时顺手刷新 mtime：使用者刚核对过实际位置，
				// 这条就又新鲜了，不会因为同一次文件改动反复报失效。
				if (verdict === 'confirmed' && target.locates !== undefined && typeof target.locates.file === 'string') {
					const lst = await fs.stat(target.locates.file).catch(() => null);
					if (lst !== null) {
						patch.locates = { file: target.locates.file, mtime: Math.round(lst.mtimeMs), size: lst.size };
					}
				}
				await appendClaim(cwd, patch);
				return '断言 ' + id + ' 已标为 ' + verdict + '。'
					+ (patch.locates !== undefined ? '位置时间戳已刷新。' : '');
			},
		});
	});

	// HTTP endpoints for the session badge and the candidate viewer.
	//
	// Route service is `webServer` (package dsh-host-webserver), registered via
	// webServer.register({ kind: 'exact', path, resource }). A resource receives a
	// Fetch Request and returns a Fetch Response — NOT an Express-style handler
	// returning {status, body}, which is what silently produced 404s before.	// HTTP endpoints for the session badge and the candidate viewer.
	//
	// Mounted through connection.fetch, NOT webServer.register: everything under
	// /api is served by the API transport, which requires an authenticated peer.
	// Registering at the webServer layer produced 401 unauthorized on every call.
	// HTTP API for the badge, mounted the way dsh-our-free-model does it.
	//
	// Two traps that plugin documents and I walked into:
	//   1. `ctx.get('webServer')` at apply time answers undefined — the browser half
	//      publishes it later. `ctx.inject(['webServer'], cb)` pends until it exists.
	//   2. The route needs `handler(req, res)` (node:http), not `resource(request)`
	//      returning a Response. Registering a resource at the webServer layer makes
	//      every call 404.
	ctx.inject(['webServer'], (scoped) => {
		const server = scoped.webServer;
		if (server === undefined || typeof server.register !== 'function') {
			void trace('webServer unavailable; HTTP API disabled');
			return;
		}

		// 走 webserver 自带的授权（route.auth: 'required'，这是默认值）。
		// 原来这里手写 connection.admit(req) 做浏览器会话栅栏——新版 DSH 的
		// Cordis 会在未声明 inject 的服务上抛
		// 「cannot get property \"connection.authentication\" without inject」，
		// 于是每个请求都被 catch 成 503、面板与开关全灭（实测 trace 146 次）。
		// 现在权限判断由 webserver/authorize 统一做：未认证的请求在到达 handler
		// 前就被拒掉，handler 里不用再判。

		const sendJson = (res, value, status) => {
			const body = JSON.stringify(value);
			res.writeHead(status ?? 200, {
				'content-type': 'application/json; charset=utf-8',
				'content-length': String(Buffer.byteLength(body)),
				'cache-control': 'no-store',
			});
			res.end(body);
		};

		const readBody = (req) => new Promise((resolve) => {
			const chunks = [];
			let size = 0;
			req.on('data', (chunk) => {
				size += chunk.length;
				if (size > 1024 * 1024) { req.destroy(); resolve(undefined); return; }
				chunks.push(chunk);
			});
			req.on('end', () => {
				try {
					resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')));
				} catch {
					resolve(undefined);
				}
			});
			req.on('error', () => resolve(undefined));
		});

		scoped.effect(() => server.register({
			kind: 'prefix',
			path: '/api/dsh-brain',
			auth: 'required',
			handler: async (req, res) => {
				const url = new URL(req.url ?? '/', 'http://dsh.invalid');
				const route = url.pathname.slice('/api/dsh-brain'.length) || '/';
				// 所有路由共用的记忆根。
				// 之前 /status 直接引用 root 但 handler 里没声明，
				// 导致面板每次轮询都抛 ReferenceError。
				const root = globalMemoryRoot();

				try {
					if (route === '/status' && req.method === 'GET') {
						// Every provider this host has registered, with every model each
						// one offers. Without this the settings page can only show the
						// single model currently configured.
						let models = [];
						try {
							// listProviders, not providers: the runtime exposes the former and has
							// no such method as the latter, so the old call threw and the model
							// list fell back to the single configured entry.
							// Adapters register asynchronously (the runtime yields while wiring
							// routes), so a request that lands early sees an empty registry and
							// the panel falls back to showing one model. Wait briefly instead.
							let providerList = [];
							if (llmService !== undefined && typeof llmService.listProviders === 'function') {
								for (let attempt = 0; attempt < 6; attempt++) {
									providerList = llmService.listProviders();
									if (providerList.length > 0) break;
									await new Promise((r) => setTimeout(r, 500));
								}
							}
							if (providerList.length > 0) {
								for (const p of providerList) {
									// A provider can be listed but have no usable adapter; log it
									// rather than silently contributing zero models, which is what
									// made the whole list look empty.
									let list = [];
									try {
										list = await llmService.listModels(p.id);
									} catch (error) {
										await trace('listModels failed for ' + String(p.id) + ': ' + String((error && error.message) || error));
									}
									for (const m of Array.isArray(list) ? list : []) {
										models.push({
											provider: String(p.id ?? p.name ?? ''),
											model: String(m?.id ?? m?.name ?? m ?? ''),
											name: String(m?.name ?? m?.id ?? ''),
										});
									}
								}
							}
						} catch (error) {
							await trace('model list failed: ' + String((error && error.message) || error));
						}
						if (models.length === 0) {
							const fb = (await dreamTarget().catch(() => undefined)) ?? { provider: 'auto', model: 'auto' };
							models = [{
								provider: fb.provider,
								model: fb.model,
							}];
						}
						const candidates = await listCandidates(root, Number(readVolatile(pluginConfig?.candidateTtlDays, 30))).catch(() => []);
						const usage = await readUsage(path.join(root, 'dream-usage.jsonl'));
						sendJson(res, {
							pending: candidates.length,
							items: candidates.map((c) => ({
								name: c.name,
								title: c.title,
								type: c.type,
								date: c.date,
								mtime: c.mtime,
								scope: c.scope,
								// Full text: the panel truncates for display and expands on click.
								insight: String(c.insight ?? ''),
								body: String(c.body ?? ''),
								file: c.file,
								dir: c.dir,
							})),
							models,
							usage: {
								runs: usage.runs,
								input: usage.input,
								output: usage.output,
								cacheRead: usage.cacheRead,
								total: usage.total,
								dream: usage.dream,
								reflect: usage.reflect,
								abstract: usage.abstract,
								inject: usage.inject,
								legacy: usage.legacy,
							},
						});
						return;
					}

					// Recent output regardless of status: with autoAccept on, the queue is
					// always empty, so the panel needs this to show what was produced.
					if (route === '/recent' && req.method === 'GET') {
						const days = Math.max(1, Number(readVolatile(config?.recentDays, 7)));
						const since = Date.now() - days * 86_400_000;
						const items = [];
						for (const dir of ['principles', 'errors', 'ideas']) {
							let names = [];
							try {
								names = (await fs.readdir(path.join(root, dir))).filter((n) => n.endsWith('.md') && n !== 'INDEX.md');
							} catch {
								continue;
							}
							for (const n of names) {
								const full = path.join(root, dir, n);
								const st = await fs.stat(full).catch(() => undefined);
								if (st === undefined || st.mtimeMs < since) continue;
								const body = await readText(full);
								if (body === undefined) continue;
								// Reflection rewrites old entries in place, which bumps mtime
								// and made every tidy-up look like fresh output. An entry it
								// touched carries a 整理 stamp and belongs in the reflection
								// view, not here.
								if (/^- 整理：/m.test(body)) continue;
								const title = (body.match(/^# (.+)$/m) || [])[1]?.trim() ?? n;
								const status = body.includes('已确认') ? '已确认' : body.includes('状态：候选') ? '候选' : '—';
								const scope = (body.match(/^- 针对：(.+)$/m) || [])[1]?.trim() ?? '';
								const insight = (body.match(/## 洞察[\s\n]+([\s\S]*?)(?:\n## |\s*$)/) || [])[1]?.trim() ?? '';
								items.push({
									name: n.replace(/\.md$/, ''), dir, title, status, scope,
									mtime: st.mtimeMs,
									// Full text: the panel truncates for the card and the
									// 「看全文」button shows this without a second request.
									insight,
									body,
									file: n,
								});
							}
						}
						items.sort((a, b) => b.mtime - a.mtime);
						sendJson(res, { days, total: items.length, items: items.slice(0, 100) });
						return;
					}

					// Undo the latest reflection batch from the panel.
					// Run one reflection pass through the live host. Exists so the whole
					// path — model call, parsing, file edits — can be exercised from a
					// terminal without going through the command palette.
					// Force one dream pass, ignoring the idle/importance gates. Same role as
					// reflect-run: exercise the model path from a terminal without waiting
					// for the poller to decide conditions are right.
					if (route === '/dream-run' && req.method === 'POST') {
						const info = await computeImportance(Date.now());
						const written = await runDream({ claims: info.claims, since: info.since });
						sendJson(res, { ok: true, written }, 200);
						return;
					}

					if (route === '/reflect-run' && req.method === 'POST') {
						const applied = await runReflection();
						sendJson(res, { ok: true, applied }, 200);
						return;
					}

					if (route === '/reflect-undo' && req.method === 'POST') {
						const r = await undoReflection();
						sendJson(res, { ok: r.ok, undone: r.undone, note: r.note }, r.ok ? 200 : 409);
						return;
					}

					// What reflection has actually done, newest first. The log is the only
					// record of automatic edits, so the panel reads it directly.
					// 提炼记账的可观测面。
					//
					// 为什么必须有这个接口：review-log.jsonl 之前只写不读，
					// M6 的设计目的（能看出产出率、能区分「没调用」和「调用了但 0 产出」）
					// 就只停留在代码里，人看不到。一个没人看的账本等于没有。
					if (route === '/extract-log' && req.method === 'GET') {
						// 全量读：total 和 summary 的口径必须是整个账本，不能是截断窗口。
						// 之前传 limit:200，total 报的永远是 ≤200，记录一多口径就漂了。
						const all = await readReviewLog(root).catch(() => []);
						const stats = summarize(all);
						// 提炼的 token 消耗在 dream-usage.jsonl 里（kind:'extract'）。
						// 单独算一份给面板：原来面板只有质量（产出几条），没有成本，
						// 想判断「这个模型跑提炼值不值」时无从下手。
						const usageAll = await readUsage(path.join(root, 'dream-usage.jsonl')).catch(() => undefined);
						// v6：外部提炼链路已删，改成统计「注入重排」和「写入」。
						// 两者都不和 dream 混：注入跟用户提问的节奏走，
						// dream 跟定时任务走，混在一起就分不清哪笔钱花在了哪。
						const rows = usageAll?.records ?? [];
						const injectRows = rows.filter((r) => r.kind === 'inject');
						const writeRows = rows.filter((r) => r.kind === 'write');
						const sum = (k, ls) => ls.reduce((a, r) => a + (Number(r[k]) || 0), 0);
						const cost = {
							inject: {
								runs: injectRows.length,
								calls: sum('calls', injectRows),
								inputTokens: sum('inputTokens', injectRows),
								outputTokens: sum('outputTokens', injectRows),
								totalTokens: sum('totalTokens', injectRows),
								hits: sum('hits', injectRows),
								// 平均每次重排多少 token：判断成本是否失控的直接指标
								avgTokensPerRun: injectRows.length > 0
									? Math.round(sum('totalTokens', injectRows) / injectRows.length) : 0,
							},
							write: {
								runs: writeRows.length,
								chars: sum('chars', writeRows),
								withWhen: writeRows.filter((r) => r.hasWhen === true).length,
								supersedes: writeRows.filter((r) => r.isSupersede === true).length,
							},
						};
						sendJson(res, {
							total: all.length,
							// 只有 items 截断：面板不需要一次渲染几千条
							items: all.slice(-50).reverse(),
							summary: stats,
							cost,
						}, 200);
						return;
					}

					if (route === '/reflect-log' && req.method === 'GET') {
						const raw = await readText(path.join(root, 'reflect.log.jsonl'));
						const rows = [];
						if (raw !== undefined) {
							for (const line of raw.split('\n')) {
								const t = line.trim();
								if (t === '') continue;
								try {
									const o = JSON.parse(t);
									rows.push({
										at: Number(o.at ?? 0),
										op: String(o.op ?? ''),
										note: String(o.note ?? ''),
										canUndo: o.undo !== undefined,
									});
								} catch {
									continue;
								}
							}
						}
						rows.sort((a, b) => b.at - a.at);
						sendJson(res, { total: rows.length, items: rows.slice(0, 200) });
						return;
					}

					if (route === '/review' && req.method === 'POST') {
						const payload = await readBody(req);
						if (payload === undefined) { sendJson(res, { ok: false, error: 'invalid body' }, 400); return; }
						const action = String(payload.action ?? '');
						// One name or many: the panel needs batch, the single-click path
						// keeps working unchanged.
						const names = Array.isArray(payload.names)
							? payload.names.map((n) => String(n ?? '').trim()).filter((n) => n !== '')
							: [String(payload.name ?? '').trim()].filter((n) => n !== '');
						if (names.length === 0 || (action !== 'accept' && action !== 'reject')) {
							sendJson(res, { ok: false, error: 'bad request' }, 400);
							return;
						}
						const done = await reviewMany(root, names, action);
						sendJson(res, { ok: true, changed: done, asked: names.length }, 200);
						return;
					}

					sendJson(res, { ok: false, error: 'not found' }, 404);
				} catch (error) {
					void trace('api error: ' + String((error && error.stack) || error));
					sendJson(res, { ok: false, error: String((error && error.message) || error) }, 500);
				}
			},
		}), 'dsh-brain: api route');
		void trace('HTTP API mounted at /api/dsh-brain');
	});

	// Keep a disk-side digest current even when the host process predates this
	// code: pending candidates must never be invisible while the badge is stale.

	ctx.inject(['commands'], (scoped) => {
		scoped.commands.register({
			definitionId: 'brain',
			name: 'memory',
			description: '查看分层记忆状态',
			input: { hint: '[refresh|dream|dream run|dream reset|reflect|reflect undo|sections|migrate]' },
			handler: async ({ rawInput }) => {
				const token = String(rawInput ?? '').trim().toLowerCase();
				if (token === 'migrate' || token === '迁移' || token === '迁移记忆') {
					return {
						kind: 'success',
						text: '记忆迁移流程保存在 skills/记忆迁移/SKILL.md。\n\n命令的输出进不了模型上下文，所以要让模型执行，请在会话里说：\n\n    按记忆迁移流程做\n\n模型会读那份流程，然后一步步带你搬迁。',
					};
				}
				if (token === 'sections' || token === '章节') {
					const root2 = globalMemoryRoot();
					const prof = await readText(path.join(root2, 'identity', 'PROFILE.md'));
					const sections = prof !== undefined ? listSections(prof) : [];
					const raw = await readText(path.join(root2, 'identity', 'section-miss.jsonl'));
					const misses = [];
					if (raw !== undefined) {
						for (const line of raw.split('\n')) {
							if (line.trim() === '') continue;
							try { misses.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
						}
					}
					const out = ['用户档案章节', ''];
					out.push('现有 ' + String(sections.length) + ' 节：' + (sections.length > 0 ? sections.join('、') : '（无）'));
					if (misses.length === 0) {
						out.push('', '还没有认领失败的记录。');
						return { kind: 'success', text: out.join('\n') };
					}
					const counts = new Map();
					for (const m of misses) counts.set(m.want, (counts.get(m.want) || 0) + 1);
					const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
					out.push('', '认领失败 ' + String(misses.length) + ' 次，按目标章节聚合：');
					for (const [k, v] of ranked.slice(0, 10)) {
						out.push('  ' + String(v) + ' 次 | ' + k);
					}
					const lacks = ranked.filter(([k, v]) => v >= 3 && k !== '(未指明)');
					if (lacks.length > 0) {
						out.push('', '⚠ 以下章节被反复认领但不存在，可能该建了：');
						for (const [k, v] of lacks) out.push('  ' + k + '（' + String(v) + ' 次）');
					}
					return { kind: 'success', text: out.join('\n') };
				}
				if (token === 'refresh') {
					await refreshSection();
					return { kind: 'success', text: '已刷新注入缓存，当前 ' + String(currentSection.length) + ' 字符。' };
				}
				if (token === 'reflect undo' || token === '自省回滚') {
					const r = await undoReflection();
					if (!r.ok) return { kind: 'error', text: '回滚未完成：' + (r.note || '未知原因') };
					return { kind: 'success', text: '已回滚最近一批自省：还原了 ' + String(r.undone) + ' 项。' };
				}
				if (token === 'reflect' || token === '自省') {
					lastReflectResult = { kind: 'none', note: '' };
					await runReflection();
					const r = lastReflectResult;
					const header = {
						done: '自省完成',
						clean: '自省完成',
						skip: '自省跳过',
						error: '自省失败',
					}[r.kind] ?? '自省';
					const tail = r.kind === 'done' ? '日志在 memory/reflect.log.jsonl。' : '';
					return {
						kind: r.kind === 'error' ? 'error' : 'success',
						text: header + '：' + r.note + (tail === '' ? '' : ' ' + tail),
					};
				}
				if (token === 'dream reset' || token === 'dream-reset') {
					const st = await readDreamState();
					delete st.lastRunAt;
					delete st.lastImportance;
					await writeDreamState(st);
					await trace('manual reset: lastRunAt/lastImportance cleared');
					return { kind: 'success', text: '已重置 dream 水位（lastRunAt 与 lastImportance 已清除），下一轮轮询会重新判定。' };
				}
				// Manual run: no idle, importance or claim-count gates. Those exist so the
				// poller does not interrupt the user; when the user asks explicitly there
				// is nothing to protect them from. Same code path as the poller otherwise.
				if (token === 'dream run' || token === 'dream-run' || token === '跑dream' || token === '跑梦') {
					const info = await computeImportance(Date.now());
					const before = info.total;
					const written = await runDream({ claims: info.claims, since: info.since });
					// A manual run advances the watermark unconditionally. The poller
					// deliberately holds it back when nothing was produced so a failed
					// call retries; but a manual run is the user asserting "I looked at
					// this window" — leaving it frozen would make the importance figure
					// never move and every manual run re-read the same backlog.
					const after = await readDreamState();
					after.lastRunAt = Date.now();
					after.lastImportance = before;
					await writeDreamState(after);
					await trace('manual dream run: watermark advanced, written=' + String(written));
					return {
						kind: 'success',
						text: written === 0
							? '手动跑完一轮 dream：没有产出候选，水位已推进（重要性归零）。'
							: '手动跑完一轮 dream：产出 ' + String(written) + ' 条候选，水位已推进。去「记忆」面板审批。',
					};
				}

				if (token === 'dream') {
					const now = Date.now();
					const idleMs = Number(readVolatile(config?.idleMinutes, 10)) * 60_000;
					const idleFor = Math.round((now - lastActivityAt) / 60_000);
					// Same function the poller uses, so this panel can never disagree
					// with the decision it claims to explain.
					const info = await computeImportance(now);
					const { claims, changed, total, lastRunAt: lastRun } = info;
					const dt = await dreamTarget().catch(() => undefined);
					const claimScore = info.claimScore;
					const editScore = info.editScore;
					const threshold = Number(readVolatile(config?.importanceThreshold, 50));
					const usage = await readUsage(path.join(globalMemoryRoot(), 'dream-usage.jsonl'));
					const ok = (v) => (v ? '✓' : '✗');
					// 和真正跑 dream 时用同一套算法，否则面板会和实际决策打架。
					const minClaims = Number(readVolatile(config?.dreamMinClaims, 3));
					const gateDigest = await collectSessionDigest(globalMemoryRoot(), info.since, 100)
						.catch(() => ({ rows: [] }));
					const sessionCount = (gateDigest.rows ?? []).length;
					const material = claims.length + sessionCount;
					return {
						kind: 'success',
						text: [
							'Dream 状态',
							'',
							ok(readVolatile(config?.enabled, true) && readVolatile(config?.dream, false)) + ' 开关：' + (readVolatile(config?.dream, false) ? '开' : '关'),
							ok(idleFor * 60_000 >= idleMs) + ' 空闲：' + String(idleFor) + ' 分钟 / 需要 ' + String(idleMs / 60_000) + ' 分钟',
							ok(total >= threshold) + ' 重要性：' + String(total) + ' / 阈值 ' + String(threshold) + '（断言 ' + String(claims.length) + ' 条 · 主题改动 ' + String(changed.topics) + '）',
							'  上次运行：' + (lastRun === 0 ? '从未' : Math.round((now - lastRun) / 60_000) + ' 分钟前'),
							'  窗口范围：' + (lastRun === 0 ? '最近 ' + String(Number(readVolatile(config?.activeWithinHours, 24))) + ' 小时' : '自上次运行至今'),
							// 这道门原来完全没显示：面板只报「重要性够不够」，
							// 于是出现「条件全 ✓ 但 dream 就是不跑」的假象。
							// 而且原料有两个来源（断言 + 会话），只报一个会让人误判。
							ok(material >= minClaims)
								+ ' 原料：' + String(material) + ' / 需要 ' + String(minClaims)
								+ '（断言 ' + String(claims.length) + ' + 会话 ' + String(sessionCount) + '）'
								+ (material < minClaims ? '  ← 卡在这一条' : ''),
							'',
							'轮询间隔：' + String(Number(readVolatile(config?.pollSeconds, 300))) + ' 秒',
							'模型：' + (dt ? dt.provider + ' / ' + dt.model : '无可用模型') + (String(readVolatile(config?.dreamProvider, '')) === '' ? '（自动）' : ''),
							'累计用量：' + String(usage.runs) + ' 次 / ' + String(usage.total) + ' tokens',
						].join('\n'),
					};
				}
				const count = async (dir) => {
					try {
						return (await fs.readdir(path.join(root, dir))).filter((n) => n.endsWith('.md')).length;
					} catch {
						return 0;
					}
				};
				return {
					kind: 'success',
					text: [
						'记忆根：' + root,
						'入口：' + manifestPath(),
						'注入：' + String(currentSection.length) + ' 字符（恒定）',
						'工作区详情 ' + String(await count('workspaces')) + ' · 技能 ' + String(await count('skills')) + ' · 原则 ' + String(await count('principles')) + ' · 交接 ' + String(await count('handoff')),
						await (async () => {
							const pending = await listCandidates(root, Number(readVolatile(pluginConfig?.candidateTtlDays, 30))).catch(() => []);
							return pending.length === 0
								? '待确认候选：0 条'
								: '待确认候选：' + String(pending.length) + ' 条（/memory dream 查看，或 memory_review list）';
						})(),
					].join('\n'),
				};
			},
		});
	});
}

// `connection` must be declared here, not only reached through ctx.inject: an
// undeclared dependency lets the plugin load before the API transport exists, and
// the /api routes then silently never register (observed as 404 with a valid cookie).
export const inject = ['systemPrompt', 'connection'];
