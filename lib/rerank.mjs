/**
 * LLM 重排（C 方案）。
 *
 * 为什么需要它：词频检索在真实库上误命中 8-10%（实测 337 条库、60 条无关查询），
 * 已实证到不了可上线精度。精确信号（E）能零误命中覆盖「用户说出具体东西」的查询，
 * 但覆盖不了自然语言提问。剩下的必须靠语义理解，而本地 embedding 需要
 * 新模型 + 新依赖 + 新索引，成本最高。
 *
 * 为什么用 LLM 而不是 embedding：DSH 运行时的 llm 服务只有 stream，没有 embed 接口
 * （已查证 host 全部 Service）。用 stream 做 rerank 不需要任何新依赖。
 *
 * 两种模式，用配置选：
 *
 *   async（默认，推荐）
 *     这次调用 rerank 拿到的结果缓存起来，留给**下一次**注入用。
 *     当前轮先注入词频结果（可能不准但快）。不阻塞任何一步。
 *     代价：注入的记忆和当前问题是「差一步」的。
 *     适合：pre-step 这种热路径，加 3 秒等于每次回复慢 3 秒。
 *
 *   sync
 *     当场调用 rerank，等结果再注入。准，但慢 1-3 秒。
 *     适合：用户明确在「问以前的事」，愿意等。
 *
 * 依赖：只依赖调用方传进来的 callModel，不直接碰 llm 服务。
 */

// 超时用统一实现：改造前这里有一份私有副本，逻辑和 model-call 的一致，
// 两份会各自演化（比如一份 unref 一份不 unref）。
import { withTimeout } from './model-call.mjs';

/** 重排结果的缓存容量上限。 */
const CACHE_MAX = 100;

/**
 * 重排的默认超时（毫秒）。
 *
 * 4000ms 对慢模型/推理模型太短：外层超时后内层调用仍在跑，既没拿到重排结果
 * 又照常消耗 token。默认改为 15000ms；真正的重排调用内层也用同一超时
 * （由调用方把 timeoutMs 传进 callModel），两层共享截止时间。
 *
 * 超时后按重排失败处理（退回粗筛门槛），不是无限等。
 */
const DEFAULT_TIMEOUT_MS = 15000;



/** sessionId → { queryHash, picked: object[], at: number } */
const cache = new Map();

/**
 * 算查询的指纹，用于缓存判据。
 *
 * 用「规范化后的前 200 字」而不是完整查询：用户连续追问往往只是加几个字，
 * 完整比对会让缓存永远不命中。
 *
 * @param {string} query
 * @returns {string}
 */
export function queryFingerprint(query) {
	const s = String(query ?? '')
		.replace(/[\s\p{P}\p{S}]+/gu, '')
		.slice(0, 200);
	// 简单的 FNV-1a，够用且不需要引入 crypto
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36);
}

/**
 * 构造 rerank 提示词。
 *
 * 设计要点：
 *   - 只让模型做「判断」不做「生成」：输出严格是 id 列表，避免自由发挥
 *   - 明确说「宁缺勿滥」：误注入比不注入更糟，这是实测得出的判断
 *   - 编号而不是 id：id 是 `p-xxxx` 哈希，模型容易抄错；用 1..N 编号最稳
 *
 * @param {string} query
 * @param {object[]} candidates
 * @returns {string}
 */
export function buildRerankPrompt(query, candidates) {
	const list = Array.isArray(candidates) ? candidates : [];
	const lines = [];
	lines.push('你在判断记忆库里哪些条目和用户当前的问题相关。');
	lines.push('');
	lines.push('用户问题：');
	lines.push(String(query ?? '').slice(0, 800));
	lines.push('');
	lines.push('候选条目（共 ' + String(list.length) + ' 条）：');
	for (let i = 0; i < list.length; i++) {
		const e = list[i]?.entry ?? list[i] ?? {};
		const claim = String(e.claim ?? '').slice(0, 350).replace(/\n+/g, ' ');
		lines.push(String(i + 1) + '. [' + String(e.kind ?? '') + '] ' + claim);
	}
	lines.push('');
	lines.push('只输出相关条目的编号，用逗号分隔，最多 3 个。');
	lines.push('如果一条都不相关，只输出：NONE');
	lines.push('宁缺勿滥：拿不准的不要选。选错比不选更糟。');
	lines.push('不要输出任何解释，不要输出条目内容，只输出编号。');
	return lines.join('\n');
}

/**
 * 解析 rerank 输出。
 *
 * 容错：模型可能返回「1,3」「[1, 3]」「1、3」「第 1 和第 3 条」等形式。
 * 统一用正则抽数字，再过滤越界序号。
 *
 * @param {string} text 模型输出
 * @param {number} count 候选数量
 * @returns {number[]} 0-based 索引，按输出顺序去重
 */
export function parseRerankOutput(text, count) {
	const raw = String(text ?? '').trim();
	if (raw === '' || /^NONE$/i.test(raw)) return [];
	const n = Number.isFinite(count) && count > 0 ? count : 0;
	if (n === 0) return [];

	const out = [];
	const seen = new Set();
	// 抽所有 1-3 位的数字串
	for (const m of raw.matchAll(/\d{1,3}/g)) {
		const idx = Number(m[0]) - 1; // 输出是 1-based
		if (!Number.isFinite(idx) || idx < 0 || idx >= n) continue;
		if (seen.has(idx)) continue;
		seen.add(idx);
		out.push(idx);
		if (out.length >= 3) break; // 提示词要求最多 3 条
	}
	return out;
}

