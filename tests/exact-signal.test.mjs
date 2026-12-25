/**
 * 精确信号检索的单元测试。
 */

import {
	SIGNAL_KINDS,
	extractSignals,
	matchExact,
	searchExact,
} from '../lib/exact-signal.mjs';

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

// ── extractSignals：抽出精确信号 ────────────────────────────
{
	// 文件名
	{
		const sigs = extractSignals('插件装不上，pnpm-lock.yaml 里没有记录');
		eq('抽出文件名', sigs.map((s) => s.text), ['pnpm-lock.yaml']);
		eq('判定为 file', sigs[0].kind, 'file');
	}

	// 路径
	{
		const sigs = extractSignals('看 C:\\Users\\demo\\.dsh\\memory 这个目录');
		check('抽出 Windows 路径', sigs.some((s) => s.text.includes('C:\\Users')));
		eq('判定为 path', sigs.find((s) => s.text.includes('C:\\Users')).kind, 'path');
	}

	// 代码标识符
	{
		const sigs = extractSignals('memory_write 这个工具怎么用');
		eq('抽出带下划线标识符', sigs.map((s) => s.text), ['memory_write']);
		eq('判定为 identifier', sigs[0].kind, 'identifier');
	}

	// 全大写缩写
	{
		const sigs = extractSignals('ZSTD 帧必须逐帧解压');
		check('抽出全大写缩写', sigs.some((s) => s.text === 'ZSTD'));
	}

	// 大小写混合
	{
		const sigs = extractSignals('OpenPyXL 写入大文件');
		check('抽出大小写混合标识符', sigs.some((s) => s.text === 'OpenPyXL'));
	}

	// 含数字
	{
		const sigs = extractSignals('FTS5 的 trigram 分词');
		check('抽出含数字标识符', sigs.some((s) => s.text === 'FTS5'));
	}

	// 错误码
	{
		const sigs = extractSignals('报错 0x80070057 是什么');
		check('抽出错误码', sigs.some((s) => s.text === '0x80070057'));
	}

	// 引号内容
	{
		const sigs = extractSignals('文档里写的"上下文压缩"是什么意思');
		check('抽出引号内容', sigs.some((s) => s.text === '上下文压缩'));
	}

	// 纯中文查询：不该抽出任何精确信号
	{
		eq('纯中文不抽信号', extractSignals('今晚吃什么比较好'), []);
		eq('中文疑问句不抽信号', extractSignals('怎么提高检索精度'), []);
		eq('口语不抽信号', extractSignals('我的快递怎么还没来'), []);
	}

	// 空输入
	eq('空串', extractSignals(''), []);
	eq('null', extractSignals(null), []);
	eq('纯空白', extractSignals('   '), []);
}

// ── 不要过度抽取 ────────────────────────────────────────────
{
	// 普通小写英文单词会被识别为「弱信号」，但不能单独用于精确判定
	const sigs = extractSignals('please tell me the answer');
	check('普通英文词被判为弱信号',
		sigs.every((s) => s.kind === 'weakIdentifier'),
		'got ' + JSON.stringify(sigs));
	// 只有弱信号时，searchExact 应返回 undefined 走模糊检索
	eq('只有弱信号时不做精确判定',
		searchExact([{ id: 'e', claim: 'answer is 42 somewhere' }], 'please tell me the answer'),
		undefined);

	// 单个字母不抽
	eq('单字母不抽', extractSignals('a b c'), []);

	// 短数字不抽（<5 位）
	eq('短数字不抽', extractSignals('0.54 这个值'), []);

	// 弱信号与强信号同时存在时，强信号主导，可以精确判定
	{
		const sigs = extractSignals('zstd 报错 0x80070057');
		check('混合时含强信号', sigs.some((s) => s.kind === 'code'));
		const r = searchExact([{ id: 'e', claim: 'zstd 解压报 0x80070057' }], 'zstd 报错 0x80070057');
		check('有强信号时可以做精确判定', Array.isArray(r) && r.length === 1);
	}
}

