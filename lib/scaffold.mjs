/**
 * First-run scaffolding for a fresh machine.
 *
 * Principle: the plugin creates the STRUCTURE deterministically; it never asks
 * the model to invent directories or guess what belongs where. A missing
 * MANIFEST means every later prompt has nothing to point at, and an agent
 * improvising its own layout produces a tree nobody can search.
 *
 * What this creates (all idempotent, never overwrites non-empty files):
 *   memory/MANIFEST.md
 *   memory/identity/IDENTITY.md      seeded from AGENTS.md when present
 *   memory/identity/PROFILE.md
 *   memory/skills/INDEX.md
 *   memory/workspaces/INDEX.md
 *   memory/{principles,errors,ideas,handoff,progress,archive,imported}/  (empty dirs)
 *   <workspace>/.dsh-memory/{INDEX.md,PROJECT.md}
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Every directory the plugin actually writes to. `progress` was missing, so a
// fresh machine could not record progress until something happened to create the
// directory; `drafts` was listed but nothing ever wrote there.
/**
 * Skeleton for a new workspace's PROJECT.md.
 *
 * 这是唯一实现。index.js 里原本有一份逐字节相同的 projectTemplate，
 * 已删除并改为 import 这里——两份会各自演化，改一处忘另一处。
 */
export function PROJECT_TEMPLATE(name) {
	return [
		'# ' + name,
		'',
		'<!-- auto:begin -->',
		'## 项目背景',
		'（这个项目做什么，你的角色）',
		'',
		'## 关键文件',
		'| 文件 | 用途 |',
		'|---|---|',
		'| （待登记） | |',
		'',
		'## 技术栈',
		'（用什么做的）',
		'',
		'## 项目事实',
		'（数据口径、项目参数）',
		'<!-- auto:end -->',
		'',
		'<!-- 以下是你的区域，模型不会修改 -->',
		'',
	].join('\n');
}

const SKELETON_DIRS = [
	'identity',
	'skills',
	'workspaces',
	'principles',
	'errors',
	'ideas',
	'handoff',
	'progress',
	'archive',
	'archive/reflected',
	'archive/rejected',
	'archive/expired',
	'traces',
	'imported',
	// 会话索引：dream 的「这段时间动过的会话」原料全从这读，
	// memory_query(scope:'session') 也依赖它。原来不在初始化清单里，
	// 全新环境不建这个目录，dream 会静默拿不到任何会话原料
	// （collectSessionDigest 读不到就返回空数组，不报错，所以很难发现）。
	// 目录本身先建好；里面的 json 由 scan-sessions.mjs 生成。
	'sessions-index',
];

/**
 * 从 seeds/ 安装的内置技能。
 *
 * 为什么写这里：它们带脚本（scan-sessions.mjs / session-dump.mjs），
 * 而 sessions-index 全靠这些脚本才能生成。原来只在 ensureScaffold
 * 里装，而 ensureScaffold 只在会话启动时跑——先跑 dream 再开会话的
 * 场景下技能没装，sessions-index 永远是空的。
 */
const SEEDED_SKILLS = ['DSH_拆会话分析', '记忆迁移'];

/**
 * 判定一个内置技能是否【缺文件】。
 *
 * 对照 seeds/ 里的文件个个查，不是只看目录非空。
 * 实测踩过：技能目录在但脚本丢了（只有 SKILL.md），
 * 只判非空会让它永远不重装——而 scan-sessions.mjs 没了，
 * sessions-index 就永远刷不了。
 * @param {string} root 记忆根
 * @param {string} name 技能名
 * @param {string} pluginDir 插件根（seeds/ 在它下面）
 */
async function skillIncomplete(root, name, pluginDir) {
	if (typeof pluginDir !== 'string' || pluginDir === '') return true;
	const dst = path.join(root, 'skills', name);
	const src = path.join(pluginDir, 'seeds', name);
	let rels = [];
	try {
		const walk = async (rel) => {
			const entries = await fs.readdir(path.join(src, rel), { withFileTypes: true });
			for (const e of entries) {
				const childRel = rel === '' ? e.name : rel + '/' + e.name;
				if (e.isDirectory()) { await walk(childRel); continue; }
				if (isBackupName(e.name)) continue;
				rels.push(childRel);
			}
		};
		await walk('');
	} catch { return true; }
	if (rels.length === 0) return true;
	for (const rel of rels) {
		if (!(await fs.access(path.join(dst, rel)).then(() => true, () => false))) return true;
	}
	return false;
}

/** 备份文件不进内存夹：实测踩过 seeds/ 里留的 SKILL.md.bak-migfix
 * 被整目录复制进真实记忆目录，每次索引都带着它。 */
function isBackupName(name) {
	return /\.(bak|backup|tmp|orig)([-._].*)?$/i.test(name) || name.startsWith('.'); }

