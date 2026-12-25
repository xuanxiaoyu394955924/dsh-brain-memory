import { apply } from '../index.js';

const listeners = new Map();
const tools = [];
const commands = [];
const sections = [];

const ctx = {
	effect(fn) {
		fn();
	},
	on(event, fn) {
		if (!listeners.has(event)) listeners.set(event, []);
		listeners.get(event).push(fn);
		return () => {};
	},
	inject(_deps, fn) {
		fn({ tools: { register: (t) => tools.push(t) }, commands: { register: (c) => commands.push(c) } });
	},
	systemPrompt: { section: (s) => sections.push(s) },
};

const agent = { session: { header: { cwd: process.cwd() } } };

async function fire(event, payload) {
	for (const fn of listeners.get(event) ?? []) await fn(payload);
}

// 1. The exact crash path: config undefined, then agent/created.
apply(ctx, undefined);
await fire('agent/created', { agent });
console.log('config=undefined: ok');

// 2. null config.
apply({ ...ctx }, null);
await fire('agent/created', { agent });
console.log('config=null: ok');

// 3. Empty object config.
apply({ ...ctx }, {});
await fire('agent/created', { agent });
console.log('config={}: ok');

// 4. Volatile-style proxy field.
apply({ ...ctx }, { enabled: { get: () => true }, inject: { get: () => true } });
await fire('agent/created', { agent });
console.log('config=volatile: ok');

console.log(`sections=${sections.length} tools=${tools.length} commands=${commands.length}`);

