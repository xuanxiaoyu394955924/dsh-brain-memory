/**
 * Reflection: periodic self-review of what the memory system already produced.
 *
 * Dream generates new candidates from raw claims. Reflection does the opposite —
 * it reads what is already stored and decides what should be merged, dropped or
 * reclassified. Both are model calls, but they answer different questions:
 * dream asks "what did we learn", reflection asks "is the shelf still tidy".
 */

/** Types a stored entry can be, and where each lives. */
export const ENTRY_DIRS = ['principles', 'errors', 'ideas'];

/**
 * Build the reflection prompt.
 *
 * The candidate list is pre-filtered by the caller: only entries that share
 * vocabulary with something else are sent, so the model is not asked to re-read
 * a hundred unrelated notes. Every entry carries an index the model must use as
 * its handle — models are unreliable at reproducing titles verbatim.
 *
 * @param entries - [{ idx, dir, title, insight }]
 * @param stats - counts per directory, for the classification pass
 */
export function buildReflectionPrompt(entries, stats) {
	// 容错：调用方传 null/undefined 时按空输入处理，不要抛错。
	// 实测 `buildReflectionPrompt(null)` 会因为 `null.map` 直接崩，
	// 而这个函数的调用点在异步链里，崩了会静默吞掉整次整理。
	const list = (Array.isArray(entries) ? entries : []).map((e) => [
		'#' + String(e?.idx) + ' [' + String(e?.dir ?? '') + '] ' + String(e?.title ?? ''),
		'  ' + String(e?.insight ?? '').replace(/\s+/g, ' ').slice(0, 220),
	].join('\n')).join('\n\n');

	return [
		'你在整理一套长期记忆的下层条目。你的任务不是产出新洞察，而是把已有的整理干净。',
		'',
		'## 语言要求（硬性）',
		'',
		'合并后新写的 title 用平实中文，不许出现自造抽象名词（闭环、抓手、势能、心智）、',
		'工程隐喻（骨架、血肉、落地、打通、跑通）、或把动词硬凑成名词的说法。',
		'reason 字段也照此写：直说为什么，不要「失效环节未覆盖」这种说法。',
		'',
		'当前存量：' + stats.describe,
		'',
		'## 你要做的三件事',
		'',
		'**1. 合并重复**：两条说的是同一件事，只是措辞不同 → 保留信息更全的那条，把另一条并入。',
		'**2. 丢弃冗余**：一条被另一条完全覆盖，或信息价值已经过时 → 移出主目录。',
		'',
		'被丢弃的条目会完整保存在 archive/reflected/，随时可恢复，不是永久删除。',
		'所以不要因为「删了就没」而不敢动——但也别乱丢，判据只有两条：',
		'  · 内容被新条目完全覆盖（同主题、信息量更大、且不冲突）',
		'  · 写的是「待验证」「以后再想」这类占位内容，且已过去 30 天以上',
		'',
		'两条都不满足就不要 drop，合并或放着都可以。',
		'**3. 纠正分类**：',
		'   - 判断标准不是「有没有具体做法」，而是**这条内容是现在就能照着做的规则/判据，还是对某个工具或系统的设想**：',
		'     · 可复用的原则、纪律、判断标准、操作规程 → principles（类型：方法论）',
		'     · 对还没做的事的设想、提议给系统/工具加什么功能、某种新视角的联想 → 留在 ideas（类型：脑洞）',
		'   - 很多脑洞写得很具体（「给每张表加一栏禁忌」「给结论存内容哈希」），但仍是设想，不是原则，不要迁。',
		'   - 原文 `- 类型：脑洞` 且有 `- 针对：` 行的条目，默认就是脑洞，除非它通篇讲的是现在就该遵守的判据。',
		'   - 迁到别的目录时必须同时改正 `- 类型：` 行（principles→方法论，errors→错误模式，ideas→脑洞）。',
		'   - ideas 里如果是具体错误教训，属于 error。',
		'   - principle 和 error 如果只是同一件事的不同说法，合并。',
		'',
		'## 判定纪律',
		'',
		'- 只有**语义上确实重复**才合并。主题相近但角度不同、能各自独立成立的，不要动。',
		'- 合并时保留证据更充分的那条，标题用更准确的那个。',
		'- 没有把握的条目不要动。宁可漏整理，不要错删。',
		'- 一轮最多处理 ' + String(Math.max(1, (Array.isArray(entries) ? entries.length : 0))) + ' 条，不要编造不存在的编号。',
		'',
		'## 输出格式（严格 JSON，无其他文字）',
		'',
		'{',
		'  "ops": [',
		'    {"op":"drop","idx":3,"reason":"被 #7 完全覆盖"},',
		'    {"op":"merge","keep":7,"absorb":3,"title":"合并后的标题","reason":"同一件事的两种说法"},',
		'    {"op":"move","idx":5,"to":"principles","reason":"这是可执行措施，不是发散想法"}',
		'  ]',
		'}',
		'',
		'没有需要整理的就输出 {"ops":[]}。',
		'',
		'**只能输出这一个 JSON 对象。** 不要说「我看了下没什么问题」这类话，不要在 JSON 前后加解释。',
		'你的整个回复会被当作 JSON 解析；多一个字都会导致这一轮整理失败，前面的工作白做。',
		'',
		'## 待整理条目',
		list,
	].join('\n');
}

