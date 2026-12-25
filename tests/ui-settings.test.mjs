/**
 * Runtime render test for the grouped MemorySettings panel (v0.4.3 UX rework).
 *
 * Loads the real client.js with a minimal React/h shim, calls the registered
 * `plugins.bundle.config` component and walks the produced element tree. This
 * catches undefined variables / broken JSX / missing controls, which static
 * source checks alone cannot.
 */
import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail) {
	if (ok) pass += 1;
	else { fail += 1; failures.push(name + (detail ? '  → ' + detail : '')); }
}

const ROOT = path.join(import.meta.dirname, '..');
const code = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');

let factory = null;
const window = { __ModuleLoader__: { load(spec) { factory = spec.factory; } } };
const document = { body: {} };
const fetch = async () => ({ ok: false, json: async () => ({}) });
new Function('window', 'document', 'fetch', code).call(null, window, document, fetch);
check('UI module loads factory', typeof factory === 'function');

function makeReact() {
	return {
		createElement(type, props, ...children) {
			const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
			if (typeof type === 'function') return type({ ...(props ?? {}), children: kids });
			return { type, props: { ...(props ?? {}), children: kids } };
		},
		useCallback(fn) { return fn; },
		useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
		useEffect() {},
		useSyncExternalStore(sub, get) { return get(); },
		useRef(v) { return { current: v }; },
		useMemo(fn) { return fn(); },
	};
}

function loadComponent() {
	const React = makeReact();
	const require = (name) => name === 'react' ? React : name === 'react-dom' ? { createPortal: (x) => x } : {};
	const mod = factory(require);
	const registered = [];
	const ctx = {
		slots: {
			inject(name, cb) { cb(); },
			register(spec, comp) { registered.push({ spec, comp }); return () => {}; },
		},
		inject(names, cb) {
			if (names.includes('configForms')) {
				cb({
					configForms: {
						get: () => ({}),
						describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'include:brain' }] } }) }),
					},
					slots: ctx.slots,
				});
			}
		},
	};
	mod.apply(ctx);
	const settings = registered.find((r) => r.spec.name === 'plugins.bundle.config');
	return { settings, registered };
}

function makeForm(value, status = 'ready') {
	return {
		subscribe() { return () => {}; },
		getSnapshot() { return { status, writable: status === 'ready', revision: 3, value }; },
		mutate() {},
	};
}

function walk(node, out) {
	if (node === null || node === undefined || typeof node === 'boolean') return;
	if (typeof node === 'string' || typeof node === 'number') { out.text.push(String(node)); return; }
	if (Array.isArray(node)) { for (const c of node) walk(c, out); return; }
	if (!node.props) return;
	if (node.type === 'summary') out.summaries.push((node.props.children ?? []).join(''));
	if (node.type === 'section') {
		const header = node.props.children?.[0];
		const textOf = (n) => {
			if (n === null || n === undefined) return '';
			if (typeof n === 'string' || typeof n === 'number') return String(n);
			if (Array.isArray(n)) return n.map(textOf).join('');
			if (n.props && n.props.children !== undefined) return textOf(n.props.children);
			return '';
		};
		out.sections.push(textOf(header));
	}
	if (node.props.role === 'switch') out.switches.push({ label: node.props['aria-label'], checked: node.props['aria-checked'] === true });
	if (node.type === 'select') out.selects.push({ value: node.props.value, options: (node.props.children ?? []).map((o) => o?.props?.value) });
	const kids = node.props.children;
	if (kids !== undefined) walk(kids, out);
}

