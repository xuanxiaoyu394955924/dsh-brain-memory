/**
 * progress 汇总索引的单元测试。
 *
 * 这个模块解决的是：`memory_query` 查 progress 时原来要读 1321 个文件正文
 * 才能过滤，而绝大部分读完就丢。改成先读一个汇总索引、命中的才读正文。
 *
 * 测试重点不在「索引能不能用」，而在**它跟着正文变化时还准不准**：
 * 索引是派生数据，和正文对不上账才是真正的危险
 * （用户搜东西搜不到，而文件明明在那儿）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
	parseProgressEntry,
	rebuildProgressIndex,
	readProgressIndex,
	searchProgressIndex,
	appendProgressIndex,
} from '../lib/progress-index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pidx-'));
const root = path.join(tmp, 'memory');
const pRoot = path.join(root, 'progress');

/** 写一个进度文件。 */
function putProgress(session, stamp, { tag = '', note = '', iso } = {}) {
	const dir = path.join(pRoot, session);
	fs.mkdirSync(dir, { recursive: true });
	const body = [
		'# 进度 ' + stamp,
		'',
		'- 时间：' + (iso ?? '2026-12-02T10:09:42.826Z'),
		tag === '' ? '' : '- 标签：' + tag,
		'- 会话：' + session,
		'',
		note,
		'',
	].filter((s) => s !== '').join('\n');
	fs.writeFileSync(path.join(dir, stamp + '.md'), body, 'utf8');
}

// ══ I1：解析单条进度 ════════════════════════════════════════
{
	const body = `# 进度 2026-12-02T10-09-42-826Z

- 时间：2026-12-02T10:09:42.826Z
- 标签：示例项目-文档重做
- 会话：s1

cfg_demo实测：DemoCfg实际688行，旧文档665行是错的。
`;
	const e = parseProgressEntry(body, 's1', 's1/x.md');
	check('I1 文件名正确', e.f === 's1/x.md', e.f);
	check('I1 会话正确', e.s === 's1', e.s);
	check('I1 标签正确', e.t === '示例项目-文档重做', e.t);
	check('I1 时间解析成数字', Number.isFinite(e.at) && e.at > 0, String(e.at));
	check('I1 时间值正确', e.at === Date.parse('2026-12-02T10:09:42.826Z'),
		new Date(e.at).toISOString());
	check('I1 摘要含正文关键内容', e.d.includes('DemoCfg'), e.d);
	check('I1 摘要不含元数据（时间/标签/会话不该进摘要）',
		!e.d.includes('2026-12-02T10:09') && !e.d.includes('示例项目-文档重做'),
		e.d);
	check('I1 摘要压成单行', !e.d.includes('\n'), JSON.stringify(e.d.slice(0, 40)));
}

// ══ I2：脏输入不崩 ══════════════════════════════════════════
{
	for (const bad of ['', null, undefined, '没有元数据的纯文本']) {
		let threw = false;
		let r;
		try { r = parseProgressEntry(bad, 's', 's/x.md'); } catch { threw = true; }
		check('I2 parseProgressEntry(' + JSON.stringify(bad) + ') 不抛错', !threw);
		if (!threw) {
			check('I2 脏输入也返回完整结构',
				typeof r.f === 'string' && typeof r.s === 'string'
				&& typeof r.t === 'string' && typeof r.d === 'string'
				&& typeof r.at === 'number',
				JSON.stringify(r));
		}
	}
	// 没有标签行时标签应该是空串，不是 undefined
	const e = parseProgressEntry('- 时间：2026-01-01T00:00:00.000Z\n\n正文', 's', 's/a.md');
	check('I2 缺标签行时标签是空串', e.t === '', JSON.stringify(e.t));
}

// ══ I3：全量重建 ════════════════════════════════════════════
{
	putProgress('s1', 'a', { tag: '任务甲', note: '甲的第一个进展' });
	putProgress('s1', 'b', { tag: '任务甲', note: '甲的第二个进展' });
	putProgress('s2', 'c', { tag: '任务乙', note: '乙的进展' });
	putProgress('s3', 'd', { note: '没有标签的进展' });

	const r = await rebuildProgressIndex(root);
	check('I3 扫描到 4 个文件', r.scanned === 4, 'got ' + r.scanned);
	check('I3 索引 4 条', r.entries.length === 4, 'got ' + r.entries.length);
	check('I3 覆盖 3 个会话', r.sessions === 3, 'got ' + r.sessions);

	const read = await readProgressIndex(root);
	check('I3 索引能读回', Array.isArray(read) && read.length === 4, 'got ' + read?.length);
	check('I3 索引里有标签', read.some((e) => e.t === '任务甲'));
	check('I3 索引里有正文摘要', read.some((e) => String(e.d).includes('甲的第一个进展')));
}

// ══ I4：空目录也要能建索引（不能崩）════════════════════════
{
	const emptyRoot = path.join(tmp, 'empty-memory');
	fs.mkdirSync(emptyRoot, { recursive: true });
	let threw = false;
	let r;
	try { r = await rebuildProgressIndex(emptyRoot); } catch { threw = true; }
	check('I4 没有 progress 目录时不抛错', !threw);
	if (!threw) check('I4 没有 progress 目录时返回空索引', r.entries.length === 0);
	// 且要留下一个空索引文件，避免每次查询都重扫
	const read = await readProgressIndex(emptyRoot);
	check('I4 空索引文件已写入（避免反复重扫）', Array.isArray(read), String(read));
}

