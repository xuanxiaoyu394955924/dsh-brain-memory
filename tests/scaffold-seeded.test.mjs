/**
 * 全新环境初始化必须把 seeds 内置技能装上（带脚本）。
 *
 * 背景：scan-sessions.mjs 在 skills/DSH_拆会话分析/scripts/ 下，
 * 而 sessions-index 全靠它生成。原来只在 ensureScaffold（会话启动时）装，
 * 先跑 dream 再开会话的场景技能没装，sessions-index 永远为空。
 * 现在 scaffold 本身也能装（传 pluginDir）。
 *
 * 这份测试钉住：空环境 scaffold 后技能和脚本都在，且重复 scaffold 不会重复写。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scaffold, installSeededSkills } from '../lib/scaffold.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra) {
	if (ok) { pass += 1; return; }
	fail += 1;
	failures.push(name + (extra === undefined ? '' : '  → ' + extra));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-seed-'));
const mem = path.join(tmp, 'memory');
try {
	const r1 = await scaffold({ memoryRoot: mem, pluginDir: path.join(import.meta.dirname, '..') });
	check('S1 带 pluginDir 时安装 seeded 技能',
		String(r1.actions['skills/seeded'] ?? '').includes('DSH_拆会话分析'),
		JSON.stringify(r1.actions['skills/seeded']));
	check('S2 扫描脚本装上了',
		fs.existsSync(path.join(mem, 'skills', 'DSH_拆会话分析', 'scripts', 'scan-sessions.mjs')));
	check('S3 session-dump 装上了',
		fs.existsSync(path.join(mem, 'skills', 'DSH_拆会话分析', 'scripts', 'session-dump.mjs')));
	check('S4 记忆迁移也装了',
		fs.existsSync(path.join(mem, 'skills', '记忆迁移', 'SKILL.md')));

	// 幂等：再跑一次，不覆盖用户改过的内容
	const skillFile = path.join(mem, 'skills', 'DSH_拆会话分析', 'SKILL.md');
	if (fs.existsSync(skillFile)) {
		fs.appendFileSync(skillFile, '\n# user edit\n');
	}
	const r2 = await scaffold({ memoryRoot: mem, pluginDir: path.join(import.meta.dirname, '..') });
	check('S5 二次 scaffold 不重装 seeded（已存在）',
		!(String(r2.actions['skills/seeded'] ?? '').includes('DSH_拆会话分析')),
		JSON.stringify(r2.actions['skills/seeded']));
	check('S6 用户改动没被覆盖',
		fs.existsSync(skillFile) && fs.readFileSync(skillFile, 'utf8').includes('# user edit'));
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}

// S7-S9：残缺技能要重装 + 备份文件不复制
{
	const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-seed2-'));
	const mem2 = path.join(tmp2, 'memory');
	try {
		// 预置残缺技能：只有 SKILL.md，没有 scripts/
		fs.mkdirSync(path.join(mem2, 'skills', 'DSH_拆会话分析'), { recursive: true });
		fs.writeFileSync(path.join(mem2, 'skills', 'DSH_拆会话分析', 'SKILL.md'), '# 残缺');
		const r = await installSeededSkills(mem2, path.join(import.meta.dirname, '..'));
		check('S7 残缺技能会被补全', r.includes('DSH_拆会话分析'), JSON.stringify(r));
		check('S8 补全后 scan-sessions 在',
			fs.existsSync(path.join(mem2, 'skills', 'DSH_拆会话分析', 'scripts', 'scan-sessions.mjs')));
		check('S9 不会把 .bak 备份复制进去',
			!fs.existsSync(path.join(mem2, 'skills', '记忆迁移', 'SKILL.md.bak-migfix')));
	} finally {
		fs.rmSync(tmp2, { recursive: true, force: true });
	}
}


// S10-S11：补装残缺技能时，用户改过的 SKILL.md 不能被 seeds 原文覆盖
{
	const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-seed3-'));
	const mem3 = path.join(tmp3, 'memory');
	try {
		fs.mkdirSync(path.join(mem3, 'skills', 'DSH_拆会话分析'), { recursive: true });
		fs.writeFileSync(path.join(mem3, 'skills', 'DSH_拆会话分析', 'SKILL.md'), '# 用户改过的正文\n');
		const r = await installSeededSkills(mem3, path.join(import.meta.dirname, '..'));
		check('S10 残缺技能被补全（会重装）', r.includes('DSH_拆会话分析'), JSON.stringify(r));
		check('S11 用户改过的 SKILL.md 没被覆盖',
			fs.readFileSync(path.join(mem3, 'skills', 'DSH_拆会话分析', 'SKILL.md'), 'utf8').includes('# 用户改过的正文'),
			'被 seeds 原文覆盖了');
		check('S12 缺失的脚本补上了',
			fs.existsSync(path.join(mem3, 'skills', 'DSH_拆会话分析', 'scripts', 'scan-sessions.mjs')));
	} finally {
		fs.rmSync(tmp3, { recursive: true, force: true });
	}
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