{
	const { settings, registered } = loadComponent();
	check('UI registers settings slot', settings !== undefined, JSON.stringify(registered.map((r) => r.spec.name)));
	check('UI also registers session badge slot', registered.some((r) => r.spec.name === 'conversation.session.header.actions'));

	if (settings !== undefined) {
		const value = {
			enabled: true, inject: true, injectProject: true, identityWritable: true, contextBudget: true,
			injectProcess: true, injectShadow: false, injectRerank: true, injectRerankMode: 'sync',
			dream: false, ideas: false, reflect: false, autoAccept: false, forceDream: false,
			injectMinScore: 0.3, injectMinCoverage: 0.3, injectMinQuality: 6,
			rerankTimeoutMs: 15000, rerankMaxTokens: 2000, rerankCandidates: 15,
			dupDropThreshold: 0.55, dupWarnThreshold: 0.38, reflectPairThreshold: 0.28, presaveAtRatio: 0.8,
			injectMaxItems: 3, injectMaxChars: 800, inputBudgetKB: 80, recentDays: 7, handoffTtlDays: 14,
		};
		const form = makeForm(value);
		let tree;
		let threw = null;
		try {
			tree = settings.comp({ hooks: { form }, modelOptions: [], usage: undefined });
		} catch (error) { threw = error; }
		check('UI MemorySettings renders without throwing', threw === null && tree !== undefined, threw && threw.stack);
		if (tree !== undefined) {
			const out = { text: [], summaries: [], sections: [], switches: [], selects: [] };
			walk(tree, out);
			const allText = out.text.join(' | ');
			// top overview and prominent cost warning
			check('UI top title present', allText.includes('脑子 · 分层记忆'));
			check('UI prominent cost warning present', allText.includes('本插件不以节省 token 为目标') && allText.includes('治理模型失忆/遗忘'));
			check('UI overview bullets present', allText.includes('常驻系统提示') && allText.includes('首调与压缩后补发') && allText.includes('按需工具'));
			// grouped sections in order
			check('UI sections grouped', out.sections.length === 6, JSON.stringify(out.sections));
			check('UI section titles', ['基础与注入', '检索记忆注入（实验）', 'Dream 记忆沉淀（默认关闭）', '自省与抽象提炼（默认关闭）', '提醒与预警', '用量与显示']
				.every((t, i) => out.sections[i].startsWith(t)), JSON.stringify(out.sections));
			// folded groups (advanced + migration at bottom)
			check('UI advanced groups folded', out.summaries.filter((s) => s.includes('高级')).length === 3, JSON.stringify(out.summaries));
			check('UI migration folded', out.summaries.some((s) => s.includes('已有旧记忆')));
			// switches and their default values
			check('UI switch count 13', out.switches.length === 13, JSON.stringify(out.switches.map((s) => s.label)));
			const sw = (label) => out.switches.find((s) => s.label === label);
			check('UI identityWritable default on', sw('允许写入用户档案 PROFILE.md')?.checked === true, JSON.stringify(sw('允许写入用户档案 PROFILE.md')));
			check('UI injectProcess default on', sw('注入检索记忆（实验）')?.checked === true, JSON.stringify(sw('注入检索记忆（实验）')));
			check('UI injectShadow default off', sw('检索注入影子模式')?.checked === false, JSON.stringify(sw('检索注入影子模式')));
			check('UI master switch default on', sw('启用插件（总开关）')?.checked === true);
			// key controls present
			check('UI rerank timeout field present', out.text.some((t) => t.includes('重排超时（毫秒）')) && out.text.some((t) => t.includes('默认 15000')));
			check('UI dream model select present', out.selects.length >= 9, String(out.selects.length));
			check('UI migration fixed phrase present', allText.includes('按记忆迁移流程做'));
			check('UI migration blue-box wording corrected', allText.includes('先确认范围，再原样复制并建索引，最后确认归类'));
		}

		// fallback defaults when config omits the fields (old profile/partial snapshot)
		{
			const formEmpty = makeForm({});
			const tree2 = settings.comp({ hooks: { form: formEmpty }, modelOptions: [], usage: undefined });
			const out2 = { text: [], summaries: [], sections: [], switches: [], selects: [] };
			walk(tree2, out2);
			const sw2 = (label) => out2.switches.find((s) => s.label === label);
			check('UI fallback identityWritable on', sw2('允许写入用户档案 PROFILE.md')?.checked === true);
			check('UI fallback injectProcess on', sw2('注入检索记忆（实验）')?.checked === true);
			check('UI fallback injectShadow off', sw2('检索注入影子模式')?.checked === false);
		}

		// loading / unavailable early states render without touching hooks incorrectly
		for (const status of ['loading', 'unavailable']) {
			let threw = null;
			let t = null;
			try { t = settings.comp({ hooks: { form: makeForm({}, status) }, modelOptions: [], usage: undefined }); } catch (error) { threw = error; }
			check('UI renders ' + status + ' state', threw === null && t !== undefined, threw && threw.message);
		}
	}
}

console.log('\n=== 设置面板渲染（分组/折叠/默认值） ===');
console.log('通过 ' + pass + ' / 失败 ' + fail);
if (fail > 0) {
	for (const f of failures) console.log('  ✗ ' + f);
	process.exitCode = 1;
}
