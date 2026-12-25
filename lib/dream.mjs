/**
 * Dream: out-of-band memory consolidation.
 *
 * Runs as an INDEPENDENT LLM call, never inside a user session. Reasons:
 *   - it must not pollute the working context
 *   - its cost must be attributable and bounded
 *   - its model choice must be independent of whichever session triggered it
 *
 * Input is the SETTLED memory layer (a few hundred KB), not session transcripts.
 * Raw transcripts are available through a bounded search tool only.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Only read settled memory; never walk session logs here. */
/**
 * Folders whose titles are always handed to the model as an index, never as
 * full text. The model decides what to read; re-reading every stored entry on
 * each run wasted most of the budget and still told it nothing new.
 */
const INDEX_PARTS = ['principles', 'errors', 'ideas', 'handoff', 'identity', 'skills', 'workspaces', 'imported'];

/**
 * Build a title index for the given folders.
 *
 * Two things this deliberately does NOT do: read file bodies, and respect the
 * `since` watermark. An entry written a month ago still matters when deciding
 * whether today's finding is a duplicate, and titles are cheap enough to send
 * every time.
 */
export async function collectTitleIndex(memoryRoot) {
	const out = [];
	for (const rel of INDEX_PARTS) {
		const dir = path.join(memoryRoot, rel);
		const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
		const titles = [];
		for (const e of entries) {
			// skills 是目录（<名字>/SKILL.md）。只收 isFile 会让技能段永远为空，
			// dream 看不到已有技能标题，就会重复产出跟技能撞车的条目。
			if (e.isDirectory() && !e.name.startsWith('.')) {
				const has = await fs.access(path.join(dir, e.name, 'SKILL.md')).then(() => true, () => false);
				if (has) titles.push(e.name);
				continue;
			}
			if (!e.isFile() || !e.name.endsWith('.md') || e.name === 'INDEX.md') continue;
			titles.push(e.name.slice(0, -3));
		}
		if (titles.length > 0) out.push({ dir: rel, titles: titles.sort() });
	}
	return out;
}

// `imported/` is deliberately absent: it holds the user's old memory as-is, and
// pulling those bodies in would re-read design docs and long notes on every run.
// It appears in the title index instead, so dream knows the material exists and
// can build on its titles without paying for the full text.
/**
 * 沉淀层目录。第三个元素是「配额占比」。
 *
 * errors 之前不在这个列表里，dream 从来看不到「为什么犯错」，
 * 只看得到「怎么做事」——训练数据严重偏向。
 *
 * 占比按层分配预算，而不是按目录顺序扫到哪算哪。
 * 实测：原来按顺序扫时 skills 吃掉 107/186 个名额，
 * errors 一条不进。按配额分配才能保证每层都有机会。
 */
const SETTLED_PARTS = [
	['workspaces/INDEX.md', 1, 0],   // 工作区清单必须全进，不占配额
	['skills', 2, 0.25],
	['identity', 2, 0.05],
	['principles', 2, 0.35],
	['errors', 2, 0.35],
];

async function walkMarkdown(dir, depth, out) {
	if (depth < 0) return;
	let entries = [];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await walkMarkdown(p, depth - 1, out);
		} else if (entry.name.endsWith('.md')) {
			out.push(p);
		}
	}
}

/**
 * Collect settled memory content up to a hard byte budget.
 *
 * The budget is the whole point: without it a long-lived install grows until
 * every dream costs a fortune, and nobody notices because it fails silently.
 */
/**
 * 会话摘要：把「哪些会话在时间窗内动过」做成一行一条，喂给 dream。
 *
 * 为什么需要：dream 原来只看 principles/errors/ideas 这些已经提炼过的条目，
 * 等于只整理结果、从不回看原料。一条当时没记下来的教训，永远进不了记忆。
 * Claude 的 Dreams 是 memory store + session transcripts 一起读的，这里补的就是后者。
 *
 * 只给摘要不给原文：948 个会话共 458MB，全塞进去不现实。
 * 模型看到「哪个会话在做什么」之后，可以在第二轮用 detail 机制要求具体某条的原文。
 */
