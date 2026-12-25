// 逐模块验证「设计目的是否达到」
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { pathToFileURL } from 'node:url';
let pass=0,fail=0; const fails=[];
const ck=(n,c,d)=>{ if(c)pass++; else{fail++;fails.push(n+(d?' → '+d:''));} };

/** 最小 ctx 桩：收集注册的工具。apply() 需要它，抄自 tests/e2e-apply.test.mjs。 */
function makeCtx() {
  const handlers = new Map();
  const tools = [];
  const ctx = {
    on(name, h) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(h);
      return () => {};
    },
    get() { return undefined; },
    inject(names, cb) {
      const scoped = {};
      for (const n of names) {
        if (n === "tools") scoped.tools = ctx.tools;
        if (n === "commands") scoped.commands = ctx.commands;
        if (n === "webServer") scoped.webServer = undefined;
        if (n === "llm" || n === "tokenMeter") scoped[n] = undefined;
      }
      try { cb(scoped); } catch { /* 与生产一致：注入失败不该弄死插件 */ }
    },
    effect(cb) { if (typeof cb === "function") cb(); },
    systemPrompt: { section() { return () => {}; } },
    commands: { register() { return () => {}; } },
    tools: {
      register(def) { tools.push(def); return () => {}; },
      get() { return undefined; },
      restrict() { return () => {}; },
      definitions() { return new Map(); },
    },
    set() {}, provide() {}, plugin() {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  return { ctx, tools, handlers };
}

// M4 检索：设计目的「负例不命中、正例命中、快」
{
  const { MemoryIndex, scoreByCoverage }=await import('../lib/retrieve.mjs');
  const idx=new MemoryIndex().build([
    {id:'a',claim:'压缩阈值 0.54 由 tuner 管理',kind:'rationale',importance:8},
    {id:'b',claim:'会话文件多帧 zstd 拼接',kind:'solution',importance:8},
  ]);
  ck('M4 正例命中', scoreByCoverage(idx,'压缩阈值',{limit:3,minScore:0,minCoverage:0}).length>0);
  ck('M4 负例不命中', scoreByCoverage(idx,'今天天气不错我想吃火锅',{limit:3,minScore:0,minCoverage:0.3}).length===0);
  const t=Date.now(); for(let i=0;i<50;i++) scoreByCoverage(idx,'压缩',{limit:3}); 
  ck('M4 查询快（50 次 <100ms）', Date.now()-t<100, (Date.now()-t)+'ms');
}

// M7 精确信号：设计目的「零误命中」
{
  const { searchExact }=await import('../lib/exact-signal.mjs');
  const es=[{id:'a',claim:'配置里 password 明文保存'},{id:'b',claim:'Word 文档列宽自适应'}];
  const r=searchExact(es,'PDF 转 Word');
  ck('M7 Word 不命中 password', r.length===1 && r[0].entry.id==='b', JSON.stringify(r.map(x=>x.entry.id)));
  const r2=searchExact(es,'今天天气不错');
  ck('M7 纯中文无信号返回 undefined', r2===undefined);
}

// M9 重排：设计目的「过滤噪音、失败不退化、超时保护」
{
  const { rerank, parseRerankOutput, rerankForInjection, clearRerankCache }=await import('../lib/rerank.mjs');
  clearRerankCache();
  const cands=[{entry:{id:'n1',claim:'我的文档乱码'}},{entry:{id:'ok',claim:'压缩阈值 0.54'}},{entry:{id:'n2',claim:'页面加载不出来'}}];
  const r=await rerank(async()=>'2','压缩阈值',cands);
  ck('M9 能过滤噪音', r.picked.length===1 && r.picked[0].entry.id==='ok');
  ck('M9 NONE 返回空', parseRerankOutput('NONE',3).length===0);
  const fail=await rerank(async()=>{throw new Error('down');},'q',cands);
  ck('M9 失败不返回全部', fail.picked.length===0);
  const t0=Date.now();
  const to=await rerankForInjection({callModel:()=>new Promise(()=>{}),sessionId:'s',query:'q',candidates:cands,mode:'sync',timeoutMs:300});
  ck('M9 超时不卡死', Date.now()-t0<1000, (Date.now()-t0)+'ms');
  ck('M9 超时退回原候选', to.picked.length===3);
}

// M5 注入：设计目的「不重复、有预算」
{
  const { decideInjection, insertAfterLastUser, injectionKey }=await import('../lib/inject.mjs');
  const hits=[{entry:{id:'a'}}];
  const d1=decideInjection({enabled:true,shadow:false,query:'q',hits,lastKey:''});
  ck('M5 首次注入', d1.inject===true);
  ck('M5 同批不重复', decideInjection({enabled:true,shadow:false,query:'q',hits,lastKey:d1.key}).inject===false);
  ck('M5 影子不注入', decideInjection({enabled:true,shadow:true,query:'q',hits,lastKey:''}).inject===false);
  const msgs=[{role:'user',content:[{type:'text',text:'问'}]},{role:'assistant',content:[]}];
  const out=insertAfterLastUser(msgs,{role:'user',content:[{type:'text',text:'记忆'}]});
  // 设计目的：注入不能改动已有消息位次（否则前缀缓存失效），所以插在末尾
  ck('M5 注入插在末尾', out[out.length-1].content[0].text==='记忆');
  ck('M5 原有消息位次不变', out[0].content[0].text==='问' && out[1].role==='assistant');
}

// 模型调用统一：设计目的「4 处合一、finish error 必抛」
{
  const src=fs.readFileSync('index.js','utf8');
  // 只数「调用」，不数注释里的提及
  const n=(src.match(/llmService\.prepareCall\(|llm\.prepareCall\(/g)||[]).length;
  ck('MC index.js 已无 prepareCall 调用', n===0, 'got '+n+' 处');
}


// M6 记账：设计目的「让『没调用』和『调用了但产出 0』可区分」
// 核心不变量：candidates = written + sum(rejected)
{
  const { appendReview, readReviewLog, summarize, buildRecord } =
    await import('../lib/review-log.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd6-'));

  // 情形 A：压根没调用提取器（没有任何记录）
  const empty = await readReviewLog(tmp);
  ck('M6 无记录时读到空数组', Array.isArray(empty) && empty.length === 0);
  const sumEmpty = summarize(empty);
  // 「没调用」= total 为 0，这是最彻底的那种「没有产出」
  ck('M6 无记录时 total=0（最彻底的「没调用」）', sumEmpty.total === 0,
    JSON.stringify(sumEmpty));

  // 情形 B：调用了，模型返回垃圾 → 0 条写入、N 条被拒
  await appendReview(tmp, {
    sessionId: 's1', compactionId: 'c1', batchIndex: 0,
    called: true, candidates: 5, written: 0, rejected: { invalidJson: 5 },
    model: 'test-model', ms: 120,
  });
  // 情形 C：调用了，写了 3 条
  await appendReview(tmp, {
    sessionId: 's1', compactionId: 'c1', batchIndex: 1,
    called: true, candidates: 3, written: 3, rejected: {},
    model: 'test-model', ms: 80,
  });

  const recs = await readReviewLog(tmp);
  ck('M6 追加两条后能读回两条', recs.length === 2, 'got ' + recs.length);

  // 关键：两种「0 条」必须长得不一样
  const zeroWrite = recs.find((r) => r.written === 0);
  const hasWrite = recs.find((r) => r.written === 3);
  ck('M6 能区分「0 条产出」和「有产出」', zeroWrite !== undefined && hasWrite !== undefined);
  ck('M6 「0 条产出」带着被拒原因', zeroWrite !== undefined
    && JSON.stringify(zeroWrite.rejected ?? {}).includes('invalidJson'),
    JSON.stringify(zeroWrite?.rejected));

  // 核心不变量
  for (const r of recs) {
    // rejected 是「原因 → 条数」的映射对象，不是数组
    const rejectedSum = (r.rejected !== null && typeof r.rejected === 'object'
      && !Array.isArray(r.rejected))
      ? Object.values(r.rejected).reduce((a, x) => a + (Number(x) || 0), 0)
      : 0;
    ck('M6 不变量 candidates = written + sum(rejected)（batch ' + r.batchIndex + '）',
      Number(r.candidates) === Number(r.written) + rejectedSum,
      r.candidates + ' != ' + r.written + ' + ' + rejectedSum);
  }

  // 汇总要能同时表达两类信息
  const sum = summarize(recs);
  ck('M6 汇总非空', sum !== undefined && typeof sum === 'object');
  ck('M6 汇总记录调用次数', Number(sum.called) === 2, JSON.stringify(sum));
  // 「调用了但 0 产出」必须能被单独数出来
  ck('M6 汇总能数出「调用了但 0 产出」的次数', Number(sum.emptyCalls) === 1,
    JSON.stringify(sum));
  // 不变量全部成立（imbalanced 应为 0）
  ck('M6 汇总里没有不平衡记录', Number(sum.imbalanced) === 0, JSON.stringify(sum));

  fs.rmSync(tmp, { recursive: true, force: true });
}

// 注入链只读账本，不读 principles（依赖关系要显式钉住）
{
  // 这是个容易误解的地方：注入链的原料是**工作区账本**
  // （`<cwd>/.dsh-memory/ledger.jsonl`），不是 principles/errors 这类
  // 已沉定的长期知识文件。v6 删掉过程层之后，这一层仍然只认账本。
  // 所以只放 principles、不放账本时，注入必然零命中——那是正确行为，不是 bug。
  // 曾经有人以为注入能直接读 principles/，那是错的。

  const { retrieveForInjection } = await import('../lib/retrieve.mjs');
  const tmpI = fs.mkdtempSync(path.join(os.tmpdir(), 'inj-dep-'));
  // 只放 principles，**不放账本** —— 注入应零命中
  fs.mkdirSync(path.join(tmpI, 'principles'), { recursive: true });
  fs.writeFileSync(path.join(tmpI, 'principles', 'a.md'),
    '# 压缩阈值\n\n压缩阈值 0.54 由 tuner 管理。', 'utf8');
  const r1 = await retrieveForInjection(tmpI, '压缩阈值', {
    limit: 3, minCoverage: 0.1, minScore: 0.1, minQuality: 1, maxItems: 3, maxChars: 800,
  });
  ck('注入链返回 {text, hits} 结构',
    r1 !== null && typeof r1 === 'object' && Array.isArray(r1.hits),
    JSON.stringify(Object.keys(r1 ?? {})));
  // v6 之后：principles / errors 也进检索池。
  // 旧断言要求「不读 principles」，那是因为当时原料只有过程层；
  // 现在经验层就是原料之一，不读反而是 bug。
  ck('注入链能读 principles（经验层已入池）', r1.hits.length > 0,
    'got ' + r1.hits.length + ' 条——经验层没进检索池');
  fs.rmSync(tmpI, { recursive: true, force: true });
}

// scaffold：设计目的「确定性地建结构，绝不覆盖非空文件，幂等」
{
  const { scaffold, needsScaffold, PROJECT_TEMPLATE } = await import('../lib/scaffold.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));

  ck('scaffold 新机器时 needsScaffold 为真', (await needsScaffold(tmp)) === true);

  const r1 = await scaffold({ memoryRoot: tmp });
  ck('scaffold 返回 actions', r1 !== undefined && typeof r1.actions === 'object');
  ck('scaffold 建出了 MANIFEST.md', fs.existsSync(path.join(tmp, 'MANIFEST.md')));
  ck('scaffold 建出了 identity/IDENTITY.md', fs.existsSync(path.join(tmp, 'identity', 'IDENTITY.md')));
  ck('scaffold 建出了 skills/INDEX.md', fs.existsSync(path.join(tmp, 'skills', 'INDEX.md')));
  ck('首次运行是 created', r1.actions['MANIFEST.md'] === 'created',
    String(r1.actions['MANIFEST.md']));

  ck('scaffold 之后再问 needsScaffold 为假', (await needsScaffold(tmp)) === false);

  // **核心承诺**：再跑一次不能覆盖已有内容
  fs.writeFileSync(path.join(tmp, 'MANIFEST.md'), '用户自己改过的内容', 'utf8');
  const r2 = await scaffold({ memoryRoot: tmp });
  ck('重复 scaffold 时动作是 kept', r2.actions['MANIFEST.md'] === 'kept',
    String(r2.actions['MANIFEST.md']));
  ck('重复 scaffold 不覆盖用户内容',
    fs.readFileSync(path.join(tmp, 'MANIFEST.md'), 'utf8') === '用户自己改过的内容',
    fs.readFileSync(path.join(tmp, 'MANIFEST.md'), 'utf8').slice(0, 40));

  // 空文件语义：用户手动清空某个模板文件表示「我不要这份内容」，
  // 重跑 scaffold **不能**把它写回模板。
  // 原来 readIfExists 把空串当成「不存在」，于是清空的文件会被覆盖。
  {
    const tmpE = fs.mkdtempSync(path.join(os.tmpdir(), 'sc3-'));
    await scaffold({ memoryRoot: tmpE });
    fs.writeFileSync(path.join(tmpE, 'MANIFEST.md'), '', 'utf8');
    const r3 = await scaffold({ memoryRoot: tmpE });
    ck('scaffold 不覆盖被清空的文件（动作是 kept）',
      r3.actions['MANIFEST.md'] === 'kept', String(r3.actions['MANIFEST.md']));
    ck('scaffold 保留空文件原样',
      fs.statSync(path.join(tmpE, 'MANIFEST.md')).size === 0,
      'got ' + fs.statSync(path.join(tmpE, 'MANIFEST.md')).size + ' 字节');
    // 纯空白也算「用户主动清空」
    fs.writeFileSync(path.join(tmpE, 'MANIFEST.md'), '   \n  ', 'utf8');
    const r4 = await scaffold({ memoryRoot: tmpE });
    ck('scaffold 不覆盖纯空白文件', r4.actions['MANIFEST.md'] === 'kept',
      String(r4.actions['MANIFEST.md']));
    fs.rmSync(tmpE, { recursive: true, force: true });
  }

  // 从已有 AGENTS.md 播种 identity（升级时不丢用户人设）
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2-'));
  const agents = path.join(tmp2, 'AGENTS.md');
  fs.writeFileSync(agents, '# 我的规则\n\n- 别覆盖我\n', 'utf8');
  const mem2 = path.join(tmp2, 'memory');
  await scaffold({ memoryRoot: mem2, agentsFile: agents });
  const ident = fs.readFileSync(path.join(mem2, 'identity', 'IDENTITY.md'), 'utf8');
  ck('scaffold 从 AGENTS.md 播种 identity', ident.includes('别覆盖我'),
    ident.slice(0, 60));

  // PROJECT_TEMPLATE 是函数（按工作区名生成内容），不是常量字符串
  const tpl = typeof PROJECT_TEMPLATE === 'function' ? PROJECT_TEMPLATE('demo') : '';
  ck('PROJECT_TEMPLATE 能按工作区名生成内容',
    typeof tpl === 'string' && tpl.length > 20 && tpl.includes('demo'),
    String(tpl).slice(0, 60));

  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp2, { recursive: true, force: true });
}


// dream：设计目的「输入是已沉定的记忆层，不是会话原文；成本可控、可归属」
{
  const { collectSettledInput, readUsage, recordUsage } = await import('../lib/dream.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-'));

  // 空库：不该抛错、不该凭空造内容
  const empty = await collectSettledInput(tmp, 100000);
  ck('dream 空库时返回结构完整', empty !== undefined && typeof empty === 'object');
  ck('dream 空库时不选出任何文件', (empty.items ?? []).length === 0,
    JSON.stringify(empty));
  ck('dream 返回结构含 items/usedBytes/skipped',
    Array.isArray(empty.items) && typeof empty.usedBytes === 'number'
      && Array.isArray(empty.skipped), JSON.stringify(Object.keys(empty ?? {})));

  // 造一点已沉定内容
  fs.mkdirSync(path.join(tmp, 'principles'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'principles', 'a.md'), '# 原则A\n\n验证优先。', 'utf8');
  fs.writeFileSync(path.join(tmp, 'principles', 'b.md'), '# 原则B\n\n别把假设当事实。', 'utf8');

  const got = await collectSettledInput(tmp, 100000);
  const chosen = got.items ?? [];
  ck('dream 能收集已沉定条目', chosen.length >= 2, 'got ' + chosen.length);
  ck('dream 条目带相对路径和正文',
    chosen.every((x) => typeof x.file === 'string' && typeof x.text === 'string'),
    JSON.stringify(chosen[0] ?? null).slice(0, 100));
  ck('dream 收集的内容含条目正文',
    JSON.stringify(got).includes('验证优先'), JSON.stringify(got).slice(0, 160));

  // 预算：给很小的字节数，不能全塞进来
  const tiny = await collectSettledInput(tmp, 10);
  ck('dream 遵守预算（小预算选得更少）', (tiny.items ?? []).length < chosen.length,
    'tiny=' + (tiny.items ?? []).length + ' full=' + chosen.length);
  ck('dream 被预算挡下的进 skipped', (tiny.skipped ?? []).length > 0,
    JSON.stringify(tiny.skipped));
  ck('dream usedBytes 不超预算', Number(tiny.usedBytes) <= 10,
    'got ' + tiny.usedBytes);

  // **关键设计承诺**：sinceMs 是「优先级」不是「过滤器」。
  // 原来 mtime 早于窗口的文件被静默跳过，实测真实库 185 个文件只有
  // 8 个能进 dream 的视野（4.3%），principles 137 条绝大多数天看不到。
  {
    const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'dm2-'));
    fs.mkdirSync(path.join(tmpD, 'principles'), { recursive: true });
    // 两个老文件 + 一个新文件
    const oldT = Date.now() - 90 * 24 * 3600 * 1000;
    for (const n of ['old1.md', 'old2.md']) {
      const f = path.join(tmpD, 'principles', n);
      fs.writeFileSync(f, '# 老条目' + n + '\n\n很久以前写的。', 'utf8');
      fs.utimesSync(f, new Date(oldT), new Date(oldT));
    }
    fs.writeFileSync(path.join(tmpD, 'principles', 'new.md'),
      '# 新条目\n\n刚写的。', 'utf8');

    // 时间窗只取 24h 内变更的，但**不能把老文件整个丢掉**
    const w = await collectSettledInput(tmpD, 100000, Date.now() - 24 * 3600 * 1000);
    ck('dream 时间窗内的文件排在最前面',
      w.items.length > 0 && w.items[0].fresh === true,
      JSON.stringify(w.items.map((x) => x.file)));
    ck('dream 时间窗不把老文件整段丢弃（老材料仍可见）',
      w.items.length >= 3, '只拿到 ' + w.items.length + ' 个，丢掉的老材料对 dream 不可见');
    ck('dream 老文件被标为 fresh=false',
      w.items.some((x) => x.fresh === false));
    ck('dream 时间窗优先标记正确（新文件只有 1 个）',
      w.items.filter((x) => x.fresh === true).length === 1,
      JSON.stringify(w.items.map((x) => x.file)));
    // 被预算挡下的老文件必须记进 staleSkipped，不能静默
    const tight = await collectSettledInput(tmpD, 60, Date.now() - 24 * 3600 * 1000);
    ck('dream 被预算挡下的文件有记录',
      (tight.staleSkipped ?? []).length + (tight.skipped ?? []).length > 0,
      JSON.stringify(tight));
    fs.rmSync(tmpD, { recursive: true, force: true });
  }

  // 会话摘要入口：设计目的「按信息量挑主会话，不是按时间；滤掉子 agent 和空会话」
  //
  // 之前零覆盖——子代理实测：不过滤 sinceMs / 不过滤 depth / 不卡轮数 /
  // 技能目录不进标题索引，四个变异在全部测试里都能存活。
  {
    const { collectSessionDigest, collectTitleIndex } = await import('../lib/dream.mjs');
    const tmpS = fs.mkdtempSync(path.join(os.tmpdir(), 'dm3-'));
    const idxDir = path.join(tmpS, 'sessions-index');
    fs.mkdirSync(idxDir, { recursive: true });
    const now = Date.now();
    const put = (name, o) => fs.writeFileSync(
      path.join(idxDir, name + '.json'), JSON.stringify(o), 'utf8');

    // 主会话、够轮数、有内容、在窗口内
    put('main-good', { id: 'g', lastActiveAt: now - 3600_000, turns: 20,
      users: ['帮我排查压缩阈值'], cwd: '/w/a', delegationDepth: 0 });
    // 太老
    put('too-old', { id: 'o', lastActiveAt: now - 90 * 24 * 3600_000, turns: 30,
      users: ['很久以前'], cwd: '/w/b', delegationDepth: 0 });
    // 子 agent
    put('child', { id: 'c', lastActiveAt: now - 3600_000, turns: 25,
      users: ['子代理的活'], cwd: '/w/c', delegationDepth: 1 });
    // 轮数太少
    put('short', { id: 's', lastActiveAt: now - 3600_000, turns: 1,
      users: ['一句话'], cwd: '/w/d', delegationDepth: 0 });
    // 没有用户内容
    put('empty-first', { id: 'e', lastActiveAt: now - 3600_000, turns: 10,
      users: [], cwd: '/w/e', delegationDepth: 0 });

    // 返回 { rows, total }，不是裸数组
    const digest = await collectSessionDigest(tmpS, now - 24 * 3600_000, 100);
    const rows = digest.rows ?? [];
    const ids = rows.map((r) => r.id);
    ck('dream 会话摘要只收窗口内的（太老的被滤掉）', !ids.includes('o'),
      JSON.stringify(ids));
    ck('dream 会话摘要滤掉子 agent（depth>0）', !ids.includes('c'),
      JSON.stringify(ids));
    ck('dream 会话摘要滤掉轮数 <2 的', !ids.includes('s'), JSON.stringify(ids));
    ck('dream 会话摘要滤掉没有用户内容的', !ids.includes('e'), JSON.stringify(ids));
    ck('dream 会话摘要收到合格主会话', ids.includes('g'), JSON.stringify(ids));
    ck('dream 会话摘要只收到 1 条（其余全被滤）', rows.length === 1,
      'got ' + rows.length + ': ' + JSON.stringify(ids));
    ck('dream 会话摘要带回 total（让调用方能说这不是全部）',
      typeof digest.total === 'number', 'got ' + typeof digest.total);

    // 标题索引要覆盖技能目录（否则 dream 看不到已有技能，会重复造）
    const tmpT = fs.mkdtempSync(path.join(os.tmpdir(), 'dm4-'));
    fs.mkdirSync(path.join(tmpT, 'skills', '某技能'), { recursive: true });
    fs.writeFileSync(path.join(tmpT, 'skills', '某技能', 'SKILL.md'),
      '# 某技能\n\n这是已有技能。', 'utf8');
    const titles = await collectTitleIndex(tmpT);
    ck('dream 标题索引包含技能目录里的条目',
      JSON.stringify(titles).includes('某技能'),
      JSON.stringify(titles).slice(0, 120));

    fs.rmSync(tmpS, { recursive: true, force: true });
    fs.rmSync(tmpT, { recursive: true, force: true });
  }

  // 用量记账：成本必须**真的**可归属、可统计。
  //
  // 之前这里只断言「返回非 undefined」，等于没测——
  // 子代理实测把 recordUsage 改成不写、readUsage 改成返回空，
  // 全库 1400 多项测试一个都发现不了。
  // 签名是 (file, record)，不是 (memoryRoot, ...)，传错就永远测不出。
  {
    const usageFile = path.join(tmp, 'usage', 'dream-usage.jsonl');
    const empty = await readUsage(usageFile);
    ck('dream 空用量文件时 runs=0', empty.runs === 0, 'got ' + empty.runs);
    ck('dream 空用量文件时 records 为空数组',
      Array.isArray(empty.records) && empty.records.length === 0);

    await recordUsage(usageFile, {
      kind: 'dream', at: Date.now(), inputTokens: 100, outputTokens: 50,
      cacheReadTokens: 10, totalTokens: 160, model: 'test-model',
    });
    await recordUsage(usageFile, {
      kind: 'reflect', at: Date.now(), inputTokens: 200, outputTokens: 80,
      cacheReadTokens: 0, totalTokens: 280, model: 'test-model',
    });

    const after = await readUsage(usageFile);
    ck('dream recordUsage 真的写进去了（records 长度=2）',
      after.records.length === 2, 'got ' + after.records.length);
    ck('dream 用量 total 正确累加', after.total === 440, 'got ' + after.total);
    ck('dream 用量 input 正确累加', after.input === 300, 'got ' + after.input);
    ck('dream 用量按 kind 分开统计（dream 1 次）',
      after.dream?.runs === 1, JSON.stringify(after.dream));
    ck('dream 用量按 kind 分开统计（reflect 1 次）',
      after.reflect?.runs === 1, JSON.stringify(after.reflect));
    ck('dream 用量 dream 与 reflect 不混账',
      after.dream?.total === 160 && after.reflect?.total === 280,
      'dream=' + after.dream?.total + ' reflect=' + after.reflect?.total);

    // sinceMs 过滤
    const future = await readUsage(usageFile, Date.now() + 60_000);
    ck('dream readUsage 的 sinceMs 能过滤', future.records.length === 0,
      'got ' + future.records.length);

    // 坏行不能带崩
    fs.appendFileSync(usageFile, '这不是 JSON\n', 'utf8');
    const withBad = await readUsage(usageFile);
    ck('dream readUsage 遇到坏行不崩、已读记录不丢',
      withBad.records.length === 2, 'got ' + withBad.records.length);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
}