/**
 * Parse the model's reply into a validated op list.
 *
 * Every op is checked against the entry index before it is returned: a model that
 * invents an index, or repeats one, would otherwise delete the wrong file. Anything
 * malformed is dropped rather than guessed at.
 *
 * @returns {{ ops: object[], error?: string }}
 */
export function parseReflectionOps(text, entries) {
	const m = String(text ?? '').match(/\{[\s\S]*\}/);
	if (m === null) return { ops: [], error: 'no JSON object in reply' };
	let parsed;
	try {
		parsed = JSON.parse(m[0]);
	} catch (error) {
		return { ops: [], error: 'reply is not valid JSON' };
	}
	const raw = Array.isArray(parsed?.ops) ? parsed.ops : [];
	const known = new Set(entries.map((e) => e.idx));
	const used = new Set();
	const ops = [];
	for (const o of raw) {
		const op = String(o?.op ?? '');
		const reason = String(o?.reason ?? '').trim().slice(0, 120);
		if (op === 'drop') {
			const idx = Number(o?.idx);
			if (!known.has(idx) || used.has(idx)) continue;
			used.add(idx);
			ops.push({ op, idx, reason });
			continue;
		}
		if (op === 'merge') {
			const keep = Number(o?.keep);
			const absorb = Number(o?.absorb);
			if (!known.has(keep) || !known.has(absorb) || keep === absorb) continue;
			if (used.has(keep) || used.has(absorb)) continue;
			used.add(keep);
			used.add(absorb);
			ops.push({ op, keep, absorb, title: String(o?.title ?? '').trim().slice(0, 40), reason });
			continue;
		}
		if (op === 'move') {
			const idx = Number(o?.idx);
			const to = String(o?.to ?? '');
			if (!known.has(idx) || used.has(idx)) continue;
			if (ENTRY_DIRS.indexOf(to) < 0) continue;
			used.add(idx);
			ops.push({ op, idx, to, reason });
		}
	}
	return { ops };
}

/**
 * Prompt for the abstraction pass, which runs after tidying.
 *
 * Separate from `buildReflectionPrompt` on purpose: tidying compares entries to
 * each other and needs their full text, while abstraction looks ACROSS entries
 * that share nothing lexically and therefore never meet in the similarity
 * pre-filter. Titles plus one-line summaries are enough to spot a shared
 * failure mode, and keep the context small.
 */
