/**
 * 精确信号检索。
 *
 * 为什么单独一个模块：词频检索（bag-of-words + IDF）在真实库上误命中 8-10%，
 * 已实证到不了可上线精度。但有一类查询是**天然精确**的——
 * 用户直接说出了文件路径、配置项名、错误码、函数名。
 *
 * 这类查询不需要模糊匹配：`pnpm-lock.yaml` 在库里出现就是出现，没出现就是没出现。
 * 用子串精确匹配可以做到零误命中，同时比任何模糊打分都便宜。
 *
 * 与 retrieve.mjs 的关系：本模块是「快路径」，命中就直接返回，
 * 不命中才落到词频评分。两者互斥不重叠——同一份查询不会既走精确又走模糊。
 *
 * 依赖：无。
 */

/** 精确信号类型。 */
export const SIGNAL_KINDS = Object.freeze([
	'path',           // 文件路径：C:\x\y.mjs、/a/b/c
	'file',           // 文件名：package.json、pnpm-lock.yaml
	'identifier',     // 代码标识符：pnpm-lock、ZSTD、FTS5、memory_write
	'weakIdentifier', // 纯小写英文词：zstd、please（弱信号，单独存在时不做精确判定）
	'code',           // 错误码/十六进制：0x80070057、E0000008
	'number',         // 长数字串：65536、20261213
	'quoted',         // 引号内内容
]);

/**
 * 从查询里抽出「精确信号」。
 *
 * 判定标准是「独特到足以精确匹配」：
 *   - 路径含分隔符且长度 ≥5
 *   - 文件名带已知扩展名
 *   - 标识符含大小写混合 / 数字 / 连字符下划线，且长度 ≥4
 *   - 错误码 / 长数字 ≥5 位
 *   - 引号内容长度 ≥2
 *
 * 刻意**不抽**纯中文词：中文没有大小写和分隔符，抽出来就是普通词，
 * 精确匹配会和模糊匹配一样误命中。
 *
 * @param {string} query
 * @returns {{text:string, kind:string}[]} 去重后的信号列表
 */
