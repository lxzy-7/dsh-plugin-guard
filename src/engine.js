// Snapshot/rollback engine. Plain synchronous Node builtins only, so it works
// identically inside the harness process (plugin tools, pre-tool guard) and
// from the standalone CLI.
import {
  existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
  copyFileSync, rmSync, statSync, renameSync, lstatSync, readlinkSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { join, dirname, resolve, sep } from 'node:path'
import yaml from 'js-yaml'
import {
  dshHome, profilesDir, profileDir, rollbacksRoot, guardDir, guardLogsDir, guardConfigPath, SNAPSHOT_FILES,
} from './layout.js'

export const DEFAULT_KEEP_SNAPSHOTS = 10
export const MIN_KEEP_SNAPSHOTS = 2
export const MAX_KEEP_SNAPSHOTS = 100
export const DEFAULT_PORT = 3080
/** How many boot/server logs, incident reports and resolved-incident markers
 * to keep per category; the oldest are pruned on every snapshot/incident. */
export const DEFAULT_KEEP_LOGS = 30

/** Resolved DeepSeek Harness (dsh) version, recorded in every snapshot for
 * provenance. Reads the installed @deepseek-ai/dsh package next to DSH_HOME;
 * falls back to the root package.json dependency spec. Returns '' when
 * unresolvable (never throws). */
export function harnessVersion() {
  const root = dirname(dshHome())
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version
  } catch { /* fall through */ }
  try {
    const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const spec = rootPkg?.dependencies?.['@deepseek-ai/dsh']
    if (typeof spec === 'string' && spec !== '') return `spec:${spec}`
  } catch { /* unresolvable */ }
  return ''
}

/** Read the guard settings file ($DSH_HOME/guard/config.json). Never throws;
 * malformed/missing config falls back to defaults. */
export function readGuardConfig() {
  let cfg = null
  try {
    // Strip a UTF-8 BOM: PowerShell 5.1's Set-Content -Encoding UTF8 writes
    // one and JSON.parse chokes on it (same tolerance as readManifest below).
    let raw = readFileSync(guardConfigPath(), 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    cfg = JSON.parse(raw)
  } catch { /* fallthrough */ }
  const out = { keepSnapshots: DEFAULT_KEEP_SNAPSHOTS, port: DEFAULT_PORT }
  if (cfg && typeof cfg === 'object') {
    const n = Math.floor(Number(cfg.keepSnapshots))
    if (Number.isFinite(n) && n >= MIN_KEEP_SNAPSHOTS && n <= MAX_KEEP_SNAPSHOTS) out.keepSnapshots = n
    const p = Math.floor(Number(cfg.port))
    if (Number.isFinite(p) && p >= 1 && p <= 65535) out.port = p
  }
  return out
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The profile's known plugin rows: patch insert rows (quarantineable via a
 * `disabled` override) plus bundle/link-dep package names (informational only).
 * Returns [{ id, name, patch }]. */
export function profilePluginRows(profile) {
  const dir = profileDir(profile)
  const rows = []
  const seen = new Set()
  const add = (id, name, patch) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    rows.push({ id, name: name || id, patch: patch === true })
  }
  try {
    const y = yaml.load(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'))
    if (Array.isArray(y)) {
      for (const e of y) {
        if (e && Array.isArray(e.insert)) {
          for (const r of e.insert) {
            if (r && typeof r.id === 'string') add(r.id, typeof r.name === 'string' ? r.name : r.id, true)
          }
        }
      }
    }
  } catch { /* unparseable patch -> no patch rows */ }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const bundles = pkg?.dsh?.profile?.bundles
    if (Array.isArray(bundles)) for (const b of bundles) add(b, b, false)
    const deps = pkg?.dependencies ?? {}
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && spec.trim().toLowerCase().startsWith('link:')) add(name, name, false)
    }
  } catch { /* ignore */ }
  return rows
}

/** Extract the package names implicated by a boot failure. Handles both the
 * mount-phase abort format — `failed to <stage> loader entry <id> (<name>):`
 * (this harness's main boot-period plugin failure) — and the tree-settle
 * summary — `plugin(s) failed to load: A, B`. Each token is matched exactly
 * against the profile's patch rows later, so over-capture here is avoided by
 * taking only clean package-name tokens. */