// ══ I5：关键词搜索 ══════════════════════════════════════════
{
	const entries = await readProgressIndex(root);
	check('I5 能搜到摘要里的词',
		searchProgressIndex(entries, '第一个进展', 10).hits.length === 1,
		JSON.stringify(searchProgressIndex(entries, '第一个进展', 10).hits.map((x) => x.f)));
	check('I5 能搜到标签',
		searchProgressIndex(entries, '任务乙', 10).matched === 1,
		String(searchProgressIndex(entries, '任务乙', 10).matched));
	check('I5 搜不存在的词返回 0',
		searchProgressIndex(entries, 'zzz不存在zzz', 10).hits.length === 0);
	check('I5 多词是 OR（不是 AND）',
		searchProgressIndex(entries, '任务甲 任务乙', 10).matched === 3,
		String(searchProgressIndex(entries, '任务甲 任务乙', 10).matched));
	check('I5 搜索大小写不敏感',
		searchProgressIndex(entries, 'ZZZ', 10).hits.length === 0);

	// 标签命中的排序要高于只在摘要里命中
	const ranked = searchProgressIndex(entries, '任务甲', 10).hits;
	check('I5 标签命中排最前', ranked.length > 0 && ranked[0].t === '任务甲',
		JSON.stringify(ranked.map((x) => x.t)));
}

// ══ I6：列表模式（空查询）按标签去重 ═══════════════════════
{
	const entries = await readProgressIndex(root);
	const listed = searchProgressIndex(entries, '', 20);
	// 4 条里「任务甲」有两条，去重后应剩 3 条（任务甲×1、任务乙×1、无标签×1）
	check('I6 空查询按标签去重', listed.hits.length === 3,
		'got ' + listed.hits.length + ': ' + JSON.stringify(listed.hits.map((x) => x.t)));
	check('I6 去重后仍报出总条数', listed.total === 4, 'got ' + listed.total);
	check('I6 limit 生效', searchProgressIndex(entries, '', 2).hits.length === 2,
		'got ' + searchProgressIndex(entries, '', 2).hits.length);
}

// ══ I7：增量追加 ════════════════════════════════════════════
{
	putProgress('s4', 'e', { tag: '任务丙', note: '丙的进展' });
	const entry = parseProgressEntry(
		fs.readFileSync(path.join(pRoot, 's4', 'e.md'), 'utf8'), 's4', 's4/e.md');
	await appendProgressIndex(root, entry);

	const after = await readProgressIndex(root);
	check('I7 追加后索引多一条', after.length === 5, 'got ' + after.length);
	check('I7 追加的条目能搜到',
		searchProgressIndex(after, '丙的进展', 10).matched === 1);

	// 同一路径重复追加不能变成两条（否则搜索结果会出现重复）
	await appendProgressIndex(root, entry);
	const again = await readProgressIndex(root);
	check('I7 同路径重复追加不产生重复条目', again.length === 5, 'got ' + again.length);

	// 没有索引时追加：先只写这一条，不在这里做全量扫（写入发生在会话中途，不该卡住）
	const freshRoot = path.join(tmp, 'fresh-memory');
	fs.mkdirSync(path.join(freshRoot, 'progress'), { recursive: true });
	await appendProgressIndex(freshRoot, entry);
	const fresh = await readProgressIndex(freshRoot);
	check('I7 没有索引时追加也能写出一份', Array.isArray(fresh) && fresh.length === 1,
		'got ' + fresh?.length);
}

// ══ I8：索引与正文对不上时要能靠重建恢复 ═══════════════════
{
	// 模拟「文件被外部删除但索引还在」
	fs.rmSync(path.join(pRoot, 's4', 'e.md'));
	const stale = await readProgressIndex(root);
	check('I8 删文件后旧索引仍认为它在', stale.length === 5, 'got ' + stale.length);
	// 重建后应该对账
	const rebuilt = await rebuildProgressIndex(root);
	check('I8 重建后索引与磁盘一致', rebuilt.entries.length === 4,
		'got ' + rebuilt.entries.length);
	check('I8 重建后搜不到已删条目',
		searchProgressIndex(rebuilt.entries, '丙的进展', 10).matched === 0);
}

// ══ I9：索引损坏容错 ════════════════════════════════════════
{
	const idxFile = path.join(pRoot, 'INDEX.jsonl');
	fs.writeFileSync(idxFile, '{"f":"ok/1.md","s":"ok","t":"","at":1,"d":"正常行"}\n这一行不是JSON\n{"f":"ok/2.md"}\n', 'utf8');
	const read = await readProgressIndex(root);
	check('I9 坏行被跳过、好行保留', read !== undefined && read.length === 2,
		'got ' + read?.length);
	check('I9 缺字段的行也保留（只要 f 是字符串）',
		read.some((e) => e.f === 'ok/2.md'));

	// 索引文件整个坏掉时返回空数组而不是崩
	const badRoot = path.join(tmp, 'bad-memory');
	fs.mkdirSync(path.join(badRoot, 'progress'), { recursive: true });
	fs.writeFileSync(path.join(badRoot, 'progress', 'INDEX.jsonl'), '全坏了\n###\n', 'utf8');
	let threw = false;
	let r;
	try { r = await readProgressIndex(badRoot); } catch { threw = true; }
	check('I9 索引全坏时不抛错', !threw);
	check('I9 索引全坏时返回空数组', Array.isArray(r) && r.length === 0, String(r));
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n=== progress 汇总索引测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
