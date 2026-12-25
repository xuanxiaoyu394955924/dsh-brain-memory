/**
 * 提炼记账。
 *
 * 目的：让「没调用」和「调用了但产出 0」可区分。
 *
 * 这不是理论洁癖——v1–v4 都栽在这上面：只记「写了多少条」时，
 * 「提取器压根没被调用」和「调用了但模型连续返回垃圾」在日志里长得一模一样，
 * 外部看起来都是「0 条」，无法判断该修哪里。
 *
 * 核心不变量：candidates = written + sum(rejected)
 *
 * 依赖：无。
 */

import path from 'node:path';
import { promises as fsp } from 'node:fs';

/** 记账文件名。 */
export const LOG_FILE = 'review-log.jsonl';

/**
 * 记账文件路径。
 * @param {string} memoryRoot
 * @returns {string}
 */
export function reviewLogPath(memoryRoot) {
	return path.join(memoryRoot, LOG_FILE);
}

/**
 * 组装一条记账记录，并校验不变量。
 *
 * 校验放在这里而不是调用方：调用方只要少算一个桶就会静默失衡，
 * 而失衡正是我们要发现的东西。校验失败返回带 imbalance 字段的记录，
 * 仍然写入——丢掉一条失衡记录等于丢掉唯一的证据。
 *
 * @param {object} input
 * @returns {object} 记账记录
 */
export function buildRecord(input) {
	// written 允许传数组或数字。传数组时 Number(['a','b']) 是 NaN → 0，
	// 会把「写了 2 条」误记成「写了 0 条」并让 balanced 假性为 false。
	const written = Array.isArray(input?.written)
		? input.written.length
		: (Number(input?.written) || 0);
	const rejected = input?.rejected ?? {};
	const rejectedTotal = Object.values(rejected).reduce((a, b) => a + (Number(b) || 0), 0);
	// candidates 也接受数组。
	const candidates = Array.isArray(input?.candidates)
		? input.candidates.length
		: (Number(input?.candidates) || 0);
	const balanced = candidates === written + rejectedTotal;

	const record = {
		at: Number.isFinite(Number(input?.at)) ? Number(input.at) : Date.now(),
		kind: String(input?.kind ?? 'extract'),
		sessionId: String(input?.sessionId ?? ''),
		compactionId: String(input?.compactionId ?? ''),
		batchIndex: Number.isFinite(Number(input?.batchIndex)) ? Number(input.batchIndex) : -1,

		// called 是这张表里最关键的字段：false 表示压根没跑，
		// 与「跑了但 0 产出」是两种完全不同的故障。
		called: input?.called === true,
		model: String(input?.model ?? ''),
		provider: String(input?.provider ?? ''),

		promptChars: Number(input?.promptChars) || 0,
		promptTokens: Number(input?.promptTokens) || 0,
		rawOutputChars: Number(input?.rawOutputChars) || 0,

		parseOk: input?.parseOk === true,
		candidates,
		written,
		rejected,
		rejectedTotal,

		error: input?.error === undefined || input.error === null ? null : String(input.error).slice(0, 500),
		// note：为什么没调用 / 为什么跳过。
		// 之前漏了这个字段，导致 pipeline 传的 `skipped: only N new events`
		// 被静默丢弃——面板上只能看到 called=false，看不出是因为事件太少、
		// 还是被节流挡住、还是配置关着。三种原因要能分开。
		note: input?.note === undefined || input.note === null ? null : String(input.note).slice(0, 200),
		balanced,
	};
	return record;
}

/**
 * 追加一条记账。
 *
 * @param {string} memoryRoot
 * @param {object} input 见 buildRecord
 * @returns {Promise<object>} 写入的记录
 */
export async function appendReview(memoryRoot, input) {
	const record = buildRecord(input);
	await fsp.mkdir(memoryRoot, { recursive: true });
	await fsp.appendFile(reviewLogPath(memoryRoot), JSON.stringify(record) + '\n', 'utf8');
	return record;
}

/**
 * 读记账文件。
 *
 * @param {string} memoryRoot
 * @param {{sinceMs?:number, limit?:number}} [options]
 * @returns {Promise<object[]>} 记录数组，按时间升序
 */
export async function readReviewLog(memoryRoot, options = {}) {
	const raw = await fsp.readFile(reviewLogPath(memoryRoot), 'utf8').catch(() => undefined);
	if (raw === undefined) return [];
	const since = Number.isFinite(options.sinceMs) ? options.sinceMs : 0;
	const out = [];
	for (const line of raw.split('\n')) {
		const t = line.trim();
		if (t === '') continue;
		let obj;
		try {
			obj = JSON.parse(t);
		} catch {
			continue;
		}
		if (typeof obj?.at !== 'number') continue;
		if (obj.at < since) continue;
		out.push(obj);
	}
	out.sort((a, b) => a.at - b.at);
	if (Number.isFinite(options.limit) && options.limit > 0) {
		return out.slice(-options.limit);
	}
	return out;
}

/**
 * 汇总一段时间内的记账，给出可观测指标。
 *
 * 四个指标对应方案 7.3：
 *   - calledRatio：调用率。长期接近 0 说明触发链路断了。
 *   - emptyRatio：调用了但 candidates=0 的比率。高说明模型或提示词有问题。
 *   - writeRatio：written / candidates。低说明去重或阈值太严。
 *   - imbalanced：失衡记录数。非 0 说明记账本身有 bug。
 *
 * @param {object[]} records
 * @returns {object}
 */
export function summarize(records) {
	const list = Array.isArray(records) ? records : [];
	const called = list.filter((r) => r.called === true);
	// 「调用了但产出 0」——不能只看 candidates===0。
	//
	// 原来的口径是 `candidates === 0`，那统计的是「一条候选都没提出来」。
	// 但真正要抓的故障是「提出了候选、被拒光了、最终写入 0 条」：
	// candidates=5 / written=0 在日志里和「没调用」看起来一样，
	// 正是这个模块声称要解决的问题，却没被数出来（实测 emptyCalls=0）。
	// 两种都要算，分开给。
	const empty = called.filter((r) => (Number(r.candidates) || 0) === 0);
	const zeroWritten = called.filter((r) => (Number(r.candidates) || 0) > 0
		&& (Number(r.written) || 0) === 0);
	const candidates = list.reduce((a, r) => a + (Number(r.candidates) || 0), 0);
	const written = list.reduce((a, r) => a + (Number(r.written) || 0), 0);
	const imbalanced = list.filter((r) => r.balanced === false).length;
	const errors = list.filter((r) => r.error !== null && r.error !== undefined).length;

	const ratio = (num, den) => (den > 0 ? num / den : 0);
	return {
		total: list.length,
		called: called.length,
		calledRatio: ratio(called.length, list.length),
		// emptyCalls：提出了候选但一条都没写进去（真故障，要修提取器或提示词）
		emptyCalls: zeroWritten.length,
		// noCandidateCalls：调用了但一条候选都没提出来（提示词/模型问题）
		noCandidateCalls: empty.length,
		emptyRatio: ratio(zeroWritten.length, called.length),
		candidates,
		written,
		writeRatio: ratio(written, candidates),
		imbalanced,
		errors,
	};
}