export async function collectSessionDigest(memoryRoot, sinceMs, maxRows) {
	const dir = path.join(memoryRoot, 'sessions-index');
	const names = await fs.readdir(dir).catch(() => []);
	if (names.length === 0) return [];
	const rows = [];
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		const body = await fs.readFile(path.join(dir, name), 'utf8').catch(() => undefined);
		if (body === undefined) continue;
		let o;
		try { o = JSON.parse(body); } catch { continue; }
		// 用「最后活动时间」而不是「创建时间」。一个用了 10 天的长会话，
		// createdAt 还停在 10 天前，只按它过滤会把正在用的会话整个漏掉。
		// lastActiveAt 来自文件 mtime；老索引没有这个字段时退回 createdAt。
		const at = Number(o.lastActiveAt ?? o.createdAt ?? 0);
		if (!(at >= sinceMs)) continue;
		// 只要主会话。子 agent（delegationDepth > 0）的会话是派出去干活的一次性任务，
		// 产出已经汇进主会话，单独看只是碎片：本机 14 天内有 568 个 depth=1、77 个 depth=2，
		// 全算进来会把「19 个真人会话」报成 728 个。
		const depth = Number(o.delegationDepth ?? 0);
		if (depth > 0) continue;
		const turns = Number(o.turns ?? 0);
		// 1 轮 = 一问一答，没有可沉淀的东西。
		if (turns < 2) continue;
		const first = String((o.users ?? [])[0] ?? '').slice(0, 90);
		if (first === '') continue;
		rows.push({ at, created: Number(o.createdAt ?? 0), cwd: String(o.cwd ?? ''), turns, first, id: String(o.id ?? name) });
	}
	// 排序依据不是「谁最近」，而是「谁更可能有值得沉淀的东西」。
	// 纯按时间倒序会把昨天的琐碎会话排进来，把三周前那次关键讨论挤掉。
	// 轮数是最好的代理指标：1 轮的会话基本是一问一答，30 轮的才可能踩出坑。
	rows.sort((a, b) => {
		const scoreA = a.turns * 1000 + a.at / 1e8;
		const scoreB = b.turns * 1000 + b.at / 1e8;
		return scoreB - scoreA;
	});
	// 同时把「总共多少、给了多少」带回去，让调用方能告诉模型这不是全部。
	return { rows: rows.slice(0, maxRows), total: rows.length };
}

