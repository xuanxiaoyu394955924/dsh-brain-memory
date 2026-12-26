/**
 * One-click installer for dsh-brain-memory.
 *
 * Run from install.cmd (which locates a Node runtime, preferably DSH's own
 * Electron via ELECTRON_RUN_AS_NODE=1). Safe to re-run: it is idempotent and
 * keeps a timestamped backup of package.json before each change.
 *
 * What it does, in order:
 *   1. Resolve DSH_HOME (same priority as the running session).
 *   2. Locate the active profile directory.
 *   3. Add the tgz to package.json dependencies and to dsh.profile.bundles.
 *   4. Run pnpm install so node_modules AND pnpm-lock.yaml both update —
 *      without the lockfile entry DSH reports "cannot resolve profile bundle".
 *   5. Verify the lockfile now carries the package.
 *
 * The Host must be restarted afterwards for the new module to load.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const PACKAGE_NAME = 'dsh-brain-memory'

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)
const argValue = (name) => {
  for (const arg of args) {
    if (arg === `--${name}`) return ''
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3)
  }
  return undefined
}

const help = argValue('help') !== undefined
if (help) {
  console.log(`用法: install.mjs [选项]

  --dsh-home=<path>   覆盖 DSH_HOME（默认自动推断）
  --profile=<name>    指定 profile（默认取唯一在用 profile）
  --node=<path>       覆盖 DSH 的 Electron 可执行文件
  --tgz=<path>        指定 tgz 路径（默认在包目录的 dist/ 或同目录）
  --dry-run           只显示将要做的改动，不写文件

示例:
  install.cmd
  install.cmd --dsh-home=C:\\Users\\you\\.dsh`)
  process.exit(0)
}

const dryRun = argValue('dry-run') !== undefined
let dshHomeOverride = argValue('dsh-home')
let profileOverride = argValue('profile')
let nodeOverride = argValue('node')
let tgzOverride = argValue('tgz')

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const exists = (p) => {
  try { fs.accessSync(p); return true } catch { return false }
}

const looksValidHome = (p) => exists(p) && existsSyncDir(path.join(p, 'profiles'))
function existsSyncDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

/** Resolve DSH_HOME. Same priority as the running session; env can be stale. */
function resolveDshHome() {
  if (dshHomeOverride) {
    const p = path.resolve(dshHomeOverride)
    if (!existsSyncDir(path.join(p, 'profiles'))) {
      console.warn(`[warn] --dsh-home 目录缺少 profiles/: ${p}`)
    }
    return p
  }

  // 1) DSH_PROFILE_DIR points at <HOME>/profiles/<name>
  const profileDir = (process.env.DSH_PROFILE_DIR || '').trim()
  if (profileDir) {
    const candidate = path.dirname(path.dirname(path.resolve(profileDir)))
    if (looksValidHome(candidate)) return { path: candidate, reason: 'DSH_PROFILE_DIR 反推' }
  }

  // 2) env, then standard locations
  const env = (process.env.DSH_HOME || '').trim()
  if (env && looksValidHome(path.resolve(env))) return { path: path.resolve(env), reason: '环境变量 DSH_HOME' }

  const standard = [
    path.join(process.env.USERPROFILE || '', '.dsh'),
    path.join(process.env.HOME || '', '.dsh'),
    path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness'),
  ]
  for (const p of standard) {
    if (looksValidHome(p)) return { path: p, reason: '标准位置' }
  }

  console.error('[错误] 找不到 DSH 数据目录（缺少 profiles/ 子目录）。')
  console.error('       请先启动一次 DSH，或用 --dsh-home=<path> 指定。')
  process.exit(2)
}