// ── matchExact：精确匹配 ────────────────────────────────────
{
	const entries = [
		{ id: 'e1', claim: '插件装不上是因为 pnpm-lock.yaml 里没有记录' },
		{ id: 'e2', claim: '会话文件是多个 ZSTD 帧拼接，必须逐帧解压' },
		{ id: 'e3', claim: 'memory_write 的 layer 参数决定写到哪一层' },
		{ id: 'e4', claim: '压缩阈值由 dsh-compaction-tuner 管理' },
	];

	{
		const sigs = extractSignals('pnpm-lock.yaml 的问题');
		const r = matchExact(entries, sigs);
		eq('精确命中 pnpm 条目', r.length, 1);
		eq('命中 e1', r[0].entry.id, 'e1');
		check('记录命中的信号', r[0].matchedSignals.includes('pnpm-lock.yaml'));
		check('精确命中得分高', r[0].score > 0.6);
	}

	{
		// 大小写不敏感
		const sigs = extractSignals('zstd 帧');
		const r = matchExact(entries, sigs);
		check('小写查询命中大写原文', r.some((x) => x.entry.id === 'e2'),
			'got ' + JSON.stringify(r.map((x) => x.entry.id)));
	}

	{
		const sigs = extractSignals('memory_write');
		const r = matchExact(entries, sigs);
		eq('命中 memory_write 条目', r[0]?.entry.id, 'e3');
	}

	{
		// 库里没有的信号 → 0 命中
		const sigs = extractSignals('不存在的文件 xyz-not-here.yaml');
		const r = matchExact(entries, sigs);
		eq('库里没有则不命中', r.length, 0);
	}

	// 空输入
	eq('无信号', matchExact(entries, []), []);
	eq('无条目', matchExact([], extractSignals('a.yaml')), []);
}

// ── searchExact：三态返回 ───────────────────────────────────
{
	const entries = [
		{ id: 'e1', claim: '插件装不上是因为 pnpm-lock.yaml 里没有记录' },
	];

	// 有信号 + 命中
	{
		const r = searchExact(entries, 'pnpm-lock.yaml 报错');
		check('有信号且命中返回数组', Array.isArray(r));
		eq('命中 1 条', r.length, 1);
	}

	// 有信号 + 没命中 → 空数组（不是 undefined）
	{
		const r = searchExact(entries, '不存在的包 whatever.toml');
		check('有信号但没命中返回空数组', Array.isArray(r) && r.length === 0,
			'got ' + JSON.stringify(r));
	}

	// 没有信号 → undefined（调用方应落到模糊检索）
	{
		const r = searchExact(entries, '怎么提高检索精度');
		eq('无信号返回 undefined', r, undefined);
	}
}

// ── 关键指标：无关查询 0 误命中 ─────────────────────────────
{
	const entries = [
		{ id: 'e1', claim: '插件装不上是因为 pnpm-lock.yaml 里没有记录' },
		{ id: 'e2', claim: '会话文件是多个 ZSTD 帧拼接，必须逐帧解压' },
		{ id: 'e3', claim: 'memory_write 的 layer 参数决定写到哪一层' },
		{ id: 'e4', claim: '压缩阈值由 dsh-compaction-tuner 管理' },
		{ id: 'e5', claim: 'excel 表格列宽要按内容自适应' },
	];

	const unrelated = [
		'今晚吃什么比较好', '最近有点失眠怎么办', '附近有什么好吃的', '有什么好书推荐',
		'这个字怎么念', '今天天气不错', '我想吃火锅', '给我讲个笑话', '推荐一部电影',
		'明天要下雨吗', '股票会涨吗', '你叫什么名字', '讲个故事', '红烧肉怎么做好吃',
		'周末去哪玩', '今天几号', '你好吗', '我不知道', '随便聊聊', '天气真热',
		'用了两次就没电', '最近文件丢失', '页面加载不出来', '我的文档乱码',
		'煮鸡蛋要几分钟', '火车票可以改签吗', '为什么皮肤过敏', '打印机不出纸',
		'显示器闪屏', '为什么复制慢',
	];

	let fp = 0;
	for (const q of unrelated) {
		const r = searchExact(entries, q);
		// undefined = 无信号（走模糊）；空数组 = 有信号但没命中；都算正确
		// 只有非空数组才算误命中
		if (Array.isArray(r) && r.length > 0) {
			fp++;
			console.log('  误命中:', q, '→', r[0].entry.id);
		}
	}
	eq('无关查询 0 误命中', fp, 0);

	// 相关查询必须有信号且命中
	const relevant = ['pnpm-lock.yaml', 'ZSTD', 'memory_write', 'dsh-compaction-tuner'];
	let hits = 0;
	for (const q of relevant) {
		const r = searchExact(entries, q);
		if (Array.isArray(r) && r.length > 0) hits++;
	}
	eq('精确查询全部命中', hits, relevant.length);
}

