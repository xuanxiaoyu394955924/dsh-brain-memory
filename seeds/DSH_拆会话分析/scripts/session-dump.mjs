#!/usr/bin/env node
// 拆 DSH 会话历史。用法见 SKILL.md。
//
// session.v4.jsonl.zstd 是多帧追加，zstdDecompressSync 和 createZstdDecompress
// 都只解第一帧（实测 18.9MB 只出 186 字节），所以这里手扫帧头逐帧解。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const FRAME_MAGIC = [0x28, 0xB5, 0x2F, 0xFD];

/** 找所有 zstd 帧头位置。 */
function frameStarts(buf) {
  const out = [];
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === FRAME_MAGIC[0] && buf[i + 1] === FRAME_MAGIC[1]
      && buf[i + 2] === FRAME_MAGIC[2] && buf[i + 3] === FRAME_MAGIC[3]) out.push(i);
  }
  return out;
}

/** 逐帧解压，返回所有 JSONL 行。 */
async function readEvents(dir) {
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const raw = await fs.readFile(file);
  const starts = frameStarts(raw);
  const chunks = [];
  let failed = 0;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : raw.length;
    try { chunks.push(zlib.zstdDecompressSync(raw.subarray(start, end)).toString('utf8')); }
    catch { failed += 1; }
  }
  const lines = chunks.join('\n').split('\n').filter((l) => l.trim() !== '');
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return { events, frames: starts.length, failed, bytes: raw.length, chars: chunks.join('').length };
}

function count(events, type) {
  let n = 0;
  for (const e of events) if (e.type === type) n += 1;
  return n;
}

/** 真人输入：user/message 且 source.kind === 'user'。其余都是插件注入。 */
function humanMessages(events) {
  const out = [];
  for (const e of events) {
    if (e.type !== 'user/message') continue;
    if (e.data?.source?.kind !== 'user') continue;
    const text = (e.data?.content ?? []).map((c) => c.text ?? '').join('').trim();
    if (text !== '') out.push({ seq: e.seq, text });
  }
  return out;
}