export function extractSignals(query) {
	const raw = String(query ?? '');
	if (raw.trim() === '') return [];

	/** @type {Map<string, string>} text → kind，用 Map 保序去重 */
	const found = new Map();
	const add = (text, kind) => {
		const t = String(text ?? '').trim();
		if (t.length < 2) return;
		// 同一个文本以第一次判定的 kind 为准（路径优先于文件名）
		if (!found.has(t)) found.set(t, kind);
	};

	// 1. 引号内容（用户明确指出的东西，最高置信）。
	//    引号里即使是中文也保留：用户特意加引号就是在强调「这是术语/原词」。
	for (const m of raw.matchAll(/[`"'「『]([^`"'」』]{2,80})[`"'」』]/g)) {
		add(m[1], 'quoted');
	}

	// 2. 文件路径（Windows 盘符 或 POSIX 绝对路径）
	for (const m of raw.matchAll(/[A-Za-z]:[\\/][^\s"'，。；、）)]{2,}/g)) {
		add(m[0], 'path');
	}
	for (const m of raw.matchAll(/(?:^|[\s（(])(\/[\w.\-/]{2,})/g)) {
		add(m[1], 'path');
	}

	// 3. 文件名（带已知扩展名）
	for (const m of raw.matchAll(/\b[\w.\-]{1,60}\.(?:mjs|cjs|js|ts|json|jsonl|yaml|yml|toml|md|tsv|csv|xlsx|docx|py|ps1|sh|zstd|log|ini|cfg|txt|html)\b/gi)) {
		add(m[0], 'file');
	}

	// 4. 错误码 / 十六进制
	for (const m of raw.matchAll(/\b[0-9A-Fa-f]x?[0-9A-Fa-f]{6,}\b/g)) {
		const s = m[0];
		// 纯小写单词不算（避免把普通英文当错误码）
		if (/^0x/i.test(s) || /[A-F]/.test(s) || /^\d{6,}$/.test(s)) add(s, 'code');
	}

	// 5. 长数字
	for (const m of raw.matchAll(/\b\d{5,}\b/g)) add(m[0], 'number');

	// 6. 代码标识符
	//    条件是「含分隔符或数字或大小写混合或全大写缩写」，
	//    外加一条：全小写但长度 ≥4 的纯字母词也收——因为 zstd / pnpm / excel
	//    这类技术术语在中文语境里就是全小写写法，不收会漏掉整类查询。
	//
	//    但这类词只算**弱信号**（见下面的 strong 标记）：
	//    please / answer 这类普通英文词长得一样，无法从字面区分。
	//    弱信号单独存在时不足以做精确判定，调用方应落到模糊检索。
	for (const m of raw.matchAll(/\b[A-Za-z][A-Za-z0-9_.\-]{3,}\b/g)) {
		const s = m[0];
		const hasSep = /[_.\-]/.test(s);
		const hasDigit = /\d/.test(s);
		const mixedCase = /[a-z]/.test(s) && /[A-Z]/.test(s);
		const allUpper = /^[A-Z]{2,}$/.test(s);
		const pureLowerLong = /^[a-z]{4,}$/.test(s);
		if (hasSep || hasDigit || mixedCase || allUpper) {
			add(s, 'identifier');
		} else if (pureLowerLong) {
			// 弱信号：标记出来，让上层知道「单凭它不足以定性」
			add(s, 'weakIdentifier');
		}
	}

	return [...found.entries()].map(([text, kind]) => ({ text, kind }));
}

/**
 * 在条目里精确查找信号。
 *
 * 用**带词边界的子串匹配**：路径/标识符的匹配语义是「原样出现」，
 * 但纯 `includes` 会把 `Word` 命中 `password` / `keyword` / `SWORD`。
 * 实测「PDF 转 Word」会命中三条完全无关的条目，score 都是 1.00，
 * 和本模块自称的「零误命中」相反。
 *
 * 边界规则：
 *   - 纯拉丁/数字信号 → 前后不能紧邻字母数字（等价 \b，但不依赖正则转义）
 *   - 含中文的信号   → 直接 includes（中文没有词边界概念）
 *   - 含路径分隔符   → 直接 includes（路径本身足够独特）
 *
 * @param {object[]} entries 候选条目
 * @param {{text:string, kind:string}[]} signals
 * @param {number} [limit]
 * @returns {{entry:object, matchedSignals:string[], score:number, reason:string}[]}
 */
export function matchExact(entries, signals, limit = 5) {
	const list = Array.isArray(entries) ? entries : [];
	const sigs = Array.isArray(signals) ? signals : [];
	if (list.length === 0 || sigs.length === 0) return [];

	const out = [];
	for (const entry of list) {
		const raw = entryTextOf(entry);
		const hay = raw.toLowerCase();
		if (hay === '') continue;
		const matched = [];
		for (const sig of sigs) {
			const needle = String(sig.text ?? '').toLowerCase();
			if (needle.length < 2) continue;
			if (containsSignal(hay, needle, sig.kind)) matched.push(sig.text);
		}
		if (matched.length === 0) continue;
		// 命中率：命中的信号占全部信号的比例。
		// 单信号命中也可能很强（一个完整路径），所以不要求多信号。
		const ratio = matched.length / sigs.length;
		// 分数把「命中比例」和「命中信号的独特性」分开算：
		// 路径/错误码/文件名的独特性高于标识符，标识符高于数字。
		const weight = matched.reduce((a, s) => a + kindWeight(s, sigs), 0);
		const specificity = Math.min(1, weight / 2);
		const score = 0.6 + 0.4 * Math.max(ratio, specificity);
		out.push({ entry, matchedSignals: matched, score, reason: 'exactSignal' });
	}

	out.sort((a, b) => (b.score - a.score) || (b.matchedSignals.length - a.matchedSignals.length));
	return out.slice(0, limit);
}

/**
 * 判断一段文本里是否「按词边界」包含某个信号。
 *
 * @param {string} hay 已转小写的条目文本
 * @param {string} needle 已转小写的信号
 * @param {string} kind 信号类型
 * @returns {boolean}
 */
function containsSignal(hay, needle, kind) {
	// 路径、文件名含分隔符时足够独特，直接 includes
	if (kind === 'path' || /[\\/]/.test(needle)) return hay.includes(needle);
	// 含中文的信号：中文没有词边界，直接 includes
	if (/[\u4e00-\u9fa5]/.test(needle)) return hay.includes(needle);

	// 纯拉丁/数字信号：要求前后不紧邻字母数字。
	// 这样 `word` 不会命中 `password` / `keyword` / `sword`。
	let from = 0;
	while (true) {
		const at = hay.indexOf(needle, from);
		if (at < 0) return false;
		const before = at > 0 ? hay[at - 1] : '';
		const afterIdx = at + needle.length;
		const after = afterIdx < hay.length ? hay[afterIdx] : '';
		const isAlnum = (c) => c !== '' && /[a-z0-9]/.test(c);
		if (!isAlnum(before) && !isAlnum(after)) return true;
		from = at + 1;
	}
}

/**
 * 按信号类型给权重：越独特越高。
 * @param {string} text
 * @param {{text:string, kind:string}[]} signals
 * @returns {number}
 */
function kindWeight(text, signals) {
	const sig = signals.find((s) => s.text === text);
	const kind = sig?.kind ?? 'identifier';
	switch (kind) {
		case 'path': return 1.0;
		case 'code': return 0.9;
		case 'file': return 0.8;
		case 'quoted': return 0.7;
		case 'identifier': return 0.6;
		case 'number': return 0.4;
		default: return 0.5;
	}
}

/**
 * 取条目的可匹配文本（与 retrieve.entryText 同口径，但不 import 以保持独立）。
 * @param {object} entry
 * @returns {string}
 */
function entryTextOf(entry) {
	if (entry === null || typeof entry !== 'object') return '';
	const parts = [
		String(entry.claim ?? ''),
		String(entry.subgoal ?? ''),
		String(entry.state ?? ''),
		...(Array.isArray(entry.learned) ? entry.learned : []),
		...(Array.isArray(entry.investigated) ? entry.investigated : []),
		...(Array.isArray(entry.files) ? entry.files : []),
	];
	return parts.filter((p) => p !== '').join(' \n ');
}

/**
 * 一次精确检索：抽信号 → 精确匹配。
 *
 * 返回 undefined 表示「查询里没有精确信号」，调用方应落到模糊检索。
 * 返回空数组表示「有信号但库里没有」，调用方应直接返回「未找到」——
 * 这种情况不该再走模糊，因为模糊只会给出噪音。
 *
 * @param {object[]} entries
 * @param {string} query
 * @param {{limit?:number}} [options]
 * @returns {{entry:object, matchedSignals:string[], score:number}[] | undefined}
 */
export function searchExact(entries, query, options = {}) {
	const signals = extractSignals(query);
	if (signals.length === 0) return undefined;
	// 只有弱信号（如单个全小写英文词 please）时不做精确判定：
	// 从字面分不出它是技术术语还是普通单词，交给模糊检索。
	const hasStrong = signals.some((s) => s.kind !== 'weakIdentifier');
	if (!hasStrong) return undefined;
	return matchExact(entries, signals, Number.isFinite(options.limit) ? options.limit : 5);
}
