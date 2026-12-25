/**
 * 只读工具判定的单元测试。
 *
 * 为什么值得单独测：memoryNudge 靠这个决定「要不要提醒模型先查记忆」，
 * 判错两个方向都有代价：
 *   - 写操作判成只读 → 该提醒的不提醒，模型直接改了文件
 *   - 只读判成写 → 每调一次 job_output 就白弹一次提醒，纯噪音
 *
 * 实测踩过的坑：用 `ops_` 当只读前缀，把 `ops_bash`（能执行任意命令）判成了只读。
 */

import { isReadOnlyTool, computeReadOnlyDeny } from '../lib/tool-classify.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}

// ── 必须判为只读 ────────────────────────────────────────────
{
	const READONLY = [
		'read', 'grep', 'glob',
		'ops_grep', 'ops_glob', 'ops_read_files', 'ops_inspect_local_file', 'ops_stat',
		'memory_query', 'memory_recall',
		// 这一批是实测漏掉的：它们都是纯读，却被判成写操作
		'job_output', 'job_list', 'list_agents', 'list_subagent_models',
		'wait_agent', 'subusage_quota',
		'context_compression_probe', 'context_compression_shallow',
		'context_compression_retrieve', 'context_compression_discard',
		// 只读的 inspect / 查询类
		'cordis_inspect_list', 'cordis_inspect_query',
		'schedule_list', 'schedule_view',
		'pwsh7_status',
		'read_image', 'read_mcp_resource',
		'list_mcp_resources', 'list_mcp_resource_templates',
		'ops_status', 'schedule_list', 'schedule_view',
		'mcp__h5gstools__config_lookup',
		'mcp__h5gstools__feature_overview',
		'mcp__h5gstools__function_logic',
		'mcp__h5gstools__workspace_commit_summary',
	];
	for (const n of READONLY) {
		check('只读：' + n, isReadOnlyTool(n) === true, 'got false');
	}
}

// ── 必须判为写操作 ──────────────────────────────────────────
{
	// 这份清单要**覆盖每个只读前缀可能误伤的写工具**。
	// 之前只列 9 个，实测把 'schedule_' 加进只读前缀后
	// schedule_create / schedule_edit 变成只读而测试全绿——加清单就是为了堵这个。
	const WRITE = [
		'write', 'edit', 'apply_patch',
		'ops_bash',        // 能执行任意命令，绝不能当只读
		'run_code',
		'memory_write',    // 写记忆
		'memory_progress', 'memory_handoff',
		// schedule 一族：list/view 只读，这两个是写
		'schedule_create', 'schedule_edit',
		// 其他会改状态的
		'working_directory', 'send_message',
		'subagent', 'subagent_fork', 'workflow',
		'plugin_manager', 'plugin_market',
		'create_goal', 'todo_write', 'present',
		'job_kill', 'pwsh7_install',
		'unity_cli', 'unity_command', 'unity_eval',
		'memory_confirm', 'memory_review', 'memory_dream', 'memory_readonly',
		// MCP 里会改仓库状态的（名字像查询，实际会写）
		'mcp__h5gstools__workspace_context_create',
		'mcp__h5gstools__workspace_fetch_repo',
		'mcp__h5gstools__workspace_refresh_repo',
		'mcp__h5gstools__workspace_reload',
		'mcp__h5gstools__workspace_switch_repo',
	];
	for (const n of WRITE) {
		check('写：' + n, isReadOnlyTool(n) === false, 'got true');
	}
}

// ── 前缀必须是 startsWith 语义，不能是 includes ──────────────
{
	// includes 会让 'read' 匹配任何含 "read" 的名字。
	// 实测这个变异（startsWith→includes）在原来的测试下零检出。
	check('含 read 但不以 read 开头 → 不是只读',
		isReadOnlyTool('memory_thread_write') === false,
		'若为 true 说明用了 includes 而不是 startsWith');
	check('read 本身仍是只读', isReadOnlyTool('read') === true);
	check('read_image 仍是只读', isReadOnlyTool('read_image') === true);
	check('前缀在中间的写工具不被放行',
		isReadOnlyTool('xx_list_prune') === false);
}

