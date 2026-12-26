/**
 * 包名一致性回归测试（v0.4.4）。
 *
 * 0.4.3 改名 dsh-brain → dsh-brain-memory 时，服务端插件能加载，但：
 *   - client.js 的 __ModuleLoader__ id 还是旧包名；
 *   - plugins.bundle.config 插槽 key 还是旧包名；
 *   - GitHub 仓库里的安装/卸载脚本 PACKAGE_NAME 和 tgz 匹配还是旧名。
 * 这三处不会让单测变红，却会让重启后的前端界面挂不上新 bundle、一键安装找不到包。
 *
 * 本测试把「包名出现在哪些必须同步的位置」固定下来，以后再改名会直接报错。
 */
import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
	if (cond) pass++;
	else { fail++; failures.push(name + (detail ? '  → ' + detail : '')); }
}

const ROOT = path.join(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const pkg = JSON.parse(read('package.json'));
const pkgName = pkg.name;
check('包名是 dsh-brain-memory', pkgName === 'dsh-brain-memory', pkgName);
check('版本号是 0.4.4', pkg.version === '0.4.4', pkg.version);

const client = read('client.js');
const idMatch = client.match(/window\.__ModuleLoader__\.load\(\s*\{\s*id:\s*'([^']+)'/);
check('client 模块 id 等于 package.json name',
	idMatch !== null && idMatch[1] === pkgName,
	idMatch ? idMatch[1] : '未找到 load({ id })');
check('client 模块 id 不再是旧名 dsh-brain',
	!/window\.__ModuleLoader__\.load\(\s*\{\s*id:\s*'dsh-brain'/.test(client));

const keyMatch = client.match(/name:\s*'plugins\.bundle\.config'[\s\S]{0,240}?key:\s*'([^']+)'/);
check('plugins.bundle.config 插槽 key 等于 package.json name',
	keyMatch !== null && keyMatch[1] === pkgName,
	keyMatch ? keyMatch[1] : '未找到插槽注册');

check('client 的 HTTP API 路径仍为 /api/dsh-brain（与服务端一致）',
	client.includes("'/api/dsh-brain'") && client.includes("'/api/dsh-brain/status'"));

const patch = read('cordis.patch.yml');
const patchNames = [...patch.matchAll(/^\s*name:\s*([^\s#]+)\s*$/gm)].map((m) => m[1]);
check('cordis.patch.yml 的插件包名等于 package.json name',
	patchNames.length > 0 && patchNames.every((n) => n === pkgName),
	JSON.stringify(patchNames));

const install = read('installer/install.mjs');
check('install.mjs 的 PACKAGE_NAME 等于 package.json name',
	install.includes("const PACKAGE_NAME = '" + pkgName + "'"));
check('install.mjs 的 tgz 匹配规则使用新包名',
	install.includes('/^' + pkgName + '-\\d[^/]*\\.tgz$/'));
check('install.mjs 的缺包提示使用新包名',
	install.includes('找不到 ' + pkgName + '-*.tgz'));
check('install.mjs 不再把旧包名写进依赖键',
	!install.includes("'dsh-brain'"));

const uninstall = read('installer/uninstall.mjs');
check('uninstall.mjs 的 PACKAGE_NAME 等于 package.json name',
	uninstall.includes("const PACKAGE_NAME = '" + pkgName + "'"));
check('uninstall.mjs 不再把旧包名写进依赖键',
	!uninstall.includes("'dsh-brain'"));

const readme = read('README.md');
check('README 安装命令使用新包名', readme.includes('dsh plugin add ' + pkgName));

console.log('\n=== 包名一致性回归（v0.4.4） ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	console.log('\n失败项:');
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
