/**
 * 统一模型调用封装的单元测试。
 */

import {
	collectStreamText,
	withTimeout,
	callModel,
	callModelText,
	classifyResult,
} from '../lib/model-call.mjs';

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

/** 造一个假流。 */
function streamOf(chunks) {
	return (async function* gen() { for (const c of chunks) yield c; })();
}

// ── collectStreamText ──────────────────────────────────────
{
	// 纯 text-delta 累加
	{
		const r = await collectStreamText(streamOf([
			{ type: 'text-delta', text: 'hello ' },
			{ type: 'text-delta', text: 'world' },
			{ type: 'finish', reason: { kind: 'stop' } },
		]));
		eq('S1 delta 累加', r.text, 'hello world');
	}

	// block-end 的完整文本更可靠：取更长的那份
	{
		const r = await collectStreamText(streamOf([
			{ type: 'text-delta', text: '短' },
			{ type: 'block-end', block: { type: 'text', text: '这是完整的一段更长文本' } },
			{ type: 'finish', reason: { kind: 'stop' } },
		]));
		eq('S2 取更长的 block-end 文本', r.text, '这是完整的一段更长文本');
	}

	// block-end 更短时不覆盖
	{
		const r = await collectStreamText(streamOf([
			{ type: 'text-delta', text: '这是一段比较长的输出内容' },
			{ type: 'block-end', block: { type: 'text', text: '短' } },
		]));
		eq('S3 不覆盖更长的已累加文本', r.text, '这是一段比较长的输出内容');
	}

	// usage 被捕获
	{
		const r = await collectStreamText(streamOf([
			{ type: 'text-delta', text: 'x' },
			{ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
		]));
		eq('S4 捕获 usage', r.usage, { inputTokens: 10, outputTokens: 5 });
	}

	// reasoning-delta 只计数，不进 text
	{
		const r = await collectStreamText(streamOf([
			{ type: 'reasoning-delta', text: '想' },
			{ type: 'reasoning-delta', text: '了想' },
			{ type: 'text-delta', text: '答案' },
		]));
		eq('S5 思考不进返回文本', r.text, '答案');
		eq('S5 统计思考字符数', r.reasoningChars, 3);
	}

	// finish error 必须抛
	{
		let threw;
		try {
			await collectStreamText(streamOf([
				{ type: 'text-delta', text: 'partial' },
				{ type: 'finish', reason: { kind: 'error', failure: { message: 'rate limit' } } },
			]));
		} catch (e) {
			threw = e;
		}
		check('S6 finish error 抛出异常', threw !== undefined,
			'没抛说明失败会表现成「模型什么都没说」');
		check('S6 异常带 failure 信息', String(threw?.message).includes('rate limit'));
	}

	// 正常 finish 不抛
	{
		let threw = false;
		try {
			await collectStreamText(streamOf([{ type: 'finish', reason: { kind: 'stop' } }]));
		} catch { threw = true; }
		eq('S7 正常 finish 不抛', threw, false);
	}

	// 空流
	{
		const r = await collectStreamText(streamOf([]));
		eq('S8 空流返回空文本', r.text, '');
		eq('S8 空流 reasoningChars 为 0', r.reasoningChars, 0);
	}

	// onChunk 回调能看到每个 chunk
	{
		const seen = [];
		await collectStreamText(streamOf([
			{ type: 'text-delta', text: 'a' },
			{ type: 'usage', usage: {} },
		]), { onChunk: (c) => seen.push(c.type) });
		eq('S9 onChunk 收到全部 chunk', seen, ['text-delta', 'usage']);
	}
}

// ── withTimeout ────────────────────────────────────────────
{
	// 正常完成
	{
		const r = await withTimeout(Promise.resolve('done'), 1000, 'fallback');
		eq('T1 正常完成返回原值', r, 'done');
	}

	// 超时
	{
		const t0 = Date.now();
		const r = await withTimeout(new Promise(() => {}), 200, 'fallback');
		const elapsed = Date.now() - t0;
		eq('T2 超时返回 fallback', r, 'fallback');
		check('T2 超时在合理时间内', elapsed < 600, elapsed + 'ms');
	}

	// 拒绝被转成 {ok:false}
	{
		const r = await withTimeout(Promise.reject(new Error('boom')), 1000, 'fallback');
		eq('T3 拒绝时 ok=false', r.ok, false);
		check('T3 拒绝时带错误信息', String(r.error).includes('boom'));
	}

	// ms 非正数时直接返回原 promise
	{
		const r = await withTimeout(Promise.resolve('x'), 0, 'fallback');
		eq('T4 ms=0 不启用超时', r, 'x');
		const r2 = await withTimeout(Promise.resolve('y'), -5, 'fallback');
		eq('T4 ms 为负不启用超时', r2, 'y');
	}
}

// ── callModel ──────────────────────────────────────────────
{
	/** 造一个假 llm。 */
	const makeLlm = (chunks) => ({
		async prepareCall({ provider, model, maxTokens }) {
			return {
				config: { provider, model, maxTokens },
				stream(options) {
					makeLlm.lastOptions = options;
					return streamOf(chunks);
				},
			};
		},
	});

	// 正常调用
	{
		const llm = makeLlm([
			{ type: 'text-delta', text: '结果是 42' },
			{ type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
			{ type: 'finish', reason: { kind: 'stop' } },
		]);
		const r = await callModel(llm, { provider: 'p', model: 'm', prompt: '问个问题', maxTokens: 100 });
		eq('C1 返回文本', r.text, '结果是 42');
		eq('C1 返回 usage', r.usage, { inputTokens: 3, outputTokens: 2 });
	}

	// prompt 被包成正确的 messages
	{
		const llm = makeLlm([{ type: 'text-delta', text: 'x' }]);
		await callModel(llm, { provider: 'p', model: 'm', prompt: '你好', maxTokens: 100 });
		const opts = makeLlm.lastOptions;
		eq('C2 messages 结构正确', opts.messages,
			[{ role: 'user', content: [{ type: 'text', text: '你好' }] }]);
	}

	// 显式 messages 优先
	{
		const llm = makeLlm([{ type: 'text-delta', text: 'x' }]);
		const msgs = [{ role: 'user', content: [{ type: 'text', text: '显式' }] }];
		await callModel(llm, { provider: 'p', model: 'm', messages: msgs, maxTokens: 100 });
		eq('C3 显式 messages 被使用', makeLlm.lastOptions.messages, msgs);
	}

	// llm 不可用
	{
		let threw;
		try { await callModel(undefined, { provider: 'p', model: 'm', prompt: 'x' }); }
		catch (e) { threw = e; }
		check('C4 llm 缺失时抛错', threw !== undefined);
		check('C4 错误信息明确', String(threw?.message).includes('unavailable'));
	}

	// finish error → callModel 抛
	{
		const llm = makeLlm([
			{ type: 'text-delta', text: 'partial' },
			{ type: 'finish', reason: { kind: 'error', failure: { message: 'quota exceeded' } } },
		]);
		let threw;
		try { await callModel(llm, { provider: 'p', model: 'm', prompt: 'x', label: '提炼' }); }
		catch (e) { threw = e; }
		check('C5 finish error 时 callModel 抛错', threw !== undefined);
		check('C5 错误信息带 label', String(threw?.message).includes('提炼'),
			'got ' + threw?.message);
	}

	// 超时 → 抛错且带 label
	{
		const hanging = {
			async prepareCall() {
				return { config: {}, stream() { return (async function* gen() { await new Promise(() => {}); })(); } };
			},
		};
		let threw;
		const t0 = Date.now();
		try {
			await callModel(hanging, { provider: 'p', model: 'm', prompt: 'x', timeoutMs: 200, label: '重排' });
		} catch (e) { threw = e; }
		check('C6 超时抛错', threw !== undefined);
		check('C6 超时信息带 label', String(threw?.message).includes('重排'),
			'got ' + threw?.message);
		check('C6 超时在合理时间内', Date.now() - t0 < 800);
	}

	// prepareCall 抛错
	{
		const broken = { async prepareCall() { throw new Error('no adapter'); } };
		let threw;
		try { await callModel(broken, { provider: 'p', model: 'm', prompt: 'x' }); }
		catch (e) { threw = e; }
		check('C7 prepareCall 抛错被传播', threw !== undefined);
		check('C7 带原始错误', String(threw?.message).includes('no adapter'));
	}
}

// ── callModelText ──────────────────────────────────────────
{
	const llm = {
		async prepareCall() {
			return {
				config: {},
				stream() { return streamOf([{ type: 'text-delta', text: '只要文本' }]); },
			};
		},
	};
	const text = await callModelText(llm, { provider: 'p', model: 'm', prompt: 'x' });
	eq('X1 只返回文本', text, '只要文本');
}

// ── classifyResult ─────────────────────────────────────────
{
	eq('R1 有文本是 ok', classifyResult({ text: '答案', reasoningChars: 0 }), 'ok');
	eq('R1 有文本即使有思考也是 ok', classifyResult({ text: '答案', reasoningChars: 999 }), 'ok');
	eq('R2 空文本无思考是 empty', classifyResult({ text: '', reasoningChars: 0 }), 'empty');
	eq('R2 纯空白算空', classifyResult({ text: '   ', reasoningChars: 0 }), 'empty');
	eq('R3 空文本有思考是 allReasoning', classifyResult({ text: '', reasoningChars: 100 }), 'allReasoning');
	eq('R4 null 安全', classifyResult(null), 'empty');
}

console.log('\n=== 统一模型调用测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
