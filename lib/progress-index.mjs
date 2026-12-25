/**
 * 进度日志的汇总索引。
 *
 * 解决什么问题：`memory_query` 查 progress 时，原来是
 * 「遍历 227 个会话目录 → 读全部 1321 个文件正文 → 再打分过滤」。
 * 读文件发生在过滤**之前**，所以每次查询都是 1321 次磁盘 IO，
 * 而其中绝大部分读完就被丢掉。实测正文合计 1.3 MB，读取次数才是真正的开销。
 *
 * 做法：把这 1321 个文件的**关键字段 + 正文摘要**汇总到一个 jsonl 文件。
 * 查询时只读这一个文件（约 200 KB），命中的才回头读正文。
 * 调用次数从 1321 次降到 1 次。
 *
 * 为什么只做汇总、不做倒排：先解决主要矛盾。
 * 一次读 200 KB 在几十毫秒级，比 1321 次 IO 快两个数量级。
 * 倒排索引等真有性能问题再上，别一开始就上最复杂的方案。
 *
 * 索引不是权威数据源：正文永远以 `progress/<会话>/*.md` 为准。
 * 索引损坏或丢失时，全量重建即可恢复，不影响任何数据。
 */

import path from 'node:path';
import { promises as fsp } from 'node:fs';

/** 索引文件名。放在 progress/ 下，和它索引的目录在一起。 */
const PROGRESS_INDEX_FILE = 'INDEX.jsonl';

/** 摘要长度（字符）。够做关键词匹配，又不会让索引膨胀。 */
const DIGEST_CHARS = 120;

/**
 * @param {string} memoryRoot
 * @returns {string} 索引文件绝对路径
 */
function indexFilePath(memoryRoot) {
	return path.join(memoryRoot, 'progress', PROGRESS_INDEX_FILE);
}

/**
 * 从一条进度正文里抽出索引需要的字段。
 *
 * 进度文件的格式是固定的（由 memory_progress 工具写入）：
 *   # 进度 <stamp>
 *
 *   - 时间：<iso>
 *   - 标签：<tag>        （可能没有这一行）
 *   - 会话：<sessionId>
 *
 *   <正文>
 *
 * 所以这里按行解析，不做正则全文匹配——那种写法在格式微调时会静默失效。
 *
 * @param {string} body 文件正文
 * @param {string} sessionId 所属会话
 * @param {string} relFile 相对 progress/ 的路径
 * @returns {{f:string,s:string,t:string,at:number,d:string}}
 */
export function parseProgressEntry(body, sessionId, relFile) {
	const text = String(body ?? '');
	const lines = text.split('\n');

	let tag = '';
	let at = 0;
	const bodyLines = [];

	for (const raw of lines) {
		const line = raw.trim();
		if (line === '') continue;
		if (line.startsWith('#')) continue;
		// 元数据行：只认这几种前缀，别的都当正文
		if (line.startsWith('- 时间：') || line.startsWith('- 时间:')) {
			const v = line.slice(line.indexOf(':') > 0 ? line.indexOf('：') + 1 : line.indexOf(':') + 1).trim();
			const t = Date.parse(v.includes('：') ? v.replace('：', ':') : v);
			if (Number.isFinite(t)) at = t;
			continue;
		}
		if (line.startsWith('- 标签：') || line.startsWith('- 标签:')) {
			tag = line.slice(line.indexOf('：') > 0 ? line.indexOf('：') + 1 : line.indexOf(':') + 1).trim();
			continue;
		}
		if (line.startsWith('- 会话：') || line.startsWith('- 会话:')) continue;
		// - 生成 / - 有效期 这类老格式也跳过
		if (line.startsWith('- 生成：') || line.startsWith('- 有效期：')) continue;
		bodyLines.push(line);
	}

	// 正文摘要：把换行压成空格，截前 N 字。
	// 压成单行是为了让 jsonl 每行就是一条完整记录，便于流式处理。
	const digest = bodyLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, DIGEST_CHARS);

	return { f: relFile, s: sessionId, t: tag, at, d: digest };
}

/**
 * 全量重建索引。
 *
 * 什么时候用：索引不存在、损坏、或者文件被外部删除后对不上账。
 * 1321 个文件实测几百毫秒，够快，不需要做增量。
 *
 * @param {string} memoryRoot
 * @returns {Promise<{entries:object[], scanned:number, sessions:number}>}
 */
export async function rebuildProgressIndex(memoryRoot) {
	const pRoot = path.join(memoryRoot, 'progress');
	let sessions = [];
	try {
		sessions = await fsp.readdir(pRoot, { withFileTypes: true });
	} catch {
		// progress 目录不存在：写一个空索引，避免每次查询都重试全量扫描
		await writeIndex(memoryRoot, []);
		return { entries: [], scanned: 0, sessions: 0 };
	}

	const entries = [];
	let scanned = 0;
	for (const sd of sessions) {
		if (!sd.isDirectory()) continue;
		const sdPath = path.join(pRoot, sd.name);
		let names = [];
		try {
			names = (await fsp.readdir(sdPath)).filter((n) => n.endsWith('.md'));
		} catch {
			continue;
		}
		for (const n of names) {
			let body;
			try {
				body = await fsp.readFile(path.join(sdPath, n), 'utf8');
			} catch {
				continue;
			}
			scanned++;
			entries.push(parseProgressEntry(body, sd.name, sd.name + '/' + n));
		}
	}

	// 按时间倒序：新记录排前面，查询时取前 N 条就是最近 N 条
	entries.sort((a, b) => (b.at || 0) - (a.at || 0));
	await writeIndex(memoryRoot, entries);

	// 会话数按实际有目录的算（不按 entries，因为空会话目录不该算）
	return { entries, scanned, sessions: entries.length === 0 ? 0 : new Set(entries.map((e) => e.s)).size };
}

