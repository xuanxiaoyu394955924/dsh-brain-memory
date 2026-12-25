/**
 * 统一的「一次模型调用」封装。
 *
 * 为什么需要它：改造前插件里有 4 处几乎相同的实现
 * （提炼、重排、reflect、dream、abstract），都是
 * `prepareCall → stream → 累加 text-delta / block-end → 检查 finish`。
 * 每处都自己写一遍的结果是：有的检查 `finish.reason.kind === 'error'`、
 * 有的不检查；有的处理 `block-end`、有的只靠 `text-delta` 累加。
 * 改一处忘一处是必然，而且表现为「某个功能偶尔返回空字符串」这种难查的问题。
 *
 * 所以统一到这一个函数，调用方只给 provider/model/maxTokens/prompt。
 *
 * 依赖：只依赖调用方传进来的 llm 服务对象，不 import 宿主。
 */

/**
 * 一次模型调用的默认超时。
 *
 * 为什么不设更长：这个封装主要服务于「后台任务」（提炼/重排/复盘），
 * 它们都在异步链上，挂住会一直占着会话的并发名额。
 * 实测一次 15 候选的 rerank 约 1-3 秒，提炼一批约 5-15 秒，
 * 给 120 秒足够覆盖长思考，超过就是出问题了。
 */
const DEFAULT_CALL_TIMEOUT_MS = 120000;

/**
 * 从一次流式响应里收集文本。
 *
 * 抽出来是为了让 withStreamText 和调用方能各自独立测试。
 *
 * 关键点：
 *   - `text-delta` 是增量，累加
 *   - `block-end` 带完整 block，比累加更可靠（有 provider 会漏发部分 delta），
 *     所以取「更长的那份」
 *   - `finish` 的 error 必须抛出来：不抛的话失败会表现为「模型什么都没说」，
 *     后续诊断全走错方向（这是改造前的真实故障）
 *
 * @param {AsyncIterable<object>} stream
 * @param {{onChunk?: (chunk:object) => void}} [options]
 * @returns {Promise<{text:string, usage:object|undefined, reasoningChars:number}>}
 */
export async function collectStreamText(stream, options = {}) {
	let text = '';
	let usage;
	let reasoningChars = 0;

	for await (const chunk of stream) {
		if (typeof options.onChunk === 'function') options.onChunk(chunk);
		const type = chunk?.type;
		if (type === 'reasoning-delta') {
			// 只统计长度：思考内容不该混进返回文本，但「全花在思考上」要能诊断
			reasoningChars += String(chunk.text ?? '').length;
		} else if (type === 'text-delta') {
			text += chunk.text ?? '';
		} else if (type === 'usage') {
			usage = chunk.usage;
		} else if (type === 'block-end' && chunk.block?.type === 'text') {
			const full = String(chunk.block.text ?? '');
			if (full.length > text.length) text = full;
		} else if (type === 'finish' && chunk.reason?.kind === 'error') {
			throw new Error('model stream failed: ' + JSON.stringify(chunk.reason.failure ?? {}));
		}
	}

	return { text, usage, reasoningChars };
}

/**
 * 给 promise 加超时。
 *
 * @param {Promise<any>} promise
 * @param {number} ms
 * @param {any} fallback 超时后的返回值
 * @returns {Promise<any>}
 */
export function withTimeout(promise, ms, fallback) {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(fallback);
		}, ms);
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ ok: false, error: String((error && error.message) || error) });
			},
		);
	});
}

/**
 * 调一次模型，返回文本。
 *
 * @param {object} llm 宿主的 llm 服务
 * @param {object} request
 * @param {string} request.provider
 * @param {string} request.model
 * @param {number} [request.maxTokens]
 * @param {string} [request.prompt]
 * @param {object[]} [request.messages] 与 prompt 二选一
 * @param {string} [request.label] 出错时用于定位哪一次调用炸了
 * @param {number} [request.timeoutMs]
 * @returns {Promise<{text:string, usage:object|undefined, reasoningChars:number}>}
 */
export async function callModel(llm, request) {
	if (llm === undefined || typeof llm.prepareCall !== 'function') {
		throw new Error('llm service unavailable');
	}
	const provider = String(request?.provider ?? '');
	const model = String(request?.model ?? '');
	const maxTokens = Number(request?.maxTokens) || 2000;
	const label = String(request?.label ?? 'model-call');
	const timeoutMs = Number.isFinite(request?.timeoutMs) ? request.timeoutMs : DEFAULT_CALL_TIMEOUT_MS;

	const messages = Array.isArray(request?.messages)
		? request.messages
		: [{ role: 'user', content: [{ type: 'text', text: String(request?.prompt ?? '') }] }];

	const run = (async () => {
		const prepared = await llm.prepareCall({ provider, model, maxTokens });
		const stream = prepared.stream({ ...prepared.config, messages });
		// onChunk 允许调用方在解析的同时做统计（比如按类型计数 chunk），
		// 这样「需要诊断信息」的地方不必自己重写一遍解析循环。
		return collectStreamText(stream, { onChunk: request?.onChunk });
	})();

	const result = await withTimeout(run, timeoutMs, undefined);
	if (result === undefined) {
		throw new Error(label + ' timed out after ' + String(timeoutMs) + 'ms');
	}
	if (result.ok === false) {
		throw new Error(label + ' failed: ' + String(result.error));
	}
	return result;
}

/**
 * 便捷包装：只要文本。
 *
 * @param {object} llm
 * @param {object} request
 * @returns {Promise<string>}
 */
export async function callModelText(llm, request) {
	const r = await callModel(llm, request);
	return r.text;
}

/**
 * 判断一次调用的结果是否「模型什么都没说」。
 *
 * 这个判据单独抽出来，是因为它区分了两种完全不同的故障：
 *   - 模型确实认为没什么可说的（正常，不该重试）
 *   - 模型把预算全花在思考上（异常，该换模型或加预算）
 *
 * @param {{text:string, reasoningChars:number}} result
 * @returns {'ok'|'empty'|'allReasoning'}
 */
export function classifyResult(result) {
	const text = String(result?.text ?? '').trim();
	if (text !== '') return 'ok';
	const reasoning = Number(result?.reasoningChars) || 0;
	return reasoning > 0 ? 'allReasoning' : 'empty';
}
