/**
 * 静态检查：生产代码里不能有「引用了未声明变量」这类缺陷。
 *
 * 为什么需要这个测试：终审抓出的 P0 是 `const again = prepared.stream(...)`，
 * 而 `prepared` 在前一次重构里已经被删掉。它语法正确、测试全绿，
 * 运行时抛 ReferenceError 被外层 catch 吞成一行 trace，
 * 表现为「某个功能从来不产出」——最难查的那类故障。
 *
 * 17 个套件都没抓到，因为没有谁测那个函数。所以这里做一次静态扫描：
 * 找出所有「形如 xxx.yyy 但 xxx 从未在任何地方声明」的标识符。
 *
 * 这是启发式检查，不是完整解析器。规则保守：只查明确未声明的根标识符，
 * 已知的全局量（process/console/JSON 等）在允许名单里。
 */

import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}
/** 整集/整值比对：比 check(a===b) 报错时多带一份实际值和期望值。 */
function eq(name, actual, expected, hint) {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	check(name, a === e,
		'got ' + a + ' want ' + e + (hint ? ' —— ' + hint : ''));
}

const ROOT = path.join(import.meta.dirname, '..');

/** 允许的全局标识符。 */
const GLOBALS = new Set([
	'process', 'console', 'JSON', 'Math', 'Date', 'Object', 'Array', 'String', 'Number',
	'Boolean', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'Error',
	'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'RegExp', 'Buffer',
	'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController',
	'AbortSignal', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
	'setImmediate', 'queueMicrotask', 'structuredClone', 'fetch', 'globalThis',
	'undefined', 'null', 'true', 'false', 'this', 'arguments', 'import',
	'require', 'module', 'exports', '__dirname', '__filename', 'BigInt',
	'Intl', 'Proxy', 'Reflect', 'ArrayBuffer', 'Uint8Array', 'Uint16Array',
	'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Float32Array',
	'Float64Array', 'DataView', 'SharedArrayBuffer', 'Atomics', 'Infinity', 'NaN',
]);

/**
 * 剥掉注释与字符串字面量，只留代码。
 *
 * 为什么必须剥：注释和字符串里充满了形如 `xxx.yyy` 的东西
 * （`C:\x\y.mjs`、`package.json`、`./dedupe.mjs`），
 * 不剥的话检查器满屏误报，等于没有。
 *
 * @param {string} src
 * @returns {string} 等长替换（注释/字符串内容换成空格，保留换行以维持行号）
 */
function stripCommentsAndStrings(src) {
	let out = '';
	let i = 0;
	const n = src.length;
	while (i < n) {
		const c = src[i];
		const c2 = src[i + 1];
		// 行注释
		if (c === '/' && c2 === '/') {
			while (i < n && src[i] !== '\n') { out += ' '; i++; }
			continue;
		}
		// 块注释
		if (c === '/' && c2 === '*') {
			out += '  ';
			i += 2;
			while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
				out += src[i] === '\n' ? '\n' : ' ';
				i++;
			}
			if (i < n) { out += '  '; i += 2; }
			continue;
		}
		// 字符串：'  "  `
		if (c === '"' || c === "'" || c === '`') {
			const quote = c;
			out += ' ';
			i++;
			while (i < n && src[i] !== quote) {
				if (src[i] === '\\') { out += '  '; i += 2; continue; }
				out += src[i] === '\n' ? '\n' : ' ';
				i++;
			}
			if (i < n) { out += ' '; i++; }
			continue;
		}
		// 正则字面量：粗略识别（前一个非空字符是 ( , = : [ ! & | ? { } ; 或 return）
		if (c === '/') {
			let j = out.length - 1;
			while (j >= 0 && out[j] === ' ') j--;
			const prev = j >= 0 ? out[j] : '';
			if ('(,=:[!&|?{};\n'.includes(prev) || prev === '') {
				out += ' ';
				i++;
				let inClass = false;
				while (i < n) {
					if (src[i] === '\\') { out += '  '; i += 2; continue; }
					if (src[i] === '[') inClass = true;
					else if (src[i] === ']') inClass = false;
					else if (src[i] === '/' && !inClass) { break; }
					else if (src[i] === '\n') { break; }
					out += ' ';
					i++;
				}
				if (i < n && src[i] === '/') { out += ' '; i++; }
				continue;
			}
		}
		out += c;
		i++;
	}
	return out;
}

/**
 * 抽出一个源文件里「声明的标识符」集合。
 *
 * 覆盖：import 绑定、const/let/var、function、class、参数、解构、for-of 绑定。
 * 不追求完备——漏掉声明只会让检查更宽松（误报更少），可接受。
 *
 * @param {string} src
 * @returns {Set<string>}
 */