export async function collectSettledInput(memoryRoot, budgetBytes, sinceMs) {
	// 收集各层文件，带上它们属于哪一层。
	const byLayer = new Map();
	for (const [rel, depth, quota] of SETTLED_PARTS) {
		const p = path.join(memoryRoot, rel);
		const st = await fs.stat(p).catch(() => undefined);
		if (st === undefined) continue;
		const list = [];
		if (st.isFile()) list.push({ path: p, quota });
		else {
			const files = [];
			await walkMarkdown(p, depth, files);
			for (const f of files) list.push({ path: f, quota });
		}
		byLayer.set(rel, list);
	}

	// 每个文件都要 mtime：排序用它、标 fresh 也用它。
	const meta = new Map();
	for (const list of byLayer.values()) {
		for (const item of list) {
			const st = await fs.stat(item.path).catch(() => undefined);
			const size = st === undefined ? 0 : st.size;
			meta.set(item.path, {
				mtimeMs: st === undefined ? 0 : st.mtimeMs,
				size,
				fresh: sinceMs === undefined ? true : (st !== undefined && st.mtimeMs >= sinceMs),
			});
		}
	}

	const chosen = [];
	const pickedPaths = new Set();
	let used = 0;
	const skipped = [];
	const staleSkipped = [];

	// 选择顺序：**新鲜度优先**，但每层有配额，不能被一层吃掉全部预算。
	//
	// 为什么要配额：实测原来按目录顺序扫，skills（772KB）吃掉
	// 107/186 个名额，principles 只剩 76 个，errors 一条不进。
	// 配额是「上限」：某层没那么多新料时，剩下的预算给别层用。
	const layers = [...byLayer.entries()].map(([rel, list]) => ({
		rel,
		quota: list.length > 0 ? list[0].quota : 0,
		// 层内排序：新的在前；同新旧时小文件在前（小文件更容易装得下）
		files: list
			.map((it) => it.path)
			.sort((a, b) => {
				const ma = meta.get(a);
				const mb = meta.get(b);
				if (ma.fresh !== mb.fresh) return ma.fresh ? -1 : 1;
				if (ma.mtimeMs !== mb.mtimeMs) return mb.mtimeMs - ma.mtimeMs;
				return ma.size - mb.size;
			}),
	}));

	// 第一轮：先把必选项（workspaces/INDEX.md，quota=0）放进去
	for (const layer of layers) {
		if (layer.quota > 0) continue;
		for (const file of layer.files) {
			const info = meta.get(file);
			if (info === undefined) continue;
			if (used + info.size > budgetBytes) continue;
			used += info.size;
			pickedPaths.add(file);
			chosen.push({ file: path.relative(memoryRoot, file), text: '', fresh: info.fresh, layer: layer.rel });
		}
	}

	// 第二轮：按配额轮转，每层一条一条地取直到配额或预算用完。
	//
	// 用轮转而不是一层取完再下一层：轮转保证新料少的层不会被前面的层挤没。
	const cursors = new Map();
	for (const layer of layers) if (layer.quota > 0) cursors.set(layer.rel, 0);
	const active = layers.filter((l) => l.quota > 0);
	let progressed = true;
	const layerUsed = new Map(active.map((l) => [l.rel, 0]));
	while (progressed && used < budgetBytes) {
		progressed = false;
		for (const layer of active) {
			const cap = Math.floor(budgetBytes * layer.quota);
			const usedInLayer = layerUsed.get(layer.rel) ?? 0;
			if (usedInLayer >= cap) continue;
			let took = false;
			while ((cursors.get(layer.rel) ?? 0) < layer.files.length) {
				const idx = cursors.get(layer.rel);
				cursors.set(layer.rel, idx + 1);
				const file = layer.files[idx];
				if (pickedPaths.has(file)) continue;
				const info = meta.get(file);
				if (info === undefined) continue;
				const layerLeft = cap - (layerUsed.get(layer.rel) ?? 0);
				if (info.size > layerLeft) continue;   // 超过本层配额，试下一个更小的
				if (used + info.size > budgetBytes) break;
				used += info.size;
				layerUsed.set(layer.rel, (layerUsed.get(layer.rel) ?? 0) + info.size);
				pickedPaths.add(file);
				chosen.push({ file: path.relative(memoryRoot, file), text: '', fresh: info.fresh, layer: layer.rel });
				took = true;
				break;
			}
			if (took) progressed = true;
		}
	}

	// 第三轮：还有余量就回头填，不浪费预算。
	// 不设配额上限了：前两轮已保证各层都有份，剩下的给真正有料的层。
	for (const layer of active) {
		for (const file of layer.files) {
			if (used >= budgetBytes) break;
			if (pickedPaths.has(file)) continue;
			const info = meta.get(file);
			if (info === undefined) continue;
			if (used + info.size > budgetBytes) continue;
			used += info.size;
			layerUsed.set(layer.rel, (layerUsed.get(layer.rel) ?? 0) + info.size);
			pickedPaths.add(file);
			chosen.push({ file: path.relative(memoryRoot, file), text: '', fresh: info.fresh, layer: layer.rel });
		}
	}

	// 把没被选中的文件统一记进 skipped/staleSkipped。
	// 实测踩过：13 个文件、预算 300，只记了 3 个（10 个凭空消失）。
	for (const layer of layers) {
		for (const file of layer.files) {
			if (pickedPaths.has(file)) continue;
			const info = meta.get(file);
			const rel = path.relative(memoryRoot, file);
			if (info !== undefined && info.fresh) skipped.push(rel);
			else staleSkipped.push(rel);
		}
	}

	// 此时才读文件内容：选择阶段只需 size/mtime，
	// 先读完再筛会白读很多没选中的。
	for (const item of chosen) {
		item.text = await fs.readFile(path.join(memoryRoot, item.file), 'utf8').catch(() => '');
	}
	return {
		items: chosen.filter((it) => it.text !== ''),
		usedBytes: used,
		skipped,
		staleSkipped,
		layerUsed: Object.fromEntries(layerUsed),
	};
}


