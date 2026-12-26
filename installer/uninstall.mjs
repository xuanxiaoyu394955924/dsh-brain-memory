/**
 * Uninstall dsh-brain-memory from a DSH profile.
 *
 * Removes the dependency and bundle row, then runs pnpm install so the
 * lockfile and node_modules stay consistent. Never deletes memory data
 * (<workspace>\.dsh-memory\) — that belongs to the user.
 *
 * Supports --dsh-home=<path> and --profile=<name> (same flags as install.mjs),
 * which also makes it testable against an isolated fake HOME.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PACKAGE_NAME = 'dsh-brain-memory'
const exists = (p) => { try { fs.accessSync(p); return true } catch { return false } }
const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2)
const flag = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : undefined
}
const dshHomeArg = flag('dsh-home')
const profileArg = flag('profile')
const nodeArg = flag('node')

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function resolveHome() {
  if (dshHomeArg) {
    const p = path.resolve(dshHomeArg)
    if (!isDir(path.join(p, 'profiles'))) {
      console.error(`[错误] --dsh-home 缺少 profiles/ 目录: ${p}`)
      process.exit(2)
    }
    return p
  }
  const profileDir = (process.env.DSH_PROFILE_DIR || '').trim()
  if (profileDir) {
    const candidate = path.dirname(path.dirname(path.resolve(profileDir)))
    if (exists(path.join(candidate, 'profiles'))) return candidate
  }
  const env = (process.env.DSH_HOME || '').trim()
  if (env && exists(path.join(path.resolve(env), 'profiles'))) return path.resolve(env)
  for (const p of [
    path.join(process.env.USERPROFILE || '', '.dsh'),
    path.join(process.env.HOME || '', '.dsh'),
    path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness'),
  ]) {
    if (exists(path.join(p, 'profiles'))) return p
  }
  console.error('[错误] 找不到 DSH_HOME，请设置 DSH_HOME 或先启动一次 DSH。')
  process.exit(2)
}

const home = resolveHome()
console.log(`[info] DSH_HOME: ${home}`)

function resolveProfile() {
  if (profileArg) {
    const p = path.join(home, 'profiles', profileArg)
    if (!isDir(p)) {
      console.error(`[错误] 找不到 profile: ${p}`)
      process.exit(2)
    }
    return p
  }
  // 反查：哪个 profile 的 package.json 里含本插件
  for (const entry of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const p = path.join(home, 'profiles', entry.name)
    if (!exists(path.join(p, 'package.json'))) continue
    let pkg
    try { pkg = JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8')) } catch { continue }
    if (pkg.dependencies && Object.hasOwn(pkg.dependencies, PACKAGE_NAME)) return p
  }
  console.log('[info] 没有任何 profile 安装了该插件，无需卸载。')
  process.exit(0)
}

const profile = resolveProfile()
console.log(`[info] profile: ${profile}`)

// ---------------------------------------------------------------------------
// pnpm (same approach as install.mjs: DSH exe doubles as Node)
// ---------------------------------------------------------------------------

function findExe() {
  if (nodeArg) {
    const p = path.resolve(nodeArg)
    if (exists(p)) return p
  }
  const envExe = (process.env.DSH_NODE_EXECUTABLE || '').trim()
  if (envExe && exists(envExe)) return envExe
  const roots = [
    process.env.DSH_INSTALL_DIR,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'the agent runtime'),
    path.join(process.env.PROGRAMFILES || '', 'the agent runtime'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'the agent runtime'),
    'H:\\DeepSeek Harness',
    'H:\\Program Files\\DSH Desktop',
    'C:\\Program Files\\DeepSeek Harness',
  ].filter(Boolean)
  const names = ['the agent runtime.exe', 'DSH Desktop.exe']
  let fallback
  for (const root of roots) {
    for (const name of names) {
      const candidate = path.join(root, name)
      if (!exists(candidate)) continue
      const cjs = path.join(root, 'resources', 'runtime', 'primary-runtime',
        'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
      if (exists(cjs)) return candidate
      fallback = fallback || candidate
    }
  }
  return fallback || process.execPath
}

const exe = findExe()
const cjs = path.join(path.dirname(exe), 'resources', 'runtime', 'primary-runtime',
  'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
console.log(`[info] Node: ${exe}${exists(cjs) ? ' (DSH Electron + pnpm.cjs)' : ''}`)

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const pkgPath = path.join(profile, 'package.json')
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
const hadDep = Boolean(pkg.dependencies && Object.hasOwn(pkg.dependencies, PACKAGE_NAME))
const hadBundle = (pkg.dsh?.profile?.bundles || []).includes(PACKAGE_NAME)

if (!hadDep && !hadBundle) {
  console.log('[info] package.json 中没有该插件，无需修改。')
} else {
  if (pkg.dependencies) delete pkg.dependencies[PACKAGE_NAME]
  if (pkg.dsh?.profile?.bundles) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== PACKAGE_NAME)
  }
  const backup = `${pkgPath}.bak-uninstall-${new Date().toISOString().replace(/[:.]/g, '-')}`
  fs.copyFileSync(pkgPath, backup)
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  console.log(`[info] 已从 package.json 移除，备份: ${backup}`)
}

// Re-run pnpm install so lockfile and node_modules match package.json.
const result = exists(cjs)
  ? spawnSync(exe, [cjs, 'install', '--prefer-offline'], {
      cwd: profile, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit',
    })
  : spawnSync('pnpm', ['install', '--prefer-offline'], { cwd: profile, stdio: 'inherit' })

if (result.error) {
  console.error(`[错误] 无法运行 pnpm: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  console.error(`[错误] pnpm install 退出码 ${result.status}`)
  process.exit(result.status)
}

const lockPath = path.join(profile, 'pnpm-lock.yaml')
if (exists(lockPath) && fs.readFileSync(lockPath, 'utf8').includes(PACKAGE_NAME)) {
  console.error('[警告] pnpm-lock.yaml 中仍有该插件记录，请检查。')
} else {
  console.log('[info] lockfile 已同步。')
}

console.log('')
console.log('[完成] 已卸载。请重启 DSH。')
console.log('        记忆数据未删除，仍在各工作区的 .dsh-memory\\ 下。')