// ── 常量 ────────────────────────────────────────────────────
{
	eq('SIGNAL_KINDS 七类', SIGNAL_KINDS.length, 7);
	check('含 path', SIGNAL_KINDS.includes('path'));
	check('含 identifier', SIGNAL_KINDS.includes('identifier'));
	check('含 weakIdentifier', SIGNAL_KINDS.includes('weakIdentifier'));
}

// ── 词边界：Word 不能命中 password/keyword/SWORD ──────────
{
	// 原实现用裸 includes，实测「PDF 转 Word」命中三条完全无关的条目且 score 都是 1.00
	const entries = [
		{ id: 'e2', claim: '配置里 password 明文保存，需要加密' },
		{ id: 'e3', claim: 'keyword 搜索只支持前缀匹配' },
		{ id: 'e5', claim: 'SWORD 是一个无关的加密工具' },
		{ id: 'e6', claim: 'Word 文档的列宽要按内容自适应' },
	];
	const sigs = extractSignals('PDF 转 Word');
	const r = matchExact(entries, sigs);
	eq('B1 Word 只命中真正的 Word 条目', r.length, 1);
	eq('B1 命中的是 e6', r[0].entry.id, 'e6');

	// 纯中文短语**不产生精确信号**：中文没有大小写和分隔符，
	// 抽出来就是普通词，精确匹配会和模糊匹配一样误命中。
	// 这类查询应该走模糊层。
	{
		eq('B2 纯中文短语不产生信号', extractSignals('压缩阈值'), []);
		// 引号里的中文是例外：用户特意加引号就是在强调这是术语
		const quoted = extractSignals('文档里写的"上下文压缩"是什么意思');
		check('B2 引号中文能产生信号', quoted.some((s) => s.text === '上下文压缩'));
		const r2 = matchExact([{ id: 'c1', claim: '上下文压缩在占用 90% 时触发' }], quoted);
		check('B2 引号中文能命中', r2.length === 1);
	}

	// 路径信号不受词边界限制
	{
		const p = [{ id: 'p1', claim: '日志在 C:\\Users\\demo\\logs 下' }];
		const r3 = matchExact(p, extractSignals('看 C:\\Users\\demo\\logs'));
		check('B3 路径信号能命中', r3.length === 1);
	}

	// 数字信号也要有边界：54 不该命中 1540
	{
		const nums = [
			{ id: 'n1', claim: '超时设为 15400 毫秒' },
			{ id: 'n2', claim: '阈值是 0x80070057' },
		];
		const r4 = matchExact(nums, extractSignals('报错 0x80070057'));
		eq('B4 错误码只命中正确条目', r4.length, 1);
		eq('B4 命中的是 n2', r4[0].entry.id, 'n2');
	}
}

// ── 精确层空结果必须落回模糊层（由 retrieve 保证，这里测信号侧）──
{
	// 有信号但库里没有 → 返回空数组（retrieve 会据此落回模糊层）
	const entries = [{ id: 'e1', claim: '上下文压缩默认在占用 90% 时触发' }];
	const r = searchExact(entries, 'ZSTD 压缩怎么调');
	check('B5 有信号但库中无 → 返回空数组', Array.isArray(r) && r.length === 0);
	// 注意：retrieve.searchProcess 收到空数组时会继续走模糊层，
	// 所以「ZSTD 压缩怎么调」最终仍能通过「压缩」召回 e1。
}

console.log('\n=== 精确信号检索测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
} else {
	console.log('全部通过');
}