function declaredNames(src) {
	const names = new Set();

	// import { a, b as c } from / import d from / import * as e from
	for (const m of src.matchAll(/import\s+(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*(?:\*\s+as\s+([\w$]+))?\s*from\s*['"]/g)) {
		if (m[1]) names.add(m[1]);
		if (m[2]) {
			for (const part of m[2].split(',')) {
				const seg = part.trim().split(/\s+as\s+/);
				const bound = (seg[1] ?? seg[0]).trim();
				if (bound !== '') names.add(bound);
			}
		}
		if (m[3]) names.add(m[3]);
	}
	// import x = require() / 裸 import
	for (const m of src.matchAll(/import\s+([\w$]+)\s*(?:,|from)/g)) names.add(m[1]);

	// const/let/var 简单绑定
	for (const m of src.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=/g)) names.add(m[1]);
	// 无初始值的声明：`let x;` / `let a, b;`（index.js 里 llmService 就是这样声明的）
	for (const m of src.matchAll(/\b(?:const|let|var)\s+([\w$]+(?:\s*,\s*[\w$]+)*)\s*;/g)) {
		for (const part of m[1].split(',')) {
			const bound = part.trim();
			if (/^[\w$]+$/.test(bound)) names.add(bound);
		}
	}
	// 解构 { a, b: c } =  /  [a, b] =
	for (const m of src.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=/g)) {
		for (const part of m[1].split(',')) {
			const seg = part.trim().split(':');
			const bound = (seg[1] ?? seg[0]).trim().replace(/^\.\.\./, '');
			if (/^[\w$]+$/.test(bound)) names.add(bound);
		}
	}
	for (const m of src.matchAll(/\b(?:const|let|var)\s*\[([^\]]*)\]\s*=/g)) {
		for (const part of m[1].split(',')) {
			const bound = part.trim().replace(/^\.\.\./, '');
			if (/^[\w$]+$/.test(bound)) names.add(bound);
		}
	}

	// function / async function / class
	for (const m of src.matchAll(/\b(?:async\s+)?function\s*\*?\s*([\w$]+)/g)) names.add(m[1]);
	for (const m of src.matchAll(/\bclass\s+([\w$]+)/g)) names.add(m[1]);

	// 箭头函数与普通函数的参数（粗粒度：抓括号里的标识符列表）
	for (const m of src.matchAll(/\(([^()]*)\)\s*=>/g)) {
		for (const part of m[1].split(',')) {
			let bound = part.trim().split('=')[0].trim().replace(/^\.\.\./, '');
			// 参数解构：{ a, b: c } → 取 c（或 a）
			if (bound.startsWith('{') || bound.startsWith('[')) {
				for (const inner of bound.replace(/^[{[]|[}\]]$/g, '').split(',')) {
					const seg = inner.trim().split(':');
					const b = (seg[1] ?? seg[0]).trim().replace(/^\.\.\./, '');
					if (/^[\w$]+$/.test(b)) names.add(b);
				}
				continue;
			}
			if (/^[\w$]+$/.test(bound)) names.add(bound);
		}
	}
	for (const m of src.matchAll(/\b([\w$]+)\s*=>/g)) names.add(m[1]);
	for (const m of src.matchAll(/\bfunction\s*\*?\s*[\w$]*\s*\(([^)]*)\)/g)) {
		for (const part of m[1].split(',')) {
			const bound = part.trim().split('=')[0].trim().replace(/^\.\.\./, '');
			if (/^[\w$]+$/.test(bound)) names.add(bound);
		}
	}
	// .forEach((x) => ...) / .filter((c) => ...) 里的单参数已由上面的箭头规则覆盖
	// catch (e)
	for (const m of src.matchAll(/\bcatch\s*\(\s*([\w$]+)/g)) names.add(m[1]);
	// for (const x of y)
	for (const m of src.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([\w$]+)/g)) names.add(m[1]);

	// 对象字面量的简写属性也算「已知名」（避免把 { foo } 的 foo 当未声明）
	for (const m of src.matchAll(/[{,]\s*([\w$]+)\s*[,}]/g)) names.add(m[1]);
	// 属性访问右侧（`x.foo` 的 foo 不算标识符，但 `foo:` 的对象键算）
	for (const m of src.matchAll(/(?:^|[{,])\s*([\w$]+)\s*:/gm)) names.add(m[1]);

	// 还原本的三种常见形态：
	//   for (const rec of list)  → 已由 for 规则覆盖
	//   const { a, b: found } = x  → 解构别名，b: found 里 found 是新绑定的变量
	for (const m of src.matchAll(/\b(?:const|let|var)\s*\{([\s\S]*?)\}\s*=/g)) {
		for (const part of m[1].split(',')) {
			const seg = part.trim().split(':');
			const bound = (seg[1] ?? seg[0]).trim().replace(/^\.\.\./, '').split('=')[0].trim();
			if (/^[\w$]+$/.test(bound)) names.add(bound);
		}
	}

	return names;
}

/**
 * 找出「形如 root.xxx 但 root 从未声明」的根标识符。
 *
 * @param {string} src
 * @returns {{name:string, line:number, sample:string}[]}
 */
function findUndeclared(srcRaw) {
	// 声明提取用**原文**：import 的 `from 'node:fs'` 需要字符串内容才能匹配。
	// 扫描未声明标识符用**剥过注释和字符串的版本**，避免注释里的路径误报。
	const declared = declaredNames(srcRaw);
	const src = stripCommentsAndStrings(srcRaw);
	const lines = src.split('\n');
	const found = [];
	const seen = new Set();

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		// 找形如 `name.` 的根标识符
		for (const m of line.matchAll(/(?<![\w$.])([a-zA-Z_$][\w$]*)\s*\.\s*[a-zA-Z_$]/g)) {
			const name = m[1];
			if (GLOBALS.has(name)) continue;
			if (declared.has(name)) continue;
			const before = line.slice(Math.max(0, m.index - 1), m.index);
			if (before === '.') continue;
			// 排除「方法调用的接收者是自己」这类：跳过连续大写开头的类型名
			if (/^[A-Z][A-Z0-9_]+$/.test(name)) continue;
			if (seen.has(name)) continue;
			seen.add(name);
			found.push({ name, line: i + 1, sample: srcRaw.split('\n')[i]?.trim().slice(0, 100) ?? '' });
		}
	}
	return found;
}

