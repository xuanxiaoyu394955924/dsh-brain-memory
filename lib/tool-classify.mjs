/**
 * 判断一个工具调用是不是「只读」。
 *
 * 用途：memoryNudge 靠这个决定「要不要提醒模型先查记忆」。
 * 判错的两个方向都有代价：
 *   - 把写操作判成只读 → 该提醒的不提醒，模型直接改了文件
 *   - 把只读操作判成写 → 每次调 job_output 都白弹一次提醒，纯噪音
 *
 * 所以判据要**双向准确**，不能只靠一条前缀糊过去。
 */

/** 明确的只读工具全名。 */
const READ_ONLY_EXACT = new Set([
	'read', 'grep', 'glob',
	'ops_grep', 'ops_glob', 'ops_read_files', 'ops_inspect_local_file', 'ops_stat',
	'ops_status',                       // 自带描述：performs no tool action
	'memory_query', 'memory_recall',
	// 以下都是纯读，之前漏在外面导致误判成写、白弹提醒
	'skill',                            // 加载技能文档
	'ask_user_question',                // 只问不改
	'web_search', 'web_fetch',
	'load_workspace_dependencies',
	'windows_mcp_doctor',
	'unity_status', 'unity_list_commands',
	'team_task_get', 'team_task_list',
	// schedule 一族：list/view 是只读，create/edit 是写。
	// 不能用 schedule_ 前缀（那会把 create/edit 也放行），只能精确列。
	'schedule_list', 'schedule_view',
]);

/**
 * 只读工具的前缀。
 *
 * 注意**不能**放 `ops_`：那下面既有只读（ops_grep/ops_glob/ops_stat），
 * 也有能执行任意命令的 ops_bash。实测用 ops_ 前缀时 ops_bash 被误判成只读。
 *
 * 也**不能**放 `schedule_`：schedule_list/schedule_view 是只读，
 * 但 schedule_create/schedule_edit 会改计划。实测加了这个前缀后
 * 两个写工具变成只读而测试全绿——所以它们走精确名单。
 */
const READ_ONLY_PREFIXES = [
	'read', 'grep', 'glob',
	'list_', 'get_', 'search_', 'query_',
	'memory_query', 'memory_recall',
	'context_compression_',
	'job_output', 'job_list', 'wait_agent',
	'subusage_',
	// 只读的 inspect / 查询类工具
	'cordis_inspect_',
	'pwsh7_status',
	// MCP 里的只读查询（名字带具体动作）
	'mcp__h5gstools__config_lookup',
	'mcp__h5gstools__feature_overview',
	'mcp__h5gstools__function_logic',
	'mcp__h5gstools__workspace_commit_summary',
	'mcp__h5gstools__workspace_list',
	'mcp__h5gstools__workspace_job_status',
	'mcp__h5gstools__workspace_repo_diff',
	'mcp__h5gstools__workspace_context_list',
];

/**
 * 明确判为写操作的全名。
 *
 * 前缀规则是「看起来只读就放过」，但有些工具名字像查询、实际会改状态——
 * 必须在这里显式拦住，否则前缀会把它们漏过去。
 *
 * 目前这几条是**防御性**的：它们本来就不匹配任何只读前缀，
 * 列在这里是为了在有人加宽前缀（比如 `schedule_`）时兜底。
 */
const WRITE_EXACT = new Set([
	'schedule_create', 'schedule_edit',
	'mcp__h5gstools__workspace_context_create',
	'mcp__h5gstools__workspace_fetch_repo',
	'mcp__h5gstools__workspace_refresh_repo',
	'mcp__h5gstools__workspace_reload',
	'mcp__h5gstools__workspace_switch_repo',
]);

/**
 * @param {string} name 工具名
 * @returns {boolean} true = 只读
 */
export function isReadOnlyTool(name) {
	const n = String(name ?? '');
	if (n === '') return false;
	// 写操作黑名单优先：名字像查询、实际改状态的工具靠它拦住
	if (WRITE_EXACT.has(n)) return false;
	if (READ_ONLY_EXACT.has(n)) return true;
	return READ_ONLY_PREFIXES.some((p) => n.startsWith(p));
}

/**
 * 只读模式下**额外**放行的工具（不属于「只读」但设计上必须可用）。
 *
 * 分两组，理由不同：
 *   - 记忆写入：只读模式的意图是「能记、能读，不能改代码」
 *   - 委派：核心用法就是「要改代码就派子代理」
 *
 * 注意：子代理本身不受 restrict 约束，所以只读模式可被「派个子代理」绕过——
 * 这是该功能的固有设计缺口，不是这份清单能修的。
 */
const READONLY_ALLOW_EXTRA = new Set([
	'memory_write', 'memory_progress', 'memory_handoff', 'memory_confirm',
	'memory_review', 'memory_dream', 'memory_readonly',
	'subagent', 'subagent_fork', 'workflow', 'list_agents', 'send_message',
]);

/**
 * 算出只读模式下应该禁用哪些工具。
 *
 * 用 allow 语义而不是 deny：**只有明确判为只读的才放行，其余全禁**。
 *
 * 为什么不能用 deny（黑名单）：实测原实现列了 9 个名字，其中 4 个
 * （ops_edit_file / ops_write / ops_append / bash）在当前环境根本不存在，
 * 而真实存在的 34 个写工具（apply_patch / plugin_manager / unity_eval /
 * schedule_create / working_directory 等）全部漏在名单外——
 * 「只读模式」实际上并不只读。黑名单天生不安全：新增写工具默认就是放行的。
 *
 * @param {string[]} allToolNames 当前会话可见的全部工具名
 * @returns {string[]} 需要禁用的工具名
 */
export function computeReadOnlyDeny(allToolNames) {
	const list = Array.isArray(allToolNames) ? allToolNames : [];
	return list
		.map((n) => String(n ?? ''))
		.filter((n) => n !== '')
		.filter((n) => !isReadOnlyTool(n) && !READONLY_ALLOW_EXTRA.has(n));
}

export { WRITE_EXACT };