/**
 * 用缓存的上一次 rerank 结果给当前候选排序。
 *
 * 缓存只在「查询指纹相同」时生效。指纹不同就返回 undefined，
 * 让调用方用原始顺序。
 *
 * @param {string} sessionId
 * @param {string} query
 * @param {object[]} candidates
 * @returns {object[]|undefined} 重排后的候选，缓存不命中时 undefined
 */
export function applyCachedRerank(sessionId, query, candidates) {
	const hit = cache.get(String(sessionId ?? ''));
	if (hit === undefined) return undefined;
	if (hit.queryHash !== queryFingerprint(query)) return undefined;
	const list = Array.isArray(candidates) ? candidates : [];
	if (list.length === 0) return undefined;

	// 用缓存里「被选中的条目 id」把当前候选挑出来排在前面。
	// 不直接用缓存里的候选对象：这一轮的候选可能和上一轮不同。
	const pickedIds = new Set(hit.pickedIds ?? []);
	if (pickedIds.size === 0) return [];
	const picked = list.filter((c) => pickedIds.has(String(c?.entry?.id ?? '')));
	return picked;
}

/**
 * 存一次 rerank 结果，供下一次使用。
 *
 * @param {string} sessionId
 * @param {string} query
 * @param {object[]} picked 被选中的候选
 */
export function rememberRerank(sessionId, query, picked) {
	const sid = String(sessionId ?? '');
	if (sid === '') return;
	const pickedIds = (Array.isArray(picked) ? picked : [])
		.map((p) => String(p?.entry?.id ?? ''))
		.filter((id) => id !== '');
	cache.set(sid, { queryHash: queryFingerprint(query), pickedIds, at: Date.now() });
	while (cache.size > CACHE_MAX) {
		const first = cache.keys().next();
		if (first.done === true) break;
		cache.delete(first.value);
	}
}

/**
 * 清缓存（测试用）。
 */
export function clearRerankCache() {
	cache.clear();
}

/**
 * 执行一次 rerank。
 *
 * 失败语义：模型挂了、输出乱码、解析不出任何编号——都返回空数组，
 * **不退化成「全都要」**。理由：rerank 的作用就是过滤，
 * 过滤失败时放行全部等于放弃了这道防线。
 *
 * @param {(prompt:string) => Promise<string>} callModel
 * @param {string} query
 * @param {object[]} candidates
 * @param {{maxCandidates?:number}} [options]
 * @returns {Promise<{ok:boolean, picked:object[], raw:string, error?:string}>}
 */
export async function rerank(callModel, query, candidates, options = {}) {
	const maxCandidates = Number.isFinite(options.maxCandidates) ? options.maxCandidates : 15;
	const list = (Array.isArray(candidates) ? candidates : []).slice(0, maxCandidates);
	if (list.length === 0) return { ok: true, picked: [], raw: '' };
	if (typeof callModel !== 'function') {
		return { ok: false, picked: [], raw: '', error: 'callModelMissing' };
	}

	const prompt = buildRerankPrompt(query, list);
	let raw;
	try {
		raw = await callModel(prompt);
	} catch (error) {
		return { ok: false, picked: [], raw: '', error: String((error && error.message) || error) };
	}

	const indices = parseRerankOutput(raw, list.length);
	const picked = indices.map((i) => list[i]);
	return { ok: true, picked, raw: String(raw ?? '') };
}

/**
 * 一次完整的「重排 + 缓存」流程。
 *
 * @param {object} input
 * @param {(prompt:string) => Promise<string>} input.callModel
 * @param {string} input.sessionId
 * @param {string} input.query
 * @param {object[]} input.candidates
 * @param {'async'|'sync'} [input.mode]
 * @param {number} [input.maxCandidates]
 * @returns {Promise<{picked:object[], applied:boolean, mode:string, error?:string}>}
 */
export async function rerankForInjection(input) {
	const mode = input?.mode === 'sync' ? 'sync' : 'async';
	const candidates = Array.isArray(input?.candidates) ? input.candidates : [];
	const timeoutMs = Number.isFinite(input?.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS;

	if (mode === 'sync') {
		// 当场等结果，但**必须带超时**：模型挂住不能把 pre-step 卡死。
		const r = await withTimeout(
			rerank(input?.callModel, input?.query, candidates, {
				maxCandidates: input?.maxCandidates,
			}),
			timeoutMs,
			{ ok: false, picked: [], raw: '', error: 'timeout' },
		);
		if (r.ok) {
			rememberRerank(input?.sessionId, input?.query, r.picked);
			return { picked: r.picked, applied: true, mode, error: r.error };
		}
		return { picked: candidates, applied: false, mode, error: r.error };
	}

	// async：先用上一次的缓存，再在后台跑这一次。
	const cached = applyCachedRerank(input?.sessionId, input?.query, candidates);
	// 后台跑，不 await；同样加超时，避免挂住的 promise 永久占着。
	void withTimeout(
		rerank(input?.callModel, input?.query, candidates, {
			maxCandidates: input?.maxCandidates,
		}),
		timeoutMs,
		{ ok: false, picked: [], raw: '', error: 'timeout' },
	).then((r) => {
		if (r.ok) rememberRerank(input?.sessionId, input?.query, r.picked);
	}).catch(() => {});

	if (cached === undefined) {
		// 没有缓存：这一轮先用原始候选（可能不准但快）。
		return { picked: candidates, applied: false, mode };
	}
	return { picked: cached, applied: true, mode };
}
