#!/usr/bin/env node
// 扫 DSH 会话生成元数据索引。只解前 N 帧，不解析全文。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';

// 路径按 DSH_HOME 推，不写死用户名：写死过某个用户目录，
// 换个用户名或换台机器就整个失效，而且不报错、只是索引永远空。
const DSH_HOME = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const SESSIONS = path.join(DSH_HOME, 'sessions');
const OUT = path.join(DSH_HOME, 'memory', 'sessions-index');
// 实测：948 个会话全量解压只要 4.5 秒（系统 node v26），加 JSON.parse 全部 47.9 万行
// 也只要 9.1 秒。限帧省的那几秒不值得——原来 500 帧导致 59 个长会话的 turns 失真。
const FRAME_CAP = 100000;

const MAGIC = [0x28, 0xB5, 0x2F, 0xFD];

function frameStarts(buf) {
  const out = [];
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === MAGIC[0] && buf[i+1] === MAGIC[1] && buf[i+2] === MAGIC[2] && buf[i+3] === MAGIC[3]) out.push(i);
  }
  return out;
}

async function scanOne(file) {
  const raw = await fs.readFile(file).catch(() => null);
  if (raw === null) return null;
  const stat = await fs.stat(file).catch(() => ({ mtimeMs: 0 }));
  const starts = frameStarts(raw);
  const chunks = [];
  const N = Math.min(FRAME_CAP, starts.length);
  for (let i = 0; i < N; i++) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i+1] : raw.length;
    try { chunks.push(zlib.zstdDecompressSync(raw.subarray(start, end)).toString('utf8')); } catch {}
  }
  let header = null, turns = 0, users = [];
  const tools = new Set();
  for (const line of chunks.join('\n').split('\n')) {
    if (line.trim() === '') continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'session') header = o;
    else if (o.type === 'turn/start') turns++;
    else if (o.type === 'tool/call') tools.add(String(o.data?.name ?? o.data?.toolName ?? ''));
    else if (o.type === 'user/message' && o.data?.source?.kind === 'user') {
      const t = (o.data?.content ?? []).map((c) => c.text ?? '').join('').replace(/\s+/g, ' ').trim();
      if (t !== '' && users.length < 3) users.push(t.slice(0, 120));
    }
  }
  return {
    cwd: header?.cwd ?? '',
    createdAt: header?.createdAt ?? 0,
    // 最后活动时间 = 文件 mtime。createdAt 是会话开张的时间，一个用了 10 天的
    // 长会话 createdAt 仍是 10 天前——只按 createdAt 过滤会把正在用的会话漏掉。
    lastActiveAt: stat.mtimeMs,
    delegationDepth: header?.delegationDepth ?? 0,
    turns, frames: starts.length,
    truncated: starts.length > FRAME_CAP,
    users,
    tools: [...tools].filter((t) => t !== '').sort(),
    bytes: raw.length,
  };
}

async function main() {
  const t0 = Date.now();
  const dirs = await fs.readdir(SESSIONS, { withFileTypes: true });
  const files = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sub = await fs.readdir(path.join(SESSIONS, d.name), { withFileTypes: true }).catch(() => []);
    for (const s of sub) {
      if (!s.isDirectory()) continue;
      files.push({ file: path.join(SESSIONS, d.name, s.name, 'session.v4.jsonl.zstd'), id: s.name });
    }
  }
  await fs.mkdir(OUT, { recursive: true });
  let ok = 0, fail = 0, bytes = 0;
  for (const f of files) {
    const meta = await scanOne(f.file).catch(() => null);
    if (meta === null) { fail++; continue; }
    const body = JSON.stringify({ id: f.id, ...meta }, null, 0);
    await fs.writeFile(path.join(OUT, f.id + '.json'), body, 'utf8');
    bytes += Buffer.byteLength(body);
    ok++;
  }
  console.log('扫描 ' + files.length + ' 个会话，成功 ' + ok + '，失败 ' + fail);
  console.log('索引大小 ' + (bytes / 1024).toFixed(0) + ' KB，耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒');
}

main().catch((e) => { console.error('失败: ' + e.message); process.exit(1); });