/**
 * @param {string} memoryRoot
 * @param {object[]} entries
 */
async function writeIndex(memoryRoot, entries) {
	const file = indexFilePath(memoryRoot);
	await fsp.mkdir(path.dirname(file), { recursive: true });
	// 原子写：先写临时文件再 rename，避免读到半个索引
	const temp = file + '.tmp-' + String(process.pid);
	const text = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : '');
	await fsp.writeFile(temp, text, 'utf8');
	await fsp.rename(temp, file);
}

/**
 * 读索引。索引不存在返回 undefined（调用方据此决定要不要重建）。
 *
 * 坏行跳过而不是整份作废：索引是派生数据，容忍部分损坏比全丢重扫划算。
 *
 * @param {string} memoryRoot
 * @returns {Promise<object[]|undefined>}
 */
export async function readProgressIndex(memoryRoot) {
	let raw;
	try {
		raw = await fsp.readFile(indexFilePath(memoryRoot), 'utf8');
	} catch {
		return undefined;
	}
	const out = [];
	for (const line of raw.split('\n')) {
		const t = line.trim();
		if (t === '') continue;
		try {
			const o = JSON.parse(t);
			if (typeof o?.f === 'string') out.push(o);
		} catch {
			continue;
		}
	}
	return out;
}

/**
 * 追加一条（或少量）记录到索引。
 *
 * 为什么不做真正的增量：进度文件只在写入时新增，从不修改。
 * 所以「追加」就够了，唯一要防的是同一条重复追加。
 * 但不做增量也有代价——每次写进度都全量重建太浪费。
 * 折中：先读现有索引，插入新条目后按需重写。
 * 实测索引约 200 KB，重写一次几十毫秒，可以接受。
 *
 * @param {string} memoryRoot
 * @param {object} entry parseProgressEntry 的产物
 * @returns {Promise<void>}
 */
export async function appendProgressIndex(memoryRoot, entry) {
	const existing = await readProgressIndex(memoryRoot);
	if (existing === undefined) {
		// 没有索引：与其在这里全量扫（可能很慢），不如先只写这一条，
		// 下次查询时发现不全再重建。progress 写入发生在会话中途，不该卡住。
		await writeIndex(memoryRoot, [entry]);
		return;
	}
	// 同路径已存在就替换，避免重复
	const idx = existing.findIndex((e) => e.f === entry.f);
	if (idx >= 0) existing[idx] = entry;
	else existing.push(entry);
	existing.sort((a, b) => (b.at || 0) - (a.at || 0));
	await writeIndex(memoryRoot, existing);
}

/**
 * 在索引上做关键词过滤。
 *
 * 判据与 `memory_query` 现有逻辑保持一致：多词是 OR，
 * 命中标签加分行（原逻辑是 +5）。
 *
 * @param {object[]} entries
 * @param {string} query 空字符串表示不要过滤（列表模式）
 * @param {number} limit
 * @returns {{hits:object[], total:number, matched:number}}
 */
export function searchProgressIndex(entries, query, limit = 20) {
	const tokens = String(query ?? '').trim().toLowerCase().split(/\s+/).filter((t) => t !== '');
	if (tokens.length === 0) {
		// 列表模式：不过滤，按时间倒序取前 limit 条。
		// 同一标签只留最新一条——同一任务连续写的多条快照，旧的那些没有新信息。
		const seenTag = new Set();
		const picked = [];
		for (const e of entries) {
			const key = e.t === '' ? e.f : e.t;
			if (seenTag.has(key)) continue;
			seenTag.add(key);
			picked.push(e);
			if (picked.length >= limit) break;
		}
		return { hits: picked, total: entries.length, matched: entries.length };
	}

	const scored = [];
	for (const e of entries) {
		const tagHit = tokens.some((t) => String(e.t ?? '').toLowerCase().includes(t));
		const digHit = tokens.some((t) => String(e.d ?? '').toLowerCase().includes(t));
		if (!tagHit && !digHit) continue;
		// 标签命中权重更高：标签是「在推什么」的摘要，比正文摘要更准
		const score = (tagHit ? 5 : 0) + (digHit ? 1 : 0);
		scored.push({ e, score });
	}
	scored.sort((a, b) => b.score - a.score || (b.e.at || 0) - (a.e.at || 0));
	return {
		hits: scored.slice(0, limit).map((x) => x.e),
		total: entries.length,
		matched: scored.length,
	};
}