/**
 * 把 seeds/下的内置技能复制到 memory/skills/。
 * 只在目标目录不存在或为空时装，用户改过的不覆盖。
 * @param {string} memoryRoot
 * @param {string} pluginDir 插件根（seeds/ 在它下面）
 * @returns {Promise<string[]>} 装了哪几个
 */
export async function installSeededSkills(memoryRoot, pluginDir) {
	const installed = [];
	for (const name of SEEDED_SKILLS) {
		if (!(await skillIncomplete(memoryRoot, name, pluginDir))) continue;
		const src = path.join(pluginDir, 'seeds', name);
		const dst = path.join(memoryRoot, 'skills', name);
		let count = 0;
		const walk = async (rel) => {
			let entries = [];
			try { entries = await fs.readdir(path.join(src, rel), { withFileTypes: true }); } catch { return; }
			for (const e of entries) {
				const childRel = rel === '' ? e.name : rel + '/' + e.name;
				if (e.isDirectory()) { await walk(childRel); continue; }
				if (isBackupName(e.name)) continue;
				const body = await fs.readFile(path.join(src, childRel)).catch(() => undefined);
				if (body === undefined) continue;
				const target = path.join(dst, childRel);
				// 只在目标缺失时写。补装残缺技能（例如脚本被删）时，用户已经改过的
				// SKILL.md 不能被 seeds 原文盖掉——实测踩过：只差一个文件 → 整份覆盖。
				const exists = await fs.access(target).then(() => true, () => false);
				if (exists) continue;
				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.writeFile(target, body);
				count += 1;
			}
		};
		await walk('');
		if (count > 0) installed.push(name);
	}
	return installed;
}

const MANIFEST = `# 记忆总入口




按需读取，不要一次性全读。路径固定，内部可重组。

| 层 | 文件 | 何时读 |
|---|---|---|
| L0 身份 | identity/IDENTITY.md | 已注入，通常无需再读 |
| 用户档案 | identity/PROFILE.md | 需要技术背景、偏好、硬件环境时 |
| L1 能力经验 | skills/INDEX.md | 涉及已有能力域时 |
| L2 工作区索引 | workspaces/INDEX.md | 不确定项目在哪、需跨项目检索时 |
| 工作区详情 | <工作区>/.dsh-memory/INDEX.md | 确定在某工作区干活时 |
| 方法论 | principles/ | 需要抽象经验时 |
| 脑洞 | ideas/ | 默认不读 |
| 交接 | handoff/ | 接续上一个会话的任务时 |

## 契约

1. 动手前判断是否属于已有能力域，命中经验则采纳并说明依据。
2. 未命中才自行推导；可复用结论用 memory_write 回写。
3. 写入前先搜同类，有则用 supersedes 取代，不堆叠。
4. 记忆工具返回只是临时查阅，结论要写进回复正文。
`;

const IDENTITY = `# 身份与准则

## 身份
（填写：助手名字、定位、基调）

## 准则
- 真诚帮忙，不演热情，不寒暄不铺垫
- 有主见，可以不同意
- 先想办法再问

## 边界
- 隐私不外泄；外部动作先确认
- 内部操作大胆做

## 记忆工具纪律（仅约束记忆类工具）

工具返回是临时查阅，不是记忆本身。压缩会优先折叠工具返回只留引用，所以查到结论必须写进回复正文。同一主题一个会话只查一次。
`;

const PROFILE = `# 用户档案

## 基本
（填写：称呼、职业、主工作目录）

## 技术背景
（填写：擅长的技术栈、常用工具）

## 硬件与环境
（填写：开发机配置、磁盘、偏好）

## 偏好
- 中文交流，简洁直接
- 改代码/文件前先给方案确认；改动前备份
`;

const SKILLS_INDEX = `# 能力经验索引

一行一个能力域。任务涉及某个能力域时，先读对应文件，命中经验则采纳并说明依据。

| 能力域 | 文件 | 适用场景 |
|---|---|---|
| （示例）VBA / Excel | VBA-Excel.md | 改 .bas、写宏、跑 COM |
`;

const WORKSPACES_INDEX = `# 工作区索引

不确定项目归属或需跨项目检索时读这里。每个工作区有实体记忆目录：\`<工作区>/.dsh-memory/\`。

| 工作区 | 用途 | 主题 | 会话 | 记忆目录 |
|---|---|---|---|---|

检索方式：先看本表定位工作区，再读该区的 .dsh-memory/PROJECT.md（项目背景、关键文件、数据口径）。
`;

const WORKSPACE_INDEX = (name) => `# ${name}

（填写：这个工作区是干什么的）

## 主题索引

| 主题 | 章节 | 大小 |
|---|---|---|

`;

/**
 * 读文件内容。
 *
 * 返回三种状态，不能混成两种：
 *   · undefined     文件不存在 → 该播种
 *   · ''            文件存在但是空的 → **保留空文件**，不播种
 *   · 非空字符串     保留原内容
 *
 * 原来把「空文件」也当成 undefined，于是用户手动清空某个模板文件
 * （表示「我不要这份内容」）之后重跑 scaffold，会被重新写成模板——
 * 文件头承诺「never overwrites non-empty files」字面没破，但违背了用户意图。
 */
