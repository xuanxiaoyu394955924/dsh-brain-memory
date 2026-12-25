/**
 * dream 输出的 JSON 救援测试。
 *
 * 为什么要有：dream 的输出取 `maxTokens`（默认 8000）。当模型话太多时会被
 * 截断，数组缺一个 `]`，`JSON.parse` 整轮作废——实测碰过一次，8000 token
 * 全烧完、前面几条内容都对，却一条也没写进去（trace: output not JSON）。
 *
 * 修法是把「已经写完的 {…} 元素」逐个捞出来。这个测试钉住它：
 * 截断能救回完整元素、末尾残缺的丢弃、正常数组不受影响。
 */
import { salvageJsonArray, parseDreamCandidates } from '../lib/dream.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra) {
	if (ok) { pass += 1; return; }
	fail += 1;
	failures.push(name + (extra === undefined ? '' : '  → ' + extra));
}

// 1. 完整数组照常解析
{
	const ok = salvageJsonArray('[{"kind":"principle","title":"甲"},{"kind":"mistake","title":"乙"}]');
	check('完整数组能解析出 2 条', ok.length === 2, 'got ' + ok.length);
	check('完整数组字段完整', ok[0].title === '甲' && ok[1].title === '乙', JSON.stringify(ok.map((x) => x.title)));
}

// 2. 被截断的数组：前面的完整元素要救回来，最后一个残缺的丢弃
{
	const cut = '[{"kind":"mistake","title":"A","body":"内容一"},'
		+ '{"kind":"principle","title":"B","body":"内容二"},'
		+ '{"kind":"idea","title":"C","body":"还没写完';
	const r = salvageJsonArray(cut);
	check('截断数组救出 2 条完整元素', r.length === 2, 'got ' + r.length);
	check('救出的标题是 A/B', r.map((x) => x.title).join('') === 'AB', JSON.stringify(r.map((x) => x.title)));
	check('残缺元素被丢弃', !r.some((x) => x.title === 'C'), JSON.stringify(r.map((x) => x.title)));
}

// 3. 字符串里带花括号时不能误判
{
	const tricky = '[{"title":"带 } 和 { 的标题","body":"字符串里的花括号不能算层级"}]';
	const r = salvageJsonArray(tricky);
	check('字符串内花括号不影响配平', r.length === 1, 'got ' + r.length);
	check('字符串内容原样保留', r[0]?.title === '带 } 和 { 的标题', JSON.stringify(r[0]));
}

// 4. 转义引号
{
	const esc = '[{"title":"他说\\"你好\\"","body":"转义引号不能提前结束字符串"}]';
	const r = salvageJsonArray(esc);
	check('转义引号不影响解析', r.length === 1, 'got ' + r.length);
	check('转义引号内容正确', r[0]?.title === '他说"你好"', JSON.stringify(r[0]));
}

// 5. 空串 / 垃圾 / 非数组
{
	check('空串返回空', salvageJsonArray('').length === 0);
	check('垃圾文本返回空', salvageJsonArray('not json at all').length === 0);
	check('只有半个对象返回空', salvageJsonArray('[{"a":1').length === 0);
	check('null 安全', salvageJsonArray(null).length === 0);
}

// 6. parseDreamCandidates：数组后面带方括号文本也要能解析出来
{
	// 实测踩过：贪婪正则 /\[[\s\S]*\]/ 会匹配到「补充[注]」的 ]，
	// JSON.parse 抛错，整轮进失败分支，连 salvageJsonArray 都没机会跑。
	const r = parseDreamCandidates('[{"kind":"principle","title":"A","body":"B","evidence":["e"]}]\n补充[注]');
	check('数组后带方括号文本也能解析', r.candidates.length === 1, 'got ' + r.candidates.length);
	check('带方括号文本走的是救援路径', r.salvaged === true, String(r.salvaged));
}

// 7. 正常数组走 parsed 路径（不算救援）
{
	const r = parseDreamCandidates('[{"kind":"principle","title":"A","body":"B","evidence":["e"]}]');
	check('正常数组解析成功', r.candidates.length === 1, 'got ' + r.candidates.length);
	check('正常数组不标 salvaged', r.salvaged === false, String(r.salvaged));
}

// 8. 截断数组还是照旧救援
{
	const r = parseDreamCandidates('[{"kind":"principle","title":"A","body":"B","evidence":["e"]},{"title":"截断');
	check('截断数组救援成功', r.candidates.length === 1, 'got ' + r.candidates.length);
	check('截断数组标 salvaged', r.salvaged === true, String(r.salvaged));
}

// 10. 正文里的 [1] 不能当成候选数组
{
	// 实测踩过：/​\[[\s\S]*\]/ 匹到 [1]，JSON.parse('[1]') 成功且 Array.isArray 为真，
	// 把正文里的「参考 [1]」当成了候选列表。
	const r = parseDreamCandidates('说明 [1] 结果');
	check('非对象数组 [1] 不当候选', r.candidates.length === 0, 'got ' + JSON.stringify(r.candidates));
	const r2 = parseDreamCandidates('{"title":"a"} 说明 [1]');
	check('\{...\} 后的 [1] 也不当候选', r2.candidates.length === 0 || (r2.candidates.length === 1 && r2.candidates[0]?.title === 'a'), JSON.stringify(r2.candidates));
}

// 9. 垃圾文本不崩
{
	const r = parseDreamCandidates('not json at all');
	check('垃圾文本返回空数组', r.candidates.length === 0);
	check('垃圾文本不标 salvaged', r.salvaged === false, String(r.salvaged));
}

console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
