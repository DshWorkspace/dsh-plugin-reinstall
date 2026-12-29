import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { create, extract } from 'tar'
import { reinstall } from '../src/reinstall.js'
import { componentTarget } from '../src/workspace.js'
import { disabledBundle, fixture } from './fixture.mjs'

const bundle = '@tools/suite'
const component = 'example-tree'

/** 使用真实安装目录与归档，只控制管理器的来源、解析结果和激活成败。 */
async function profile(t) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(resolve('.runtime/dsh-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'node_modules', bundle)
  const target = join(root, 'node_modules', component)
  const file = join(dir, 'renamed.tgz')
  const source = 'file:' + file
  const archive = join(dir, 'original.tgz')
  const ownerSource = 'file:' + archive
  await mkdir(root, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { [bundle]: 'file:./original.tgz' } }))
  await disabledBundle(archive, bundle, [component])
  await extract({ file: archive, cwd: root, strip: 1 })
  await fixture(file, 'after', { packageName: component })
  const owner = { name: bundle, installed: true, removable: true, availability: 'profile', source: ownerSource,
    enabled: true, rows: [{ rowId: component, moduleName: component, entryId: 'include:' + component }] }
  const resolver = {
    resolution: { bundlePlugins: [{ name: component, bundleDir: root }] },
    packageOf: () => ({ name: component, dir: target }),
  }
  const manager = {
    ownerContext: { get: () => resolver },
    listBundles: () => [owner],
    listPlugins: () => [{ ...owner.rows[0], enabled: true, patchId: component }],
    async change(operation) {
      const change = { application: 'applied' }
      try { await operation(change) } catch (error) {
        return { application: 'failed', error: { diagnostic: error.message } }
      }
      return change
    },
    configure: action => action(),
    publishAndReload: ids => { assert.deepEqual(ids, [component]); return {} },
    runPnpm: assert.fail,
  }
  const ctx = { pluginManager: manager, profileContext: { dir } }
  const update = signal => reinstall(ctx, component, source, undefined, ownerSource, signal)
  const inspect = () => componentTarget(ctx, source)
  const repack = () => create({ file, cwd: file + '.contents', gzip: true }, ['package'])
  return { dir, root, target, file, owner, manager, resolver, update, inspect, repack }
}

test('预检后在锁内重查来源、包名和实际解析目录，拒绝冒名与共享目录', async t => {
  const { dir, target, file, owner, resolver, update, inspect } = await profile(t)
  const original = await readFile(join(target, 'host.js'))
  assert.deepEqual(await inspect(), { name: component, owner: bundle, ownerSource: owner.source })
  for (const field of [{ source: 'file:/other.tgz' }, { source: '1.0.0' }, { readOnlyReason: 'management-required' }]) {
    const before = { readOnlyReason: undefined, ...owner }
    Object.assign(owner, field)
    assert.equal((await update()).status, 'unchanged')
    Object.assign(owner, before)
  }
  assert.equal((await inspect()).name, component)
  await fixture(file, 'wrong', { packageName: 'other' })
  assert.equal((await update()).status, 'unchanged')
  await fixture(file, 'new', { packageName: component })
  resolver.resolution.bundlePlugins[0].bundleDir = dir
  assert.equal((await update()).status, 'unchanged')
  resolver.resolution.bundlePlugins[0].bundleDir = join(dir, 'node_modules', bundle)
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { [bundle]: owner.source, [component]: '1.0.0' } }))
  assert.equal(await inspect(), undefined)
  assert.equal((await update()).status, 'unchanged')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { [bundle]: owner.source } }))
  const shared = join(dir, 'shared')
  await rename(target, shared)
  await symlink(shared, target, 'dir')
  assert.equal((await update()).status, 'unchanged')
  assert.deepEqual(await readFile(join(shared, 'host.js')), original)
})

test('普通组合包、只共享依赖、含多行补丁的子包均交回原生安装判重', async t => {
  const { root, target, inspect, update } = await profile(t)
  const host = join(target, 'host.js')
  const before = await readFile(host)
  for (const [file, text] of [
    [join(root, 'package.json'), JSON.stringify({ ...JSON.parse(await readFile(join(root, 'package.json'))), bundleDependencies: [] })],
    [join(root, 'cordis.patch.yml'), '- id: ' + component + '\n  disabled: false\n'],
    [join(target, 'cordis.patch.yml'), '- insert:\n    - id: ' + component + '\n      name: ' + component + '\n    - id: other\n      name: other\n'],
  ]) {
    const saved = await readFile(file)
    await writeFile(file, text)
    assert.equal(await inspect(), undefined)
    assert.equal((await update()).status, 'unchanged')
    assert.deepEqual(await readFile(host), before)
    await writeFile(file, saved)
  }
})

