import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { create } from 'tar'
import { addedConflicts, archiveProvider, installedProvider, profileConflicts } from '../src/conflicts.js'
import { archiveIdentity } from '../src/archive.js'
import { hooks } from '../src/guard.js'
import { plugin } from '../src/source.js'

const component = '@example/editor'
const toolkit = 'tools'
const standalone = { name: component, insert: [{ id: 'editor', name: component }] }
const bundle = {
  name: toolkit,
  insert: [{ id: 'editor', name: component + '/main', disabled: true }],
  dependencies: { [component]: '1.0.0', shared: '2.0.0' },
}

async function profile(t, packages) {
  await mkdir('.runtime', { recursive: true })
  const dir = await mkdtemp(resolve('.runtime/conflicts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dependencies = {}
  for (const [alias, definition] of Object.entries(packages)) {
    await writePackage(join(dir, 'node_modules', alias), definition)
    dependencies[alias] = definition.name === alias ? '1.0.0' : 'npm:' + definition.name + '@1.0.0'
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies }))
  return dir
}

/** 与组合包一样通过多个文件声明插入行及独立覆盖。入口若被执行会使测试失败。 */
async function writePackage(dir, { name, insert = [], dependencies, overrides = [] }) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name, version: '1.0.0', dependencies, dsh: { bundle: { patch: ['./patch.yml', 'extra.yml'] } },
  }))
  await writeFile(join(dir, 'patch.yml'), JSON.stringify(overrides))
  await writeFile(join(dir, 'extra.yml'), JSON.stringify([{ insert }]))
  await writeFile(join(dir, 'index.js'), 'throw new Error("must not execute")')
}

async function pack(dir, pkg) {
  const file = join(dir, '任意文件名.tar.gz')
  await writePackage(join(dir, 'package'), pkg)
  await create({ cwd: dir, file, gzip: true }, ['package'])
  return file
}

test('普通组合包与独立包双向识别作用域子路径和停用行，顶层别名保持可定位', async t => {
  for (const [installed, next] of [[{ [toolkit]: bundle }, standalone], [{ [component]: standalone }, bundle]]) {
    const dir = await profile(t, installed)
    const file = await pack(dir, next)
    assert.deepEqual(await profileConflicts(dir, file), [{ component, rowId: 'editor', providers: [component, toolkit] }])
    const { name } = next
    assert.deepEqual(await archiveIdentity(file), {
      file, name, alias: name, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
    })
  }
  const dir = await profile(t, { alias: standalone, [toolkit]: bundle })
  assert.deepEqual(await profileConflicts(dir), [{ component, rowId: 'editor', providers: ['alias', toolkit] }])
  assert.deepEqual(await profileConflicts(dir, await pack(dir, bundle)), [])
})

test('只有明确提供的组件会与其顶层来源冲突，配置覆盖、共享依赖和多实例共用模块正常', async t => {
  const second = { ...bundle, name: 'another', insert: [{ id: 'alternate', name: component }] }
  const dir = await profile(t, {
    [toolkit]: bundle, another: second, shared: { name: 'shared' },
    overrides: { name: 'overrides', overrides: [{ id: 'editor', disabled: false }] },
  })
  assert.deepEqual(await profileConflicts(dir), [])
  assert.deepEqual(await profileConflicts(dir, await pack(dir, standalone)), [
    { component, rowId: '', providers: [component, 'another'] },
    { component, rowId: 'editor', providers: [component, toolkit] },
  ])
})

test('只报告新增的来源对，已有冲突不影响其他安装或移除', async t => {
  const dir = await profile(t, { old: bundle, more: { ...bundle, name: 'another' } })
  const installed = await Promise.all(['old', 'more'].map(alias => installedProvider(dir, alias)))
  assert.equal((await profileConflicts(dir)).length, 1)
  const third = await archiveProvider(await pack(dir, { ...bundle, name: 'third' }))
  assert.deepEqual(addedConflicts(installed, [...installed, third]).map(item => item.providers),
    [['more', 'third'], ['old', 'third']])
  assert.deepEqual(addedConflicts(installed, installed.slice(1)), [])
  const other = await pack(dir, { name: 'docs' })
  assert.deepEqual(await profileConflicts(dir, other), [])
})

test('分组内相同行 ID 即使模块不同也冲突，显式依赖的 npm 别名按真实名称判断', async t => {
  const dir = await profile(t, {
    custom: {
      name: 'custom', dependencies: { editorAlias: 'npm:' + component + '@1.0.0' },
      insert: [{ id: 'group', group: true, name: 'cordis:group', config: [
        { id: 'other', name: 'editorAlias/tools' }, { id: 'tool', name: './inline.js' },
      ] }],
    },
  })
  assert.deepEqual(await profileConflicts(dir, await pack(dir, standalone)), [
    { component, rowId: '', providers: [component, 'custom'] },
  ])
  const file = await pack(dir, { name: 'different', insert: [{ id: 'tool', name: 'other' }] })
  assert.deepEqual((await profileConflicts(dir, file)).map(item => item.rowId), ['tool'])
})

test('只计入实际选中的内置组合包，找不到安装锚点或停用后不猜测旧来源', async t => {
  const dir = await profile(t, {})
  const root = join(dir, 'installation')
  const selected = '@example/tools'
  const metadata = join(dir, plugin)
  const anchor = join(metadata, 'installation.json')
  await mkdir(metadata)
  await writePackage(join(root, 'node_modules', selected), { ...bundle, name: selected })
  await writeFile(anchor, JSON.stringify({ dir: root }))
  const file = await pack(dir, standalone)
  const incoming = await archiveProvider(file)
  assert.deepEqual(await profileConflicts(dir, incoming), [])
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [selected] } } }))
  assert.deepEqual(await profileConflicts(dir, incoming), [{ component, rowId: 'editor', providers: [component, selected] }])
  await writeFile(anchor, JSON.stringify({ dir: join(dir, 'missing') }))
  assert.deepEqual(await profileConflicts(dir, incoming), [])
})


test('pnpm 只知道新注册表来源的真实包名时仍识别别名，传递依赖不构成顶层冲突', async t => {
  const dir = await profile(t, { [toolkit]: bundle })
  await mkdir(join(dir, plugin))
  const lock = {
    importers: { '.': { dependencies: { [toolkit]: '1.0.0' } } },
    packages: { [toolkit + '@1.0.0']: {}, [component + '@1.0.0']: {} },
  }
  hooks.preResolution({ wantedLockfile: lock, lockfileDir: dir })
  lock.importers['.'].dependencies.unrelated = '2.0.0'
  assert.equal(await hooks.afterAllResolved(lock), lock)
  hooks.preResolution({ wantedLockfile: lock, lockfileDir: dir })
  lock.importers['.'].dependencies.alias = component + '@1.0.0'
  await assert.rejects(hooks.afterAllResolved(lock), /@example\/editor/)
})

test('归档被覆盖后不允许使用 pnpm 在解析前取得的旧完整性信息', async t => {
  const dir = await profile(t, {})
  const file = await pack(dir, standalone)
  const integrity = 'sha512-' + createHash('sha512').update(await readFile(file)).digest('base64')
  assert.equal((await archiveProvider(file, integrity)).name, component)
  await pack(dir, { name: component, insert: [{ id: 'new', name: component }] })
  await assert.rejects(archiveProvider(file, integrity), /changed during resolution/)
})