// ── WRITE_EXACT 兜底机制必须有测试 ──────────────────────────
{
	// 这个集合是「如果以后有人加宽前缀（比如 schedule_），
	// 这些写工具仍然会被拦住」的保险。空集时它不生效，等于没接线。
	const { WRITE_EXACT } = await import('../lib/tool-classify.mjs');
	check('WRITE_EXACT 非空（兜底机制已接线）', WRITE_EXACT.size > 0,
		'got size=' + WRITE_EXACT.size);
	for (const n of WRITE_EXACT) {
		check('WRITE_EXACT 里的 ' + n + ' 判为写', isReadOnlyTool(n) === false);
	}
}

// ── 前缀误伤的重点回归 ──────────────────────────────────────
{
	// `ops_` 下面混着只读和写，绝不能整体当只读前缀
	check('ops_bash 不是只读（ops_ 前缀不能整族放行）',
		isReadOnlyTool('ops_bash') === false);
	check('ops_grep 仍是只读', isReadOnlyTool('ops_grep') === true);
	check('ops_glob 仍是只读', isReadOnlyTool('ops_glob') === true);
	check('ops_stat 仍是只读', isReadOnlyTool('ops_stat') === true);
}

// ── 边界 ────────────────────────────────────────────────────
{
	check('空串是写操作', isReadOnlyTool('') === false);
	check('null 是写操作', isReadOnlyTool(null) === false);
	check('undefined 是写操作', isReadOnlyTool(undefined) === false);
	check('纯空格是写操作', isReadOnlyTool('   ') === false);
	// 未知工具保守判成写（宁可多提醒，不可漏提醒）
	check('未知工具判为写', isReadOnlyTool('someBrandNewTool') === false);
}

// ── 只读模式的禁用清单（allow 语义）──────────────────────────
{
	// 只读模式原实现用 deny（黑名单），列了 9 个名字，其中 4 个根本不存在，
	// 而 34 个真实写工具全部漏在外面——「只读模式」实际上并不只读。
	// 现在改成 allow：只有判为只读的（加记忆写入、委派）才放行，其余全禁。

	const ALL = [
		// 只读，应放行
		'read', 'grep', 'glob', 'ops_grep', 'ops_glob', 'ops_stat',
		'memory_query', 'memory_recall', 'job_output', 'list_agents',
		// 记忆写入，设计上要放行
		'memory_write', 'memory_progress', 'memory_handoff',
		// 委派，设计上要放行
		'subagent', 'subagent_fork', 'workflow',
		// 写，必须禁
		'write', 'edit', 'apply_patch', 'ops_bash', 'pwsh', 'run_code',
		'plugin_manager', 'unity_eval', 'schedule_create', 'schedule_edit',
		'working_directory', 'create_goal', 'todo_write', 'present',
		'job_kill', 'pwsh7_install', 'plugin_market',
	];

	const deny = computeReadOnlyDeny(ALL);

	// 危险方向：这些必须被禁
	const MUST_DENY = [
		'write', 'edit', 'apply_patch', 'ops_bash', 'pwsh', 'run_code',
		'plugin_manager', 'unity_eval', 'schedule_create', 'schedule_edit',
		'working_directory', 'create_goal', 'todo_write', 'present',
		'job_kill', 'pwsh7_install', 'plugin_market',
	];
	for (const n of MUST_DENY) {
		check('只读模式禁用写工具：' + n, deny.includes(n) === true,
			'漏禁了，只读模式下仍可调用');
	}

	// 这些不能被禁（否则只读模式没法干活）
	const MUST_ALLOW = [
		'read', 'grep', 'glob', 'ops_grep', 'ops_glob', 'ops_stat',
		'memory_query', 'memory_recall', 'job_output', 'list_agents',
		'memory_write', 'memory_progress', 'memory_handoff',
		'subagent', 'subagent_fork', 'workflow',
	];
	for (const n of MUST_ALLOW) {
		check('只读模式放行：' + n, deny.includes(n) === false,
			'被误禁了，只读模式会没法用');
	}

	// 边界
	check('空清单不抛错', Array.isArray(computeReadOnlyDeny([])));
	check('空清单返回空', computeReadOnlyDeny([]).length === 0);
	check('null 不抛错', Array.isArray(computeReadOnlyDeny(null)));
	check('非数组不抛错', Array.isArray(computeReadOnlyDeny('oops')));
	// 未知新工具默认被禁（allow 语义的核心价值）
	check('未知新工具默认被禁', computeReadOnlyDeny(['brandNewWriteTool']).includes('brandNewWriteTool'));
}

console.log('\n=== 只读工具判定测试 ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