/** Find the active profile directory under DSH_HOME/profiles. */
function resolveProfile(dshHome) {
  if (profileOverride) {
    const p = path.join(dshHome, 'profiles', profileOverride)
    if (!existsSyncDir(p)) {
      console.error(`[错误] 找不到 profile: ${p}`)
      process.exit(2)
    }
    return p
  }

  const profiles = path.join(dshHome, 'profiles')
  const candidates = []
  for (const entry of fs.readdirSync(profiles, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const p = path.join(profiles, entry.name)
    if (!exists(path.join(p, 'package.json'))) continue
    let pkg
    try { pkg = JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8')) } catch { continue }
    if (pkg.dependencies && Object.hasOwn(pkg.dependencies, PACKAGE_NAME)) return p
    candidates.push(p)
  }

  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) {
    console.error('[错误] 发现多个 profile，无法自动选择：')
    candidates.forEach((p) => console.error(`  - ${p}`))
    console.error('       请用 --profile=<name> 指定。')
    process.exit(2)
  }
  console.error(`[错误] ${profiles} 下没有可用的 profile（缺少 package.json）。`)
  process.exit(2)
}

// ---------------------------------------------------------------------------
// Node / pnpm
// ---------------------------------------------------------------------------

/** Find DSH's bundled pnpm triplet: exe + runner + pnpm.cjs. */
function findPnpm() {
  const exe = nodeOverride
    ? path.resolve(nodeOverride)
    : (() => {
        // DSH's exe doubles as Node when ELECTRON_RUN_AS_NODE=1
        const envExe = (process.env.DSH_NODE_EXECUTABLE || '').trim()
        if (envExe && exists(envExe)) return envExe
        // Common install roots. Prefer the one whose bundled pnpm.cjs exists:
        // a machine can have several DSH installs, but only one may ship pnpm.
        const roots = [
          process.env.DSH_INSTALL_DIR,
          path.join(process.env.LOCALAPPDATA || '', 'Programs', 'the agent runtime'),
          path.join(process.env.PROGRAMFILES || '', 'the agent runtime'),
          path.join(process.env['PROGRAMFILES(X86)'] || '', 'the agent runtime'),
          'H:\\DeepSeek Harness',
          'H:\\Program Files\\DSH Desktop',
          'C:\\Program Files\\DeepSeek Harness',
        ].filter(Boolean)
        const exeNames = ['the agent runtime.exe', 'DSH Desktop.exe']
        let fallback
        for (const root of roots) {
          for (const name of exeNames) {
            const candidate = path.join(root, name)
            if (!exists(candidate)) continue
            const cjs = path.join(root, 'resources', 'runtime', 'primary-runtime',
              'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
            if (exists(cjs)) return candidate
            fallback = fallback || candidate
          }
        }
        return fallback || process.execPath
      })()

  const cjs = path.join(
    path.dirname(exe),
    'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs',
  )

  // The DSH exe doubles as Node (ELECTRON_RUN_AS_NODE=1) and can run pnpm.cjs
  // directly. The `.desktop-bin/pnpm-runner.mjs` shim is optional; requiring it
  // breaks fresh homes that have not generated it yet.
  if (exists(cjs)) return { exe, cjs, viaElectron: true }

  // Fallback: a system pnpm on PATH (used when no DSH exe was found).
  return { exe: process.execPath, cjs: null, viaElectron: false }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const resolved = resolveDshHome()
let dshHome = typeof resolved === 'string' ? resolved : resolved.path
if (typeof resolved !== 'string' && resolved.reason) {
  console.log(`[info] DSH_HOME: ${dshHome} (${resolved.reason})`)
}

const profileDir = resolveProfile(dshHome)
console.log(`[info] profile: ${profileDir}`)

// Locate the tgz: explicit --tgz, then dist/ next to this package, then the
// installer's own directory (covers "unzip the whole bundle anywhere").
// Discover the tgz by glob instead of hardcoding a version, so a repack
// only needs to drop the new file into dist/ or beside this installer.
async function findTgz() {
  const explicit = tgzOverride && path.resolve(tgzOverride)
  if (explicit && exists(explicit)) return explicit
  const dirs = [HERE, path.join(PACKAGE_DIR, 'dist'), PACKAGE_DIR]
  for (const dir of dirs) {
    let names
    try { names = fs.readdirSync(dir) } catch { continue }
    const hits = names
      .filter((n) => /^dsh-brain-memory-\d[^/]*\.tgz$/.test(n))
      .sort()
      .reverse()
    if (hits.length > 0) return path.join(dir, hits[0])
  }
  return undefined
}
const tgz = await findTgz()
if (!tgz) {
  console.error('[错误] 找不到 dsh-brain-memory-*.tgz，尝试过脚本同目录、dist/ 与包目录。')
  console.error('可用 --tgz=<path> 指定。')
  process.exit(2)
}
console.log(`[info] 安装包: ${tgz}`)

const pkgPath = path.join(profileDir, 'package.json')
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))

// Normalize path to forward slashes with a leading ./ relative to profile, or
// keep absolute — pnpm accepts both. Absolute is unambiguous after moving.
const spec = `file:${tgz.split(path.sep).join('/')}`

pkg.dependencies ||= {}
pkg.dsh ||= {}
pkg.dsh.profile ||= {}
pkg.dsh.profile.bundles ||= []

const oldDep = pkg.dependencies[PACKAGE_NAME]
const changed = []
if (oldDep !== spec) {
  pkg.dependencies[PACKAGE_NAME] = spec
  changed.push(`dependencies.${PACKAGE_NAME}: ${oldDep ?? '(无)'} → ${spec}`)
}
if (!pkg.dsh.profile.bundles.includes(PACKAGE_NAME)) {
  pkg.dsh.profile.bundles.push(PACKAGE_NAME)
  changed.push(`dsh.profile.bundles: +${PACKAGE_NAME}`)
}

if (changed.length === 0) {
  console.log('[info] package.json 已配置，跳过修改。')
} else {
  console.log('[info] 将修改 package.json:')
  changed.forEach((line) => console.log(`  - ${line}`))
  if (dryRun) {
    console.log('[dry-run] 未写文件。')
    process.exit(0)
  }
  const backup = `${pkgPath}.bak-install-${new Date().toISOString().replace(/[:.]/g, '-')}`
  fs.copyFileSync(pkgPath, backup)
  console.log(`[info] 备份: ${backup}`)
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
}

if (dryRun) {
  console.log('[dry-run] 未执行 pnpm install。')
  process.exit(0)
}

// pnpm install updates BOTH node_modules and pnpm-lock.yaml. Without the
// lockfile entry DSH treats the bundle as unresolvable.
const pnpm = findPnpm()
console.log(`[info] 运行 pnpm install (${pnpm.viaElectron ? 'DSH Electron' : 'node'})...`)

const run = (cmd, cmdArgs, env) => {
  const result = spawnSync(cmd, cmdArgs, {
    cwd: profileDir,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  return result.status ?? 1
}

let status
if (pnpm.viaElectron) {
  status = run(pnpm.exe, [pnpm.cjs, 'install', '--prefer-offline'], {
    ELECTRON_RUN_AS_NODE: '1',
  })
} else {
  status = run('pnpm', ['install', '--prefer-offline'], {})
}
if (status !== 0) {
  console.error(`[错误] pnpm install 退出码 ${status}`)
  process.exit(status)
}

// Verify the lockfile now carries the package — this is the actual gate DSH uses.
const lockPath = path.join(profileDir, 'pnpm-lock.yaml')
const lock = fs.readFileSync(lockPath, 'utf8')
if (!lock.includes(PACKAGE_NAME)) {
  console.error(`[错误] pnpm-lock.yaml 中没有 ${PACKAGE_NAME}，DSH 会判定包不可用。`)
  process.exit(3)
}

console.log('')
console.log('============================================================')
console.log('  安装完成')
console.log('============================================================')
console.log('  下一步：重启 DSH（完全退出再打开），插件才会加载新代码。')
console.log('  验证：新建会话，输入 /memory 应显示账本状态。')
console.log('  数据目录：<工作区>\\.dsh-memory\\ledger.jsonl')
console.log('============================================================')
