window.__ModuleLoader__.load({
	id: 'dsh-brain-memory',
	factory(require) {
		const React = require('react');
		// react-dom is provided by the shell (dsh-our-free-model portals the same way).
		// A portal is the only reliable escape from the conversation layout: its
		// ancestors carry transform/will-change, so a fixed child is positioned
		// against that ancestor and gets clipped by the surrounding scroll container.
		const ReactDOM = require('react-dom');
		const h = React.createElement;
		const { useState, useEffect } = React;

		const SETTINGS_NS = 'include:brain';
		let formsService;
		let activeNs;

		function currentNs() {
			const served = formsService?.describe?.()?.getSnapshot?.()?.view?.namespaces;
			if (Array.isArray(served)) {
				const match = served.find((row) => row.ns === SETTINGS_NS)
					?? served.find((row) => typeof row.ns === 'string' && row.ns.includes('brain'));
				if (match?.ns) {
					activeNs = match.ns;
					return match.ns;
				}
			}
			return activeNs ?? SETTINGS_NS;
		}

		function currentForm() {
			if (formsService === undefined || typeof formsService.get !== 'function') return undefined;
			try {
				return formsService.get(currentNs());
			} catch {
				return undefined;
			}
		}

		const cardStyle = { display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '720px' };
		const rowStyle = { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px' };
		const labelStyle = { display: 'flex', flexDirection: 'column', gap: '3px' };
		const titleStyle = { fontSize: '13px', lineHeight: '20px' };
		const hintStyle = { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' };
		const inputStyle = {
			font: 'inherit', fontSize: '13px', width: '96px',
			padding: '4px 8px', borderRadius: '6px',
			border: '0.5px solid var(--dsw-alias-border-l3)',
			background: 'var(--dsw-alias-bg-layer-1)',
			color: 'var(--dsw-alias-label-primary)',
		};
		const selectStyle = { ...inputStyle, width: '132px' };

		function switchStyle(checked, disabled) {
			return {
				position: 'relative', width: '36px', height: '20px', flex: '0 0 auto',
				borderRadius: '10px', border: 'none', cursor: disabled ? 'default' : 'pointer',
				padding: 0, opacity: disabled ? 0.6 : 1,
				background: checked ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l3)',
			};
		}
		function thumbStyle(checked) {
			return {
				position: 'absolute', top: '2px', left: checked ? '18px' : '2px',
				width: '16px', height: '16px', borderRadius: '50%',
				background: '#fff', transition: 'left 120ms',
			};
		}

		function Toggle({ label, hint, checked, disabled, onToggle }) {
			return h(
				'div', { style: rowStyle },
				h('div', { style: labelStyle },
					h('span', { style: titleStyle }, label),
					h('span', { style: hintStyle }, hint),
				),
				h('button', {
					type: 'button', role: 'switch', 'aria-checked': checked,
					'aria-label': label, disabled, style: switchStyle(checked, disabled),
					onClick: () => onToggle(!checked),
				}, h('span', { style: thumbStyle(checked) })),
			);
		}

		/**
		 * Numeric input that commits on blur, not on every keystroke.
		 *
		 * Committing per keystroke made the field unusable for large changes: typing
		 * a smaller value passes through states below `min` (which get rejected), and
		 * clearing the box to retype is impossible because an empty string is NaN.
		 * Local state lets the user type freely; only a valid out-of-range-free value
		 * is written back.
		 */
		function NumberField({ label, hint, value, min, max, disabled, onChange }) {
			const [draft, setDraft] = useState(String(value ?? ''));
			useEffect(() => {
				setDraft(String(value ?? ''));
			}, [value]);
			const commit = () => {
				const n = Number(draft);
				if (draft.trim() === '' || !Number.isFinite(n)) {
					setDraft(String(value ?? ''));
					return;
				}
				const clamped = Math.min(max, Math.max(min, Math.round(n)));
				setDraft(String(clamped));
				if (clamped !== value) onChange(clamped);
			};
			return h(
				'div', { style: rowStyle },
				h('div', { style: labelStyle },
					h('span', { style: titleStyle }, label),
					h('span', { style: hintStyle }, hint),
				),
				h('input', {
					type: 'number', style: inputStyle, value: draft,
					min, max, disabled,
					onChange: (e) => setDraft(e.target.value),
					onBlur: commit,
					onKeyDown: (e) => {
						if (e.key === 'Enter') commit();
					},
				}),
			);
		}

		function SelectField({ label, hint, value, options, disabled, onChange }) {
			return h(
				'div', { style: rowStyle },
				h('div', { style: labelStyle },
					h('span', { style: titleStyle }, label),
					h('span', { style: hintStyle }, hint),
				),
				h('select', {
					style: selectStyle, value, disabled,
					onChange: (e) => onChange(e.target.value),
				}, options.map((o) => h('option', { key: o.value, value: o.value }, o.label))),
			);
		}

		/** Ask the Host for the live model list and dream spend, through remote.brain. */
		let cacheModels = [];
		let cacheUsage;
		let settingsCtx;
		function probeModels() {
			if (cacheModels.length > 0) return cacheModels;
			try {
				callBrain('/status').then((d) => {
					if (Array.isArray(d?.models)) {
						cacheModels = d.models.map((m) => ({ value: m.provider + ' / ' + m.model, label: m.provider + ' / ' + m.model }));
					}
					cacheUsage = d?.usage;
				}).catch(() => {});
			} catch {
				// service unavailable: fall back to the configured value only
			}
			return cacheModels;
		}
		function probeUsage() {
			probeModels();
			return cacheUsage;
		}

		const fmt = (n) => {
			const v = Number(n ?? 0);
			if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
			if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
			return String(v);
		};

		/** Exact timestamp for one candidate: the body only records a day. */
		const fmtWhen = (ms) => {
			const v = Number(ms ?? 0);
			if (!Number.isFinite(v) || v <= 0) return '时间未知';
			const d = new Date(v);
			const p = (n) => String(n).padStart(2, '0');
			return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
		};

		/**
		 * Rough spend estimate, DeepSeek Flash list price, USD per 1M tokens.
		 *
		 * cache hit 0.003 / cache miss 0.15 / output 0.6 — the OFF-PEAK tier of the
		 * published table (peak is double). Per recorded rows, DSH reports
		 * totalTokens = inputTokens + cacheReadTokens + outputTokens, so inputTokens
		 * is ALREADY the non-cached miss part and cacheReadTokens is separate.
		 *
		 * Everything here is an ESTIMATE: prices change, and this ignores the peak
		 * surcharge and any discount the account actually enjoys.
		 */
		const PRICE_USD_PER_M = { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 };
		const USD_TO_CNY = 7.2;

		const estimateCost = (usage) => {
			// Verified against 300+ recorded rows: totalTokens = inputTokens +
			// cacheReadTokens + outputTokens. So inputTokens is already the
			// NON-cached part and cacheReadTokens is separate — subtracting cache
			// from input double-counted the discount and understated cost by ~8%.
			const input = Number(usage?.input ?? 0);
			const cache = Number(usage?.cacheRead ?? 0);
			const output = Number(usage?.output ?? 0);
			const hit = cache;
			const miss = input;
			const usd = (miss * PRICE_USD_PER_M.cacheMiss + hit * PRICE_USD_PER_M.cacheHit + output * PRICE_USD_PER_M.output) / 1e6;
			return { usd, cny: usd * USD_TO_CNY, hit, miss, output };
		};

		const fmtMoney = (usd) => {
			if (!Number.isFinite(usd) || usd <= 0) return '￥0';
			const cny = usd * USD_TO_CNY;
			if (cny < 0.01) return '￥' + cny.toFixed(4);
			if (cny < 1) return '￥' + cny.toFixed(3);
			return '￥' + cny.toFixed(2);
		};

		/** A titled card that groups related settings. */
		function SettingsSection({ title, desc, children }) {
			const items = (Array.isArray(children) ? children : [children]).flat(Infinity)
				.filter((x) => x !== null && x !== undefined && x !== false);
			return h('section', {
				style: {
					border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px',
					background: 'var(--dsw-alias-bg-layer-1)', overflow: 'hidden',
				},
			},
				h('div', {
					style: {
						padding: '10px 14px', background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.18))',
						borderBottom: '1px solid var(--dsw-alias-border-l3)',
					},
				},
					h('div', { style: { fontSize: '13px', fontWeight: 600, lineHeight: '20px' } }, title),
					desc ? h('div', { style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', marginTop: '2px' } }, desc) : null,
				),
				h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px 14px' } }, ...items),
			);
		}

		/** Folded group for rarely-tuned numeric parameters. */
		function AdvancedGroup({ title, children }) {
			const items = (Array.isArray(children) ? children : [children]).flat(Infinity)
				.filter((x) => x !== null && x !== undefined && x !== false);
			return h('details', { style: { marginTop: '2px' } },
				h('summary', {
					style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', userSelect: 'none' },
				}, title || '高级参数（一般不用改）'),
				h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '8px' } }, ...items),
			);
		}

		function MemorySettings(props) {
			const form = props.form ?? props.hooks?.form ?? currentForm();
			const subscribe = React.useCallback(
				(listener) => (form === undefined ? () => {} : form.subscribe(listener)),
				[form],
			);
			const read = React.useCallback(() => form?.getSnapshot(), [form]);
			const snapshot = React.useSyncExternalStore(subscribe, read, read);

			const write = React.useCallback(
				(field, next) => form.mutate([{ op: 'set', path: [field], value: next }], snapshot?.revision),
				[form, snapshot?.revision],
			);
			// Two fields (provider + model) must be mutated in ONE call: two separate
			// mutate() calls both pass the same snapshot.revision and the second loses.
			const writePair = React.useCallback(
				(f1, v1, f2, v2) => form.mutate([
					{ op: 'set', path: [f1], value: v1 },
					{ op: 'set', path: [f2], value: v2 },
				], snapshot?.revision),
				[form, snapshot?.revision],
			);

			// The slot injector resolves modelOptions synchronously, but the list comes
			// from an async fetch, so it was always empty on first render and the
			// dropdown showed only the configured model. Load here and re-render.
			const [modelOptions, setModelOptions] = useState(props.modelOptions ?? []);
			useEffect(() => {
				if ((props.modelOptions ?? []).length > 0) { setModelOptions(props.modelOptions); return; }
				let alive = true;
				fetch('/api/dsh-brain/status', { credentials: 'same-origin' })
					.then((r) => (r.ok ? r.json() : { models: [] }))
					.then((d) => {
						if (!alive) return;
						const list = Array.isArray(d?.models) ? d.models : [];
						if (list.length === 0) return;
						setModelOptions(list.map((m) => ({ value: m.provider + ' / ' + m.model, label: m.provider + ' / ' + m.model })));
					})
					.catch(() => {});
				return () => { alive = false; };
			}, []);
			// props.usage is resolved synchronously by the slot injector, but the
			// figures come from an async fetch — so it was always undefined on first
			// render and the panel said "暂无记录" even with data on disk. Load here
			// and re-render when it arrives.
			const [usage, setUsage] = useState(props.usage);
			useEffect(() => {
				if (props.usage !== undefined) { setUsage(props.usage); return; }
				let alive = true;
				callBrain('/status')
					.then((d) => { if (alive && d?.usage !== undefined) setUsage(d.usage); })
					.catch(() => {});
				return () => { alive = false; };
			}, []);

			if (form === undefined) {
				const served = formsService?.describe?.()?.getSnapshot?.()?.view?.namespaces ?? [];
				return h('div', { style: cardStyle },
					h('p', { style: hintStyle }, '未找到本插件的配置命名空间（期望 ' + (activeNs ?? SETTINGS_NS) + '）。'),
					h('p', { style: hintStyle }, '宿主当前提供的命名空间：' + (served.map((r) => r.ns).join(', ') || '（无）')),
				);
			}

			if (snapshot?.status === 'unavailable') return h('p', { style: hintStyle }, '本插件的配置暂不可用。');
			if (snapshot?.status !== 'ready') return h('p', { style: hintStyle }, '正在读取配置…');

			const value = snapshot?.value ?? {};
			const writable = snapshot?.writable !== false && snapshot?.status === 'ready';
			const enabled = value.enabled !== false;
			const inject = value.inject !== false;
			const contextBudget = value.contextBudget !== false;
			const injectProject = value.injectProject !== false;
			const dream = value.dream === true;
			const ideas = value.ideas === true;
			const autoAccept = value.autoAccept === true;
			const handoffTtlDays = value.handoffTtlDays ?? 14;
			const importanceThreshold = value.importanceThreshold ?? 50;
			const pollSeconds = value.pollSeconds ?? 300;
			const idleMinutes = value.idleMinutes ?? 10;
			const activeWithinHours = value.activeWithinHours ?? 24;
			const inputBudgetKB = value.inputBudgetKB ?? 80;
			const dreamProvider = value.dreamProvider ?? '';
			const dreamModel = value.dreamModel ?? '';
			const identityWritable = value.identityWritable !== false;
			const injectRerank = value.injectRerank !== false;
			const rerankProvider = value.rerankProvider ?? '';
			const rerankModel = value.rerankModel ?? '';
			const ctxRemindEveryKB = value.ctxRemindEveryKB ?? 100;
			const presaveAtRatio = Number(value.presaveAtRatio ?? 0.8);
			const injectMaxItems = value.injectMaxItems ?? 3;
			const injectMaxChars = value.injectMaxChars ?? 800;
			const sessionIndexMaxAgeHours = value.sessionIndexMaxAgeHours ?? 24;
			const forceDream = value.forceDream === true;
			const windowMaxDays = value.windowMaxDays ?? 30;
			const dreamMaxTokens = value.dreamMaxTokens ?? 8000;
			const dupDropThreshold = value.dupDropThreshold ?? 0.55;
			const dupWarnThreshold = value.dupWarnThreshold ?? 0.38;
			const candidateTtlDays = value.candidateTtlDays ?? 30;
			const recentDays = value.recentDays ?? 7;
			const injectMinCoverage = value.injectMinCoverage ?? 0.3;
			const injectMinQuality = value.injectMinQuality ?? 6;
			const injectRerankMode = value.injectRerankMode === 'async' ? 'async' : 'sync';
			const rerankMaxTokens = value.rerankMaxTokens ?? 2000;
			const rerankCandidates = value.rerankCandidates ?? 15;
			const rerankTimeoutMs = value.rerankTimeoutMs ?? 15000;
			const modelCallTimeoutMs = value.modelCallTimeoutMs ?? 120000;
			const reflectBatchSize = value.reflectBatchSize ?? 40;
			const reflectMaxTokens = value.reflectMaxTokens ?? 16000;
			const reflectPairThreshold = value.reflectPairThreshold ?? 0.28;
			const abstractPerRun = value.abstractPerRun ?? 2;
			const candidatesPerRun = value.candidatesPerRun ?? 3;
			const dreamMinClaims = value.dreamMinClaims ?? 3;
			const reflect = value.reflect === true;
			const reflectEveryHours = value.reflectEveryHours ?? 24;
			const reflectMinEntries = value.reflectMinEntries ?? 8;
			// 过程层提炼/注入的开关。
			// 这两个默认 false，且之前**面板上没有任何入口**——
			// 结果就是「装完什么都不做，用户也找不到地方开」。
			const injectProcess = value.injectProcess !== false;
			const injectShadow = value.injectShadow === true;
			const injectMinScore = value.injectMinScore ?? 0.3;
			const selfCheckEveryTokens = value.selfCheckEveryTokens ?? 40000;
			const warnStyle = {
				borderLeft: '3px solid var(--dsw-alias-state-warning, #d48806)',
				background: 'var(--dsw-alias-bg-layer-1)',
				padding: '8px 12px', borderRadius: '4px',
				fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)',
			};
			const noteStyle = { ...warnStyle, borderLeftColor: 'var(--dsw-alias-state-business-primary, #1677ff)' };

						return h('div', { style: { ...cardStyle, gap: '12px' } },
				// ── 顶部总览：定位、重点提示、三层结构 ─────────────────────────
				h('div', {
					style: {
						padding: '14px 16px', borderRadius: '8px',
						border: '1px solid var(--dsw-alias-border-l3)',
						background: 'var(--dsw-alias-bg-layer-1)',
					},
				},
					h('div', { style: { fontSize: '16px', fontWeight: 600, lineHeight: '24px', marginBottom: '4px' } }, '脑子 · 分层记忆'),
					h('div', { style: { fontSize: '12.5px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '10px' } },
						'治理模型失忆/遗忘：把身份准则、用户档案、项目事实、方法论/错误模式、进度与交接单存到本机文件，让模型跨会话、压缩后仍能接上之前的工作。'),
					h('div', {
						style: {
							padding: '10px 12px', marginBottom: '10px', borderRadius: '6px',
							borderLeft: '3px solid var(--dsw-alias-state-warning, #d48806)',
							background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.18))',
							fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)',
						},
					},
						h('strong', { style: { color: 'var(--dsw-alias-label-primary)' } }, '⚠ 本插件不以节省 token 为目标'),
						h('br'),
						'它主要用于治理模型失忆/遗忘，可能带来少量额外 token 消耗：默认开启「注入检索记忆」并调用重排模型过滤候选；开启 dream、自省或抽象提炼后也会调用模型。若想省 token，可关闭对应分组或直接把注入检索记忆关掉。',
					),
					h('ul', { style: { margin: 0, paddingLeft: '18px', fontSize: '12px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' } },
						h('li', { style: { marginBottom: '3px' } },
							h('strong', { style: { color: 'var(--dsw-alias-label-primary)' } }, '常驻系统提示：'),
							'IDENTITY.md 全文 + MANIFEST.md 全文 + 上下文与读图规则（约 1300 tokens）；文本稳定，不改这几份文件前缀缓存就能命中。'),
						h('li', { style: { marginBottom: '3px' } },
							h('strong', { style: { color: 'var(--dsw-alias-label-primary)' } }, '首调与压缩后补发：'),
							'首次调用工具时注入 PROFILE.md 与当前工作区 .dsh-memory/PROJECT.md；压缩后补发档案与进度，并在上下文增长/临近压缩/经验自检时提醒写记忆。'),
						h('li', {},
							h('strong', { style: { color: 'var(--dsw-alias-label-primary)' } }, '按需工具：'),
							'9 个 memory_* 工具（读写记忆、审阅候选、交接单、进度、dream）。下面按功能分组控制自动行为。'),
					),
				),

				// ── 1. 基础与注入 ─────────────────────────────────────────────
				h(SettingsSection, {
					title: '基础与注入',
					desc: '插件的总开关、系统提示注入，以及是否把项目事实/用户档案带进对话。',
				},
					h(Toggle, {
						label: '启用插件（总开关）', hint: '关闭后停止所有自动注入、提醒和后台模型任务（检索重排、dream、自省、自检、压缩预警），保留记忆查询与写入工具。立即生效，无需重启。',
						checked: enabled, disabled: !writable, onToggle: (v) => write('enabled', v),
					}),
					h(Toggle, {
						label: '记忆注入', hint: '在系统提示里注入身份准则、MANIFEST 全文与上下文规则，并开启项目事实、用户档案、检索记忆等消息注入。关闭后不再自动注入内容，保留提醒与工具。',
						checked: inject, disabled: !writable || !enabled, onToggle: (v) => write('inject', v),
					}),
					h(Toggle, {
						label: '注入项目事实', hint: '每个会话首次调用工具时，把当前工作区 .dsh-memory/PROJECT.md 作为消息注入一次（不动系统提示）。需开启「记忆注入」。',
						checked: injectProject, disabled: !writable || !enabled || !inject, onToggle: (v) => write('injectProject', v),
					}),
					h(Toggle, {
						label: '允许写入用户档案 PROFILE.md', hint: '默认开启。开启后模型可用 memory_write(layer:"identity") 向 PROFILE.md 的指定章节追加内容；该文件会随首次调用与压缩后注入，写太杂会稀释注意力，介意可关闭。',
						checked: identityWritable, disabled: !writable || !enabled, onToggle: (v) => write('identityWritable', v),
					}),
					h(Toggle, {
						label: '上下文预算技能', hint: '在 skills/上下文预算/ 放一条「先定位后读取、单次返回限额」的技能。关闭后下一轮对话结束时移除该文件（手动改过也会移除）。',
						checked: contextBudget, disabled: !writable, onToggle: (v) => write('contextBudget', v),
					}),
				),

				// ── 2. 检索记忆注入 ───────────────────────────────────────────
				h(SettingsSection, {
					title: '检索记忆注入（实验）',
					desc: '按当前目标从记忆库召回相关条目，作为「记忆参考」注入对话。默认开启；重排模型会按需调用。',
				},
					h(Toggle, {
						label: '注入检索记忆（实验）',
						hint: '默认开启。每次提问前检索记忆库并把相关条目注入；本开关关闭则不检索、不注入。',
						checked: injectProcess,
						disabled: !writable || !enabled || !inject,
						onToggle: (v) => write('injectProcess', v),
					}),
					h(Toggle, {
						label: '检索注入影子模式',
						hint: '默认关闭。关闭时检索结果会真正注入，并调用模型重排候选；打开后只写 trace 日志（memory/traces/dream-日期.log 的 process-inject 行），不注入、也不调用重排模型。',
						checked: injectShadow,
						disabled: !writable || !enabled || !inject || !injectProcess,
						onToggle: (v) => write('injectShadow', v),
					}),
					h(Toggle, {
						label: '重排模型过滤（检索注入用）',
						hint: '默认开启。词频粗筛误命中较多，交给模型从候选里挑真正相关的；模型不可用或超时时退回粗筛门槛。',
						checked: injectRerank,
						disabled: !writable || !enabled || !inject || !injectProcess || injectShadow,
						onToggle: (v) => write('injectRerank', v),
					}),
					h(SelectField, {
						label: '重排模型', hint: '默认「自动」：优先最近活跃会话使用的模型；没有记录时从可用模型里挑 flash/mini/lite/fast 档，否则取第一个可用模型。也可以指定更便宜的模型。',
						value: rerankProvider && rerankModel ? rerankProvider + ' / ' + rerankModel : 'auto',
						disabled: !writable || !enabled || !inject || !injectProcess || injectShadow || !injectRerank,
						options: [{ value: 'auto', label: '自动（跟随当前会话 / 可用模型）' }].concat(
							modelOptions.some((o) => o.value === (rerankProvider + ' / ' + rerankModel)) ? modelOptions : modelOptions.concat(rerankProvider && rerankModel ? [{ value: rerankProvider + ' / ' + rerankModel, label: rerankProvider + ' / ' + rerankModel }] : [])),
						onChange: (v) => {
							if (v === 'auto') { writePair('rerankProvider', '', 'rerankModel', ''); return; }
							const idx = v.indexOf(' / ');
							writePair('rerankProvider', v.slice(0, idx), 'rerankModel', v.slice(idx + 3));
						},
					}),
					h(AdvancedGroup, { title: '重排与粗筛参数（高级，一般不用改）' },
						h(SelectField, {
							label: '重排模式', hint: 'sync（默认）：当场等结果、当前查询立即生效，超时退回粗筛门槛。async：新查询本轮先用粗筛并在后台重排，仅当查询文本与上一轮完全相同时命中缓存。',
							value: injectRerankMode, disabled: !writable || !enabled || !inject || !injectProcess || injectShadow || !injectRerank,
							options: [{ value: 'sync', label: 'sync（当场等结果，推荐）' }, { value: 'async', label: 'async（后台跑，下轮同查询才生效）' }],
							onChange: (v) => write('injectRerankMode', v),
						}),
						h(NumberField, {
							label: '重排超时（毫秒）', hint: '同步重排最多等多久（默认 15000 = 15 秒）。超时退回粗筛门槛；内层模型调用共用同一截止时间，不会超时后继续空烧。',
							value: rerankTimeoutMs, min: 500, max: 120000, disabled: !writable || !enabled || !inject || !injectProcess || injectShadow || !injectRerank,
							onChange: (v) => write('rerankTimeoutMs', v),
						}),
						h(NumberField, {
							label: '重排输出上限', hint: '重排模型单次输出 token 上限（默认 2000）。',
							value: rerankMaxTokens, min: 100, max: 16000, disabled: !writable || !enabled || !inject || !injectProcess || injectShadow || !injectRerank,
							onChange: (v) => write('rerankMaxTokens', v),
						}),
						h(NumberField, {
							label: '重排候选条数', hint: '送给重排模型的候选条数（默认 15）。',
							value: rerankCandidates, min: 3, max: 50, disabled: !writable || !enabled || !inject || !injectProcess || injectShadow || !injectRerank,
							onChange: (v) => write('rerankCandidates', v),
						}),
						h(NumberField, {
							label: '单次最多注入条数', hint: '检索记忆每次最多注入几条（默认 3）。',
							value: injectMaxItems, min: 1, max: 10, disabled: !writable || !enabled || !inject || !injectProcess,
							onChange: (v) => write('injectMaxItems', v),
						}),
						h(NumberField, {
							label: '单次注入字符上限', hint: '检索记忆单次注入的正文总字符上限（默认 800）。',
							value: injectMaxChars, min: 100, max: 5000, disabled: !writable || !enabled || !inject || !injectProcess,
							onChange: (v) => write('injectMaxChars', v),
						}),
						h(SelectField, {
							label: '粗筛最低分数', hint: '未用重排或重排超时时生效的最低分数（默认 0.3）。',
							value: String(injectMinScore), disabled: !writable || !enabled || !inject || !injectProcess,
							options: ['0.2', '0.25', '0.3', '0.35', '0.4'].concat(['0.2', '0.25', '0.3', '0.35', '0.4'].includes(String(injectMinScore)) ? [] : [String(injectMinScore)]).map((x) => ({ value: x, label: x })),
							onChange: (v) => write('injectMinScore', Number(v)),
						}),
						h(SelectField, {
							label: '粗筛最低覆盖率', hint: '未用重排或重排超时时生效的最低覆盖率（默认 0.3）。',
							value: String(injectMinCoverage), disabled: !writable || !enabled || !inject || !injectProcess,
							options: ['0.2', '0.3', '0.4', '0.5'].concat(['0.2', '0.3', '0.4', '0.5'].includes(String(injectMinCoverage)) ? [] : [String(injectMinCoverage)]).map((x) => ({ value: x, label: x })),
							onChange: (v) => write('injectMinCoverage', Number(v)),
						}),
						h(NumberField, {
							label: '最低质量分', hint: '默认 6：写了 when 记 8，没写记 6。设为 8 等于只放行带适用条件的条目。',
							value: injectMinQuality, min: 0, max: 10, disabled: !writable || !enabled || !inject || !injectProcess,
							onChange: (v) => write('injectMinQuality', v),
						}),
						h(NumberField, {
							label: '后台模型调用超时（毫秒）', hint: 'dream / 自省 / 抽象单次模型调用超时（默认 120000）。',
							value: modelCallTimeoutMs, min: 5000, max: 600000, disabled: !writable || !enabled,
							onChange: (v) => write('modelCallTimeoutMs', v),
						}),
					),
				),

				// ── 3. Dream 记忆沉淀 ──────────────────────────────────────────
				h(SettingsSection, {
					title: 'Dream 记忆沉淀（默认关闭）',
					desc: '空闲时调用独立模型，把近期会话与断言提炼成方法论、错误模式和脑洞。开启后会消耗额外 token。',
				},
					h(Toggle, {
						label: 'Dream 记忆沉淀', hint: '默认关闭。开启后用户空闲、近期素材达到门槛时自动运行并消耗额外 token。',
						checked: dream, disabled: !writable || !enabled, onToggle: (v) => write('dream', v),
					}),
					h(Toggle, {
						label: '发散脑洞（dream）', hint: 'dream 过程中顺带产出脑洞想法，单独存到 ideas/ 供你挑选。默认关闭。',
						checked: ideas, disabled: !writable || !enabled || !dream, onToggle: (v) => write('ideas', v),
					}),
					h(Toggle, {
						label: '自动确认 dream 产出', hint: '默认关闭：dream 产出进「待确认」队列等你采纳（memory_query 也能搜到，候选标有「状态：候选」）。打开后 dream 候选直接标为已确认，不再人工审阅。',
						checked: autoAccept, disabled: !writable || !dream, onToggle: (v) => write('autoAccept', v),
					}),
					h(SelectField, {
						label: 'Dream / 自省模型', hint: 'dream、自省、抽象提炼共用（独立调用，不占当前会话上下文）。默认「自动」：优先最近活跃会话模型；没有记录时从可用模型里挑 flash/mini/lite/fast 档，否则取第一个可用模型；完全没有可用模型才跳过。',
						value: dreamProvider && dreamModel ? dreamProvider + ' / ' + dreamModel : 'auto',
						disabled: !writable || (!dream && !reflect),
						options: [{ value: 'auto', label: '自动（跟随当前会话 / 可用模型）' }].concat(
							modelOptions.some((o) => o.value === (dreamProvider + ' / ' + dreamModel)) ? modelOptions : modelOptions.concat(dreamProvider && dreamModel ? [{ value: dreamProvider + ' / ' + dreamModel, label: dreamProvider + ' / ' + dreamModel }] : [])),
						onChange: (v) => {
							if (v === 'auto') { writePair('dreamProvider', '', 'dreamModel', ''); return; }
							const idx = v.indexOf(' / ');
							writePair('dreamProvider', v.slice(0, idx), 'dreamModel', v.slice(idx + 3));
						},
					}),
					h(AdvancedGroup, { title: '触发条件与产出参数（高级）' },
						h(NumberField, {
							label: '重要性阈值', hint: '近期断言按主题加权累加（铁律9/坑8/算法7/约定5/记录3）再加主题改动分（主题×5、交接单×8、技能×6、身份×5），达到该值才触发（默认 50）。',
							value: importanceThreshold, min: 10, max: 500, disabled: !writable || !dream,
							onChange: (v) => write('importanceThreshold', v),
						}),
						h(NumberField, {
							label: '最少原料', hint: '窗口内新增断言数 + 有实质内容的会话摘要数少于此数就跳过（默认 3），避免模型凑数。',
							value: dreamMinClaims, min: 1, max: 50, disabled: !writable || !dream,
							onChange: (v) => write('dreamMinClaims', v),
						}),
						h(NumberField, {
							label: '空闲判定', hint: '用户静默超过这么多分钟才触发（默认 10），避免打断。',
							value: idleMinutes, min: 1, max: 240, disabled: !writable || !dream,
							onChange: (v) => write('idleMinutes', v),
						}),
						h(NumberField, {
							label: '活跃窗口', hint: '首次运行（还没有上次运行水位）时回看多少小时内的沉淀内容（默认 24）；有水位后从上次运行时间算起（受窗口上限约束）。',
							value: activeWithinHours, min: 1, max: 720, disabled: !writable || !dream,
							onChange: (v) => write('activeWithinHours', v),
						}),
						h(NumberField, {
							label: '轮询间隔', hint: '多少秒检查一次条件（默认 300）；改动后 5 秒内自动生效，无需重载。',
							value: pollSeconds, min: 10, max: 3600, disabled: !writable || !dream,
							onChange: (v) => write('pollSeconds', v),
						}),
						h(NumberField, {
							label: '输入上限', hint: '单次 dream 读取沉淀内容的硬上限（KB，默认 80），防止成本失控。',
							value: inputBudgetKB, min: 20, max: 1000, disabled: !writable || !dream,
							onChange: (v) => write('inputBudgetKB', v),
						}),
						h(NumberField, {
							label: '单次候选上限', hint: '一次 dream 最多产出几条候选（默认 3）。',
							value: candidatesPerRun, min: 1, max: 10, disabled: !writable || !dream,
							onChange: (v) => write('candidatesPerRun', v),
						}),
						h(NumberField, {
							label: 'Dream 输出上限', hint: 'dream 单次模型调用最多输出多少 token（默认 8000）。',
							value: dreamMaxTokens, min: 500, max: 64000, disabled: !writable || !dream,
							onChange: (v) => write('dreamMaxTokens', v),
						}),
						h(SelectField, {
							label: '候选判重阈值', hint: '候选与已有条目相似度达到该值就丢弃（默认 0.55）。',
							value: String(dupDropThreshold), disabled: !writable || !dream,
							options: ['0.45', '0.5', '0.55', '0.6', '0.65', '0.7'].concat(['0.45', '0.5', '0.55', '0.6', '0.65', '0.7'].includes(String(dupDropThreshold)) ? [] : [String(dupDropThreshold)]).map((x) => ({ value: x, label: x })),
							onChange: (v) => write('dupDropThreshold', Number(v)),
						}),
						h(SelectField, {
							label: '近似标注阈值', hint: '相似度达到该值在候选里标注「近似已有」（默认 0.38）。',
							value: String(dupWarnThreshold), disabled: !writable || !dream,
							options: ['0.3', '0.35', '0.38', '0.4', '0.45', '0.5'].concat(['0.3', '0.35', '0.38', '0.4', '0.45', '0.5'].includes(String(dupWarnThreshold)) ? [] : [String(dupWarnThreshold)]).map((x) => ({ value: x, label: x })),
							onChange: (v) => write('dupWarnThreshold', Number(v)),
						}),
						h(NumberField, {
							label: '候选保留天数', hint: '待确认候选保留多少天，0 表示不自动过期（默认 30）。',
							value: candidateTtlDays, min: 0, max: 365, disabled: !writable || !dream,
							onChange: (v) => write('candidateTtlDays', v),
						}),
						h(NumberField, {
							label: '窗口上限（天）', hint: '单次 dream 窗口最多回看多少天（默认 30）。',
							value: windowMaxDays, min: 1, max: 365, disabled: !writable || !dream,
							onChange: (v) => write('windowMaxDays', v),
						}),
						h(NumberField, {
							label: '会话索引最大年龄（小时）', hint: '会话索引超过这么多小时，dream 运行前自动重扫（默认 24）。',
							value: sessionIndexMaxAgeHours, min: 1, max: 720, disabled: !writable || !dream,
							onChange: (v) => write('sessionIndexMaxAgeHours', v),
						}),
						h(Toggle, {
							label: '无变更也整理老材料', hint: '默认关闭：只处理时间窗内有变更的内容；打开后即使窗口内没有变更也照常整理存量（会重复读老文件，成本更高）。',
							checked: forceDream, disabled: !writable || !dream,
							onToggle: (v) => write('forceDream', v),
						}),
					),
				),

				// ── 4. 自省与抽象提炼 ──────────────────────────────────────────
				h(SettingsSection, {
					title: '自省与抽象提炼（默认关闭）',
					desc: '定期让模型直接整理存量条目（合并近似项、归档重复项、修正分类），随后抽象提炼出新的方法论。会直接改动 principles/errors/ideas 下的文件并消耗额外 token；可用 /memory reflect undo 回滚最近一批。',
				},
					h(Toggle, {
						label: '开自动自省', hint: '默认关闭。关闭后仍可手动跑 /memory reflect；开启后按间隔调用模型并直接改动文件。',
						checked: reflect, disabled: !writable || !enabled,
						onToggle: (v) => write('reflect', v),
					}),
					h(NumberField, {
						label: '自省间隔', hint: '每隔多少小时整理一次（默认 24）。',
						value: reflectEveryHours, min: 1, max: 720, disabled: !writable || !reflect,
						onChange: (v) => write('reflectEveryHours', v),
					}),
					h(AdvancedGroup, { title: '自省与抽象参数（高级）' },
						h(NumberField, {
							label: '最少条目', hint: '存量少于此数时跳过，避免无事可做还花 token（默认 8）。',
							value: reflectMinEntries, min: 2, max: 200, disabled: !writable || !reflect,
							onChange: (v) => write('reflectMinEntries', v),
						}),
						h(NumberField, {
							label: '单批送审上限', hint: '自省单次最多送审多少条（默认 40）。',
							value: reflectBatchSize, min: 5, max: 200, disabled: !writable || !reflect,
							onChange: (v) => write('reflectBatchSize', v),
						}),
						h(NumberField, {
							label: '自省输出上限', hint: '自省/抽象单次模型输出上限（默认 16000）；推理模型返回空内容时可调大。',
							value: reflectMaxTokens, min: 1000, max: 64000, disabled: !writable || !reflect,
							onChange: (v) => write('reflectMaxTokens', v),
						}),
						h(SelectField, {
							label: '送审相似度阈值', hint: '相似度达到该值的条目对进入整理批次（默认 0.28）。',
							value: String(reflectPairThreshold), disabled: !writable || !reflect,
							options: ['0.2', '0.25', '0.28', '0.3', '0.35', '0.4'].concat(['0.2', '0.25', '0.28', '0.3', '0.35', '0.4'].includes(String(reflectPairThreshold)) ? [] : [String(reflectPairThreshold)]).map((x) => ({ value: x, label: x })),
							onChange: (v) => write('reflectPairThreshold', Number(v)),
						}),
						h(NumberField, {
							label: '单次抽象产出上限', hint: '单次抽象提炼最多写入几条，0 关闭抽象提炼（默认 2）。',
							value: abstractPerRun, min: 0, max: 10, disabled: !writable || !reflect,
							onChange: (v) => write('abstractPerRun', v),
						}),
					),
				),

				// ── 5. 提醒与预警 ─────────────────────────────────────────────
				h(SettingsSection, {
					title: '提醒与预警',
					desc: '上下文增长、临近压缩、经验自检时的提醒。只追加一条提醒消息，不调用模型。',
				},
					h(NumberField, {
						label: '自检间隔', hint: '上下文增长多少 token 后提醒一次经验自检（同时要求写当前目标）。默认 40000。',
						value: selfCheckEveryTokens, min: 1000, max: 500000, disabled: !writable || !enabled,
						onChange: (v) => write('selfCheckEveryTokens', v),
					}),
					h(NumberField, {
						label: '上下文增长提醒（KB）', hint: '自上次提醒或压缩后，上下文每新增这么多 KB 提醒一次写进度/记忆（默认 100）。设为 0 关闭这条提醒；压缩前预警独立生效。',
						value: ctxRemindEveryKB, min: 0, max: 5000, disabled: !writable || !enabled,
						onChange: (v) => write('ctxRemindEveryKB', v),
					}),
					h(SelectField, {
						label: '压缩前预警基准线', hint: '还没观测到本机真实压缩线时的兜底基准比例（默认 0.8，对齐宿主默认压缩阈值）；观测到真实压缩后自动改用观测值。触发线会自动留出提前量。',
						value: String(presaveAtRatio),
						disabled: !writable || !enabled,
						options: ['0.7', '0.75', '0.8', '0.85', '0.9'].concat(['0.7', '0.75', '0.8', '0.85', '0.9'].includes(String(presaveAtRatio)) ? [] : [String(presaveAtRatio)]).map((x) => ({ value: x, label: Math.round(Number(x) * 100) + '%' })),
						onChange: (v) => write('presaveAtRatio', Number(v)),
					}),
				),

				// ── 6. 用量与显示 ─────────────────────────────────────────────
				h(SettingsSection, {
					title: '用量与显示',
					desc: '模型调用成本记账与界面显示偏好。',
				},
					h('div', { style: { padding: '10px 12px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.18))', fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)' } },
						h('strong', { style: { color: 'var(--dsw-alias-label-primary)' } }, '额度消耗统计'),
						h('br'),
						usage === undefined
							? '暂无记录。模型调用（dream/自省/重排）跑过一次后这里会显示累计用量。'
							: '累计 ' + usage.runs + ' 次模型调用 ｜ 输入 ' + fmt(usage.input) + ' ｜ 缓存命中 ' + fmt(usage.cacheRead) + ' ｜ 输出 ' + fmt(usage.output)
								+ ' ｜ 累计 ' + fmt(usage.total) + ' tokens'
								+ (usage.runs > 0 ? ' ｜ 平均 ' + fmt(Math.round(usage.total / usage.runs)) + '/次' : ''),
						usage !== undefined && h('span', {},
							h('br'),
							'预估费用合计 ',
							h('strong', {}, fmtMoney(estimateCost(usage).usd)),
							'（缓存命中 ' + fmt(estimateCost(usage).hit)
								+ ' · 未命中 ' + fmt(estimateCost(usage).miss)
								+ ' · 输出 ' + fmt(estimateCost(usage).output) + '）',
							usage.dream !== undefined && h('span', {},
								h('br'),
								'　dream：' + String(usage.dream.runs) + ' 次 · '
									+ fmt(usage.dream.total) + ' tokens · ' + fmtMoney(estimateCost(usage.dream).usd),
							),
							usage.reflect !== undefined && h('span', {},
								h('br'),
								'　自省整理：' + String(usage.reflect.runs) + ' 次 · '
									+ fmt(usage.reflect.total) + ' tokens · ' + fmtMoney(estimateCost(usage.reflect).usd),
							),
							usage.abstract !== undefined && h('span', {},
								h('br'),
								'　抽象提炼：' + String(usage.abstract.runs) + ' 次 · '
									+ fmt(usage.abstract.total) + ' tokens · ' + fmtMoney(estimateCost(usage.abstract).usd),
							),
							usage.inject !== undefined && h('span', {},
								h('br'),
								'　注入重排（有模型调用的轮次）：' + String(usage.inject.runs) + ' 轮 · '
									+ fmt(usage.inject.total) + ' tokens · ' + fmtMoney(estimateCost(usage.inject).usd),
							),
							usage.legacy !== undefined && usage.legacy.runs > 0 && h('span', {},
								h('br'),
								'　旧格式（无 kind）：' + String(usage.legacy.runs) + ' 次 · '
									+ fmt(usage.legacy.total) + ' tokens',
							),
							usage.runs > 0 && h('span', {},
								h('br'),
								'　按当前节奏估算：约 ' + fmtMoney(estimateCost(usage).usd / Math.max(1, usage.runs) * 30) + '/月（按 30 次模型调用）',
							),
						),
						h('br'),
						'明细记录在 memory/dream-usage.jsonl，按 kind 区分 dream / reflect / abstract / inject / write（write 不调模型，不计入上方次数）。',
						usage !== undefined && h('span', {},
							h('br'),
							'费用按 DeepSeek Flash 非高峰标价估算（命中 $0.003 / 未命中 $0.15 / 输出 $0.6 每百万 tokens，汇率 7.2），仅供参照，不含高峰加价与账户折扣。',
						),
					),
					h(NumberField, {
						label: '交接单有效期', hint: '超过这么多天，读取交接单时会提示「可能已过期」，避免按旧状态继续干。',
						value: handoffTtlDays, min: 1, max: 365, disabled: !writable,
						onChange: (v) => write('handoffTtlDays', v),
					}),
					h(NumberField, {
						label: '最近产出天数', hint: '「最近产出」页签显示最近多少天新增/修改的条目（默认 7）。',
						value: recentDays, min: 1, max: 90, disabled: !writable,
						onChange: (v) => write('recentDays', v),
					}),
				),

				// ── 可选：旧记忆迁移（折叠在底部，不抢注意力）──────────────────
				h('details', {
					style: { padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l3)', background: 'var(--dsw-alias-bg-layer-1)' },
				},
					h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 } }, '已有旧记忆？可选：先迁移再开始用'),
					h('div', { style: { fontSize: '12px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)', marginTop: '8px' } },
						'如果本机以前存过笔记、规则文件或别的助手的记忆，打开任意会话输入下面这句话。模型会先读迁移流程，然后一步步带你搬迁：先确认范围，再原样复制并建索引，最后确认归类；原件全程不动。',
						h('code', {
							style: {
								display: 'block', padding: '10px 12px', borderRadius: '4px', marginTop: '8px',
								fontSize: '15px', fontWeight: 600, letterSpacing: '0.3px',
								background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.25))',
								userSelect: 'all', cursor: 'text',
							},
						}, '按记忆迁移流程做'),
						h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', marginTop: '8px' } },
							'这是固定措辞，避免日常聊天误触发。没有旧记忆就不用管这一块。',
						),
					),
				),
			);
		}




		/**
		 * Session-level entry point.
		 *
		 * Rendered into 'conversation.input.left' so the count is visible where the
		 * user already is, without opening a settings page. Registered immediately
		 * during apply, never gated on configForms: on a host restart that service
		 * arrives late and gating the slot made the control vanish until reinstall
		 * (this is the same trap dsh-brevity documents).
		 */
		/**
		 * Call the plugin's own HTTP API.
		 *
		 * Same-origin with credentials: the route sits behind the browser-session
		 * fence, so the session cookie must travel or every call is 401.
		 */
		function callBrain(path2, body) {
			const init = { credentials: 'same-origin', headers: {} };
			if (body !== undefined) {
				init.method = 'POST';
				init.headers['content-type'] = 'application/json';
				init.body = JSON.stringify(body);
			}
			return fetch('/api/dsh-brain' + path2, init).then((res) => {
				if (!res.ok) throw new Error('HTTP ' + res.status);
				return res.json();
			});
		}

		/**
		 * Read the candidate list from the rendered page.
		 *
		 * A host that predates the /items field still serves the HTML viewer, and its
		 * markup is stable enough to recover the entries. This keeps the badge usable
		 * without waiting for a restart.
		 */
		function readCandidatesPage() {
			return fetch('/api/dsh-brain/candidates', { credentials: 'same-origin' })
				.then((res) => (res.ok ? res.text() : ''))
				.then((html) => {
					if (html === '') return [];
					const items = [];
					// Each entry renders a bold label then two buttons carrying data-name.
					const rows = html.split('<li ').slice(1);
					for (const row of rows) {
						const label = row.match(/font-weight:600[^>]*>([^<]+)</);
						const name = row.match(/data-name="([^"]+)"/);
						const insight = row.match(/line-height:1.65">([^<]*)</);
						if (name === null) continue;
						items.push({
							name: name[1],
							title: label === null ? name[1] : label[1].replace(/^\[[^\]]+\]\s*/, ''),
							type: label === null ? 'principle' : (label[1].indexOf('错误模式') >= 0 ? 'mistake' : label[1].indexOf('脑洞') >= 0 ? 'idea' : 'principle'),
							date: '',
							insight: insight === null ? '' : insight[1],
						});
					}
					return items;
				})
				.catch(() => []);
		}

		/**
		 * Session-level entry point.
		 *
		 * Rendered into 'conversation.input.left' so the count is visible where the
		 * user already is, without opening a settings page. Registered immediately
		 * during apply, never gated on configForms: on a host restart that service
		 * arrives late and gating the slot made the control vanish until reinstall
		 * (this is the same trap dsh-brevity documents).
		 */

		// Captured during apply. Slot props do not carry ctx, so the component reads
		// the plugin context from here (this is what dsh-brevity does as well).
		let badgeCtx;

		function BrainBadge() {
			const [state, setState] = useState({ loading: true, pending: 0, usage: null, items: [], error: null });
			const [open, setOpen] = useState(false);
			// Viewport coordinates for the fixed panel, measured from the button.
			const [anchor, setAnchor] = useState({ top: 0, left: 0 });
			// Which candidate's full text is expanded, keyed by name.
			const [expanded, setExpanded] = useState({});
			// Names ticked for a batch action.
			const [picked, setPicked] = useState({});
			// Panel tab: pending review, recent output, or reflection history.
			const [tab, setTab] = useState('pending');
			const [recent, setRecent] = useState({ loading: false, items: [] });
			// Which recent entry is open in the full-text reader (null = closed).
			const [reader, setReader] = useState(null);
			const [reflectLog, setReflectLog] = useState({ loading: false, items: [] });
			// 提炼账本：M6 的观测面。之前 review-log.jsonl 只写不读，
			// 面板上看不到「提炼到底有没有在跑、产出率多少」。
			const [extractLog, setExtractLog] = useState({ loading: false, items: [], summary: null, failed: false, cost: undefined });
			const btnRef = React.useRef(null);
			const ctx = badgeCtx;

			const measure = () => {
				const el = btnRef.current;
				if (el === null || typeof el.getBoundingClientRect !== 'function') return;
				const r = el.getBoundingClientRect();
				const panelWidth = 360;
				const panelMaxHeight = Math.round(window.innerHeight * 0.7);
				// Right-align to the button's right edge, clamped into the viewport.
				const left = Math.max(8, Math.min(r.right - panelWidth, window.innerWidth - panelWidth - 8));
				// Open downward, but flip above the button when there is not enough room
				// below — otherwise a header near the bottom edge pushes the panel off
				// screen, which reads as "covered by the conversation" all over again.
				const below = window.innerHeight - r.bottom - 16;
				const top = below >= Math.min(panelMaxHeight, 240)
					? r.bottom + 6
					: Math.max(8, r.top - Math.min(panelMaxHeight, 240) - 6);
				setAnchor({ top, left });
			};

			// Measure synchronously when opening: state updates from the click handler
			// apply before the portal's first paint, so the panel never flashes at 0,0.
			React.useLayoutEffect(() => {
				if (open) measure();
			}, [open]);

			const load = () => {
				callBrain('/status')
					.then(async (d) => {
						const pending = d?.pending ?? 0;
						let items = Array.isArray(d?.items) ? d.items : [];
						// Older host: no items array, but the count proves there is work.
						if (items.length === 0 && pending > 0) items = await readCandidatesPage();
						setState({
							loading: false,
							pending,
							items,
							usage: d?.usage ?? null,
							error: null,
						});
					})
					.catch((e) => setState({ loading: false, pending: 0, items: [], usage: null, error: String((e && e.message) || e) }));
			};

			useEffect(() => {
				load();
				const timer = setInterval(load, 30000);
				return () => clearInterval(timer);
			}, []);

			const act = (action, name) => {
				callBrain('/review', { action, name }).then(load).catch(() => {});
			};

			const pickedNames = () => Object.keys(picked).filter((k) => picked[k] === true);

			const actMany = (action) => {
				const names = pickedNames();
				if (names.length === 0) return;
				callBrain('/review', { action, names }).then(() => {
					setPicked({});
					load();
				}).catch(() => {});
			};

			const loadRecent = () => {
				setRecent({ loading: true, items: [] });
				fetch('/api/dsh-brain/recent', { credentials: 'same-origin' })
					.then((r) => (r.ok ? r.json() : { items: [] }))
					.then((d) => setRecent({ loading: false, items: Array.isArray(d?.items) ? d.items : [] }))
					.catch(() => setRecent({ loading: false, items: [] }));
			};

			const loadReflectLog = () => {
				setReflectLog({ loading: true, items: [] });
				fetch('/api/dsh-brain/reflect-log', { credentials: 'same-origin' })
					.then((r) => (r.ok ? r.json() : { items: [] }))
					.then((d) => setReflectLog({ loading: false, items: Array.isArray(d?.items) ? d.items : [] }))
					.catch(() => setReflectLog({ loading: false, items: [] }));
			};

			/**
			 * 拉提炼账本。
			 *
			 * 四个指标各有含义，缺一个就看不出问题在哪：
			 *   calledRatio  调用了模型的比例 —— 低说明被节流/门槛挡住了
			 *   writeRatio   产出率 —— 低说明提炼质量差或 importance 门槛太高
			 *   imbalanced   记账不变量被破坏的次数 —— 非 0 说明记账本身有 bug
			 *   errors       失败次数
			 */
			const loadExtractLog = () => {
				setExtractLog({ loading: true, items: [], summary: null, failed: false });
				fetch('/api/dsh-brain/extract-log', { credentials: 'same-origin' })
					.then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + String(r.status)))))
					.then((d) => setExtractLog({
						loading: false,
						items: Array.isArray(d?.items) ? d.items : [],
						// 后端一定会返回 summary 对象（空账本也是零值对象）。
						// 只有请求失败才会走到 null，所以这两件事必须分开显示，
						// 否则「网络故障」会显示成「提炼开关可能关着」，误导排查。
						summary: d?.summary ?? null,
						// 成本区一直没显示，就是因为这个字段在映射时被丢掉了；
						// 下面模板还按已删除的旧提炼结构（cost.runs/totalTokens）读，
						// 与后端现在的 cost.inject/cost.write 对不上。两处一起修。
						cost: d?.cost,
						failed: false,
					}))
					.catch((e) => setExtractLog({
						loading: false, items: [], summary: null,
						failed: true, error: String((e && e.message) || e),
					}));
			};

			const switchTab = (next) => {
				setTab(next);
				if (next === 'recent') loadRecent();
				if (next === 'reflect') loadReflectLog();
				if (next === 'extract') loadExtractLog();
			};

			/** 把 0-1 的比例格式化成百分比；缺数据时显示占位符而不是 0%。 */
			const pct = (v) => {
				// null / undefined 表示「没有这个数据」，不是「比例是 0」。
				// 直接 Number(null) === 0 会显示成 0%，看起来像「一次都没调用」，
				// 实际上可能只是后端没返回这个字段。
				if (v === null || v === undefined) return '—';
				const n = Number(v);
				if (!Number.isFinite(n)) return '—';
				// 越界说明数据本身有问题（比如 written > candidates 导致产出率 200%）。
				// 显示成「! 200%」而不是静默四舍五入——这正是记账 bug 的信号。
				const text = (n * 100).toFixed(0) + '%';
				return n < 0 ? '! ' + text : n > 1 ? '! ' + text : text;
			};

			// Keep the fixed panel aligned while it is open: the header scrolls away
			// with the conversation on some layouts, and resizing must not orphan it.
			useEffect(() => {
				if (!open) return undefined;
				const onMove = () => measure();
				window.addEventListener('resize', onMove);
				window.addEventListener('scroll', onMove, true);
				return () => {
					window.removeEventListener('resize', onMove);
					window.removeEventListener('scroll', onMove, true);
				};
			}, [open]);

			// A fixed panel floats over the conversation, so it must dismiss the usual
			// way: click anywhere outside, or press Escape.
			useEffect(() => {
				if (!open) return undefined;
				const onDown = (e) => {
					const panel = document.getElementById('brain-badge-panel');
					const btn = btnRef.current;
					if (panel !== null && panel.contains(e.target)) return;
					if (btn !== null && btn.contains(e.target)) return;
					setOpen(false);
				};
				const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
				document.addEventListener('mousedown', onDown);
				document.addEventListener('keydown', onKey);
				return () => {
					document.removeEventListener('mousedown', onDown);
					document.removeEventListener('keydown', onKey);
				};
			}, [open]);

			// Esc closes the full-text reader first; the panel's own Esc handler
			// (registered above on `open`) would otherwise steal the key.
			useEffect(() => {
				if (reader === null) return undefined;
				const onKey = (e) => { if (e.key === 'Escape') setReader(null); };
				document.addEventListener('keydown', onKey);
				return () => document.removeEventListener('keydown', onKey);
			}, [reader]);

			const pending = state.pending;
			const hasWork = pending > 0;
			const label = state.loading ? '脑子' : hasWork ? '脑子 ' + String(pending) : '脑子';

			const btnStyle = {
				display: 'inline-flex', alignItems: 'center', gap: '4px',
				fontSize: '12px', lineHeight: '18px', cursor: 'pointer',
				padding: '2px 8px', borderRadius: '6px',
				border: '0.5px solid ' + (hasWork ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l3)'),
				background: hasWork ? 'var(--dsw-alias-bg-layer-1)' : 'transparent',
				color: hasWork ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
			};
			// Fixed, not absolute: the badge sits inside the session header, whose row is
			// clipped by the surrounding layout, so an absolutely positioned panel was
			// Rendered through a portal into document.body, so the panel is not a child
			// of the clipped conversation layout at all. Positioned against the button's
			// measured rect; viewport clamping keeps it on screen.
			const panelStyle = {
				position: 'fixed', top: anchor.top, left: anchor.left, zIndex: 2147483000,
				width: '360px', minHeight: '120px', maxHeight: '70vh', overflowY: 'auto',
				padding: '12px', borderRadius: '10px',
				border: '0.5px solid var(--dsw-alias-border-l3)',
				background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1))',
				boxShadow: '0 12px 32px rgba(0,0,0,0.22)',
				display: 'flex', flexDirection: 'column', gap: '8px',
			};
			const small = { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' };

			// No `position: relative` here on purpose: a positioned ancestor becomes the
			// containing block for a fixed child once any ancestor carries transform or
			// will-change, which is exactly what collapsed the panel before.
			return h('div', { style: { display: 'inline-block' } },
				h('button', {
					ref: btnRef,
					type: 'button', style: btnStyle, title: '记忆产出与用量',
					onClick: () => { const next = !open; if (next) measure(); setOpen(next); if (next) load(); },
				}, label),
				open && ReactDOM.createPortal(h('div', { id: 'brain-badge-panel', style: panelStyle },
					h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
						h('strong', { style: { fontSize: '13px' } }, '记忆'),
						h('button', {
							type: 'button',
							style: { border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' },
							onClick: () => setOpen(false),
						}, '关闭'),
					),
					h('div', { style: { display: 'flex', gap: '4px', borderBottom: '0.5px solid var(--dsw-alias-border-l3)', paddingBottom: '6px' } },
						...[['pending', '待确认' + (hasWork ? ' ' + String(pending) : '')], ['recent', '最近产出'], ['reflect', '自省记录'], ['extract', '成本与记账']].map(([id, text]) => h('button', {
							key: id,
							type: 'button',
							style: {
								fontSize: '12px', padding: '2px 8px', borderRadius: '6px', cursor: 'pointer',
								border: '0.5px solid ' + (tab === id ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l3)'),
								background: tab === id ? 'var(--dsw-alias-bg-layer-1)' : 'transparent',
								color: 'inherit',
							},
							onClick: () => switchTab(id),
						}, text)),
					),
					tab === 'pending' && h('div', { style: { ...small, wordBreak: 'break-word' } },
						state.loading ? '读取中…'
							: state.error !== null ? '服务不可用：' + state.error
								: hasWork ? '有 ' + String(pending) + ' 条候选待确认' : '暂无待确认候选',
					),
					tab === 'recent' && h('div', { style: small },
						recent.loading ? '读取中…' : '最近产出 ' + String(recent.items.length) + ' 条'),
					tab === 'reflect' && h('div', { style: small },
						reflectLog.loading ? '读取中…'
							: reflectLog.items.length === 0 ? '还没有自省记录'
								: '累计 ' + String(reflectLog.items.length) + ' 项自动整理'),
					tab === 'extract' && h('div', { style: { ...small, display: 'flex', flexDirection: 'column', gap: '4px' } },
						extractLog.loading ? '读取中…'
							// 请求失败 ≠ 没有记录。说清楚是哪一种，否则用户会去查配置。
							: extractLog.failed === true ? '读取失败：' + String(extractLog.error ?? '未知错误')
								: extractLog.summary === null ? '暂无自省调用记录（下方重排与写入成本不受影响）'
									: [
									'自省模型调用记账：触发 ' + String(extractLog.summary.total ?? 0) + ' 次，'
									+ '其中调用模型 ' + String(extractLog.summary.called ?? 0)
									+ ' 次（' + pct(extractLog.summary.calledRatio) + '，其余为门槛早退）',
									'自省落盘 ' + String(extractLog.summary.written ?? 0) + ' 项改动'
									+ '（落盘占候选比 ' + pct(extractLog.summary.writeRatio) + '）',
									// 「调用了但 0 产出」是 M6 要区分的核心故障，必须显示出来。
									// 不显示的话，它和「没调用」在界面上还是分不开——
									// 那正是这个记账模块存在的理由。
									(Number(extractLog.summary.emptyCalls ?? 0) > 0
										? '⚠ 调用了但 0 产出 ' + String(extractLog.summary.emptyCalls) + ' 次'
											+ '（提出候选却没写进去，多半是提取器或提示词的问题）'
										: null),
									extractLog.summary.imbalanced > 0
										? '⚠ 记账失衡 ' + String(extractLog.summary.imbalanced) + ' 次（记账本身有 bug）'
										: '记账不变量正常',
									extractLog.summary.errors > 0
										? '失败 ' + String(extractLog.summary.errors) + ' 次'
										: '无失败',
									// 注入重排与写入的成本。旧模板读的是已删除的外部提炼字段
									// （cost.runs/totalTokens/writtenPerKToken），所以这块永远为空。
									// 现在对齐 /extract-log 实际返回的 cost.inject / cost.write。
									(extractLog.cost?.inject !== undefined && Number(extractLog.cost.inject.runs ?? 0) > 0
										? '重排模型：' + String(extractLog.cost.inject.runs) + ' 轮 / '
											+ String(extractLog.cost.inject.calls ?? 0) + ' 次模型调用 · '
											+ fmt(extractLog.cost.inject.totalTokens ?? 0) + ' tokens（'
											+ '输入 ' + fmt(extractLog.cost.inject.inputTokens ?? 0)
											+ ' · 输出 ' + fmt(extractLog.cost.inject.outputTokens ?? 0)
											+ ' · 命中 ' + fmt(extractLog.cost.inject.hits ?? 0) + ' 条）'
											+ ' · 平均每次 ' + String(extractLog.cost.inject.avgTokensPerRun ?? 0) + ' tokens'
										: null),
									(extractLog.cost?.write !== undefined && Number(extractLog.cost.write.runs ?? 0) > 0
										? '记忆写入：' + String(extractLog.cost.write.runs) + ' 条（'
											+ String(extractLog.cost.write.chars ?? 0) + ' 字符 · 带 when '
											+ String(extractLog.cost.write.withWhen ?? 0) + ' 条）'
										: null),
								].filter((line) => line !== null && line !== undefined).map((line, i) => h('div', {
									key: 'ex' + String(i),
									// 不按行号判重（加一行就会错位），按内容判。
									style: String(line).startsWith('⚠')
										? { color: 'var(--dsw-alias-state-business-error, #c0392b)' }
										: undefined,
								}, line))),
					tab === 'extract' && Array.isArray(extractLog.items) && extractLog.items.length > 0 && h('div', {
						style: { maxHeight: '240px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '6px' },
					}, extractLog.items.slice(0, 20).map((raw, i) => {
						// 防御：账本文件里的坏行可能让某条变成 null/非对象。
						// 前端读到 null 会抛 TypeError 并让整个面板白屏，
						// 而不是只跳过那一条——所以必须先兜住。
						const it = raw !== null && typeof raw === 'object' ? raw : {};
						return h('div', {
							key: 'exi' + String(i),
							style: { fontSize: '11px', borderLeft: '2px solid var(--dsw-alias-border-l3)', paddingLeft: '6px', wordBreak: 'break-word' },
						},
							h('div', null,
								(it.called === true ? '✓ ' : '· ')
								+ '自省候选 ' + String(it.candidates ?? 0)
								+ ' / 写入 ' + String(it.written ?? 0)
								+ (it.parseOk === false ? ' · 解析失败' : '')),
							// 条件渲染返回 null 在 React 里是合法的（不渲染），
							// 所以这两个三元不用额外包一层。
							it.note !== undefined && it.note !== null ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, String(it.note)) : null,
							it.error !== undefined && it.error !== null ? h('div', { style: { color: 'var(--dsw-alias-state-business-error, #c0392b)' } }, String(it.error).slice(0, 120)) : null,
						);
					})),
					tab === 'pending' && state.items.length > 0 && h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', paddingTop: '4px' } },
						h('label', { style: { fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
							h('input', {
								type: 'checkbox',
								checked: pickedNames().length > 0 && pickedNames().length === state.items.length,
								onChange: () => {
									if (pickedNames().length === state.items.length) { setPicked({}); return; }
									const all = {};
									for (const it of state.items) all[it.name] = true;
									setPicked(all);
								},
							}),
							'全选',
						),
						pickedNames().length > 0 ? h('span', { style: { fontSize: '11px', opacity: 0.75 } }, '已选 ' + String(pickedNames().length)) : null,
						pickedNames().length > 0 ? h('button', {
							type: 'button',
							style: { fontSize: '11px', padding: '2px 8px', borderRadius: '5px', border: '0.5px solid var(--dsw-alias-state-business-primary)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
							onClick: () => actMany('accept'),
						}, '批量采纳') : null,
						pickedNames().length > 0 ? h('button', {
							type: 'button',
							style: { fontSize: '11px', padding: '2px 8px', borderRadius: '5px', border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
							onClick: () => actMany('reject'),
						}, '批量归档') : null,
					),
					tab === 'pending' && state.items.length > 0 && h('div', {
						style: { maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '10px', borderTop: '0.5px solid var(--dsw-alias-border-l3)', paddingTop: '8px' },
					},
						...state.items.map((c) => h('div', { key: c.name, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
							h('div', { style: { display: 'flex', gap: '6px', alignItems: 'flex-start' } },
								h('input', {
									type: 'checkbox',
									checked: picked[c.name] === true,
									style: { marginTop: '2px', flex: '0 0 auto' },
									onChange: () => setPicked(Object.assign({}, picked, { [c.name]: !picked[c.name] })),
								}),
								h('div', { style: { fontSize: '12px', fontWeight: 600 } },
									'[' + (c.type === 'idea' ? '脑洞' : c.type === 'mistake' ? '错误模式' : '方法论') + '] ' + c.title),
							),
							h('div', { style: { fontSize: '10px', opacity: 0.75, color: 'var(--dsw-alias-label-tertiary)' } },
								fmtWhen(c.mtime) + (c.date ? ' · 生成 ' + c.date : '')
								+ (c.scope ? ' · 针对 ' + c.scope : '')),
							c.insight ? h('div', {
								style: {
									fontSize: '11px', lineHeight: '16px', cursor: 'pointer',
									color: 'var(--dsw-alias-label-tertiary)',
									whiteSpace: expanded[c.name] ? 'pre-wrap' : 'normal',
									maxHeight: expanded[c.name] ? 'none' : '32px',
									overflow: 'hidden',
								},
								title: '点击展开/收起原文',
								onClick: () => setExpanded(Object.assign({}, expanded, { [c.name]: !expanded[c.name] })),
							}, expanded[c.name]
								? String(c.insight)
								: String(c.insight).slice(0, 120) + (String(c.insight).length > 120 ? '… （点击展开）' : '')) : null,
							expanded[c.name] && c.body ? h('pre', {
								style: {
									fontSize: '10px', lineHeight: '15px', whiteSpace: 'pre-wrap',
									margin: 0, padding: '6px', borderRadius: '6px',
									background: 'var(--dsw-alias-bg-layer-1)',
									maxHeight: '200px', overflowY: 'auto',
									color: 'var(--dsw-alias-label-tertiary)',
								},
							}, String(c.body)) : null,
							h('div', { style: { display: 'flex', gap: '6px' } },
								h('button', {
									type: 'button',
									style: { fontSize: '11px', padding: '2px 8px', borderRadius: '5px', border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
									onClick: () => act('accept', c.name),
								}, '采纳'),
								h('button', {
									type: 'button',
									style: { fontSize: '11px', padding: '2px 8px', borderRadius: '5px', border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
									onClick: () => act('reject', c.name),
								}, '丢弃'),
							),
						)),
					),
					tab === 'recent' && h('div', { style: { maxHeight: '320px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' } },
						recent.items.length === 0
							? h('div', { style: small }, recent.loading ? '读取中…' : '最近 7 天没有新产出')
							: recent.items.map((it) => h('div', {
								key: it.dir + '/' + it.name,
								style: { display: 'flex', flexDirection: 'column', gap: '2px', paddingBottom: '6px', borderBottom: '0.5px solid var(--dsw-alias-border-l3)' },
							},
								h('div', { style: { fontSize: '12px', fontWeight: 600 } },
									'[' + (it.dir === 'errors' ? '错误模式' : it.dir === 'ideas' ? '脑洞' : '方法论') + '] ' + it.title
									// Three states come back: 已确认 / 候选 / — (no status field
									// at all, from files written before the field existed). Only
									// the middle one is genuinely awaiting review.
									+ (it.status === '已确认' ? '  ·  已确认'
										: it.status === '候选' ? '  ·  待确认'
										: '')),
								h('div', { style: { fontSize: '10px', opacity: 0.7 } },
									fmtWhen(it.mtime) + (it.scope ? ' · 针对 ' + it.scope : '')),
								it.insight ? h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' } },
									String(it.insight).slice(0, 100) + (String(it.insight).length > 100 ? '…' : '')) : null,
							h('div', null,
								h('button', {
									type: 'button',
									style: { fontSize: '11px', padding: '2px 8px', borderRadius: '5px', border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent', cursor: 'pointer', color: 'inherit' },
									onClick: () => setReader(it),
								}, '看全文')),
						)),
					),
					tab === 'reflect' && h('div', { style: { maxHeight: '320px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' } },
						reflectLog.items.length === 0
							? h('div', { style: small }, reflectLog.loading ? '读取中…' : '还没有自省记录。打开自动自省或跑 /memory reflect 后这里会有内容。')
							: reflectLog.items.map((row, i) => h('div', {
								key: String(row.at) + '-' + String(i),
								style: { display: 'flex', flexDirection: 'column', gap: '2px', paddingBottom: '6px', borderBottom: '0.5px solid var(--dsw-alias-border-l3)' },
							},
								h('div', { style: { fontSize: '12px' } },
									(row.op === 'drop' ? '丢弃' : row.op === 'merge' ? '合并' : row.op === 'move' ? '迁移' : row.op === 'abstract' ? '提炼' : row.op) + '：' + row.note),
								h('div', { style: { fontSize: '10px', opacity: 0.7 } },
									fmtWhen(row.at) + (row.canUndo ? ' · 可回滚' : '')),
							)),
						reflectLog.items.length > 0 && h('button', {
							type: 'button',
							style: { ...small, border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent', borderRadius: '6px', padding: '4px 8px', cursor: 'pointer', color: 'inherit' },
							onClick: () => {
								fetch('/api/dsh-brain/reflect-undo', { method: 'POST', credentials: 'same-origin' })
									.then(() => { loadReflectLog(); load(); })
									.catch(() => {});
							},
						}, '回滚最近一批'),
					),
					h('button', {
						type: 'button',
						style: { ...small, border: '0.5px solid var(--dsw-alias-border-l3)', background: 'transparent', borderRadius: '6px', padding: '4px 8px', cursor: 'pointer', color: 'inherit' },
						// 刷新按钮要覆盖当前 tab 的数据源，四个 tab 都要：
						// 之前漏了 extract，停在「提炼账本」时点刷新账本不动，
						// 而那是唯一看账本的入口，用户会以为账本没更新。
						onClick: () => {
							load();
							if (tab === 'recent') loadRecent();
							if (tab === 'reflect') loadReflectLog();
							if (tab === 'extract') loadExtractLog();
						},
					}, '刷新'),
				), document.body),
				// Full-text reader for a recent output entry: a second portal above
				// the memory panel, showing the markdown file untouched (洞察 / 怎么验证 /
				// 来源条目). Read-only; Esc or the backdrop closes.
				reader !== null && ReactDOM.createPortal(
					h('div', {
						style: { position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, zIndex: 2147483001, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center' },
						onClick: () => setReader(null),
					},
						h('div', {
							style: { width: 'min(680px, 92vw)', maxHeight: '84vh', overflowY: 'auto', padding: '16px', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1))', boxShadow: '0 12px 32px rgba(0,0,0,0.3)', display: 'flex', flexDirection: 'column', gap: '8px' },
							onClick: (e) => e.stopPropagation(),
						},
							h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
								h('strong', { style: { fontSize: '13px' } },
									'[' + (reader.dir === 'errors' ? '错误模式' : reader.dir === 'ideas' ? '脑洞' : '方法论') + '] ' + reader.title),
								h('button', {
									type: 'button',
									style: { border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' },
									onClick: () => setReader(null),
								}, '关闭'),
							),
							h('div', { style: { fontSize: '10px', opacity: 0.7 } },
								fmtWhen(reader.mtime) + (reader.scope ? ' · 针对 ' + reader.scope : '')),
							h('pre', {
								style: { fontSize: '12px', lineHeight: '19px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: '10px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)' },
							}, String(reader.body ?? reader.insight ?? '')),
						),
					),
					document.body
				)
			);
		}

		return {
			inject: ['slots', 'locale'],
			apply(ctx) {
				badgeCtx = ctx;

				// Session header badge: the user must see production without opening
				// settings, which is a place nobody visits to check on a background job.
				try {
					ctx.slots.inject('conversation.session.header.actions', () =>
						ctx.slots.register(
							{ name: 'conversation.session.header.actions', id: 'brain-badge', order: 30 },
							BrainBadge,
						),
					);
				} catch (error) {
					console.error('[brain] badge slot failed: ' + String(error));
				}

				ctx.inject(['configForms'], (scoped) => {
					settingsCtx = scoped;
					const forms = scoped.configForms;
					if (forms === undefined || typeof forms.get !== 'function') return;
					formsService = forms;
					currentNs();

					scoped.slots.inject('plugins.bundle.config', () =>
						scoped.slots.register(
							{
								name: 'plugins.bundle.config',
								key: 'dsh-brain-memory',
								inject: () => {
									currentNs();
									return { hooks: { form: currentForm() }, modelOptions: probeModels(), usage: probeUsage() };
								},
							},
							MemorySettings,
						),
					);
				});
			},
		};
	},
});