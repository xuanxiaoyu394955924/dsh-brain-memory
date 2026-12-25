/**
 * 注入侧的纯逻辑。
 *
 * 从 index.js 里抽出来单独可测的部分：挑 query、算去重键、决定是否注入。
 * 真正调用检索和写 additionalContexts 的部分留在 index.js（需要宿主上下文），
 * 但它依赖的每个判断都在这里，能独立验证。
 *
 * 依赖：无。
 */

import { BRAIN_KIND_PREFIX } from './constants.mjs';

/**
 * 取这一步里最近一条真实用户消息的正文。
 *
 * 只认 source.kind === 'user'：插件注入的提醒、时间上下文、技能目录都不是用户意图，
 * 拿它们当检索 query 会命中一堆无关条目。
 *
 * 例外：`brain:` 前缀的 kind 是我们自己产生的（memory-inject / context-reminder），
 * 必须显式排除——否则上一轮注入的记忆会被当成这一轮的用户问题，形成自吞循环。
 *
 * @param {unknown} messages 这一步要发送的消息
 * @returns {string} 正文，取不到时返回空串
 */
export function lastUserText(messages) {
	if (!Array.isArray(messages)) return '';
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role !== 'user') continue;
		const kind = m?.source?.kind;
		// 没有 source 的消息是调用方现造的（如 request-only input），也当用户消息。
		if (kind !== undefined) {
			if (kind !== 'user') continue;
			// 双保险：即使 kind 恰好写成 'user'，带 brain: 前缀的也不认
			if (String(kind).startsWith(BRAIN_KIND_PREFIX)) continue;
		}
		const text = (Array.isArray(m?.content) ? m.content : [])
			.map((b) => String(b?.text ?? ''))
			.join(' ')
			.trim();
		if (text !== '') return text;
	}
	return '';
}

/**
 * 算一次注入的去重键。
 *
 * 用命中的 id 集合而不是 query 字符串：query 每步都在变，用字符串去重永远不命中。
 * 排序后拼接，保证同样的命中集合得到同样的键，与检索返回顺序无关。
 *
 * @param {{entry?:{id?:string}}[]} hits
 * @returns {string} 去重键；无命中时返回空串
 */
export function injectionKey(hits) {
	if (!Array.isArray(hits) || hits.length === 0) return '';
	const ids = hits.map((h) => String(h?.entry?.id ?? '')).filter((id) => id !== '');
	if (ids.length === 0) return '';
	ids.sort();
	return ids.join(',');
}

/**
 * 判断这次是否应该注入。
 *
 * @param {object} input
 * @param {boolean} input.enabled       总开关
 * @param {boolean} input.shadow        影子模式（只记账不注入）
 * @param {string} input.query          检索 query
 * @param {object[]} input.hits         检索结果
 * @param {string} input.lastKey        该会话上次注入的键
 * @returns {{inject:boolean, key:string, reason:string}}
 */
export function decideInjection(input) {
	if (input?.enabled !== true) return { inject: false, key: '', reason: 'disabled' };
	if (String(input?.query ?? '') === '') return { inject: false, key: '', reason: 'noQuery' };

	const hits = Array.isArray(input?.hits) ? input.hits : [];
	if (hits.length === 0) return { inject: false, key: '', reason: 'noHits' };

	const key = injectionKey(hits);

	// 最近若干次注入过的键都算「已注入」，不是只看紧邻的上一次。
	//
	// 为什么：只存最近一次会在话题交替时反复注入同一批记忆。
	// 实测 A→B→A 交替 5 步，A 的记忆被注入了 3 次——纯噪音，
	// 而且每多一条注入就多占一截上下文。
	// 改成记最近若干次（调用方传数组），话题切回来时不再重复。
	const recent = Array.isArray(input?.recentKeys)
		? input.recentKeys.map(String)
		: (input?.lastKey === undefined || input.lastKey === null || input.lastKey === ''
			? []
			: [String(input.lastKey)]);
	if (key !== '' && recent.includes(key)) {
		return { inject: false, key, reason: 'duplicate' };
	}
	// 影子模式不注入，也**不消费 key**：否则真开启后，同一批命中会被上一轮
	// 影子记录下来的 key 判成 duplicate，导致首轮该注入的注入不出去。
	// 返回的 key 仍带出来供调用方记账，但调用方只在真正注入时才 save。
	if (input?.shadow === true) return { inject: false, key, reason: 'shadow', consumeKey: false };
	return { inject: true, key, reason: 'ok', consumeKey: true };
}