// dedupe：设计目的「比较前先剥掉格式噪音；相似度要能认出重复但不误判包含」
{
  const { normalizeForCompare, similarity, closestEntry, readComparableEntries } =
    await import('../lib/dedupe.mjs');

  // 格式差异不该影响相似度。
  //
  // 判据必须**能区分**每一层处理，否则变异会存活：
  // 之前写 `!a.includes('#')`，但 `#` 是标点，会被第三层
  // `replace(/[\s\p{P}\p{S}]/gu,'')` 一起删掉——
  // 于是把「剥标题行」那一步删掉，这条断言依然通过（F4 变异存活）。
  // 现在改成检查**标题里的文字**是否被移除，而不是检查符号。
  const a = normalizeForCompare('# 这是标题文字\n\n- 类型：solution\n\n压缩阈值要标定。');
  ck('dedupe 剥掉了标题行的文字（不只是 # 号）', !a.includes('这是标题文字'),
    a.slice(0, 60));
  ck('dedupe 剥掉了元数据行（类型 及它的值都消失）', !a.includes('类型'), a.slice(0, 60));
  ck('dedupe 保留了正文', a.includes('压缩阈值'), a.slice(0, 60));
  // 标点与空白必须被删（F5 变异：删掉第三层替换）
  ck('dedupe 删掉了空白与标点',
    !/[\s\p{P}\p{S}]/u.test(normalizeForCompare('压缩，阈值。要 标定！')),
    JSON.stringify(normalizeForCompare('压缩，阈值。要 标定！')));
  // 三层各自独立的验证：正文里的标点也必须没了
  ck('dedupe 正文中间的全角标点被删',
    normalizeForCompare('压缩，阈值') === '压缩阈值',
    JSON.stringify(normalizeForCompare('压缩，阈值')));

  // 同一内容不同格式 → 相似度应接近 1
  const s1 = similarity(
    '# 标题A\n\n- 类型：x\n\n压缩阈值要标定，否则排序失真。',
    '压缩阈值要标定，否则排序失真。');
  ck('dedupe 同内容不同格式相似度高', s1 > 0.9, 'got ' + s1.toFixed(3));

  // 完全不同的内容 → 相似度应很低
  const s2 = similarity('压缩阈值要标定', '今晚吃什么比较好');
  ck('dedupe 无关内容相似度低', s2 < 0.3, 'got ' + s2.toFixed(3));

  // 已知陷阱：包含式度量——短串被长串完全包含时会得 1.0，
  // 这不代表「两条重复」。别让它被当成判据。
  const s3 = similarity('压缩', '压缩阈值要标定否则排序失真');
  ck('dedupe 短串被包含时相似度为 1（已知陷阱，需靠长度比兜住）',
    s3 === 1, 'got ' + s3);

  // 边界
  for (const [x, y] of [[null, 'abc'], ['', ''], [undefined, undefined]]) {
    let threw = false;
    let v;
    try { v = similarity(x, y); } catch { threw = true; }
    ck('dedupe similarity(' + String(x) + ',' + String(y) + ') 不抛错', !threw);
    ck('dedupe 空输入返回 0', threw || v === 0, 'got ' + v);
  }

  // closestEntry / readComparableEntries 是导出的公开能力
  ck('dedupe closestEntry 是函数', typeof closestEntry === 'function');
  ck('dedupe readComparableEntries 是函数', typeof readComparableEntries === 'function');

  // readComparableEntries 的目录范围：长期知识 + handoff + imported，
  // **不含 progress**（流水，1317 条，本来就允许重复且读它会让去重扫上千文件）。
  // 原来只有 principles/errors/ideas，导致 dream 把 handoff/imported 的标题
  // 发给模型要求「别重复」，但 closestEntry 搜不到它们的正文，跨目录重复拦不住。
  {
    const tmpR = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
    for (const d of ['principles', 'errors', 'ideas', 'handoff', 'imported', 'progress']) {
      fs.mkdirSync(path.join(tmpR, d), { recursive: true });
      fs.writeFileSync(path.join(tmpR, d, 'a.md'), '# ' + d + '条目\n\n正文内容。', 'utf8');
    }
    const listed = await readComparableEntries([tmpR]);
    const dirs = [...new Set(listed.map((x) => x.dir))];
    for (const need of ['principles', 'errors', 'ideas', 'handoff', 'imported']) {
      ck('dedupe 去重范围含 ' + need, dirs.includes(need), JSON.stringify(dirs));
    }
    ck('dedupe 去重范围不含 progress（流水不参与）',
      !dirs.includes('progress'), JSON.stringify(dirs));
    ck('dedupe 读到的条目带 title 和 text',
      listed.every((x) => typeof x.title === 'string' && typeof x.text === 'string'));
    fs.rmSync(tmpR, { recursive: true, force: true });
  }

  // 情形 2b：**所有调用点都必须走带长度比的版本**。
  // 原来只有 process-store 有兜底，index.js 还有四处直接用裸 similarity：
  // dream 去重、reflect 预筛、账本判重、记忆查询打分。
  {
    const { similarityBounded } = await import('../lib/dedupe.mjs');
    const short = '压缩';
    const long = '压缩阈值要标定否则排序失真';
    ck('前置：裸 similarity 在包含场景返回 1', similarity(short, long) === 1);
    ck('similarityBounded 在包含场景返回 0', similarityBounded(short, long) === 0,
      'got ' + similarityBounded(short, long));
    ck('similarityBounded 对真重复仍返回 1',
      similarityBounded('压缩阈值 0.54 由 tuner 管理', '压缩阈值 0.54 由 tuner 管理。') === 1);
    ck('similarityBounded 对无关内容返回低分',
      similarityBounded('压缩阈值', '今晚吃什么') < 0.3);

    // closestEntry 必须也走带长度比的版本（dream 去重就用它）
    const { closestEntry } = await import('../lib/dedupe.mjs');
    const near = closestEntry(short, [{ id: 'x', text: long }]);
    ck('closestEntry 不吃包含陷阱', near.score === 0,
      'got ' + near.score + '（会把这条件判成近似重复）');

    // index.js 从 dedupe 导入的必须是带长度比的版本，而且**用到的名字真的在作用域里**。
    //
    // 原来这条只检查 import 行的字符串里含 "similarityBounded"，
    // 结果被一个错误的重命名骗过：index.js 里有一处裸调用
    // `similarityBounded(...)` 而导入时已经重命名为 `similarityOf`——
    // 任何带非空 query 的 memory_recall 都会抛 ReferenceError，而这条断言全绿。
    //
    // 现在改成真跑：把 index.js 里所有 `similarityOf(` / `similarityBounded(`
    // 的调用名收集起来，逐个确认它在 import 绑定的名字里。
    const idxSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
    const importLine = idxSrc.split('\n').find((l) => l.includes("from './lib/dedupe.mjs'")) ?? '';
    ck('index.js 从 dedupe 导入的是 similarityBounded',
      importLine.includes('similarityBounded'), importLine.trim());

    // 从 import 行解析出实际可用的本地名
    const boundNames = new Set();
    {
      const m = importLine.match(/^import\s*\{([^}]*)\}\s*from/);
      if (m !== null) {
        for (const part of m[1].split(',')) {
          const seg = part.trim();
          if (seg === '') continue;
          const asMatch = seg.match(/^\w+\s+as\s+(\w+)$/);
          boundNames.add(asMatch !== null ? asMatch[1] : seg);
        }
      }
    }
    ck('能解析出 dedupe 导入的本地绑定', boundNames.size > 0,
      importLine.trim() + ' → ' + JSON.stringify([...boundNames]));

    // 找出所有疑似「相似度函数调用」的裸标识符。
    //
    // **不要先做全局剥注释**：`/\*[\s\S]*?\*/g` 这种非贪婪匹配在
    // 一个含大量注释的文件上会跨段吞掉正文（实测 215604 字符被削到 106932，
    // 把要检查的调用一起吞了，于是这条断言永远为真）。
    // 改成逐行处理：跳过纯注释行，其余行里把行尾注释切掉。
    const suspects = new Set();
    for (const rawLine of idxSrc.split('\n')) {
      const t = rawLine.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
      const line = rawLine.replace(/\/\/.*$/, '');
      for (const mm of line.matchAll(/\b(similarity\w*)\s*\(/g)) suspects.add(mm[1]);
    }
    const undeclared = [...suspects].filter((n) => !boundNames.has(n));
    ck('index.js 里调用的相似度函数都已导入（无裸标识符）',
      undeclared.length === 0,
      '未导入却调用：' + undeclared.join(', '));
  }
}