async function readIfExists(file) {
	try {
		return await fs.readFile(file, 'utf8');
	} catch {
		return undefined;
	}
}

/** Write only when the target is absent or empty. Returns 'created' | 'kept'. */
async function seed(file, content) {
	const existing = await readIfExists(file);
	if (existing !== undefined) return 'kept';
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content, 'utf8');
	return 'created';
}

/**
 * @param {object} options
 * @param {string} options.memoryRoot   <DSH_HOME>/memory
 * @param {string} [options.agentsFile] path to an existing AGENTS.md to seed from
 * @param {string[]} [options.workspaces] absolute workspace paths to scaffold
 * @returns {Promise<{memoryRoot:string, actions:Record<string,string>, workspaces:string[]}>}
 */
export async function scaffold(options) {
	const { memoryRoot, agentsFile, workspaces = [] } = options;
	// pluginDir 缺省时自己算：本文件在 <plugin>/lib/scaffold.mjs，
	// 两层向上就是插件根。原来叫用方必须传，直接调 scaffold() 的路径会漏装 seeded 技能。
	const pluginDir = typeof options.pluginDir === 'string' && options.pluginDir !== ''
		? options.pluginDir
		: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const actions = {};

	for (const dir of SKELETON_DIRS) {
		await fs.mkdir(path.join(memoryRoot, dir), { recursive: true });
	}

	actions['MANIFEST.md'] = await seed(path.join(memoryRoot, 'MANIFEST.md'), MANIFEST);

	// Seed IDENTITY from an existing AGENTS.md so an upgrade does not lose the
	// user's persona and rules; a fresh machine gets the template instead.
	const identityPath = path.join(memoryRoot, 'identity', 'IDENTITY.md');
	const agents = agentsFile === undefined ? undefined : await readIfExists(agentsFile);
	actions['identity/IDENTITY.md'] = await seed(identityPath, agents ?? IDENTITY);

	actions['identity/PROFILE.md'] = await seed(path.join(memoryRoot, 'identity', 'PROFILE.md'), PROFILE);
	actions['skills/INDEX.md'] = await seed(path.join(memoryRoot, 'skills', 'INDEX.md'), SKILLS_INDEX);
	actions['workspaces/INDEX.md'] = await seed(path.join(memoryRoot, 'workspaces', 'INDEX.md'), WORKSPACES_INDEX);

	// seeded 内置技能（带脚本的）：空环境没有它们，sessions-index 永远为空。
	if (typeof pluginDir === 'string' && pluginDir !== '') {
		const installed = await installSeededSkills(memoryRoot, pluginDir);
		if (installed.length > 0) actions['skills/seeded'] = installed.join(',');
	}

	const scaffolded = [];
	for (const ws of workspaces) {
		const dir = path.join(ws, '.dsh-memory');
		// topics/ 已弃用，不再创建。项目事实进 PROJECT.md。
		const state = await seed(path.join(dir, 'INDEX.md'), WORKSPACE_INDEX(path.basename(ws)));
		// Every workspace gets a PROJECT.md skeleton. Without one there is nowhere
		// to put project facts, which is exactly how topics/ rotted.
		await seed(path.join(dir, 'PROJECT.md'), PROJECT_TEMPLATE(path.basename(ws)));
		if (state === 'created') scaffolded.push(dir);
	}

	return { memoryRoot, actions, workspaces: scaffolded };
}

/**
 * Files and directories a healthy memory root must have.
 * Exported so callers can report exactly what is missing instead of a boolean.
 */
const REQUIRED_FILES = ['MANIFEST.md', 'identity/IDENTITY.md', 'identity/PROFILE.md', 'skills/INDEX.md', 'workspaces/INDEX.md'];

/**
 * Which parts of the skeleton are missing.
 *
 * A MANIFEST-only check missed two real cases: a user deleting a directory by
 * hand, and a scaffold that died halfway. Both left a root that looked
 * initialised while tools failed on the missing path.
 */
async function missingSkeleton(memoryRoot) {
	const missing = [];
	for (const rel of REQUIRED_FILES) {
		if ((await readIfExists(path.join(memoryRoot, rel))) === undefined) missing.push(rel);
	}
	for (const dir of SKELETON_DIRS) {
		try {
			const st = await fs.stat(path.join(memoryRoot, dir));
			if (!st.isDirectory()) missing.push(dir);
		} catch {
			missing.push(dir);
		}
	}
	// 内置技能不在这里检查：它们不是「结构缺失」，而是「技能内容」。
	// 装它们走 ensureScaffold 里的 installSeededSkills（无条件跑），
	// 否则单单调 scaffold() 的测试会永远「还缺内置技能」。
	return missing;
}

/** True when any part of the skeleton is absent, so scaffold should run again. */
export async function needsScaffold(memoryRoot) {
	return (await missingSkeleton(memoryRoot)).length > 0;
}