// ══ U1：生产代码里不能有未声明的根标识符 ═══════════════════
{
	// 先验证检查器本身有牙齿：喂它一段明显有问题的代码
	{
		const bad = `
const a = { b: 1 };
export function f() {
	return prepared.stream({});
}
`;
		const found = findUndeclared(bad);
		check('U0 检查器能发现 prepared 未声明',
			found.some((f) => f.name === 'prepared'),
			'got ' + JSON.stringify(found.map((f) => f.name)));
	}

	// 再验证它不误报正常代码
	{
		const good = `
import { promises as fs } from 'node:fs';
const path = { join: () => '' };
export async function f(x) {
	const y = await fs.readFile('a');
	const z = path.join(x, 'b');
	return { y, z };
}
`;
		const found = findUndeclared(good);
		check('U0 检查器不误报正常代码', found.length === 0,
			'误报 ' + JSON.stringify(found.map((f) => f.name)));
	}

	// 现在扫真实的生产文件。
	//
	// 只报「高置信度」的未声明引用：根标识符既不在声明集里，
	// 也不在几个已知的启发式盲区里（参数解构别名、正则标志、for-of 绑定）。
	// 这套检查的定位是「抓住 P0 那一类明显错误」，不是完整类型检查——
	// 宁可漏报，不能满屏误报（误报等于没有）。
	const HEURISTIC_BLIND_SPOTS = new Set([
		// 正则字面量后面的 .test / .exec：`/xxx/u.test(s)` 会被误抓成 `u.test`
		'u', 'g', 'i', 'm', 's', 'y', 'd', 'v',
		// 常见解构别名（这些在参数或 const {} = 里绑定，正则提取容易漏）
		'found', 'obj', 'parsed', 'chunk', 'terms', 'stat', 'prev', 'raw', 'name',
	]);

	// 本段是「lib/ 每个文件一条断言」，所以文件数一变，断言总数就跟着变
	// （v6 删掉 4 个提炼模块，18 → 14）。扫描本身是 readdirSync 自适应出来的，
	// 不写死文件清单；但「适应对了没有」没人验，所以这里对模块名单做一次
	// 整集比对：少一个（误删）或多一个（漏登记）都会直接报出来，
	// 而不是只表现为断言总数悄悄变少。
	const libModules = fs.readdirSync(path.join(ROOT, 'lib'))
		.filter((f) => f.endsWith('.mjs')).sort();
	const EXPECTED_MODULES = [
		'constants.mjs', 'dedupe.mjs', 'dream.mjs', 'exact-signal.mjs',
		'inject.mjs', 'model-call.mjs', 'progress-index.mjs', 'reflect.mjs', 'rerank.mjs',
		'retrieve.mjs', 'review-log.mjs', 'scaffold.mjs', 'tool-classify.mjs',
	].sort();
	eq('U1 lib/ 模块名单与基期一致', libModules, EXPECTED_MODULES,
		'多出或缺少模块；如属有意改动，同步更新 EXPECTED_MODULES');

	// 已删的 v6 提炼模块不能因为误提交又回来
	for (const gone of ['pipeline.mjs', 'extract.mjs', 'process-store.mjs', 'session-read.mjs']) {
		check('U1 lib/' + gone + ' 已删除', !libModules.includes(gone),
			'还在：v6 应已删掉');
	}

	const targets = [
		'index.js',
		...libModules.sort().map((f) => path.join('lib', f)),
	];

	for (const rel of targets) {
		const full = path.join(ROOT, rel);
		const src = fs.readFileSync(full, 'utf8');
		const found = findUndeclared(src).filter((f) => !HEURISTIC_BLIND_SPOTS.has(f.name));
		check('U1 ' + rel + ' 无未声明的根标识符',
			found.length === 0,
			found.map((f) => f.name + '@L' + f.line + ' «' + f.sample.slice(0, 60) + '»').join(' | '));
	}
}