export function extractFailedPluginNames(logText) {
  const names = []
  if (!logText) return names
  const push = (n) => { const t = String(n || '').trim(); if (t && !names.includes(t)) names.push(t) }
  // loader-entry mount failure: "failed to apply loader entry <id> (<name>): ..."
  const entryRe = /failed to \S+ loader entry \S+ \(([^)]+)\):/gi
  let m
  while ((m = entryRe.exec(logText))) push(m[1])
  // tree-settle summary: "plugin(s) failed to load: A, B"
  const settle = logText.match(/plugin\(s\) failed to load:\s*([^;\n]+)/i)
  if (settle) {
    for (const raw of settle[1].split(',')) push(raw.replace(/[()]/g, ''))
  }
  return names
}

function latestLogText(dir, re) {
  try {
    const files = readdirSync(dir).filter((f) => re.test(f)).sort()
    if (files.length === 0) return ''
    return readFileSync(join(dir, files.at(-1)), 'utf8')
  } catch { return '' }
}

/** Diagnose which plugin broke this boot: parse the latest server (err + out)
 * and boot logs for either the loader-entry mount failure or the tree-settle
 * summary, and map the first implicated name to a quarantineable patch row id
 * (matching by package name OR row id). Returns { id, name } (id null when the
 * culprit is a bundle/dep that cannot be disabled by a patch override), or
 * null when no plugin is implicated. */
export function diagnoseCulprit(profile) {
  const logs = guardLogsDir()
  const errText = latestLogText(logs, /^server-.*\.err\.log$/)
  const outText = latestLogText(logs, /^server-.*\.out\.log$/)
  const bootText = latestLogText(logs, /^boot-.*\.log$/)
  const text = `${errText}\n${outText}\n${bootText}`
  const names = extractFailedPluginNames(text)
  if (names.length === 0) return null
  const rows = profilePluginRows(profile)
  for (const name of names) {
    const row = rows.find((r) => r.patch && (r.name === name || r.id === name))
    if (row) return { id: row.id, name }
  }
  return { id: null, name: names[0] }
}

/** Disable a patch-row plugin by appending a `disabled: true` override to the
 * profile's cordis.patch.yml, and record it in guard/quarantine.json. */