test('另一个停用组合包或顶层别名同时提供同一组件时不得替换', async t => {
  const { dir, target, owner, inspect, update } = await profile(t)
  const host = join(target, 'host.js')
  const before = await readFile(host)
  const archive = join(dir, 'another.tgz')
  const dependency = join(dir, 'node_modules/another')
  await mkdir(dependency)
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { [bundle]: owner.source, another: 'file:' + archive } }))
  for (const pack of [
    () => disabledBundle(archive, 'another', [component]),
    () => fixture(archive, 'alias', { packageName: component, row: 'different-id' }),
  ]) {
    await pack()
    await extract({ file: archive, cwd: dependency, strip: 1 })
    assert.equal(await inspect(), undefined)
    assert.equal((await update()).status, 'unchanged')
    assert.deepEqual(await readFile(host), before)
  }
})

test('禁止归档携带链接和依赖目录，安装脚本或入口变化提示重打总包', async t => {
  const { target, file, update, repack } = await profile(t)
  const staged = file + '.contents/package'
  const original = await readFile(join(target, 'client.js'))
  const link = join(staged, 'link')
  await symlink(join(target, 'client.js'), link)
  await repack()
  assert.equal((await update()).status, 'unchanged')
  await rm(link)
  const nested = join(staged, 'node_modules')
  await mkdir(nested)
  await writeFile(join(nested, 'private.js'), 'new')
  await repack()
  const bundled = await update()
  assert.equal(bundled.status, 'unchanged')
  assert.equal(bundled.rebuild, true)
  await rm(nested, { recursive: true })
  const manifest = join(staged, 'package.json')
  const before = JSON.parse(await readFile(manifest))
  for (const changes of [{ exports: { '.': './client.js' } }, { scripts: { postinstall: 'example' } }, { dsh: {} }]) {
    await writeFile(manifest, JSON.stringify({ ...before, ...changes }))
    await repack()
    const result = await update()
    assert.equal(result.status, 'unchanged')
    assert.equal(result.rebuild, true)
  }
  assert.deepEqual(await readFile(join(target, 'client.js')), original)
})

test('同一安装树增删资源时保留嵌套依赖，恢复不完整时保留更新前的组件', async t => {
  const { file, target, update, manager, repack } = await profile(t)
  const deps = join(target, 'node_modules')
  const dependency = join(deps, 'shared.js')
  await mkdir(deps)
  await writeFile(dependency, 'original')
  const initial = await stat(dependency)
  await writeFile(join(target, 'obsolete'), 'old')
  const asset = join(file + '.contents/package', 'asset')
  await writeFile(asset, 'new')
  await repack()
  const installed = await update()
  assert.equal(installed.status, 'applied')
  assert.equal(installed.owner, bundle)
  assert.equal(await readFile(join(target, 'asset'), 'utf8'), 'new')
  await assert.rejects(stat(join(target, 'obsolete')), { code: 'ENOENT' })
  await rm(asset)
  await repack()
  manager.publishAndReload = () => { throw new Error('cannot activate') }
  const result = await update()
  assert.equal(result.status, 'recoveryFailed')
  const saved = join(result.backupPath, 'node_modules', component)
  assert.equal(await readFile(join(saved, 'asset'), 'utf8'), 'new')
  assert.equal(await readFile(join(target, 'asset'), 'utf8'), 'new')
  assert.ok(!(await readdir(saved)).includes('node_modules'))
  assert.equal((await stat(dependency)).ctimeMs, initial.ctimeMs)
  assert.equal(await readFile(dependency, 'utf8'), 'original')
})

test('CLI 在等待 HMR 时断开不再写入，开始写入后仍完成应用', async t => {
  const { manager, target, update } = await profile(t)
  const host = join(target, 'host.js')
  const before = await readFile(host)
  const first = new AbortController()
  manager.configure = action => { first.abort(); return action() }
  assert.equal((await update(first.signal)).status, 'unchanged')
  assert.deepEqual(await readFile(host), before)
  const second = new AbortController()
  manager.publishAndReload = () => { second.abort(); return {} }
  assert.equal((await update(second.signal)).status, 'applied')
  assert.notDeepEqual(await readFile(host), before)
})