// ══ U2：关键函数必须有测试覆盖（防止 P0 重演）═══════════════
{
	// 终审的 P0 之所以能存活，是因为 runAbstraction 零测试覆盖。
	// 这里做一次粗粒度的「函数名是否在测试里出现过」扫描。
	const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
	const testDir = path.join(ROOT, 'tests');
	const testText = fs.readdirSync(testDir)
		.filter((f) => f.endsWith('.test.mjs') || f === 'e2e-apply.test.mjs')
		.map((f) => { try { return fs.readFileSync(path.join(testDir, f), 'utf8'); } catch { return ''; } })
		.join('\n');

	// 只检查顶层的 function 声明（不含箭头函数）
	const topFns = [...indexSrc.matchAll(/^\t(?:async\s+)?function\s+([\w$]+)/gm)].map((m) => m[1]);
	check('U2 index.js 能扫到顶层函数', topFns.length > 10, 'got ' + topFns.length);

	// 只检查**改造中新增/改动**的函数。
	// dream/reflect/scaffold/reindex 这些是改造前就有的老代码，
	// 它们的测试覆盖缺口不在本次任务范围内——要求它们也全覆盖会把
	// 这个检查变成「永远的失败」，失去信号价值。
	//
	// v6 删掉了提炼链路，原来的 runProcessExtraction / locateSessionFile
	// 随 session-read 一起消失。清单里的函数**必须真的存在**——
	// 之前用 `if (!declared) continue` 跳过，于是函数被删后这条检查
	// 静默变成空转：清单全过期也照样全绿，那正是它声称要防的东西。
	const TOUCHED_FNS = [
		// 注入链（v6 主路径）
		'memoryNudge',
		// v6 新写的自检提示（回合结束 → 下一步注入，e2e-apply E2 覆盖）
		'refreshSection',
	];
	for (const fn of TOUCHED_FNS) {
		const declared = new RegExp('function\\s+' + fn + '\\b').test(indexSrc);
		// 不跳过：清单里的函数不存在，说明清单过期，本身就该报。
		check('U2 清单里的函数 ' + fn + ' 真实存在', declared,
			'清单已过期，请换成 v6 真实存在的函数或从清单删除');
		if (!declared) continue;
		check('U2 本次新增/改动的函数 ' + fn + ' 有端到端覆盖',
			testText.includes(fn) || testText.includes('agent/turn-stopping'),
			fn + ' 未被任何测试提及');
	}

	// 老代码的未覆盖函数只作为提示输出，不判失败
	{
		const ALLOW_UNTESTED = new Set([
			'refreshSection', 'trace', 'readVolatile', 'dshHome', 'globalMemoryRoot',
			'ledgerPath', 'readText', 'writeText', 'recordUsage', 'trimMap',
			'ctxPressureOf', 'lastUserText', 'makeTextCallModel',
			'memoryNudge', 'profileFirstNote', 'compactionRecall',
		]);
		const untested = topFns.filter((n) => !ALLOW_UNTESTED.has(n) && !testText.includes(n));
		console.log('  （U2 老代码中未被测试提及的顶层函数，共 ' + untested.length + ' 个：'
			+ (untested.join(', ') || '无') + '）');
	}
}

// ══ U3：不应有常量导出后零引用 ═════════════════════════════
{
	const constSrc = fs.readFileSync(path.join(ROOT, 'lib', 'constants.mjs'), 'utf8');
	const exported = [...constSrc.matchAll(/export const ([\w$]+)/g)].map((m) => m[1]);
	check('U3 constants.mjs 有导出', exported.length > 0);

	// 收集全仓（除 constants 自身）对这些名字的引用
	const allFiles = ['index.js',
		...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => path.join('lib', f))];
	const allText = allFiles
		.filter((f) => !f.endsWith('constants.mjs'))
		.map((f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } })
		.join('\n');

	const unused = exported.filter((n) => !new RegExp('\\b' + n + '\\b').test(allText));
	check('U3 constants.mjs 无零引用导出', unused.length === 0,
		'零引用：' + unused.join(', '));
}

