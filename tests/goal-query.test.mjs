/**
 * lastGoalText：从 assistant 消息里取「目标：…」那一行当检索 query。
 *
 * 为什么要有：自动注入的 query 原来一直是用户原话（「优化一下」「再看一下」
 * 「我试了」），这些不带实体词，检索命中率很低。模型自己写的目标行天然带
 * 文件名/功能名。实测：
 *   「优化一下。」 → 0 条
 *   「目标：dream 输入 80KB 分层配额」→ 1 条
 *
 * 这份测试钉住：格式能识别、取最近一条、没有就返回空（调用方退回原话）。
 */
import { lastGoalText, lastUserText } from '../lib/inject.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra) {
	if (ok) { pass += 1; return; }
	fail += 1;
	failures.push(name + (extra === undefined ? '' : '  → ' + extra));
}

const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] });
const user = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

// 1. 能识别目标行
{
	const msgs = [user('优化一下。'), assistant('我先看代码。\n目标：dream 输入 80KB 分层配额')];
	const g = lastGoalText(msgs);
	check('能从 assistant 文本里取出目标行', g === 'dream 输入 80KB 分层配额', JSON.stringify(g));
}

// 2. 多个目标时取最近一条
{
	const msgs = [
		user('做事'),
		assistant('目标：旧的'),
		assistant('目标：新的'),
	];
	check('取最近一条目标', lastGoalText(msgs) === '新的', JSON.stringify(lastGoalText(msgs)));
}

// 3. 没有目标行返回空（调用方退回使用用户原话）
{
	const msgs = [user('优化一下。'), assistant('我先看代码，再改文件。')];
	check('没有目标行返回空串', lastGoalText(msgs) === '', JSON.stringify(lastGoalText(msgs)));
}

// 4. 用户消息里的「目标：」不算（只认 assistant）
{
	const msgs = [user('目标：这是用户说的，不该用'), assistant('正在改文件')];
	check('只认 assistant 的目标行', lastGoalText(msgs) === '', JSON.stringify(lastGoalText(msgs)));
}

// 5. 目标行后面有内容也能取到
{
	const msgs = [user('做事'), assistant('前面一句\n目标：改 lib/retrieve.mjs 的阈值\n后面还有：继续')];
	check('目标行中间也能匹配', lastGoalText(msgs) === '改 lib/retrieve.mjs 的阈值', JSON.stringify(lastGoalText(msgs)));
}

// 6. 空 messages / 非数组 / 空目标值安全
{
	check('空数组返回空', lastGoalText([]) === '');
	check('null 安全', lastGoalText(null) === '');
	check('空目标值返回空', lastGoalText([assistant('目标：')]) === '', JSON.stringify(lastGoalText([assistant('目标：')])));
}

// 7. 回归：lastUserText 不受影响
{
	const msgs = [user('用户原话'), assistant('目标：某个目标')];
	check('lastUserText 仍然只取用户话', lastUserText(msgs) === '用户原话', JSON.stringify(lastUserText(msgs)));
}

// 8. 超长目标会被截到 120 字符以内
{
	const long = 'x'.repeat(200);
	const msgs = [assistant('目标：' + long)];
	const g = lastGoalText(msgs);
	check('超长目标被截到 120 字以内', g.length <= 120, 'got ' + g.length);
}


// 9. 旧目标不能跳新话题：用户发新消息后，上一轮的目标行不该算
{
	const msgs = [user('优化一下'), assistant('目标：改 lib/dream.mjs 的预算'), user('现在看注入')];
	check('旧目标跳过新用户消息时不采用', lastGoalText(msgs) === '', JSON.stringify(lastGoalText(msgs)));
}
// 10. 新用户消息之后的目标行要采用
{
	const msgs = [user('优化'), user('看注入'), assistant('目标：改 B')];
	check('新用户消息后的目标能采用', lastGoalText(msgs) === '改 B', JSON.stringify(lastGoalText(msgs)));
}
// 11. 没有用户消息时不取（交给调用方退回）
{
	check('无用户消息返回空', lastGoalText([assistant('目标：改 A')]) === '');
}
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
