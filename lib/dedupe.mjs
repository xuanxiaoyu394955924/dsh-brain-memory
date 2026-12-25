import path from 'node:path';
import { promises as fs } from 'node:fs';

/**
 * Normalize one memory file down to its substance before comparison.
 *
 * Headings, metadata lines and punctuation are stripped: two entries about the
 * same thing differ far more in formatting than in content, and leaving the
 * markers in inflates every score.
 */
export function normalizeForCompare(text) {
	return String(text ?? '')
		.replace(/^#.*$/gm, '')
		.replace(/^- .*：.*$/gm, '')
		.replace(/[\s\p{P}\p{S}]/gu, '');
}

/** Character bigrams; cheap, dependency-free, and good enough to catch rewording. */
function bigrams(s) {
	const g = new Set();
	for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
	return g;
}

/**
 * Containment, not Jaccard: how much of the SHORTER text appears in the longer one.
 *
 * A stored entry carries metadata plus evidence and runs several hundred
 * characters, while a fresh candidate is often a single sentence. Jaccard divides
 * by the union, so an identical sentence inside a long file scored 0.15 and every
 * duplicate slipped through. Dividing by the shorter side answers the question we
 * actually ask: "is this new sentence already contained in what we have?"
 */
export function similarity(a, b) {
	const A = bigrams(normalizeForCompare(a));
	const B = bigrams(normalizeForCompare(b));
	if (A.size === 0 || B.size === 0) return 0;
	const [small, large] = A.size <= B.size ? [A, B] : [B, A];
	let n = 0;
	for (const x of small) if (large.has(x)) n++;
	return n / small.size;
}

/**
 * Find the closest existing entry for one candidate body.
 * @returns {{ score: number, entry: object|null }}
 */
export function closestEntry(body, entries) {
	let best = { score: 0, entry: null };
	for (const e of entries) {
		// 用带长度比的相似度，不是裸 similarity。
		// 裸相似度在「短串被长串完全包含」时返回 1.0，会把
		// 「压缩」判成「压缩阈值要标定否则排序失真」的近似重复。
		const s = similarityBounded(body, e.text);
		if (s > best.score) best = { score: s, entry: e };
	}
	return best;
}

/**
 * 带长度比的相似度：短串被长串完全包含时，**不算相似**。
 *
 * 为什么需要它：`similarity` 是包含式度量——
 * 「压缩」被「压缩阈值要标定否则排序失真」完全包含时返回 1.0。
 * 但这两条根本不是同一件事：一个是术语，一个是完整结论。
 *
 * 原来的兜底只写在 `process-store.classify` 里（MIN_LENGTH_RATIO=0.6），
 * 而同一个 `similarity` 在 index.js 还有四处直接调用、全都没长度比：
 *   · dream 去重（closestEntry，门限 0.55）—— `0.54` 对长条目 score=1.0 → 被丢弃
 *   · reflect 预筛（门限 0.28）—— 短条 vs 长条 sim=1.0 → 全被选进反思批次
 *   · 账本判重（门限 0.82）—— 更全的新断言被拒
 *
 * 所以把「长度接近才可能是重复」这条判据收到 dedupe 里，
 * 所有调用点统一切到 `similarityBounded`，不再各写一份。
 *
 * @param {string} a
 * @param {string} b
 * @param {number} [minRatio] 短/长 的最小比例，默认 0.6
 * @returns {number} 0~1
 */
export function similarityBounded(a, b, minRatio = 0.6) {
	const la = String(normalizeForCompare(a) ?? '').length;
	const lb = String(normalizeForCompare(b) ?? '').length;
	if (la === 0 || lb === 0) return 0;
	const ratio = Math.min(la, lb) / Math.max(la, lb);
	if (ratio < minRatio) return 0;
	return similarity(a, b);
}

/** Read every memory entry that could collide with a new candidate. */
/**
 * 参与去重比对的目录。
 *
 * 为什么是这五个而不是全部：
 *   · principles / errors / ideas —— 长期知识，必须去重
 *   · handoff / imported —— 也是要沉淀的内容，先前漏掉了，
 *     导致 dream 把这两个目录的标题发给模型要求「别重复」，
 *     但 `closestEntry` 搜不到它们的正文，跨目录重复拦不住
 *
 * **不含 progress**：那是流水记录（本机 1317 条），
 * 它本来就允许重复，且全读进来会让每次去重都扫上千个文件。
 */
const COMPARABLE_DIRS = ['principles', 'errors', 'ideas', 'handoff', 'imported'];

export async function readComparableEntries(roots) {
	const out = [];
	for (const root of roots) {
		for (const dir of COMPARABLE_DIRS) {
			let names = [];
			try {
				names = (await fs.readdir(path.join(root, dir))).filter((n) => n.endsWith('.md') && n !== 'INDEX.md');
			} catch {
				continue;
			}
			for (const n of names) {
				const text = await fs.readFile(path.join(root, dir, n), 'utf8').catch(() => undefined);
				if (text === undefined) continue;
				const title = ((text.match(/^# (.+)$/m) || [])[1] || n).trim();
				out.push({ dir, file: n, title, text });
			}
		}
	}
	return out;
}