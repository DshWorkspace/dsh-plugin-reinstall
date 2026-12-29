import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { create } from 'tar'
import { parse } from 'yaml'
import { guardEnabled, setGuard } from '../src/guard-config.js'
import { hooks } from '../src/guard.js'
import { plugin } from '../src/source.js'
import { component, fixture, workspace } from './fixture.mjs'

const config = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n'
async function profile(t) {
  await mkdir('.runtime', { recursive: true })
  const home = await mkdtemp(resolve('.runtime/guard-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'profile')
  const data = join(dir, plugin)
  const artifact = join(home, 'guard.mjs')
  const settings = join(dir, 'pnpm-workspace.yaml')
  const lock = join(dir, 'pnpm-lock.yaml')
  await mkdir(data, { recursive: true })
  await writeFile(join(dir, 'package.json'), '{"name":"dsh-profile-web","private":true,"dependencies":{}}')
  await writeFile(settings, config)
  await writeFile(artifact, `export { hooks } from '${new URL('../src/guard.js', import.meta.url).href}'\n`)
  return { dir, data, artifact, home, settings, lock }
}

test('按真实顶层包名检查新增冲突，放行传递依赖、既有冲突和移除操作', () => {
  const owner = 'file:../bundle.tgz'
  const lock = {
    importers: { '.': { dependencies: { [workspace]: owner } } },
    packages: {
      [workspace + '@' + owner]: { resolution: { tarball: owner }, bundledDependencies: [component] },
      [component + '@1.0.0']: {},
    },
  }
  const { dependencies } = lock.importers['.']
  hooks.preResolution({ wantedLockfile: lock })
  assert.equal(hooks.afterAllResolved(lock), lock)
  dependencies.other = component + '@1.0.0'
  assert.throws(() => hooks.afterAllResolved(lock), /dsh-fixes/)
  hooks.preResolution({ wantedLockfile: lock })
  dependencies.newPlugin = '2.0.0'
  assert.equal(hooks.afterAllResolved(lock), lock)
  delete dependencies[workspace]
  assert.equal(hooks.afterAllResolved(lock), lock)
})

test('保留显式钩子、后续脚本审批和新入口，仅在保护脚本改变时同步', async t => {
  const { dir, artifact, settings, lock, data } = await profile(t)
  await writeFile(settings, config + 'pnpmfile: [./before.cjs]\n')
  await writeFile(lock, 'lockfileVersion: 9\npnpmfileChecksum: initial\n')
  let count = 0
  const run = async args => {
    for (const flag of ['--offline', '--ignore-scripts', '--lockfile-only']) assert.ok(args.includes(flag))
    if (args.includes('--no-frozen-lockfile')) await writeFile(lock, 'lockfileVersion: 9\npnpmfileChecksum: ' + ++count + '\n')
  }
  await setGuard(dir, true, artifact, run)
  await setGuard(dir, true, artifact, assert.fail)
  await appendFile(artifact, '// new\n')
  await setGuard(dir, true, artifact, run)
  assert.equal(count, 2)
  assert.deepEqual(await readFile(join(data, 'guard.mjs')), await readFile(artifact))
  const cfg = parse(await readFile(settings, 'utf8'))
  cfg.pnpmfile.push('./after.mjs')
  cfg.allowBuilds = { sample: true }
  await writeFile(settings, JSON.stringify(cfg))
  await setGuard(dir, false, artifact, run)
  const result = parse(await readFile(settings, 'utf8'))
  assert.deepEqual(result.pnpmfile, ['./before.cjs', './after.mjs'])
  assert.deepEqual(result.allowBuilds, cfg.allowBuilds)
  assert.deepEqual(await readdir(data), [])
})

test('依赖变动或冻结验证失败时还原配置和原锁，不接管已有陌生文件', async t => {
  const { dir, artifact, settings, lock, data } = await profile(t)
  const initial = 'lockfileVersion: 9\n'
  await writeFile(lock, initial)
  for (const extra of ['packages: {extra: {}}\n', '']) {
    await assert.rejects(setGuard(dir, true, artifact, async args => {
      if (args.includes('--frozen-lockfile')) throw new Error('frozen check failed')
      await writeFile(lock, initial + 'pnpmfileChecksum: new\n' + extra)
    }), extra ? /依赖解析/ : /frozen check failed/)
    assert.equal(await readFile(lock, 'utf8'), initial)
    assert.equal(await readFile(settings, 'utf8'), config)
    assert.equal(await guardEnabled(dir), false)
    assert.deepEqual(await readdir(data), [])
  }
  const file = join(data, 'guard.mjs')
  await writeFile(file, 'existing')
  await assert.rejects(setGuard(dir, true, artifact, assert.fail), /归属/)
  assert.equal(await readFile(file, 'utf8'), 'existing')
})

test('撤销失败时保留保护，成功撤销时还原原有单脚本入口和注释', async t => {
  const { dir, artifact, settings, lock } = await profile(t)
  const initial = config + 'pnpmfile: ./local.cjs # owner\n'
  await writeFile(settings, initial)
  await writeFile(lock, 'pnpmfileChecksum: previous\n')
  const sync = async () => writeFile(lock, 'pnpmfileChecksum: active\n')
  await setGuard(dir, true, artifact, sync)
  const active = await readFile(settings, 'utf8')
  await assert.rejects(setGuard(dir, false, artifact, async () => {
    await writeFile(lock, 'invalid')
    throw new Error('offline failure')
  }), /offline failure/)
  assert.equal(await guardEnabled(dir), true)
  assert.equal(await readFile(lock, 'utf8'), 'pnpmfileChecksum: active\n')
  assert.equal(await readFile(settings, 'utf8'), active)
  await setGuard(dir, false, artifact, async () => writeFile(lock, 'pnpmfileChecksum: previous\n'))
  assert.equal(await readFile(settings, 'utf8'), initial)
})

test('离线 pnpm 拒绝同批添加与改名归档，保留默认钩子并支持冻结安装和撤销', async t => {
  const { dir, artifact, home, settings, lock } = await profile(t)
  const env = { PATH: process.env.PATH, HOME: home, CI: '1', TMPDIR: home, PNPM_HOME: join(home, 'pnpm'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data') }
  const run = args => promisify(execFile)('pnpm', args, { env, cwd: dir })
  const version = await run(['--version']).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!version?.stdout.startsWith('11.')) return t.skip('需要 pnpm 11')
  const add = (...files) => run(['add', '--ignore-scripts', '--offline', ...files])
  const user = join(dir, '.pnpmfile.mjs')
  await writeFile(user, "export const hooks = { afterAllResolved: lock => { console.log('custom hook'); return lock } }")
  await writeFile(join(dir, '.pnpmfile.cjs'), "throw new Error('only .mjs should run')")
  const bundle = join(home, 'local.tgz')
  const file = join(home, 'renamed.tgz')
  const base = join(home, 'base.tgz')
  await fixture(base, 'base')
  await fixture(file, 'component', { packageName: component })
  const root = join(home, 'package')
  await mkdir(join(root, 'node_modules', component), { recursive: true })
  await writeFile(join(root, 'node_modules', component, 'package.json'), JSON.stringify({ name: component, version: '1.0.0' }))
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: workspace, version: '1.0.0', dependencies: { [component]: '1.0.0' }, bundleDependencies: [component],
  }))
  await create({ cwd: home, file: bundle, gzip: true }, ['package'])
  const original = await stat(user)
  await add(base)
  await setGuard(dir, true, artifact, run)
  assert.ok(await guardEnabled(dir))
  const snapshot = () => Promise.all([lock, join(dir, 'package.json')].map(path => readFile(path)))
  const before = await snapshot()
  const rejected = error => /dsh-fixes.*作为插件安装/.test(error.stdout + error.stderr)
  await assert.rejects(add(bundle, file), rejected)
  assert.deepEqual(await snapshot(), before)
  assert.match((await add(bundle)).stdout, /custom hook/)
  const bundled = await snapshot()
  await assert.rejects(add(file), rejected)
  await assert.rejects(add('copy@file:' + file), rejected)
  assert.deepEqual(await snapshot(), bundled)
  await assert.rejects(stat(join(dir, 'node_modules', component)), { code: 'ENOENT' })
  await run(['install', '--offline', '--frozen-lockfile', '--ignore-scripts'])
  await setGuard(dir, false, artifact, run)
  assert.equal(await readFile(settings, 'utf8'), config)
  assert.equal((await stat(user)).ctimeMs, original.ctimeMs)
  assert.match((await add(file)).stdout, /custom hook/)
  assert.ok((await stat(join(dir, 'node_modules', component))).isDirectory())
})