export function quarantinePlugin(profile, id) {
  const dir = profileDir(profile)
  const patchPath = join(dir, 'cordis.patch.yml')
  // Serialize the id as a proper YAML scalar (js-yaml picks the plain or
  // quoted form), so ids with special characters (#, ", ...) cannot corrupt
  // the patch file or silently retarget another entry.
  const idYaml = yaml.dump(id, { lineWidth: -1 }).trim()
  const block = `- id: ${idYaml}\n  disabled: true\n`
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { text = '' }
  if (!new RegExp(`- id: ${escapeRegex(idYaml)}\\s*\\n\\s*disabled:\\s*true`).test(text)) {
    const sep = text.endsWith('\n') ? '' : '\n'
    writeFileSync(patchPath, text + sep + block, 'utf8')
  }
  mkdirSync(guardDir(), { recursive: true })
  const qPath = join(guardDir(), 'quarantine.json')
  let list = []
  try { list = JSON.parse(readFileSync(qPath, 'utf8')) } catch { list = [] }
  if (!Array.isArray(list)) list = []
  list.push({ id, time: new Date().toISOString() })
  writeFileSync(qPath, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
  return { ok: true, id }
}

/** Remove the `disabled: true` override for a plugin and drop it from
 * guard/quarantine.json. `changed` reports whether anything was actually
 * removed, so callers can tell "restored" from "nothing was quarantined". */
export function unquarantinePlugin(profile, id) {
  const dir = profileDir(profile)
  const patchPath = join(dir, 'cordis.patch.yml')
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { text = '' }
  const idYaml = yaml.dump(id, { lineWidth: -1 }).trim()
  const re = new RegExp(`- id: ${escapeRegex(idYaml)}\\s*\\n\\s*disabled:\\s*true\\s*\\n?`)
  const next = text.replace(re, '')
  const patchChanged = next !== text
  if (patchChanged) writeFileSync(patchPath, next, 'utf8')
  const qPath = join(guardDir(), 'quarantine.json')
  let listChanged = false
  try {
    const list = JSON.parse(readFileSync(qPath, 'utf8'))
    const kept = Array.isArray(list) ? list.filter((e) => e && e.id !== id) : []
    listChanged = Array.isArray(list) && kept.length !== list.length
    writeFileSync(qPath, `${JSON.stringify(kept, null, 2)}\n`, 'utf8')
  } catch { /* ignore */ }
  return { ok: true, id, changed: patchChanged || listChanged }
}

/** Every recorded quarantine [{ id, time }]. */
export function readQuarantines() {
  try {
    const list = JSON.parse(readFileSync(join(guardDir(), 'quarantine.json'), 'utf8'))
    return Array.isArray(list) ? list : []
  } catch { return [] }
}

/** Plugin ids carrying a `disabled: true` override in this profile's cordis.patch.yml. */
export function disabledOverrideIds(profile) {
  try {
    const y = yaml.load(readFileSync(join(profileDir(profile), 'cordis.patch.yml'), 'utf8'))
    if (!Array.isArray(y)) return []
    return y.filter((e) => e && typeof e.id === 'string' && e.disabled === true).map((e) => e.id)
  } catch { return [] }
}

/**
 * Reconcile guard/quarantine.json with reality after a rollback: an entry is
 * dropped when its `disabled: true` override no longer exists in ANY profile's
 * cordis.patch.yml (rolling back to a pre-quarantine snapshot), and re-added
 * (with reconciled: true) when an override is back (rolling back to a snapshot
 * taken while the plugin was quarantined). Returns { dropped: [id], readded: [id] }.
 */
export function reconcileQuarantineState() {
  const qPath = join(guardDir(), 'quarantine.json')
  let list = []
  try {
    const parsed = JSON.parse(readFileSync(qPath, 'utf8'))
    if (Array.isArray(parsed)) list = parsed
  } catch { /* missing or unreadable: rebuild from the patch files */ }
  const present = new Set()
  for (const p of listProfiles()) for (const id of disabledOverrideIds(p)) present.add(id)
  const kept = list.filter((e) => e && typeof e.id === 'string' && present.has(e.id))
  const keptIds = new Set(kept.map((e) => e.id))
  const now = new Date().toISOString()
  const readded = [...present].filter((id) => !keptIds.has(id)).map((id) => ({ id, time: now, reconciled: true }))
  const dropped = list.filter((e) => e && typeof e.id === 'string' && !present.has(e.id)).map((e) => e.id)
  if (list.length === 0 && present.size === 0) return { dropped, readded: readded.map((e) => e.id) }
  if (kept.length !== list.length || readded.length > 0) {
    mkdirSync(dirname(qPath), { recursive: true })
    writeFileSync(qPath, `${JSON.stringify([...kept, ...readded], null, 2)}\n`, 'utf8')
  }
  return { dropped, readded: readded.map((e) => e.id) }
}

/** Effective per-profile snapshot retention cap. */
export function resolveKeepSnapshots() {
  return readGuardConfig().keepSnapshots
}

/** Effective web port used for health checks (config override, default 3080). */
export function resolveGuardPort() {
  return readGuardConfig().port
}

function writeGuardConfig(cfg) {
  try {
    mkdirSync(dirname(guardConfigPath()), { recursive: true })
  } catch { /* ignore */ }
  writeFileSync(guardConfigPath(), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
}

/** Persist the retention cap (clamped to [MIN, MAX]). Returns the stored
 * value. Finite input is clamped (0 -> MIN); only non-numeric input falls
 * back to the default. */
export function setKeepSnapshots(n) {
  const raw = Number(n)
  const num = Math.max(
    MIN_KEEP_SNAPSHOTS,
    Math.min(MAX_KEEP_SNAPSHOTS, Math.floor(Number.isFinite(raw) ? raw : DEFAULT_KEEP_SNAPSHOTS)),
  )
  writeGuardConfig({ ...readGuardConfig(), keepSnapshots: num })
  return num
}

export function listProfiles() {
  const dir = profilesDir()
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('_'))
    .map((e) => e.name)
    .sort()
}

function stamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function isWin() {
  return process.platform === 'win32'
}

/** Resolve the absolute path of `pnpm` currently visible on PATH (where.exe /
 * which), so snapshot manifests record a real path (the documented contract)
 * and rollback stage-1 hits even if PATH later changes. Returns null when the
 * bare-name probe passed but the path cannot be resolved (falls back to the
 * bare name, which the PATH probe re-validates at rollback time). */
function resolvePnpmOnPath() {
  try {
    const out = isWin()
      ? spawnSync('where.exe', ['pnpm'], { encoding: 'utf8' })
      : spawnSync('which', ['pnpm'], { encoding: 'utf8' })
    if (out.status === 0) {
      const first = (out.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      if (first && existsSync(first)) return first
    }
  } catch { /* unresolvable */ }
  return null
}

/** Resolve a usable pnpm launcher. Explicit env override wins; PATH is tried
 * next; finally the harness-local .bin. Returns null when nothing exists. */
export function resolvePnpmCommand() {
  const candidates = [
    process.env.DSH_GUARD_PNPM ?? '',
    'pnpm',
    join(dirname(dshHome()), 'node_modules', '.bin', isWin() ? 'pnpm.cmd' : 'pnpm'),
    join(dshHome(), 'node_modules', '.bin', isWin() ? 'pnpm.cmd' : 'pnpm'),
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (candidate === 'pnpm') {
      // PATH probe; on Windows go through cmd.exe to run pnpm.cmd without a shell.
      const probe = isWin()
        ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'pnpm --version'], { encoding: 'utf8' })
        : spawnSync('pnpm', ['--version'], { encoding: 'utf8' })
      if (probe.status === 0) return resolvePnpmOnPath() ?? candidate
      continue
    }
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Windows cmd token: quote only when it contains whitespace/quotes. A bare
 * token stays unquoted so cmd still resolves it via PATH (a quoted bare name
 * like "pnpm" makes cmd skip the PATH lookup). */
function cmdToken(s) {
  return /[\s"]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : String(s)
}

/** Run pnpm. On Windows the launcher is a .cmd, so it is invoked through
 * cmd.exe explicitly (no `shell: true`, no unescaped-argument warning).
 * Tokens are quoted only when they contain whitespace/quotes: quoting a bare
 * command name breaks cmd's PATH lookup, and Node's spawnSync command-line
 * escaping additionally mangles per-arg quotes passed to cmd /c. The probe in
 * resolvePnpmCommand already uses this unquoted shape and works. */
export function runPnpm(args, cwd, pnpmCommand) {
  const command = pnpmCommand ?? resolvePnpmCommand()
  if (!command) return { ok: false, status: null, output: 'pnpm not found (PATH, DSH_GUARD_PNPM, or a local node_modules/.bin)' }
  const result = isWin()
    ? spawnSync(
        'cmd.exe',
        ['/d', '/s', '/c', [cmdToken(command), ...args.map(cmdToken)].join(' ')],
        { cwd, encoding: 'utf8', timeout: 10 * 60 * 1000 },
      )
    : spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 10 * 60 * 1000 })
  return {
    ok: result.status === 0,
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
  }
}

function snapshotMatches(aDir, bDir, files) {
  for (const f of files) {
    const a = join(aDir, f)
    const b = join(bDir, f)
    if (existsSync(a) !== existsSync(b)) return false
    if (existsSync(a) && sha256File(a) !== sha256File(b)) return false
  }
  return true
}

function readManifest(dir) {
  try {
    // Strip a UTF-8 BOM: manifests written by PowerShell 5.1 carry one.
    let raw = readFileSync(join(dir, 'manifest.json'), 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function writeManifest(dir, profile, tag, reason, files, pnpm) {
  const m = {
    profile,
    time: new Date().toISOString(),
    tag,
    reason,
    files,
    harness: harnessVersion(),
  }
  if (pnpm) m.pnpm = pnpm
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`, 'utf8')
}

/**
 * Snapshot one profile. Returns { profile, stamp } or { profile, skipped: true }.
 * The dedup check compares against the newest existing snapshot unless
 * `force` pins this state deliberately. A same-millisecond stamp collision
 * disambiguates with a numeric suffix instead of overwriting an existing
 * snapshot directory.
 */
export function snapshotProfile(profile, { tag = '', reason = '', force = false } = {}) {
  const dir = profileDir(profile)
  if (!existsSync(join(dir, 'package.json'))) {
    return { profile, error: `profile "${profile}" has no package.json` }
  }
  let newStamp = stamp()
  let snapDir = join(rollbacksRoot(profile), newStamp)
  let suffix = 1
  while (existsSync(snapDir)) {
    newStamp = `${stamp()}-${suffix++}`
    snapDir = join(rollbacksRoot(profile), newStamp)
  }
  mkdirSync(snapDir, { recursive: true })

  const saved = []
  for (const f of SNAPSHOT_FILES) {
    const src = join(dir, f)
    if (existsSync(src)) {
      copyFileSync(src, join(snapDir, f))
      saved.push(f)
    }
  }

  if (!force) {
    const root = rollbacksRoot(profile)
    const entries = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []
    const prev = entries
      .filter((e) => e.isDirectory() && e.name !== newStamp)
      .sort((a, b) => a.name.localeCompare(b.name))
      .at(-1)
    if (prev && snapshotMatches(snapDir, join(root, prev.name), saved)) {
      rmSync(snapDir, { recursive: true, force: true })
      return { profile, skipped: true }
    }
  }

  writeManifest(snapDir, profile, tag, reason, saved, resolvePnpmCommand())
  pruneSnapshots(profile, resolveKeepSnapshots())
  pruneGuardArtifacts()
  return { profile, stamp: newStamp }
}

export function snapshotAll(tag = '', reason = '') {
  const results = []
  for (const profile of listProfiles()) {
    try {
      results.push(snapshotProfile(profile, { tag, reason }))
    } catch (error) {
      results.push({ profile, error: String(error) })
    }
  }
  return results
}

export function pruneSnapshots(profile, keep) {
  const root = rollbacksRoot(profile)
  if (!existsSync(root)) return
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name))
  for (const d of dirs.slice(keep)) rmSync(join(root, d.name), { recursive: true, force: true })
}

/** Bounded retention for the artifacts that would otherwise grow forever:
 * per-run boot/server logs, incident reports and resolved-incident markers.
 * Keeps the newest `keep` files of each category (stamp names sort
 * chronologically) and deletes the rest. `last-boot.txt` and
 * `pending-incident.json` are intentionally left untouched. Returns how many
 * files were removed. */
export function pruneGuardArtifacts(keep = DEFAULT_KEEP_LOGS) {
  const n = Math.max(1, Math.floor(Number(keep) || DEFAULT_KEEP_LOGS))
  const groups = [
    { dir: guardLogsDir(), re: /^boot-.*\.log$/ },
    { dir: guardLogsDir(), re: /^server-.*\.out\.log$/ },
    { dir: guardLogsDir(), re: /^server-.*\.err\.log$/ },
    { dir: guardLogsDir(), re: /^incident-.*\.md$/ },
    { dir: guardDir(), re: /^resolved-incident-.*\.json$/ },
    { dir: guardDir(), re: /^pending-incident\.superseded-.*\.json$/ },
  ]
  let removed = 0
  for (const { dir, re } of groups) {
    if (!existsSync(dir)) continue
    let files
    try { files = readdirSync(dir) } catch { continue }
    const matched = files.filter((f) => re.test(f)).sort()
    for (const f of matched.slice(0, Math.max(0, matched.length - n))) {
      try { rmSync(join(dir, f), { force: true }); removed++ } catch { /* best effort */ }
    }
  }
  return removed
}

export function listSnapshots(profile) {
  const root = rollbacksRoot(profile)
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name))
    .map((e) => {
      const manifest = readManifest(join(root, e.name))
      return {
        stamp: e.name,
        tag: manifest?.tag ?? '',
        time: manifest?.time ?? '',
        reason: manifest?.reason ?? '',
        pnpm: manifest?.pnpm ?? '',
      }
    })
}

/**
 * Resolve one snapshot directory. `good` = newest not tagged pre-boot or
 * pre-rollback; otherwise the newest snapshot (or exact/prefixed `id`).
 * With `good`, returns null when NO good snapshot exists — it never falls
 * through to a pre-boot/pre-rollback snapshot (restoring the broken state
 * itself would guarantee the same failure again).
 * Directories without a readable manifest (partial snapshots left by a
 * crashed run) are never selected by the newest/good paths; pass `id` to
 * target one explicitly (the integrity gate then rejects it with a precise
 * error instead of a confusing "newest is broken" failure).
 */
export function resolveSnapshotDir(profile, { id = '', good = false } = {}) {
  const root = rollbacksRoot(profile)
  if (!existsSync(root)) return null
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name))
  if (dirs.length === 0) return null
  if (id) {
    const hit = dirs.find((e) => e.name === id || e.name.startsWith(id))
    return hit ? join(root, hit.name) : null
  }
  if (good) {
    for (const e of dirs) {
      const manifest = readManifest(join(root, e.name))
      if (!manifest) continue
      const tag = manifest.tag ?? ''
      if (tag !== 'pre-boot' && tag !== 'pre-rollback') return join(root, e.name)
    }
    return null
  }
  const usable = dirs.find((e) => readManifest(join(root, e.name)))
  return usable ? join(root, usable.name) : null
}

/**
 * Restore one snapshot for one profile. Always snapshots the current state
 * first (tag pre-rollback), so every rollback is itself reversible.
 * Integrity gate: before anything is touched, every file the manifest claims
 * was saved must exist on disk — a partially corrupted snapshot aborts with
 * an error instead of deleting live files it cannot restore.
 */
export function restoreSnapshot(profile, snapshotDir, { skipInstall = false } = {}) {
  const manifest = readManifest(snapshotDir)
  const expected = manifest && Array.isArray(manifest.files) ? new Set(manifest.files) : null
  if (expected === null) {
    throw new Error(`snapshot manifest unreadable or missing "files" field, refusing to roll back (nothing was changed): ${snapshotDir}`)
  }
  for (const f of SNAPSHOT_FILES) {
    if (expected.has(f) && !existsSync(join(snapshotDir, f))) {
      throw new Error(`snapshot incomplete: "${f}" listed in manifest.files but missing on disk, refusing to roll back (live files untouched): ${snapshotDir}`)
    }
  }
  snapshotProfile(profile, { tag: 'pre-rollback', reason: `rollback to ${snapshotDir}` })
  const dir = profileDir(profile)
  for (const f of SNAPSHOT_FILES) {
    const src = join(snapshotDir, f)
    const dst = join(dir, f)
    if (existsSync(src)) copyFileSync(src, dst)
    else if (!expected.has(f) && existsSync(dst)) rmSync(dst, { force: true })
  }
  let pnpm = null
  if (!skipInstall) {
    const command = manifest.pnpm && existsSync(manifest.pnpm) ? manifest.pnpm : null
    pnpm = runPnpm(['install', '--frozen-lockfile'], dir, command)
  }
  // pnpm install --frozen-lockfile / pnpm prune both report "Already up to
  // date" and never remove a stale link: bundle entry whose target lives
  // outside node_modules, so clean those symlinks directly.
  const removedLinks = cleanupStaleBundleLinks(profile)
  const quarantine = reconcileQuarantineState()
  return { restored: SNAPSHOT_FILES, pnpm, removedLinks, quarantine }
}

/** Names that must keep a node_modules link for this profile: every `link:`
 * dependency in package.json (bundle plugins are installed this way) plus the
 * dsh.profile.bundles list (harmless extra safety). */
function validLinkNames(pkg) {
  const names = new Set()
  const deps = pkg?.dependencies ?? {}
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec === 'string' && spec.trim().toLowerCase().startsWith('link:')) names.add(name)
  }
  const bundles = pkg?.dsh?.profile?.bundles
  if (Array.isArray(bundles)) for (const b of bundles) names.add(b)
  return names
}

/**
 * Remove orphaned bundle-plugin symlinks left in node_modules after a rollback
 * (or any bundle-stack change). Scans node_modules for symlinks/junctions whose
 * resolved target is OUTSIDE node_modules (bundle `link:` deps point at the
 * plugins dir) and whose name is no longer a `link:` dependency / bundle in the
 * restored package.json, and deletes exactly those links — never their targets
 * and never normal pnpm deps (which link inside node_modules/.pnpm). Returns
 * the removed names.
 */
export function cleanupStaleBundleLinks(profile) {
  const dir = profileDir(profile)
  const nm = join(dir, 'node_modules')
  if (!existsSync(nm)) return []
  let pkg = null
  try {
    pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch { /* broken package.json -> no valid set -> treat stale links as stale */ }
  const valid = validLinkNames(pkg)
  const removed = []
  const scan = (base, prefix) => {
    let entries = []
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(base, e.name)
      let st
      try { st = lstatSync(p) } catch { continue }
      // real directory that is a scoped namespace -> descend into it
      if (st.isDirectory() && !st.isSymbolicLink() && e.name.startsWith('@')) {
        scan(p, e.name)
        continue
      }
      if (!st.isSymbolicLink()) continue
      let target = ''
      try { target = readlinkSync(p) } catch { continue }
      const abs = resolve(dirname(p), target)
      // normal pnpm deps link inside node_modules (.pnpm/...) -> keep
      if (abs === nm || abs.startsWith(nm + sep)) continue
      const name = prefix ? `${prefix}/${e.name}` : e.name
      if (valid.has(name)) continue
      try { rmSync(p, { recursive: true, force: true }); removed.push(name) } catch { /* best effort */ }
    }
  }
  scan(nm, '')
  return removed
}

export { stamp, sha256File }
