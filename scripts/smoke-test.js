// Smoke test: exercises the engine end-to-end against a throwaway DSH_HOME.
// Also carries regression tests for the 0.3.2 safety-net fixes (MAJ-1/2,
// MIN-1/2/3/6/7/8/9/13/19). Run: node scripts/smoke-test.js
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmp = mkdtempSync(join(tmpdir(), 'dsh-guard-test-'))
process.env.DSH_HOME = join(tmp, '.dsh-home')
const rollbacksWeb = join(tmp, '.dsh-home', 'rollbacks', 'web')

const {
  snapshotProfile, listSnapshots, restoreSnapshot, resolveSnapshotDir, listProfiles,
  readGuardConfig, setKeepSnapshots, quarantinePlugin, unquarantinePlugin, profilePluginRows,
} = await import('../src/engine.js')
const { readPending, writePending, incidentSectionText, resolveIncidentMarker } = await import('../src/incident.js')
const { pendingMarkerPath, guardDir, guardConfigPath } = await import('../src/layout.js')

let failures = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`)
  if (!ok) failures++
}

// --- fixture profile
const web = join(tmp, '.dsh-home', 'profiles', 'web')
mkdirSync(web, { recursive: true })
const originalPkg = JSON.stringify({ name: 'test-profile', dependencies: {} }, null, 2)
writeFileSync(join(web, 'package.json'), originalPkg)
writeFileSync(join(web, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
writeFileSync(join(web, 'cordis.patch.yml'), '- insert:\n    - id: smoke-plugin\n      name: ./smoke-plugin.mjs\n')
writeFileSync(join(web, 'cordis.yml'), 'servers: []\n')

check('listProfiles sees the fixture', listProfiles().includes('web'), listProfiles().join(','))

// --- snapshot -> mutate -> restore
const snap = snapshotProfile('web', { tag: 'smoke', reason: 'smoke test' })
check('snapshot creates a stamp', Boolean(snap.stamp) && !snap.error, JSON.stringify(snap))
writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'test-profile', broken: true }))
const restored = restoreSnapshot('web', resolveSnapshotDir('web', { id: snap.stamp }), { skipInstall: true })
check('restore returns files list', Array.isArray(restored.restored) && restored.restored.includes('package.json'))
check('restore brings back the original content', readFileSync(join(web, 'package.json'), 'utf8') === originalPkg)
const snap2 = snapshotProfile('web', { tag: 'smoke' })
check('post-restore snapshot creates a new stamp (pre-rollback differs)', Boolean(snap2.stamp))
const snap3 = snapshotProfile('web', { tag: 'smoke' })
check('identical re-snapshot is skipped', snap3.skipped === true)
const forced = snapshotProfile('web', { tag: 'smoke', force: true })
check('forced snapshot pins a new stamp', Boolean(forced.stamp))
check('snapshot list is populated', listSnapshots('web').length >= 2, `count=${listSnapshots('web').length}`)

// --- pending marker round trip (with a UTF-8 BOM, as PowerShell 5.1 writes it)
writePending('smoke-test', 'C:/fake/report.md')
const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(pendingMarkerPath())])
writeFileSync(pendingMarkerPath(), bom)
const pending = readPending()
check('marker parses despite BOM', pending !== null && pending.kind === 'smoke-test')
const text = incidentSectionText()
check('section text names the report', text.includes('C:/fake/report.md'))
check('section text is empty without marker', (() => {
  resolveIncidentMarker()
  return incidentSectionText() === ''
})())

// ── regression tests (0.3.2 safety-net fixes) ────────────────────────────────

const cli = fileURLToPath(new URL('./guard-cli.js', import.meta.url))
function runCli(...args) {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
}

// REG MAJ-1: rollback --good must refuse (not fall through) when every
// snapshot is tagged pre-boot / pre-rollback.
{
  const rb = join(tmp, '.dsh-home', 'profiles', 'rb')
  mkdirSync(rb, { recursive: true })
  writeFileSync(join(rb, 'package.json'), '{"name":"rb"}')
  writeFileSync(join(rb, 'cordis.yml'), 'STATE_A\n')
  const s1 = snapshotProfile('rb', { tag: 'pre-boot', force: true })
  writeFileSync(join(rb, 'cordis.yml'), 'STATE_B\n')
  const s2 = snapshotProfile('rb', { tag: 'pre-rollback', force: true })
  check('REG MAJ-1: no "good" snapshot resolves to null', resolveSnapshotDir('rb', { good: true }) === null,
    `got=${resolveSnapshotDir('rb', { good: true })}`)
  check('REG MAJ-1: untagged lookup still returns the newest',
    resolveSnapshotDir('rb', { good: false })?.endsWith(s2.stamp) === true)
  const r = runCli('rollback', '--profile', 'rb', '--good')
  check('REG MAJ-1: CLI rollback --good exits non-zero', r.code === 1, `code=${r.code} err=${r.err.trim()}`)
  check('REG MAJ-1: CLI names the bad-tag situation', r.err.includes('pre-boot') && r.err.includes('pre-rollback'))
  check('REG MAJ-1: live file untouched', readFileSync(join(rb, 'cordis.yml'), 'utf8') === 'STATE_B\n')
  check('REG MAJ-1: no pre-rollback snapshot created', listSnapshots('rb').length === 2,
    `count=${listSnapshots('rb').length}`)
}

// REG MAJ-2: a partially corrupted snapshot must abort the rollback with the
// live file intact (never delete a file the snapshot cannot restore).
{
  const good = snapshotProfile('web', { tag: 'good-reg', force: true })
  writeFileSync(join(web, 'cordis.yml'), 'BROKEN_STATE\n')
  rmSync(join(rollbacksWeb, good.stamp, 'cordis.yml'))
  const before = listSnapshots('web').length
  let threw = null
  try {
    restoreSnapshot('web', join(rollbacksWeb, good.stamp), { skipInstall: true })
  } catch (e) { threw = e }
  check('REG MAJ-2: corrupted snapshot aborts restore', threw !== null && /incomplete/.test(String(threw?.message)),
    String(threw?.message ?? '(no throw)'))
  check('REG MAJ-2: live file untouched', readFileSync(join(web, 'cordis.yml'), 'utf8') === 'BROKEN_STATE\n')
  check('REG MAJ-2: no pre-rollback snapshot created before the abort',
    listSnapshots('web').length === before)
}

// REG MIN-7: quarantine ids with YAML-special characters are escaped (no patch
// corruption) and round-trip through unquarantine.
{
  const before = readFileSync(join(web, 'cordis.patch.yml'), 'utf8')
  quarantinePlugin('web', 'bad # comment')
  const after = readFileSync(join(web, 'cordis.patch.yml'), 'utf8')
  check('REG MIN-7: special-char id written as a quoted YAML scalar', after.includes(`- id: 'bad # comment'`),
    after.split('\n').slice(-3).join(' | '))
  check('REG MIN-7: patch file still parses (insert row still visible to the engine)',
    profilePluginRows('web').some((r) => r.id === 'smoke-plugin'))
  const undo = unquarantinePlugin('web', 'bad # comment')
  check('REG MIN-7: unquarantine removes exactly that entry', undo.changed === true
    && readFileSync(join(web, 'cordis.patch.yml'), 'utf8') === before)
}

// REG MIN-3 + MIN-2 (CLI level): undo of a never-quarantined plugin exits 1;
// snapshot of a missing profile exits 1.
{
  const r1 = runCli('quarantine', '--profile', 'web', '--plugin', 'ghost', '--undo')
  check('REG MIN-3: undo of un-quarantined plugin exits non-zero', r1.code === 1, `code=${r1.code}`)
  const r2 = runCli('snapshot', '--profile', 'ghost')
  check('REG MIN-2: snapshot of missing profile exits non-zero', r2.code === 1, `code=${r2.code} err=${r2.err.trim()}`)
  const r3 = runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin')
  check('REG MIN-3: quarantine of an insert-row plugin exits 0', r3.code === 0, `code=${r3.code} err=${r3.err.trim()}`)
  const r4 = runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin', '--undo')
  check('REG MIN-3: undo right after quarantine exits 0', r4.code === 0, `code=${r4.code}`)
  const r5 = runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin', '--undo')
  check('REG MIN-3: second undo exits non-zero', r5.code === 1, `code=${r5.code}`)
}

// REG R2-1 (R2 double-blind): list --tag filters instead of silently ignoring
// the flag (USAGE advertises --tag for list).
{
  const r1 = runCli('list', '--profile', 'web', '--tag', 'no-such-tag')
  check('REG R2-1: list --tag with no match reports the filter', r1.code === 0
    && r1.out.includes('no-such-tag') && !r1.out.includes('[smoke]'),
    r1.out.trim().split('\n').slice(-1)[0])
  const r2 = runCli('list', '--profile', 'web', '--tag', 'smoke')
  check('REG R2-1: list --tag matches the tagged snapshots only', r2.code === 0
    && r2.out.includes('[smoke]') && !r2.out.includes('[good-reg]'))
  const r3 = runCli('list', '--profile', 'web')
  check('REG R2-1: plain list still shows all tags', r3.code === 0
    && r3.out.includes('[smoke]') && r3.out.includes('[good-reg]'))
}

// REG R2-2 (R2 double-blind): rollback reconciles quarantine.json with the
// patch files — stale entries dropped, restored overrides re-added.
{
  const qPath = join(tmp, '.dsh-home', 'guard', 'quarantine.json')
  const readQ = () => { try { return JSON.parse(readFileSync(qPath, 'utf8')) } catch { return [] } }
  const stampOf = (r) => (r.out.match(/->\s*([0-9]{8}-[0-9]{6}-[0-9]{3})/) || [])[1]
  const s0 = stampOf(runCli('snapshot', '--profile', 'web', '--tag', 'r2pre', '--force'))
  runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin')
  check('REG R2-2: quarantine recorded', readQ().some((e) => e.id === 'smoke-plugin'))
  const rb1 = runCli('rollback', '--profile', 'web', '--id', s0, '--skip-install')
  check('REG R2-2: rollback to pre-quarantine snapshot exits 0', rb1.code === 0, `code=${rb1.code} err=${rb1.err.trim()}`)
  check('REG R2-2: stale quarantine entry dropped after rollback', readQ().length === 0, JSON.stringify(readQ()))
  check('REG R2-2: override removed from patch after rollback',
    !readFileSync(join(web, 'cordis.patch.yml'), 'utf8').includes('disabled: true'))
  runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin')
  const s1 = stampOf(runCli('snapshot', '--profile', 'web', '--tag', 'r2post', '--force'))
  runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin', '--undo')
  check('REG R2-2: entry gone after undo', readQ().length === 0)
  const rb2 = runCli('rollback', '--profile', 'web', '--id', s1, '--skip-install')
  check('REG R2-2: rollback to quarantined snapshot exits 0', rb2.code === 0, `code=${rb2.code} err=${rb2.err.trim()}`)
  const after = readQ()
  check('REG R2-2: entry re-added (reconciled) when override returns',
    after.length === 1 && after[0].id === 'smoke-plugin' && after[0].reconciled === true, JSON.stringify(after))
  check('REG R2-2: override restored in patch after rollback',
    readFileSync(join(web, 'cordis.patch.yml'), 'utf8').includes('disabled: true'))
  runCli('quarantine', '--profile', 'web', '--plugin', 'smoke-plugin', '--undo')
  check('REG R2-2: cleanup restores fixture state', readQ().length === 0
    && !readFileSync(join(web, 'cordis.patch.yml'), 'utf8').includes('disabled: true'))
}

// REG MAJ-1 (CLI success path): rollback to an explicit good snapshot still
// works end-to-end.
{
  const r = runCli('rollback', '--profile', 'web', '--id', snap.stamp, '--skip-install')
  check('REG MAJ-1: explicit --id rollback still succeeds', r.code === 0, `code=${r.code} err=${r.err.trim()}`)
}

// REG MIN-8: a second pending marker archives the first instead of silently
// overwriting it.
{
  rmSync(pendingMarkerPath(), { force: true })
  for (const f of (existsSync(guardDir()) ? readDirSafe(guardDir()) : [])) {
    if (f.startsWith('pending-incident.superseded-') && f.endsWith('.json')) rmSync(join(guardDir(), f), { force: true })
  }
  writePending('first-kind', 'r1')
  writePending('second-kind', 'r2')
  const superseded = (existsSync(guardDir()) ? readDirSafe(guardDir()) : [])
    .filter((f) => f.startsWith('pending-incident.superseded-') && f.endsWith('.json'))
  check('REG MIN-8: old pending marker archived', superseded.length === 1, superseded.join(','))
  check('REG MIN-8: current marker is the newest', readPending()?.kind === 'second-kind')
  resolveIncidentMarker()
}

// REG MIN-13: the resolved-incident file name and its recorded time share one
// time source.
{
  writePending('time-kind', 'r3')
  resolveIncidentMarker()
  const files = readDirSafe(guardDir()).filter((f) => f.startsWith('resolved-incident-') && f.endsWith('.json'))
  const newest = files.sort().at(-1)
  const body = JSON.parse(readFileSync(join(guardDir(), newest), 'utf8'))
  const fileTs = Number(newest.match(/resolved-incident-(\d+)\.json/)[1])
  check('REG MIN-13: filename timestamp == recorded resolvedAt', newest !== undefined && body.resolvedAt !== undefined && fileTs === Date.parse(body.resolvedAt),
    `file=${fileTs} resolvedAt=${body?.resolvedAt}`)
}

// REG MIN-9: guard/config.json with a UTF-8 BOM (PowerShell 5.1) still parses.
{
  const cfg = JSON.stringify({ keepSnapshots: 5, port: 3999 }, null, 2)
  writeFileSync(guardConfigPath(), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cfg)]))
  const got = readGuardConfig()
  check('REG MIN-9: BOM-prefixed config parses', got.keepSnapshots === 5 && got.port === 3999,
    JSON.stringify(got))
}

// REG MIN-1: keep 0 clamps to the minimum (2), not the default (10);
// non-numeric input still falls back to the default.
{
  check('REG MIN-1: keep 0 clamps to 2', setKeepSnapshots(0) === 2)
  check('REG MIN-1: keep 0 persisted', readGuardConfig().keepSnapshots === 2)
  check('REG MIN-1: keep "abc" falls back to default', setKeepSnapshots('abc') === 10)
  check('REG MIN-1: keep 7 kept as-is', setKeepSnapshots(7) === 7)
  setKeepSnapshots(100) // leave the throwaway home generous for the rest
}

// REG MIN-6: a same-millisecond stamp collision never overwrites an existing
// snapshot directory.
{
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  for (const ms of [p(d.getMilliseconds(), 3), p((d.getMilliseconds() + 1) % 1000, 3)]) {
    mkdirSync(join(rollbacksWeb, `${base}-${ms}`), { recursive: true })
  }
  const r = snapshotProfile('web', { tag: 'collision', force: true })
  check('REG MIN-6: collision yields a fresh directory', Boolean(r.stamp) && r.stamp !== `${base}-${p(d.getMilliseconds(), 3)}`)
  check('REG MIN-6: pre-created colliding directories survive',
    existsSync(join(rollbacksWeb, `${base}-${p(d.getMilliseconds(), 3)}`)))
  // REG MIN-6 (R2): the empty baits above can sort ABOVE the real newest
  // snapshot (e.g. bait "-579" > created "-578-1"), so newest/good resolution
  // must never hand back a directory without a manifest (ghost from a
  // crashed snapshot run in production would otherwise shadow real snapshots).
  const goodDir = resolveSnapshotDir('web', { good: true })
  check('REG MIN-6: "good" resolution skips manifest-less dirs',
    goodDir === null || existsSync(join(goodDir, 'manifest.json')), goodDir ?? '(null)')
  const newestDir = resolveSnapshotDir('web', {})
  check('REG MIN-6: newest resolution skips manifest-less dirs',
    newestDir === null || existsSync(join(newestDir, 'manifest.json')), newestDir ?? '(null)')
}

// REG MIN-19: when pnpm is found on PATH, the manifest records an absolute
// path (the documented contract), not the bare name.
{
  const snaps = listSnapshots('web')
  // listSnapshots intentionally shows every on-disk directory (including the
  // empty MIN-6 collision baits, which can sort above the newest real
  // snapshot); read the manifest of the first listed snapshot that has one.
  const target = snaps.find((s) => existsSync(join(rollbacksWeb, s.stamp, 'manifest.json'))) ?? snaps[0]
  const m = JSON.parse(readFileSync(join(rollbacksWeb, target.stamp, 'manifest.json'), 'utf8'))
  if (typeof m.pnpm === 'string' && m.pnpm !== 'pnpm') {
    check('REG MIN-19: manifest.pnpm is an absolute path', m.pnpm.includes(':') || m.pnpm.startsWith('/'), m.pnpm)
  } else {
    check('REG MIN-19: manifest.pnpm absent or bare (pnpm not on this PATH) — skipped', true, `pnpm=${m.pnpm ?? '(none)'}`)
  }
}

function readDirSafe(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

// --- cleanup
rmSync(tmp, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exitCode = failures === 0 ? 0 : 1