/** 一次工具调用的真名与参数长度。run_code 包着的 ops_* 调用要正则抠出来。 */
function toolCalls(events) {
  const out = [];
  for (const e of events) {
    if (e.type !== 'tool/call') continue;
    const outer = e.data?.name ?? '?';
    const raw = String(e.data?.arguments ?? '');
    let inner = '';
    if (outer === 'run_code' || outer === 'code_run') {
      const m = raw.match(/tools\.(ops_[a-z_]+)\(/g);
      if (m !== null) inner = m.map((s) => s.slice(6, -1)).join(',');
    }
    out.push({ turn: e.data?.turn, step: e.data?.step, outer, inner, chars: raw.length });
  }
  return out;
}

/** 每次模型请求的 token 记账。cacheRead 才是缓存是否命中的判据，不看 input 绝对值。 */
function tokenRows(events) {
  const out = [];
  for (const e of events) {
    if (e.type !== 'assistant/message') continue;
    const u = e.data?.usage;
    if (u === undefined || u === null) continue;
    const input = u.inputTokens ?? 0;
    const cacheRead = u.cacheReadTokens ?? 0;
    const denom = input + cacheRead;
    out.push({
      turn: e.data?.turn, input, cacheRead,
      output: u.outputTokens ?? 0, total: u.totalTokens ?? 0,
      hit: denom > 0 ? cacheRead / denom : 0,
    });
  }
  return out;
}

function compactionSummaries(events) {
  const out = [];
  for (const e of events) {
    if (e.type !== 'compaction/summary') continue;
    const text = (e.data?.summary ?? []).map((c) => c.text ?? '').join('');
    out.push({ seq: e.seq, chars: text.length, summary: text });
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  if (dir === undefined) {
    console.error('用法: session-dump.mjs <session目录> [--stats|--users|--compaction|--events|--tokens|--tools|--payload]');
    process.exit(1);
  }
  const { events, frames, failed, bytes, chars } = await readEvents(path.resolve(dir));
  const mode = args.find((a) => a.startsWith('--')) ?? '--stats';

  if (mode === '--events') {
    for (const e of events) process.stdout.write(JSON.stringify(e) + '\n');
    return;
  }
  if (mode === '--users') {
    for (const m of humanMessages(events)) process.stdout.write('[' + m.seq + '] ' + m.text + '\n\n');
    return;
  }
  if (mode === '--tools') {
    const calls = toolCalls(events).filter((c) => c.outer === 'run_code' ? c.inner !== '' : true);
    const tally = new Map();
    for (const c of calls) {
      const keys = c.outer === 'run_code' && c.inner !== ''
        ? c.inner.split(',').map((s) => 'run_code>' + s)
        : [c.outer];
      for (const k of keys) tally.set(k, (tally.get(k) ?? 0) + 1);
    }
    const rows = [...tally.entries()].sort((a, b) => b[1] - a[1]);
    for (const [k, n] of rows) console.log(String(n).padStart(5) + '  ' + k);
    console.log('---');
    console.log('外层 tool/call 总数: ' + calls.length + '（tool/ptc-dispatch 不计）');
    return;
  }
  if (mode === '--payload') {
    // 工具返回字节排行：找上下文暴涨的元凶。run_code 内部调用归到外壳名下。
    const byTool = new Map();
    const calls = new Map();
    for (const e of events) {
      if (e.type === 'tool/call') calls.set(e.data?.callId, e.data?.name ?? '?');
    }
    for (const e of events) {
      if (e.type !== 'tool/result') continue;
      const id = e.data?.message?.toolCallId ?? e.data?.toolCallId;
      const name = calls.get(id) ?? '?';
      let bytes = 0;
      for (const c of e.data?.message?.content ?? []) bytes += String(c.text ?? '').length;
      const cur = byTool.get(name) ?? { n: 0, chars: 0, max: 0, callId: id };
      cur.n += 1; cur.chars += bytes;
      if (bytes > cur.max) { cur.max = bytes; cur.callId = id; }
      byTool.set(name, cur);
    }
    const rows = [...byTool.entries()].sort((a, b) => b[1].chars - a[1].chars);
    const total = rows.reduce((n, r) => n + r[1].chars, 0);
    for (const [name, v] of rows) {
      console.log(String(v.chars).padStart(9) + ' 字符  ' + String((v.chars / (total || 1) * 100).toFixed(1)).padStart(5) + '%  '
        + String(v.n).padStart(4) + ' 次  单次最大 ' + String(v.max).padStart(7) + '  ' + name);
    }
    console.log('---');
    console.log('工具返回合计: ' + total + ' 字符（约 ' + Math.round(total / 1.6) + ' token，按 1.6 字符/token 估）');
    return;
  }
  if (mode === '--tokens') {
    const rows = tokenRows(events);
    let prev = -1;
    for (const r of rows) {
      const jump = prev >= 0 && r.total > prev * 1.5 ? '  <== 暴涨' : '';
      console.log('turn ' + String(r.turn).padStart(4) + '  input ' + String(r.input).padStart(7)
        + '  cacheRead ' + String(r.cacheRead).padStart(7) + '  命中 ' + (r.hit * 100).toFixed(1) + '%'
        + '  out ' + String(r.output).padStart(5) + '  total ' + String(r.total).padStart(8) + jump);
      prev = r.total;
    }
    const sum = rows.reduce((n, r) => n + r.cacheRead + r.input, 0);
    const cr = rows.reduce((n, r) => n + r.cacheRead, 0);
    console.log('---');
    console.log('请求数: ' + rows.length + '，整体命中率 ' + (sum > 0 ? (cr / sum * 100).toFixed(1) : '0') + '%');
    return;
  }
  if (mode === '--compaction') {
    for (const c of compactionSummaries(events)) {
      process.stdout.write('=== seq=' + c.seq + ' ' + c.chars + ' 字符 ===\n' + c.summary + '\n\n');
    }
    return;
  }

  const human = humanMessages(events);
  const comps = compactionSummaries(events);
  console.log('文件: ' + (bytes / 1024 / 1024).toFixed(1) + ' MB，' + frames + ' 帧，解压 ' + chars + ' 字符');
  if (failed > 0) console.log('解压失败帧: ' + failed);
  console.log('事件总数: ' + events.length);
  console.log('轮数 turn/start: ' + count(events, 'turn/start'));
  console.log('压缩次数 compaction/start: ' + count(events, 'compaction/start'));
  console.log('压缩摘要条数: ' + comps.length + (comps.length > 0 ? '，平均 ' + Math.round(comps.reduce((n, c) => n + c.chars, 0) / comps.length) + ' 字符' : ''));
  console.log('真人消息: ' + human.length);
  console.log('模型输出 assistant/message: ' + count(events, 'assistant/message'));
  console.log('工具调用 tool/call: ' + count(events, 'tool/call'));
}

main().catch((error) => {
  console.error('失败: ' + (error && error.message ? error.message : String(error)));
  process.exit(1);
});