/** Read ledger claims newer than a cutoff across all workspace memory dirs. */
export async function collectRecentClaims(workspaceRoots, sinceMs, limitPerWs = 40) {
	const out = [];
	for (const ws of workspaceRoots) {
		const ledger = path.join(ws, '.dsh-memory', 'ledger.jsonl');
		const raw = await fs.readFile(ledger, 'utf8').catch(() => undefined);
		if (raw === undefined) continue;
		const records = new Map();
		for (const line of raw.split('\n')) {
			const t = line.trim();
			if (t === '') continue;
			let o;
			try {
				o = JSON.parse(t);
			} catch {
				continue;
			}
			if (typeof o?.id !== 'string') continue;
			records.set(o.id, { ...(records.get(o.id) ?? {}), ...o });
		}
		const fresh = [...records.values()]
			.filter((r) => r.status === 'active' && Number(r.createdAt ?? r.at ?? 0) >= sinceMs)
			.slice(-limitPerWs);
		for (const r of fresh) out.push({ workspace: path.basename(ws), claim: r.claim, topic: r.topic, id: r.id });
	}
	return out;
}

/** Append one usage record; the audit trail behind the spending panel. */
export async function recordUsage(file, record) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.appendFile(file, JSON.stringify(record) + '\n', 'utf8');
}

export async function readUsage(file, sinceMs) {
	const raw = await fs.readFile(file, 'utf8').catch(() => undefined);
	if (raw === undefined) return { runs: 0, input: 0, output: 0, cacheRead: 0, total: 0, records: [] };
	const records = [];
	for (const line of raw.split('\n')) {
		const t = line.trim();
		if (t === '') continue;
		try {
			const o = JSON.parse(t);
			if (sinceMs === undefined || Number(o.at ?? 0) >= sinceMs) records.push(o);
		} catch {
			continue;
		}
	}
	const sum = (k, rows) => rows.reduce((n, r) => n + Number(r[k] ?? 0), 0);
	// Dream and reflection share one file because they share one budget, but they
	// answer different questions and must be reportable separately.
	// Records written before the kind field existed are legacy dream-era rows:
	// keep them in a separate bucket instead of folding them into dream.runs,
	// which used to overstate dream's run count (112 vs 98 real).
	const byKind = (kind) => records.filter((r) => String(r.kind ?? '') === kind);
	const legacyRows = records.filter((r) => r.kind === undefined || r.kind === null || r.kind === '');
	const dreamRows = byKind('dream');
	const reflectRows = byKind('reflect');
	// Abstraction is its own model call inside the self-review step. It shares
	// reflection's budget but not its purpose, so report it separately while
	// still counting it in the overall total.
	const abstractRows = byKind('abstract');
	// 注入链的重排消耗。与 dream 分开：前者跟用户提问的节奏走，
	// 后者跟定时任务走，混在一起就分不清哪笔钱花在了哪。
	const injectRows = byKind('inject');
	const pack = (rows) => ({
		runs: rows.length,
		input: sum('inputTokens', rows),
		output: sum('outputTokens', rows),
		cacheRead: sum('cacheReadTokens', rows),
		total: sum('totalTokens', rows),
	});
	// Overall runs count MODEL calls only. The old `pack(records)` counted
	// write rows too (133 non-model rows), so the panel reported 482 runs when
	// only 349 calls were made. Token totals still include every row (write has 0).
	const modelRows = records.filter((r) => String(r.kind ?? '') !== 'write');
	const all = { ...pack(records), runs: modelRows.length };
	return {
		...all,
		dream: pack(dreamRows),
		reflect: pack(reflectRows),
		abstract: pack(abstractRows),
		inject: pack(injectRows),
		legacy: pack(legacyRows),
		// 写入不调模型，记的是条数与质量。
		write: (() => {
			const rows = byKind('write');
			return {
				runs: rows.length,
				chars: sum('chars', rows),
				withWhen: rows.filter((r) => r.hasWhen === true).length,
				supersedes: rows.filter((r) => r.isSupersede === true).length,
			};
		})(),
		records,
	};
}

