/**
 * dream 输入选择：分层配额 + 新鲜优先。
 *
 * 为什么要有这个测试：
 * 原来的 `collectSettledInput` 按目录顺序扫到预算用完为止，没有任何排序。
 * 实测真实库上：skills（772KB）吃掉 107/186 个名额、principles 剩 76、
 * **errors 一条不进**——而且 errors 连 SETTLED_PARTS 都不在里面。
 * 结果是 dream 每天只看得到「怎么做事」，看不到「为什么犯错」，
 * 输入还固定 200KB（6.5 万 token），一次 dream 烧 7.3 万。
 *
 * 这份测试钉住三条：errors 在列表里、各层都有份、新鲜材料优先。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectSettledInput } from '../lib/dream.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra) {
	if (ok) { pass += 1; return; }
	fail += 1;
	failures.push(name + (extra === undefined ? '' : '  → ' + extra));
}

function mkFile(dir, name, body) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, name), body, 'utf8');
}

/** 单独建一个文件：路径可能带子目录，先把父目录建出来。 */
function mkPath(fullPath, body) {
	fs.mkdirSync(path.dirname(fullPath), { recursive: true });
	fs.writeFileSync(fullPath, body, 'utf8');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-input-'));

// 造四层，每层若干文件。errors 是关键——它以前根本不在收集列表里。
mkFile(path.join(tmp, 'principles'), 'a.md', '# 原则A\n' + 'x'.repeat(300));
mkFile(path.join(tmp, 'principles'), 'b.md', '# 原则B\n' + 'x'.repeat(300));
mkFile(path.join(tmp, 'errors'), 'e1.md', '# 错误一\n' + 'x'.repeat(300));
mkFile(path.join(tmp, 'errors'), 'e2.md', '# 错误二\n' + 'x'.repeat(300));
mkFile(path.join(tmp, 'skills', 's1'), 'SKILL.md', '# 技能一\n' + 'x'.repeat(300));
mkFile(path.join(tmp, 'skills', 's2'), 'SKILL.md', '# 技能二\n' + 'x'.repeat(300));
mkFile(path.join(tmp, 'identity'), 'PROFILE.md', '# 档案\n' + 'x'.repeat(200));

// 候选文件总数：上面造的这些。账目闭合断言要用它。
const allFiles = [
	'principles/a.md', 'principles/b.md',
	'errors/e1.md', 'errors/e2.md',
	'skills/s1/SKILL.md', 'skills/s2/SKILL.md',
	'identity/PROFILE.md',
];

try {
	// 1. 预算充足时四层都要有
	const full = await collectSettledInput(tmp, 1024 * 1024);
	const layers = new Set(full.items.map((x) => x.layer));
	check('errors 层被收进来了', layers.has('errors'),
		'层：' + [...layers].join(',') + '（漏 errors 就说明它不在 SETTLED_PARTS）');
	check('principles 层被收进来了', layers.has('principles'), '层：' + [...layers].join(','));
	check('skills 层被收进来了', layers.has('skills'), '层：' + [...layers].join(','));
	check('identity 层被收进来了', layers.has('identity'), '层：' + [...layers].join(','));
	check('每条都带 layer 字段', full.items.every((x) => typeof x.layer === 'string'),
		JSON.stringify(full.items.slice(0, 2)));

	// 2. 预算紧时不能被一层吃光：错误层必须还有份
	//
	// 用刚好够放几个文件的预算，check errors 没被 skills/principles 挤没。
	const tight = await collectSettledInput(tmp, 1024);
	const tightLayers = new Set(tight.items.map((x) => x.layer));
	check('预算紧时 errors 仍有份', tightLayers.has('errors'),
		'层：' + [...tightLayers].join(',') + '（配额失效时会被前面的层挤没）');
	check('预算紧时不是全塞一层', tightLayers.size >= 2,
		'实际只有：' + [...tightLayers].join(','));
	check('预算紧时总量确实变小', tight.items.length < full.items.length,
		'tight=' + tight.items.length + ' full=' + full.items.length);

	// 3. 新鲜材料优先：把某个文件 mtime 设成现在，它应该排在前面
	{
		const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-fresh-'));
		mkFile(path.join(freshDir, 'principles'), 'old.md', '# 旧的\n' + 'x'.repeat(200));
		mkFile(path.join(freshDir, 'principles'), 'new.md', '# 新的\n' + 'x'.repeat(200));
		const oldT = new Date(Date.now() - 30 * 24 * 3600 * 1000);
		fs.utimesSync(path.join(freshDir, 'principles', 'old.md'), oldT, oldT);
		const r = await collectSettledInput(freshDir, 1024 * 1024, Date.now() - 3600 * 1000);
		const names = r.items.map((x) => path.basename(x.file));
		const iNew = names.indexOf('new.md');
		const iOld = names.indexOf('old.md');
		check('新鲜材料排在老材料之前', iNew >= 0 && (iOld < 0 || iNew < iOld),
			'顺序：' + names.join(','));
		check('新鲜标记正确', r.items.find((x) => path.basename(x.file) === 'new.md')?.fresh === true,
			JSON.stringify(r.items.map((x) => [path.basename(x.file), x.fresh])));
		fs.rmSync(freshDir, { recursive: true, force: true });
	}

	// 4. 被预算挡下的文件要记进 skipped（不能静默吞掉）
	{
		const tiny = await collectSettledInput(tmp, 50);
		check('被预算挡下要记 skipped 或 staleSkipped',
			(tiny.skipped.length + tiny.staleSkipped.length) > 0,
			'skipped=' + tiny.skipped.length + ' stale=' + tiny.staleSkipped.length);
		// 账目必须闭合：items + skipped + stale 要等于全部候选文件数。
		// 实测踩过：13 个文件、预算 300，只记了 3 个，10 个凭空消失。
		const total = tiny.items.length + tiny.skipped.length + tiny.staleSkipped.length;
		check('预算很小时账目闭合（不丢文件）', total === allFiles.length,
			'items=' + tiny.items.length + ' skipped=' + tiny.skipped.length
			+ ' stale=' + tiny.staleSkipped.length + ' 全部=' + allFiles.length);
	}

	// 5. workspaces/INDEX.md 是必选项，不占配额
	{
		mkPath(path.join(tmp, 'workspaces', 'INDEX.md'), '# 工作区\n| a | b |\n');
		const r = await collectSettledInput(tmp, 1024 * 1024);
		check('workspaces/INDEX.md 被收进', r.items.some((x) => x.file.includes('workspaces')),
			JSON.stringify(r.items.map((x) => x.file)));
	}
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