/**
 * 把注入消息放进这一步的 messages。
 *
 * 位置选择：**末尾**。
 *
 * 先说清楚一件事：**插入位置不影响「会不会落库」**。
 * 宿主收到 pre-step 的 decision 后，会把 `decision.messages` 整批追加进会话日志，
 * 与消息在数组里的位置无关。所以「改成末尾就不污染历史」是错的，不要这么理解。
 *
 * 改成末尾的真实收益有两条：
 *
 *   1. **不破坏已有消息的位次**。插在中间会让 user 之后的所有消息后移一格，
 *      工具调用与其结果之间的紧邻关系也跟着变；插在末尾则原位不动。
 *   2. **不打断工具调用配对**。宿主会校验「tool call 必须紧跟 tool result」，
 *      在中间插入有踩到这个校验的风险，末尾插入没有。
 *
 * 它没有解决的问题：注入消息仍然每步落一条、永久留在历史里。
 * 要彻底解决需要「不落库」的注入通道——那是方案层面的判断，不是这个函数能修的。
 *
 * @param {object[]} messages 这一步的消息
 * @param {object} message 要追加的注入消息
 * @returns {object[]} 追加后的新数组（原数组不变，已有元素引用逐条保持）
 */
export function appendMessage(messages, message) {
	if (!Array.isArray(messages)) return messages;
	return [...messages, message];
}

/**
 * 旧名，保留只为不打断已有调用方。
 *
 * 这个名字是错的：它从没做过「插到最后一条 user 之后」，
 * 一直是「追加到末尾」。名字误导了很多次讨论
 * （让人以为存在锚点查找和插入位置选择）。新代码请用 `appendMessage`。
 *
 * @deprecated 用 `appendMessage`
 */
export const insertAfterLastUser = appendMessage;

/**
 * 从最近的 assistant 消息里取出「目标：...」那一行。
 *
 * 为什么需要它：自动注入用的 query 一直是用户原话
 * （「优化一下」「再看一下」），那些话不带实体词，
 * 检索命中率低。模型自己写的目标行天然带文件名/功能名。
 *
 * @param {object[]} messages
 * @returns {string} 没有则返回空串（调用方退回用 memory_query 那套）
 */
export function lastGoalText(messages) {
	if (!Array.isArray(messages)) return '';
	// 只认「最后一条用户消息之后」的 assistant 目标行。
	//
	// 实测踩过：不限制位置的话，用户换了新话题也会拿到上一轮的旧目标——
	// 用户说「现在看注入」，结果 query 还是「改 lib/dream.mjs 的预算」。
	// 新话题应该退回用户原话（至少是当前诘题）。
	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role === 'user' && m?.source?.kind === 'user') { lastUserIdx = i; break; }
	}
	// 没有用户消息（纯 assistant/tool 序列）时不取，交给调用方退回。
	if (lastUserIdx < 0) return '';
	for (let i = messages.length - 1; i > lastUserIdx; i--) {
		const m = messages[i];
		if (m?.role !== 'assistant') continue;
		const text = (Array.isArray(m?.content) ? m.content : [])
			.map((b) => String(b?.text ?? ''))
			.join(' ')
			.trim();
		if (text === '') continue;
		const match = /^目标：\s*(.+)$/m.exec(text);
		if (match !== null) {
			const goal = match[1].trim();
			if (goal !== '') return goal.slice(0, 120);
		}
	}
	return '';
}