/**
 * 从被截断的 JSON 数组文本里抢救已完整的元素。
 *
 * 为什么需要：模型输出达到 maxTokens 上限会被截断，
 * 数组缺一个 `]`，JSON.parse 整轮作废。实测碰到过一次：
 * 8000 token 全烧完，前面几条都是对的，却一条也没写进去。
 *
 * 做法：找 `{` 起点，用字符串跳过字符串内的花括号，配平到 `}` 就拿出一个完整对象；
 * 配不平的（最后那个没写完的）直接丢弃。
 *
 * @param {string} text
 * @returns {object[]}
 */
export function salvageJsonArray(text) {
	const s = String(text ?? '');
	const out = [];
	let i = 0;
	while (i < s.length) {
		const start = s.indexOf('{', i);
		if (start < 0) break;
		let depth = 0;
		let inStr = false;
		let esc = false;
		let end = -1;
		for (let j = start; j < s.length; j++) {
			const ch = s[j];
			if (inStr) {
				if (esc) esc = false;
				else if (ch === '\\') esc = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') { inStr = true; continue; }
			if (ch === '{') depth += 1;
			else if (ch === '}') {
				depth -= 1;
				if (depth === 0) { end = j; break; }
			}
		}
		if (end < 0) break;   // 这个对象被截断了，后面的也不用看
		try {
			const obj = JSON.parse(s.slice(start, end + 1));
			if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj);
		} catch { /* 这一个坏了，跳过继续找下一个 */ }
		i = end + 1;
	}
	return out;
}

/**
 * 把 dream 模型输出解成候选数组。
 *
 * 为什么要单独抽出来：这个排雷有两层陷阱——
 * 1. 模型输出被截断（数组未闭合、最后一个对象只写了一半）
 * 2. 数组后面还跟了带方括号的文本（「参考 [1]」），
 *    贪婪正则 /\[[\s\S]*\]/ 会匹到最后一个 ]，解析报错
 *
 * 两种情况都要能捞回已完整的对象，不能整轮作废。
 *
 * @param {string} text
 * @returns {{candidates: object[], salvaged: boolean}}
 */
export function parseDreamCandidates(text) {
	const source = String(text ?? '');
	// 候选必须是对象数组。
	// 实测踩过：模型输出不是合法 JSON 时，正文里的「参考 [1]」会被
	// /\[[\s\S]*\]/ 当成一个数组，JSON.parse('[1]') 成功且 Array.isArray 为真，
	// 于是把 [1] 当成了候选列表（元素是数字，后续全被静默跳过）。
	const isObjectArray = (v) => Array.isArray(v) && (v.length === 0 || v.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x)));
	const whole = source.match(/\[[\s\S]*\]/);
	if (whole !== null) {
		try {
			const parsed = JSON.parse(whole[0]);
			if (isObjectArray(parsed)) return { candidates: parsed, salvaged: false };
		} catch { /* 走下面的抢救 */ }
	}
	const candidates = salvageJsonArray(source);
	return { candidates, salvaged: candidates.length > 0 };
}
