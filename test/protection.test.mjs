import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { extract } from 'tar'
import { preference, protectionMode } from '../src/conflict-approval.js'
import { profileConflicts } from '../src/conflicts.js'
import { guardEnabled } from '../src/guard-config.js'
import { protection } from '../src/protection.js'
import { plugin } from '../src/source.js'
import { component, disabledBundle, fixture, workspace } from './fixture.mjs'

const offline = 'ERR_PNPM_NO_OFFLINE_META'
const initialLock = "lockfileVersion: '9.0'\n"
const settings = 'nodeLinker: hoisted\nautoInstallPeers: false\n'

/** 使用实际的登记和回退流程，只有 DSH 写锁与 pnpm 结果由测试控制。 */
async function profile(t) {
  await mkdir('.runtime', { recursive: true })
  const root = await mkdtemp(resolve('.runtime/protection-'))
  const dir = join(root, 'profile')
  const lock = join(dir, 'pnpm-lock.yaml')
  const config = join(dir, 'pnpm-workspace.yaml')
  const artifact = join(root, 'guard.mjs')
  let dispose
  t.after(async () => {
    dispose?.()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(dir)
  await writeFile(join(dir, 'package.json'), '{"private":true}')
  await writeFile(artifact, 'export const hooks = {}\n')
  await writeFile(config, settings)
  await writeFile(lock, initialLock)
  const manager = {
    async change(operation) {
      try {
        await operation({})
        return { application: 'applied' }
      } catch (error) {
        return { application: 'failed', error: { diagnostic: error.message } }
      }
    },
    async runPnpm() {
      await writeFile(lock, 'partial')
      return { exitCode: 1, output: offline }
    },
  }
  function start() {
    dispose?.()
    return protection({
      profileContext: { dir, installAnchor: join(root, 'package.json') },
      pluginManager: manager,
      effect(setup) { dispose = setup() },
    }, dir, artifact)
  }
  return { root, dir, lock, config, manager, start }
}

test('首次登记缺离线元数据时回退 pnpm 文件，Web 保留默认询问，恢复后可重新登记', async t => {
  const { dir, lock, config, manager, start } = await profile(t)
  const guard = start()
  const status = await guard.status()
  assert.equal(status.mode, 'ask')
  assert.equal(await guard.mode(), 'ask')
  assert.equal(status.registered, false)
  assert.match(status.protectionError, /ERR_PNPM_NO_OFFLINE_META/)
  assert.equal(await guardEnabled(dir), false)
  assert.equal(await readFile(lock, 'utf8'), initialLock)
  assert.equal(await readFile(config, 'utf8'), settings)

  manager.runPnpm = async args => {
    if (args.includes('--no-frozen-lockfile')) await writeFile(lock, initialLock + 'pnpmfileChecksum: active\n')
    return { exitCode: 0 }
  }
  const recovered = await start().status()
  assert.equal(recovered.mode, 'ask')
  assert.equal(recovered.registered, true)
  assert.equal(recovered.protectionError, undefined)
  assert.equal(await guardEnabled(dir), true)
})

test('登记持续失败时仍能保存始终阻止和关闭，重启后遵守明确选择', async t => {
  const { dir, manager, start } = await profile(t)
  let guard = start()
  await guard.select('block')
  assert.equal(await guard.mode(), 'block')
  assert.equal(await protectionMode(dir), 'block')
  guard = start()
  const status = await guard.status()
  assert.equal(status.mode, 'block')
  assert.equal(status.registered, false)
  assert.match(status.protectionError, /ERR_PNPM_NO_OFFLINE_META/)

  await guard.select('off')
  assert.equal(await protectionMode(dir), 'off')
  manager.runPnpm = t.mock.fn(assert.fail)
  const disabled = await start().status()
  assert.equal(disabled.mode, 'off')
  assert.equal(disabled.registered, false)
  assert.equal(disabled.protectionError, undefined)
  assert.equal(manager.runPnpm.mock.callCount(), 0)
})

test('pnpm 登记失败仍能发现内置组合包与待装归档的插件行冲突', async t => {
  const { root, dir, start } = await profile(t)
  const bundle = join(root, 'node_modules', workspace)
  const archive = join(root, 'bundle.tgz')
  const incoming = join(root, 'dsh-extra.tgz')
  await mkdir(bundle, { recursive: true })
  await disabledBundle(archive, workspace, [component])
  await extract({ file: archive, cwd: bundle, strip: 1 })
  await fixture(incoming, 'local', { packageName: component })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [workspace] } } }))
  const status = await start().status()
  assert.equal(status.registered, false)
  assert.match(status.protectionError, /ERR_PNPM_NO_OFFLINE_META/)
  assert.deepEqual(await profileConflicts(dir, incoming), [{ component, rowId: component, providers: [component, workspace] }])
})

test('登记仍在等待 pnpm 时，右键入口已能读取保存的 Web 模式', { timeout: 5000 }, async t => {
  const { dir, manager, start } = await profile(t)
  await mkdir(join(dir, plugin))
  await writeFile(preference(dir), JSON.stringify({ mode: 'block' }))
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  manager.runPnpm = async () => {
    started.resolve(true)
    return release.promise
  }
  const guard = start()
  try {
    assert.equal(await Promise.race([started.promise, guard.status()]), true)
    assert.equal(await guard.mode(), 'block')
  } finally {
    release.resolve({ exitCode: 1, output: offline })
  }
  assert.equal((await guard.status()).registered, false)
})

test('已登记后撤销失败仍保留保护和原有偏好，可以再次关闭', async t => {
  const { dir, lock, manager, start } = await profile(t)
  const fail = manager.runPnpm
  manager.runPnpm = async args => {
    if (args.includes('--no-frozen-lockfile')) await writeFile(lock, initialLock + 'pnpmfileChecksum: active\n')
    return { exitCode: 0 }
  }
  const guard = start()
  await guard.select('block')
  assert.equal((await guard.status()).registered, true)
  const success = manager.runPnpm
  manager.runPnpm = fail
  await guard.select('off')
  const active = await guard.status()
  assert.equal(active.registered, true)
  assert.equal(active.mode, 'block')
  assert.match(active.protectionError, /ERR_PNPM_NO_OFFLINE_META/)
  assert.equal(await protectionMode(dir), 'block')
  assert.equal(await guardEnabled(dir), true)
  manager.runPnpm = success
  await guard.select('off')
  assert.equal(await guardEnabled(dir), false)
  assert.equal((await guard.status()).mode, 'off')
})
