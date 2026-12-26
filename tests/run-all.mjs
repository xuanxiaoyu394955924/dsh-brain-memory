/**
 * 全量测试入口：按顺序跑所有模块的测试，汇总结果。
 *
 * 跑法：ELECTRON_RUN_AS_NODE=1 "<DSH exe>" tests/run-all.mjs
 *
 * 实现说明：Electron 下子进程不能用管道捕获输出（spawnSync 的 status 会是 null），
 * 所以改成让子进程把结果写进临时文件，父进程读文件。这样在 Node 和 Electron 下都能跑。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUITES = [
	['只读工具判定', 'tool-classify.test.mjs'],
	['M6 review-log', 'review-log.test.mjs'],
	// 路由在 scoped.effect 里注册，只有真跑 apply() 才能摸到。
	['M6b HTTP API', 'http-api.test.mjs'],
	['M4 retrieve', 'retrieve.test.mjs'],
	['M5 inject', 'inject.test.mjs'],
	['M7 精确信号', 'exact-signal.test.mjs'],
	['M9 重排', 'rerank.test.mjs'],
	['模型调用统一', 'model-call.test.mjs'],
	['端到端生产入口', 'e2e-apply.test.mjs'],
	['健壮性', 'robustness.test.mjs'],
	['修复回归', 'fixes.test.mjs'],
	['集成复核', 'integration.test.mjs'],
	['设计目的验收', 'design-purpose.test.mjs'],
	['静态缺陷扫描', 'static-check.test.mjs'],
	['abstraction 走查', 'abstraction.test.mjs'],
	['M7 dream 截断救援', 'dream-salvage.test.mjs'],
	['M8 dream 输入选择', 'dream-input.test.mjs'],
	['M9 goal query', 'goal-query.test.mjs'],
	['M10 goal cache', 'goal-cache.test.mjs'],
	['M11 dream-tick-refresh', 'dream-tick-refresh.test.mjs'],
	['M12 layer-supersede', 'layer-supersede.test.mjs'],
	['M13 reflect-accounting', 'reflect-accounting.test.mjs'],
	['M14 scaffold-seeded', 'scaffold-seeded.test.mjs'],
	['M15 dsh-030-compat', 'dsh-030-compat.test.mjs'],
	['M16 dsh-030-ptc-readonly', 'dsh-030-ptc-readonly.test.mjs'],
	['M17 dsh-030-memorynudge', 'dsh-030-memorynudge.test.mjs'],
	['reflect 模块', 'reflect.test.mjs'],
	['工具层真实调用', 'tools-live.test.mjs'],
	['进度索引', 'progress-index.test.mjs'],
	['前端面板渲染', 'ui-panel.test.mjs'],
	['2026-12-23 修复', 'fixes-20261223.test.mjs'],
	['2026-12-25 修复', 'fixes-20261225.test.mjs'],
	['memo 并发注入回归', 'regress-memo-race.test.mjs'],
	['2026-12-25 发布前修复', 'release-20261225.test.mjs'],
	['改名一致性回归（v0.4.4）', 'rename-consistency.test.mjs'],
	['设置面板渲染（分组/折叠/默认值）', 'ui-settings.test.mjs'],
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-runall-'));
const results = [];

for (const [label, file] of SUITES) {
	const full = path.join(HERE, file);
	const outFile = path.join(tmpDir, file + '.out');

	// 子进程把 stdout+stderr 重定向到文件。stdio 用 'inherit' 之外的值在 Electron 下会 EPERM，
	// 所以这里用 shell 重定向，不依赖管道。
	const cmd = '"' + process.execPath + '" "' + full + '" > "' + outFile + '" 2>&1';
	const r = spawnSync(cmd, {
		shell: true,
		encoding: 'utf8',
		stdio: 'ignore',
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
	});

	const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
	const m = /通过 (\d+) \/ 失败 (\d+)/.exec(out);
	const pass = m ? Number(m[1]) : 0;
	const fail = m ? Number(m[2]) : 0;
	results.push({ label, file, pass, fail, ok: r.status === 0 && m !== null, out });
}

let totalPass = 0;
let totalFail = 0;
console.log('\n════════════ 全量测试汇总 ════════════\n');
for (const r of results) {
	totalPass += r.pass;
	totalFail += r.fail;
	// 没产出结果行 = 这个套件崩了或提前退出，**必须记为失败**。
	//
	// 之前只把 fail 累加进去（那是 0），于是崩溃的套件在合计里显示「失败 0」。
	// 实测把 session-read 的逐帧解压改成只读第一帧，M1 套件直接崩，
	// run-all 却报「通过 966 / 失败 0」——最危险的那种失职：
	// 测试没抓到缺陷，连「测试自己坏了」都没报出来。
	if (!r.ok) totalFail += 1;
	const mark = r.ok && r.fail === 0 ? '✓' : '✗';
	console.log(mark + ' ' + r.label.padEnd(22) + ' 通过 ' + String(r.pass).padStart(3)
		+ ' / 失败 ' + String(r.fail).padStart(2)
		+ (r.ok ? '' : '  (未产出结果行)'));
	if (!r.ok || r.fail > 0) {
		console.log('    输出尾部:');
		for (const line of r.out.trim().split('\n').slice(-12)) console.log('      ' + line);
	}
}
console.log('\n──────────────────────────────────────');
console.log('合计：通过 ' + totalPass + ' / 失败 ' + totalFail);
console.log('套件：' + results.filter((r) => r.ok && r.fail === 0).length + ' / ' + results.length + ' 全过');

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }

if (totalFail > 0 || results.some((r) => !r.ok)) process.exitCode = 1;