// constants：设计目的「注入标记只有一个来源，不散落字面量」
//
// v6 之前这里还管着 KINDS / REWARDS，用来给 extract 和 process-store 对齐校验口径。
// 那两个模块删掉后，constants.mjs 只剩注入标记两个常量，本段随之收窄：
// 现在要钉住的是「注入消息的 kind 必须来自常量，index.js 不许手写字面量」。
{
  const { BRAIN_KIND_PREFIX, INJECT_KIND } = await import('../lib/constants.mjs');

  ck('constants BRAIN_KIND_PREFIX 是 brain:', BRAIN_KIND_PREFIX === 'brain:',
    String(BRAIN_KIND_PREFIX));
  ck('constants INJECT_KIND 有 brain: 前缀',
    typeof INJECT_KIND === 'string' && INJECT_KIND.startsWith('brain:'), String(INJECT_KIND));
  ck('constants INJECT_KIND 以 BRAIN_KIND_PREFIX 开头',
    INJECT_KIND.startsWith(BRAIN_KIND_PREFIX), INJECT_KIND);
  const asModule = await import('../lib/constants.mjs');
  ck('constants 不再导出 KINDS（v6 已随提炼链删除）', !('KINDS' in asModule));

  // 注入标记的实际消费方只剩 index.js：必须 import 常量，不能自己抄一份字面量。
  const idxSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
  const importLine = idxSrc.split('\n').find((l) => l.includes('constants.mjs')) ?? '';
  ck('index.js 从 constants 导入了 INJECT_KIND',
    importLine.includes('INJECT_KIND'), importLine.trim().slice(0, 120));
  // 只查代码，不查注释：index.js 有几处注释在讲这个标记的来历。
  const idxCode = idxSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  ck('index.js 没有手写 brain:memory-inject 字面量',
    !idxCode.includes('brain:memory-inject'), '又出现了字面量，绕过了常量');
}