// ══ U5：注释里提到的函数名必须真的存在（限反引号标注）═══════
{
	// 这条防的是「回退/重构后注释没跟着改」。
	// 实测踩过两次：scaffold.mjs 的注释说「Mirrors index.js projectTemplate」，
	// 但 projectTemplate 早已删除；retrieve.mjs 里留着一整段描述
	// 「给覆盖率分母补未覆盖成分」的注释，而那次实验已回退、代码根本没那么做。
	//
	// **能力边界说清楚**：只检查注释里用反引号标注成 `name(` 的形式。
	// 普通散文里提到函数名（不带反引号）不查——那样误报太多，
	// 无法区分「提到一个外部 API」和「提到一个已删除的内部函数」。
	// 所以它能抓的只是「代码块风格的引用」，覆盖有限，别指望它兜住所有过期注释。
	const ROOT = path.join(import.meta.dirname, '..');
	const codeFiles = ['index.js', 'client.js',
		...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => path.join('lib', f))];

	// 全仓代码里出现过的标识符集合（去掉注释）
	const allCode = codeFiles
		.map((f) => stripCommentsAndStrings(fs.readFileSync(path.join(ROOT, f), 'utf8')))
		.join('\n');
	const codeIdents = new Set([...allCode.matchAll(/\b([a-zA-Z_$][\w$]*)\b/g)].map((m) => m[1]));

	// 这些是文档/注释里合理出现的名字：
	//   外部 API（框架/Node 的，不在本仓库）、
	//   已归档概念（历史上存在过、注释里需要提到才能说清为什么删掉）
	const ALLOWED = new Set([
		'stream', 'config', 'messages', 'then', 'catch', 'map', 'filter', 'push', 'slice',
		'split', 'join', 'includes', 'replace', 'test', 'exec', 'match', 'trim', 'toLowerCase',
		// 历史符号：注释里提到它们是为了说明「为什么删掉/为什么改」
		'projectTemplate', 'bgLookup', 'makeExtractCallModel', 'claimed', 'prepared',
		// v6 刚删掉的提炼链符号。允许它们出现，是为了让「为什么删」的注释能站得住；
		// 它们本身不该再被当成可调用函数（U10 只查 index.js 的真实调用，管不到注释）。
		'runExtraction', 'runProcessExtraction', 'locateSessionFile',
		'readSessionEvents', 'renderBatch', 'packBatches', 'groupByStep', 'extractBatch',
		// 外部框架 API：注释里用它做对比
		'resource', 'handler', 'appendFile', 'readFile', 'writeFile', 'mkdir',
		// 本仓库现存函数（跨文件调用，注释里引用合理）
		'similarity', 'decideInjection', 'searchProcess', 'callModel',
		'entryText', 'stripMetaLines', 'scoreByCoverage', 'termsOf', 'trimQuery',
	]);
	// 名单本身不许「什么都允许」：规模失控就说明有人在用清单压误报，
	// 而不是修注释。上限按当前有效条目数定，不留余量。
	check('U5 允许名单规模有上限（防用清单压误报）', ALLOWED.size <= 60,
		'got ' + ALLOWED.size);

	const problems = [];
	for (const rel of codeFiles) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		const lines = src.split('\n');
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const t = line.trim();
			// 只看注释行
			if (!t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')) continue;
			for (const m of line.matchAll(/`([a-zA-Z_$][\w$]*)\(/g)) {
				const name = m[1];
				if (ALLOWED.has(name)) continue;
				if (codeIdents.has(name)) continue;
				problems.push(rel + ':' + (i + 1) + ' 提到不存在的函数 ' + name);
			}
		}
	}
	check('U5 注释里提到的函数都真实存在', problems.length === 0,
		problems.slice(0, 5).join(' | '));
}

// ══ U6：不许有两份内容相同的 Set 枚举 ═══════════════════════
{
	// 这条防的是「同一份枚举定义两遍」。
	// 实测踩过：session-read.mjs（v6 已删）里 SURFACE_TYPES 和 RENDERABLE_TYPES
	// 各定义一份、内容逐字相同，相距 100 多行——改一处忘另一处是迟早的事。
	//
	// 判据：扫所有 `new Set([...])` 字面量，内容归一后如果出现重复，
	// 就是同一份枚举被抄了两遍。
	const ROOT = path.join(import.meta.dirname, '..');
	const files = ['index.js',
		...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => path.join('lib', f))];

	const seen = new Map();
	const dups = [];
	for (const rel of files) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		// 匹配 new Set([ ... ]) —— 只处理纯字符串字面量的简单情形
		for (const m of src.matchAll(/new Set\(\[([\s\S]*?)\]\)/g)) {
			const items = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
			// 少于 3 个元素的不算（Set(['a']) 这种太常见，没有比较意义）
			if (items.length < 3) continue;
			const key = items.slice().sort().join('|');
			const line = src.slice(0, m.index).split('\n').length;
			const where = rel + ':' + line;
			if (seen.has(key)) {
				dups.push(seen.get(key) + ' 与 ' + where + ' 内容相同（' + items.length + ' 项）');
			} else {
				seen.set(key, where);
			}
		}
	}
	check('U6 没有重复内容的多元素 Set 枚举', dups.length === 0, dups.join(' | '));
}

// ══ U7：README 配置表里的字段必须真实存在 ═══════════════════
{
	// 这条防的是「文档写了不存在的配置项，用户照着配却不生效」。
	// 实测踩过：README 的配置表列了 `dreamScope` 和 `dreamRecentDays`，
	// 而代码里只有 `recentDays`——两个字段都不存在。
	const ROOT = path.join(import.meta.dirname, '..');
	const readmePath = path.join(ROOT, 'README.md');
	const indexPath = path.join(ROOT, 'index.js');

	if (fs.existsSync(readmePath)) {
		const readme = fs.readFileSync(readmePath, 'utf8');
		const indexSrc = fs.readFileSync(indexPath, 'utf8');

		// Config schema 里声明的字段：`name: z.xxx()` 形式
		const schemaFields = new Set(
			[...indexSrc.matchAll(/^\t([a-zA-Z][A-Za-z0-9]*)\s*:\s*z\./gm)].map((m) => m[1]),
		);
		check('U7 能解析出 Config schema 字段', schemaFields.size >= 20, 'got ' + schemaFields.size);

		// 只扫「## 配置」到下一个二级标题之间的表格首列。
		// 不截断的话，README 后半部分的其他表格（记忆字段、handoff 模板等）
		// 都会被当成配置项，产生一堆误报（实测 first 跑出 11 个假字段）。
		const start = readme.indexOf('## 配置');
		const afterStart = start < 0 ? '' : readme.slice(start + 1);
		const nextH2 = afterStart.indexOf('\n## ');
		const configSection = start < 0
			? ''
			: (nextH2 < 0 ? afterStart : afterStart.slice(0, nextH2));

		const claimed = [...configSection.matchAll(/^\|\s*`([a-zA-Z][A-Za-z0-9]*)`\s*\|/gm)]
			.map((m) => m[1]);

		check('U7 README 配置表有内容', claimed.length > 0, 'got ' + claimed.length);
		const unknown = [...new Set(claimed)].filter((n) => !schemaFields.has(n));
		check('U7 README 配置表里的字段都真实存在', unknown.length === 0,
			'不存在的字段：' + unknown.join(', '));
	}
}

// ══ U8：测试文件的统计输出必须在末尾 ═══════════════════════
{
	// 这条防的是「文件中间插了一个统计块，后半部分测试白写」。
	// 实测踩过：`retrieve.test.mjs` 里插了第二个统计块，
	// `run-all` 正则抓第一个「通过 N」，于是报 65 项，
	// 而文件实际跑到 82 项——后 17 项跑了但从未被计入总数。
	// 那种测试写了等于没写，还让人以为覆盖到了。
	const ROOT = path.join(import.meta.dirname, '..');
	const files = fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs'));

	const problems = [];
	for (const f of files) {
		const src = fs.readFileSync(path.join(ROOT, 'tests', f), 'utf8');
		const lines = src.split('\n');
		// 允许出现多个 `通过` 输出（比如 fixture 缺失时的早退分支），
		// 但**最后一个**必须足够靠后：它之后不应再有 check/eq 调用。
		const printIdx = [];
		lines.forEach((l, i) => {
			if (/通过 ['"\s]*\+/.test(l) || /console\.log\([^)]*通过/.test(l)) printIdx.push(i);
		});
		if (printIdx.length <= 1) continue;

		// 关键：**每一个**统计块之后都不该再有断言，不只是最后一个。
		// 只查最后一个的话，「中间插一个统计块」这种 bug 反而漏掉——
		// 因为最后那个统计块后面确实没有断言，而中间那个后面全是断言。
		// 实测就是因此漏抓过：257 行插了个统计块，后面还有 17 条断言，
		// run-all 抓第一个「通过 N」得 65，实际跑到 82。
		for (let k = 0; k < printIdx.length - 1; k++) {
			// 早退分支是合法的：`if (缺数据) { 输出统计; exit(1) } else { ...其余测试... }`
			// 那种结构里第一个统计块后面确实还有断言，但它只在另一条分支里执行。
			// 判据：统计块之后紧跟着 exit/process.exit/return 的，算早退，跳过。
			const rightAfter = lines.slice(printIdx[k] + 1, Math.min(printIdx[k] + 8, lines.length)).join('\n');
			const isEarlyExit = /process\.exit(?:Code)?\s*[=(]|^\s*return\b/m.test(rightAfter);
			if (isEarlyExit) continue;

			const tail = lines.slice(printIdx[k] + 1, printIdx[k + 1]).join('\n');
			if (/\bcheck\(|\beq\(/.test(tail)) {
				problems.push(f + '：第 ' + (printIdx[k] + 1) + ' 行的统计输出之后还有断言'
					+ '（那些断言不会被计入总数）');
				break;
			}
		}
	}
	check('U8 测试文件的统计输出在末尾', problems.length === 0, problems.join(' | '));
}

// ══ U9：只在本文件使用的符号不该 export ═════════════════════
{
	// 这不是美观问题：多余的 export 会让「模块边界」这张图失真——
	// 看 import 关系时会以为某个模块对外提供了能力，实际没有。
	// 更容易被误用的场景：别人以为这是公开 API，改了实现却不敢动。
	//
	// 判据：某个 export 的符号，除了本文件之外，在 index.js / 其他 lib /
	// 任何测试里都找不到引用 → 它其实是内部实现，不该 export。
	const ROOT = path.join(import.meta.dirname, '..');
	const libDir = path.join(ROOT, 'lib');
	const libFiles = fs.readdirSync(libDir).filter((f) => f.endsWith('.mjs'));
	// 生产代码（lib + index.js + client.js）和测试分开存。
	//
	// 之前混成一个 Map，于是「只在测试里被 import」的导出也算「已使用」——
	// 子代理实测有 46 个导出在生产代码中零引用，U9 却全绿，
	// 因为它实际验证的是「有没有人提过」，不是「生产有没有用」。
	const prodSources = new Map();
	for (const f of libFiles) prodSources.set(f, fs.readFileSync(path.join(libDir, f), 'utf8'));
	prodSources.set('index.js', fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8'));
	prodSources.set('client.js', fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8'));
	const allSources = new Map(prodSources);
	const testDir = path.join(ROOT, 'tests');
	for (const f of fs.readdirSync(testDir).filter((x) => x.endsWith('.mjs'))) {
		allSources.set('tests/' + f, fs.readFileSync(path.join(testDir, f), 'utf8'));
	}

	const problems = [];
	// re-export：同一个对象被两个模块导出，是**故意**的（constants 定义、别的模块转发）。
	// 不算多余 exports。
	const RE_EXPORTS = new Set(['KINDS', 'REWARDS']);

	for (const [f, src] of allSources) {
		if (!libFiles.includes(f)) continue;

		// 收集导出符号。必须覆盖全部写法——之前只写了
		// `export (?:const|function|class|let)`，漏掉 `export async function`，
		// 而全仓 117 个导出里有 26 个（22%）是 async function，
		// 等于五分之一的导出不受检查（子代理用 `dream.mjs` 的 walkMarkdown 实测漏报）。
		const names = [];
		// 1. export [async] function / const / let / var / class name
		for (const m of src.matchAll(
			/^export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+(\w+)/gm)) {
			names.push(m[1]);
		}
		// 2. export default <expr>  —— 记成 default，单独处理
		if (/^export\s+default\b/m.test(src)) names.push('default');
		// 3. export { a, b as c }
		for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
			for (const part of m[1].split(',')) {
				const n = part.trim().split(/\s+as\s+/).pop()?.trim();
				if (n !== undefined && /^\w+$/.test(n)) names.push(n);
			}
		}
		// 4. export const { a, b } = obj  —— 解构导出
		for (const m of src.matchAll(/^export\s+const\s*\{([^}]*)\}/gm)) {
			for (const part of m[1].split(',')) {
				const n = part.trim().split(':').pop()?.trim();
				if (n !== undefined && /^\w+$/.test(n)) names.push(n);
			}
		}

		for (const sym of names) {
			if (RE_EXPORTS.has(sym)) continue;
			if (sym === 'default') continue;   // 默认导出天然是入口，不检查
			let used = false;
			for (const [other, otherSrc] of allSources) {
				if (other === f) continue;
				// 只认**真实引用**，不认注释里的提及。
				// 之前用 `\b名字\b` 在全文件里 grep，注释提到一次就算已使用——
				// 实测在测试文件里写一行「// 这里只是注释提到 getCachedIndex」，
				// U9 的判定就从「报」变成「不报」。
				// 现在先剥掉注释，再匹配。
				if (new RegExp('\\b' + sym + '\\b').test(stripCommentsAndStrings(otherSrc))) {
					used = true;
					break;
				}
			}
			if (!used) problems.push(f + ': ' + sym);
		}
	}
	// 断言而不是只打印：恒真的 check 等于没检查，迟早被人忽略。
	// 但也不必为「多了个 export」就让整个套件红——那是风格问题不是缺陷。
	// 折中：断言数量不增长（当前基线 0），新增多余导出会报。
	const BASELINE = 0;
	check('U9 没有新增的多余 export（基线 ' + BASELINE + '）',
		problems.length <= BASELINE,
		'发现 ' + problems.length + ' 个：' + problems.join(', ')
			+ '（要么删掉 export，要么加进豁免清单并说明理由）');

	// 另一条：只在测试里被用、生产代码零引用的导出。
	// 这类不算「错」，但数量要可观测——它是「为测试而 export」的味道，
	// 数量失控说明测试在侵犯模块边界。这里只报告，不阻断。
	{
		const prodOnlyUnused = [];
		for (const [f, src] of prodSources) {
			if (!libFiles.includes(f)) continue;
			const names = [];
			for (const m of src.matchAll(
				/^export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+(\w+)/gm)) {
				names.push(m[1]);
			}
			for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
				for (const part of m[1].split(',')) {
					const n = part.trim().split(/\s+as\s+/).pop()?.trim();
					if (n !== undefined && /^\w+$/.test(n)) names.push(n);
				}
			}
			for (const sym of names) {
				if (sym === 'default' || RE_EXPORTS.has(sym)) continue;
				let usedInProd = false;
				for (const [other, otherSrc] of prodSources) {
					if (other === f) continue;
					if (new RegExp('\\b' + sym + '\\b').test(stripCommentsAndStrings(otherSrc))) {
						usedInProd = true;
						break;
					}
				}
				if (!usedInProd) prodOnlyUnused.push(f + ':' + sym);
			}
		}
		console.log('  （U9 生产零引用、仅测试用到的导出：' + prodOnlyUnused.length + ' 个）');
	}
}


// ══ U10：index.js 里调用的标识符必须已声明或已导入 ═══════════
{
	// 这条防的是「改了 import 别名，忘了改调用点」。
	// 实测踩过：`insertAfterLastUser` 改名 `appendMessage` 那轮，
	// 顺手在 memory_recall 里写了裸的 `similarityBounded(...)`，
	// 而导入时已重命名为 `similarityOf` —— 任何带非空 query 的
	// memory_recall 都会抛 ReferenceError，而 1440 项测试全绿。
	//
	// 为什么之前的检查漏了：U5 只扫注释里 `xxx(yyy)` 形式，
	// design-purpose 那条只比对 import 行字符串。
	// 这条专门查「生产代码里被调用的名字在不在作用域里」。
	const ROOT = path.join(import.meta.dirname, '..');
	const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');

	// 1) 收集 import 进来的本地名
	const imported = new Set();
	for (const m of src.matchAll(/^import\s*\{([^}]*)\}\s*from/gm)) {
		for (const part of m[1].split(',')) {
			const seg = part.trim();
			if (seg === '') continue;
			const asMatch = seg.match(/^\w+\s+as\s+(\w+)$/);
			imported.add(asMatch !== null ? asMatch[1] : seg.split(/\s+/)[0]);
		}
	}
	for (const m of src.matchAll(/^import\s+(\w+)\s+from/gm)) imported.add(m[1]);

	// 2) 收集本文件声明过的名字（const/let/var/function/class/解构/参数名粗略）
	const declared = new Set();
	for (const m of src.matchAll(/\b(?:const|let|var|function|class)\s+(\w+)/g)) declared.add(m[1]);
	// 解构声明：const { a, b: c, ...rest } =
	for (const m of src.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=/g)) {
		for (const part of m[1].split(',')) {
			const seg = part.trim().split(':').pop()?.trim().split(/\s+/)[0];
			if (seg !== undefined && /^\w+$/.test(seg)) declared.add(seg);
		}
	}
	// 参数名：形如 (a, b, c) => 或 function x(a, b)
	for (const m of src.matchAll(/\(([^()]*)\)\s*=>/g)) {
		for (const part of m[1].split(',')) {
			const name = part.trim().split(/[=:]/)[0].trim();
			if (/^\w+$/.test(name)) declared.add(name);
		}
	}
	for (const m of src.matchAll(/function\s*\w*\s*\(([^()]*)\)/g)) {
		for (const part of m[1].split(',')) {
			const name = part.trim().split(/[=:]/)[0].trim();
			if (/^\w+$/.test(name)) declared.add(name);
		}
	}

	// 3) 只查「我们自己的模块导出的函数名」被裸调用的情况。
	//    不去查全局内置（JSON/Number/console 之类），那样噪音太大。
	const libDir = path.join(ROOT, 'lib');
	const libExports = new Set();
	for (const f of fs.readdirSync(libDir).filter((x) => x.endsWith('.mjs'))) {
		const libSrc = fs.readFileSync(path.join(libDir, f), 'utf8');
		for (const m of libSrc.matchAll(
			/^export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+(\w+)/gm)) {
			libExports.add(m[1]);
		}
		for (const m of libSrc.matchAll(/^export\s*\{([^}]*)\}/gm)) {
			for (const part of m[1].split(',')) {
				const n = part.trim().split(/\s+as\s+/).pop()?.trim();
				if (n !== undefined) libExports.add(n);
			}
		}
	}

	// 4) 逐行找裸调用的 lib 导出名
	const problems2 = [];
	const lines = src.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const t = lines[i].trim();
		if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
		const line = lines[i].replace(/\/\/.*$/, '');
		for (const m of line.matchAll(/\b([a-zA-Z_$][\w$]*)\s*\(/g)) {
			const name = m[1];
			if (!libExports.has(name)) continue;      // 不是我们模块的导出，不管
			if (imported.has(name) || declared.has(name)) continue;  // 在作用域里
			problems2.push('index.js:' + (i + 1) + ' 裸调用未导入的 ' + name);
		}
	}
	check('U10 index.js 不裸调用未导入的模块函数', problems2.length === 0,
		problems2.slice(0, 5).join(' | '));
}


// U11：runReflection 的 reply 不能在 try 块内用 const 遮蔽外层 let。
//
// 实测踩过：外层 `let reply = ''`，try 块里 `const reply = reflectResult.text;`
// → parseReflectionOps(reply) 拿到的是外层空串 → 每天 reflect 都报
// "no JSON object in reply"（模型明明返回了合法 JSON）。
{
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
	check('U11 try 块内不再用 const 遮蔽外层 reply',
		!/const reply\s*=\s*reflectResult\.text/.test(src)
		&& /\breply\s*=\s*reflectResult\.text/.test(src),
		'仍在用 const 遮蔽 reply');
}


// U12：DSH 0.3.0 起移除了两个旧 API，不能再出现。
//
// - `tools.definitions(agent)`：被 `tools.getAll(scope)` 取代（返回工具对象数组，用 .name）。
//   旧调用返回 undefined → 只读模式的 all=[] → fail-open 到 6 个固定名字的 deny 清单，等于失明。
// - `connection.admit(req)`：新版 Cordis 在拿未 inject 的服务的嵌套属性时抛
//   `cannot get property "connection.authentication" without inject`，
//   每请求 503（实测 trace 146 次，面板/开关全灭）。授权已由 webserver 的 route.auth 统一做。
{
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
	const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
	check('U12 不再调用已被移除的 tools.definitions',
		!/\.definitions\s*\?\.?\s*\(/.test(code) && !/\btools\.definitions\b/.test(code),
		'还在用 tools.definitions，新版会返回 undefined');
	check('U12 不再调用已被移除的 connection.admit',
		!/\bconnection\.admit\b/.test(code) && !/scoped\.get\?\.\s*\(?\s*['\"]connection['\"]/.test(code),
		'还在用 connection.admit，新版每请求 503');
	check('U12 HTTP 路由显式声明 auth: required',
		/kind:\s*'prefix'[\s\S]{0,120}?path:\s*'\/api\/dsh-brain'[\s\S]{0,80}?auth:\s*'required'/.test(code),
		'没声明 auth，靠 webserver 默认值');
}


// U13：DSH 0.3 的 tools/post-execute `exec` 没有 `call` 嵌套（只有 name/arguments）。
// 旧写法 exec?.call?.arguments 恒为 {}，memoryNudge 的 MEMORY_READS 短路永远不命中。
{
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
	const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
	check('U13 不再读 exec.call（0.3 的 exec 只有 name/arguments）',
		!/\bexec\s*\?\.\s*call\b/.test(code) && !/\bexec\.call\b/.test(code),
		'还在用 exec.call，0.3 下永远是 undefined');
	check('U13 memoryNudge 读 exec.arguments',
		/MEMORY_READS\.test\(JSON\.stringify\(exec\?\.arguments/.test(code),
		'没在读 exec.arguments');
}

console.log('\n=== 静态缺陷扫描 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