export function buildAbstractPrompt(catalog, stats) {
	const lines = [];
	lines.push('你在找现有记忆里「还没被写出来」的共同点。');
	lines.push('');
	lines.push('这不是整理任务。整理已经做完了，你现在要做的是往上抽象一层：');
	lines.push('很多条目记的是具体某次失误，但它们背后可能是同一个反复出现的环节。');
	lines.push('');
	lines.push('## 硬性判据（不满足就不要写）');
	lines.push('');
	lines.push('提炼出来的条目**必须是可操作的**，也就是能回答「下次遇到什么信号时，做什么动作」。');
	lines.push('');
	lines.push('下面这些都属于正确的废话，一律不要输出：');
	lines.push('  · 验证要充分 / 做事要谨慎 / 要多思考 / 注意细节');
	lines.push('  · 任何说「应该重视 X」「X 很重要」而没写怎么做的话');
	lines.push('  · 放到任何项目、任何人身上都成立的句子');
	lines.push('');
	lines.push('自检方法：把提炼出的句子念一遍，问「听完这句，我下次具体会多做哪一个动作？」');
	lines.push('答不出具体动作，就是废话，删掉重来。');
	lines.push('');
	lines.push('## 好例子');
	lines.push('');
	lines.push('输入里有：');
	lines.push('  · 改完只验自己改的那一层');
	lines.push('  · 配置生效层级没定就查数值');
	lines.push('  · 单点读数不能当因果证据');
	lines.push('');
	lines.push('❌ 错误提炼：「验证要充分」「要注意验证的完整性」——正确但无用');
	lines.push('✓ 正确提炼：「验证据要来自两个互相独立的来源；同一来源读两次不算两条」');
	lines.push('   可操作，且能验证——下次能对着检查自己是不是只读了一处。');
	lines.push('');
	lines.push('## 输出要求');
	lines.push('');
	lines.push('最多 ' + String(stats.maxN) + ' 条，**找不到就输出 {"items":[]}**。');
	lines.push('为了凑数硬凑一条正确的废话，比这一轮什么都不产出更糟。');
	lines.push('');
	lines.push('每条要写清「从哪几条来的」，格式是它们的编号：');
	lines.push('');
	lines.push('{"items":[{"kind":"principle|mistake","title":"不超过20字","body":"不超过200字，必须是可操作的动作或判据","from":[3,7,12],"check":"怎么验证这条真的有用"}]}');
	lines.push('');
	lines.push('from 字段必填，指向下面目录里的编号。没有依据的不要写。');
	lines.push('');
	lines.push('## 现有条目（编号 · 类型 · 标题 · 一句话）');
	lines.push('');
	lines.push(catalog);
	return lines.join('\n');
}

/**
 * Parse the abstraction reply.
 *
 * Rejects anything that cannot be traced back to real entries: an abstraction
 * with no source is indistinguishable from invention.
 */
export function parseAbstractOps(text, catalog) {
	const raw = String(text ?? '');
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
	const source = fenced === null ? raw : fenced[1];
	const m = source.match(/\{[\s\S]*\}/);
	if (m === null) return { error: 'no JSON object in reply' };
	let parsed;
	try {
		parsed = JSON.parse(m[0]);
	} catch (error) {
		return { error: 'invalid JSON: ' + String((error && error.message) || error) };
	}
	if (!Array.isArray(parsed?.items)) return { error: 'items is not an array' };
	const valid = [];
	for (const item of parsed.items) {
		const kind = item?.kind === 'mistake' ? 'mistake' : 'principle';
		const title = String(item?.title ?? '').trim();
		const body = String(item?.body ?? '').trim();
		const check = String(item?.check ?? '').trim();
		const from = Array.isArray(item?.from) ? item.from.map(Number).filter((n) => Number.isFinite(n)) : [];
		if (title === '' || body === '') continue;
		// Every cited index must exist in this batch; a made-up citation means the
		// abstraction was not derived from the material at all.
		const real = from.filter((n) => catalog.some((c) => c.idx === n));
		if (real.length < 2) continue;
		valid.push({ kind, title, body, check, from: real });
	}
	return { ops: valid };
}


/**
 * Second-line prompt for abstraction after the model asked for detail.
 *
 * Two-stage because the model cannot call tools here: it names what it wants in
 * round one, the caller fetches it, and round two supplies it. This keeps the
 * first call cheap (titles only) while still letting the model look deeper
 * before committing to an abstraction.
 */
export function buildAbstractPromptWithDetail(catalog, stats, details) {
	const base = buildAbstractPrompt(catalog, stats);
	return base + '\n\n' + [
		'## 你要看的原文',
		'',
		details,
		'',
		'现在基于这些原文再判断一次。如果仍然看不出可操作的共性，就输出 {"items":[]}。',
	].join('\n');
}

/**
 * Parse the round-one request for detail.
 *
 * Returns the indices the model wants to read. Empty means "no need, go ahead
 * and answer" — the caller then skips the second call entirely.
 */
export function parseDetailRequest(text, catalog) {
	const raw = String(text ?? '');
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
	const source = fenced === null ? raw : fenced[1];
	const m = source.match(/\{[\s\S]*\}/);
	if (m === null) return [];
	let parsed;
	try {
		parsed = JSON.parse(m[0]);
	} catch {
		return [];
	}
	const want = Array.isArray(parsed?.need) ? parsed.need.map(Number) : [];
	return want.filter((n) => Number.isFinite(n) && catalog.some((c) => c.idx === n)).slice(0, 6);
}
