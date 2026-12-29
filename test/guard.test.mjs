import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { parse } from 'yaml'
import { guardEnabled, setGuard } from '../src/guard-config.js'
import { plugin } from '../src/source.js'
import { component, disabledBundle, fixture, workspace } from './fixture.mjs'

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
  const run = (args, approval) => promisify(execFile)('pnpm', args, {
    env: approval ? { ...env, DSH_REINSTALL_ALLOW_CONFLICT: approval } : env, cwd: dir,
  })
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
  await disabledBundle(bundle, workspace, [component])
  const original = await stat(user)
  await add(base)
  await setGuard(dir, true, artifact, run)
  assert.ok(await guardEnabled(dir))
  const snapshot = () => Promise.all([lock, join(dir, 'package.json')].map(path => readFile(path)))
  const before = await snapshot()
  const rejected = error => {
    const text = error.stdout + error.stderr
    return [component, workspace, 'DSH_REINSTALL_ALLOW_CONFLICT='].every(value => text.includes(value))
  }
  await assert.rejects(add(bundle, file), rejected)
  assert.deepEqual(await snapshot(), before)
  assert.match((await add(bundle)).stdout, /custom hook/)
  const bundled = await snapshot()
  await assert.rejects(add(file), rejected)
  await assert.rejects(add('copy@file:' + file), rejected)
  await assert.rejects(add('file:' + file + '.contents/package'), rejected)
  await assert.rejects(add('linked@link:' + file + '.contents/package'), rejected)
  assert.deepEqual(await snapshot(), bundled)
  await assert.rejects(stat(join(dir, 'node_modules', component)), { code: 'ENOENT' })
  await run(['install', '--offline', '--frozen-lockfile', '--ignore-scripts'])
  // 同名同版本覆盖后，旧凭证只能得到新一轮提示。真正放行后移除副本，再重放相同请求仍应被拒绝。
  const command = ['add', '--ignore-scripts', '--offline', file]
  async function challenge(prior) {
    let id
    await assert.rejects(run(command, prior), error => {
      id = /DSH_REINSTALL_ALLOW_CONFLICT=([0-9a-f-]+)/.exec(error.stdout + error.stderr)?.[1]
      return !!id && rejected(error)
    })
    return id
  }
  const first = await challenge()
  await fixture(file, 'changed', { packageName: component })
  const second = await challenge(first)
  await run(command, second)
  assert.deepEqual(await readFile(join(dir, 'node_modules', component, 'host.js')),
    await readFile(file + '.contents/package/host.js'))
  await run(['remove', component, '--config.offline=true', '--config.ignore-scripts=true'])
  await assert.rejects(run(command, second), rejected)
  await setGuard(dir, false, artifact, run)
  assert.equal(await readFile(settings, 'utf8'), config)
  assert.equal((await stat(user)).ctimeMs, original.ctimeMs)
  assert.match((await add(file)).stdout, /custom hook/)
  assert.ok((await stat(join(dir, 'node_modules', component))).isDirectory())
})