// model-call：设计目的「统一那一处模型调用，消除 4 处重复实现」
{
  const mc = await import('../lib/model-call.mjs');
  ck('model-call 导出 callModel', typeof mc.callModel === 'function');
  ck('model-call 导出 callModelText', typeof mc.callModelText === 'function');
  ck('model-call 导出 classifyResult', typeof mc.classifyResult === 'function');

  // classifyResult 是「区分空产出与正常产出」的关键，
  // 它把「模型返回空」「只返回推理」「正常」分成三类。
  // classifyResult 接收 { text, reasoningChars }，不是裸字符串
  const cases = [
    [{ text: '' }, 'empty'],
    [{ text: '   ' }, 'empty'],
    [null, 'empty'],
    [{ text: '有内容' }, 'ok'],
    [{ text: '', reasoningChars: 500 }, 'allReasoning'],
  ];
  for (const [input, expected] of cases) {
    let got;
    let threw = false;
    try { got = mc.classifyResult(input); } catch { threw = true; }
    const label = JSON.stringify(input);
    ck('model-call classifyResult(' + label + ') 不抛错', !threw);
    if (!threw) {
      ck('model-call classifyResult(' + label + ') 为 ' + expected,
        got === expected, 'got ' + String(got));
    }
  }

  // **核心设计承诺**：index.js 里不该再有自己写的 prepareCall → stream 循环。
  // 那正是这个模块要消除的东西，复发就说明又散开了。
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'index.js'), 'utf8');
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  ck('index.js 里没有散落的 prepared.stream 调用',
    !stripped.includes('prepared.stream'), '又出现了手写的流循环');
  ck('index.js 里没有散落的 prepareCall 调用',
    !stripped.includes('prepareCall('), '又绕过了 callModel');
  ck('index.js 确实在用 callModel',
    (stripped.match(/callModel\(/g) ?? []).length >= 2,
    'got ' + (stripped.match(/callModel\(/g) ?? []).length);
}


// tool-classify / reflect：设计目的「判定双向准确」「解析层不静默丢弃指令」
{
  const { isReadOnlyTool, computeReadOnlyDeny } = await import('../lib/tool-classify.mjs');

  // 危险方向：写工具被判成只读 → 只读模式形同虚设
  const DANGEROUS = ['write', 'edit', 'apply_patch', 'ops_bash', 'run_code',
    'plugin_manager', 'unity_eval', 'schedule_create', 'working_directory'];
  for (const n of DANGEROUS) {
    ck('tool-classify 危险方向：' + n + ' 不是只读', isReadOnlyTool(n) === false);
  }
  // 噪音方向：只读被判成写 → 白弹提醒
  const NOISY = ['read', 'grep', 'job_output', 'list_agents', 'memory_query'];
  for (const n of NOISY) {
    ck('tool-classify 噪音方向：' + n + ' 是只读', isReadOnlyTool(n) === true);
  }
  // 只读模式的禁用清单必须用 allow 语义（未知新工具默认被禁）
  ck('tool-classify 未知新写工具默认被禁',
    computeReadOnlyDeny(['brandNewWriteTool']).includes('brandNewWriteTool'));

  // reflect：解析层不能静默丢弃模型的有效指令
  const { parseReflectionOps } = await import('../lib/reflect.mjs');
  const entries = [{ idx: 1, dir: 'principles', title: 'A', insight: 'x' }];
  const good = JSON.stringify({ ops: [{ op: 'drop', idx: 1, reason: '过时' }] });
  const r = parseReflectionOps(good, entries);
  ck('reflect 有效指令被解析出来（不静默丢弃）', r.ops.length === 1, 'got ' + r.ops.length);
  // 越界指令必须丢，但要有据可查（现在没有 error，靠 ops 为空体现）
  const bad = JSON.stringify({ ops: [{ op: 'drop', idx: 999, reason: 'x' }] });
  ck('reflect 越界指令被丢弃', parseReflectionOps(bad, entries).ops.length === 0);
}

// M10 memory_write 的经验结构：设计目的「经验必须带适用条件，缺了就拒」
//
// v6 把外部 LLM 提炼链整个删掉，改成让模型自己在会话里写经验。
// 这条链的质量全靠三道校验撑着：when 必填、when 不能是空话、stop/evidence 填了要落盘。
// 校验写在 index.js 的 execute 里，所以这里不打桩，用真实临时工作区跑真实的 execute。
{
  const tmpW = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-'));
  const wsW = path.join(tmpW, 'ws');
  const homeW = path.join(tmpW, 'dsh-home');
  fs.mkdirSync(path.join(wsW, '.dsh-memory'), { recursive: true });
  fs.mkdirSync(path.join(homeW, 'memory'), { recursive: true });

  const prevHome = process.env.DSH_HOME;
  const prevProfile = process.env.DSH_PROFILE_DIR;
  process.env.DSH_HOME = homeW;
  delete process.env.DSH_PROFILE_DIR;
  try {
    const { ctx, tools } = makeCtx();
    const mod = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href);
    const apply = mod.apply ?? mod.default?.apply;
    ck('M10 index.js 导出了 apply', typeof apply === 'function');

    await apply(ctx, { dream: false, reflect: false, injectProcess: false });
    const w = tools.find((t) => t?.name === 'memory_write');
    ck('M10 注册了 memory_write', w !== undefined && typeof w.execute === 'function');

    const exec = { agent: { session: { id: 'm10', header: { cwd: wsW } } } };
    const call = async (a) => String(await w.execute(a, exec) ?? '');
    const ledgerW = path.join(wsW, '.dsh-memory', 'ledger.jsonl');
    const rows = () => fs.readFileSync(ledgerW, 'utf8').trim().split('\n')
      .filter((l) => l !== '').map((l) => JSON.parse(l));

    // ── when 必填：缺了就拒，且不能悄悄落盘 ──────────────────
    const noWhen = await call({
      claim: '静态检查要先扫导出符号再数数量', topic: '测试/when',
    });
    ck('M10 缺 when 时拒绝写入',
      noWhen.includes('缺少 when') && !noWhen.includes('已写入'), noWhen.slice(0, 80));
    ck('M10 缺 when 时没有落盘',
      !fs.existsSync(ledgerW), '被拒的条目还是写进了 ledger');

    // ── when 是空话：等于没写条件，必须拒 ────────────────────
    const emptyWhen = await call({
      claim: '静态检查要先扫导出符号再数数量', topic: '测试/when', when: '任何时候都可以用',
    });
    ck('M10 when 是空话（任何时候）时拒绝',
      emptyWhen.includes('等于没写条件'), emptyWhen.slice(0, 100));

    // ── when 太短：说不清条件，也要拒 ────────────────────────
    const shortWhen = await call({
      claim: '静态检查要先扫导出符号再数数量', topic: '测试/when', when: '有时',
    });
    ck('M10 when 太短时拒绝', shortWhen.includes('太短'), shortWhen.slice(0, 80));
    ck('M10 三次被拒后仍然没有落盘', !fs.existsSync(ledgerW));

    // ── stop 选了就得写清信号，不能拿两个字糊过去 ────────────
    const shortStop = await call({
      claim: '静态检查要先扫导出符号再数数量', topic: '测试/when',
      when: '写静态检查扫描源码符号时', stop: '看看',
    });
    ck('M10 stop 太短时拒绝', shortStop.includes('太短'), shortStop.slice(0, 80));

    // ── evidence 是原文链接，格式不对宁可拒，不让它编 ────────
    const badEvidence = await call({
      claim: '静态检查要先扫导出符号再数数量', topic: '测试/when',
      when: '写静态检查扫描源码符号时', evidence: '我记得是在某次会话里',
    });
    ck('M10 evidence 格式不对时拒绝',
      badEvidence.includes('格式不对'), badEvidence.slice(0, 100));

    // ── 合法输入：三个字段都要落盘 ───────────────────────────
    const okFull = await call({
      claim: '抓导出符号的正则必须覆盖 export async function',
      topic: '测试/静态检查',
      when: '写静态检查扫描源码符号时',
      stop: '扫出的符号数明显少于预期',
      evidence: 'session-abc123#100-200',
    });
    ck('M10 合法输入写入成功', okFull.includes('已写入'), okFull.slice(0, 80));
    const savedFull = rows().slice(-1)[0];
    ck('M10 落盘含 when', savedFull?.when === '写静态检查扫描源码符号时',
      JSON.stringify(savedFull?.when));
    ck('M10 落盘含 stop', savedFull?.stop === '扫出的符号数明显少于预期',
      JSON.stringify(savedFull?.stop));
    ck('M10 落盘含 evidence', savedFull?.evidence === 'session-abc123#100-200',
      JSON.stringify(savedFull?.evidence));

    // ── 可选项不填时，字段要真的不出现，而不是留个空串 ────────
    const okBare = await call({
      claim: '词表匹配的覆盖率在命中一个词时恒为 1', topic: '测试/静态检查',
      when: '调检索打分器算覆盖率时',
    });
    ck('M10 只填 when 也能写入', okBare.includes('已写入'), okBare.slice(0, 80));
    const savedBare = rows().slice(-1)[0];
    ck('M10 不填 stop 时记录里没有 stop 字段', !('stop' in savedBare),
      JSON.stringify(savedBare));
    ck('M10 不填 evidence 时记录里没有 evidence 字段', !('evidence' in savedBare),
      JSON.stringify(savedBare));

    // ── 校验按层放行：project 层是事实不是经验，不该被 when 卡住 ──
    const okProject = await call({
      claim: '测试临时工作区里的断言账本用来验证写入链路', layer: 'project',
    });
    ck('M10 project 层不要求 when', okProject.includes('已写入'), okProject.slice(0, 100));

    // ── 同一条断言写两遍：账本要去重，不能靠调用方自觉 ────────
    const again = await call({
      claim: '抓导出符号的正则必须覆盖 export async function',
      topic: '测试/静态检查', when: '写静态检查扫描源码符号时',
    });
    ck('M10 重复写同一条断言被去重',
      again.includes('已存在相同断言'), again.slice(0, 100));
    // 三条写入里，proj(ect) 那条落在 PROJECT.md，不进账本，所以账本只有两条。
    ck('M10 去重后账本里只有两条断言',
      rows().filter((r) => r.status === 'active').length === 2,
      'got ' + rows().length + ' 条原始记录');
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevProfile === undefined) delete process.env.DSH_PROFILE_DIR;
    else process.env.DSH_PROFILE_DIR = prevProfile;
    fs.rmSync(tmpW, { recursive: true, force: true });
  }
}
console.log('\n=== 设计目的逐模块验证 ===');
console.log('通过 '+pass+' / 失败 '+fail);
if(fail>0){console.log('\n失败项:');fails.forEach(f=>console.log('  ✗ '+f));process.exitCode=1;}
else console.log('全部通过');
