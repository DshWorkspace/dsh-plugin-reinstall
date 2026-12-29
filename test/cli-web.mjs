import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { plugin } from '../src/source.js'
import { component, fixture, name, shellPath } from './fixture.mjs'

const run = promisify(execFile)
const flags = ['--offline', '--ignore-scripts']
const add = file => ['plugin', '--profile', 'web', 'add', file, ...flags]
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' })

/** 只接受实际命令的非零退出，超时、找不到程序或进程被终止都属于测试失败。 */
async function rejected(command, reason) {
  await assert.rejects(command, error => {
    assert.ok(Number.isInteger(error.code) && error.code !== 0 && !error.killed, error.message)
    if (reason) assert.match(error.stdout + error.stderr, reason)
    return true
  })
}

async function nativeInstall(page, file) {
  const button = label => page.getByRole('button', { name: label, exact: true })
  if (!await button('Add plugin').isVisible()) await button('Back to plugins').click()
  await button('Add plugin').click()
  await page.getByRole('textbox', { name: 'Package name or address' }).fill(file)
  await button('Install').click()
  const failure = page.locator('[data-install-phase="failed"]')
  await failure.getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await button('Show install details').click()
  // 文件名不含组件名，确保详情展示了来自安装器的冲突原因。
  await failure.getByText(new RegExp(component)).first().waitFor()
  await page.keyboard.press('Escape')
  await failure.waitFor({ state: 'hidden' })
}

/** 在外部进程模拟继承入口目录的 shell。原始 dsh 和 pnpm 始终保留未经包装的 PATH。 */
export async function testCli({ env, profile, dsh, artifact, archive, bundle, open, stop, check, terminalIds, begin, finish }) {
  const directory = join(env.DSH_HOME, 'dsh-output')
  await mkdir(directory)
  const file = join(directory, '测试 package.tgz')
  const entry = join(profile, plugin, 'bin')
  const binary = join(entry, 'dsh')
  const wrapped = { ...env, PATH: entry + delimiter + env.PATH }
  const cli = (args, environment = wrapped) => run('dsh', args, { cwd: directory, env: environment, timeout: 30000 })
  const pnpm = () => run('pnpm', ['add', file, ...flags], { cwd: profile, env, timeout: 30000 })
  const installed = id => join(profile, 'node_modules', id, 'package.json')
  let page = await open()
  const shellCommand = () => page.evaluate(async path => (await fetch(path)).text(), shellPath)
  const originalCommand = bundle && await shellCommand()
  const toggle = checked => page.getByRole('switch', { name: 'Command-line component updates', exact: true, checked })
  await toggle(false).waitFor()
  assert.equal(await toggle().count(), 1)
  await absent(binary)
  await toggle(false).click()
  await toggle(true).waitFor({ timeout: 30000 })
  assert.ok((await lstat(binary)).mode & 0o100)
  if (!bundle) {
    await fixture(file, 'unrelated')
    await cli(add('./测试 package.tgz'))
    assert.equal(JSON.parse(await readFile(installed(name))).name, name)
    console.log('单装时在重装器详情启用，原命令从当前工作目录安装无关包通过')
  } else {
    assert.equal(await shellCommand(), binary)
    const lock = join(profile, 'pnpm-lock.yaml')
    const manifest = join(profile, 'package.json')
    const original = await readFile(archive)
    const locked = await readFile(lock)
    const before = await readFile(manifest)
    const unchanged = async () => {
      await absent(join(profile, 'node_modules', component))
      assert.deepEqual(await readFile(manifest), before)
      assert.deepEqual(await readFile(lock), locked)
      assert.deepEqual(await readFile(archive), original)
    }
    const pack = (marker, options) => fixture(file, marker, { packageName: component, ...options })
    await check('first')
    const terminal = await terminalIds()
    await cli(add(artifact))
    assert.equal(await shellCommand(), binary)
    await pack('first', { client: 'cli-ui' })
    await cli(add('./测试 package.tgz'))
    await check('first', 'cli-ui')
    await pack('cli-host', { client: 'cli-ui' })
    await cli(['plugin', '--profile=web', 'add', 'file:' + file, ...flags])
    await check('cli-host', 'cli-ui')
    await pack('incompatible', { dependencies: { missing: '1.0.0' } })
    await rejected(cli(add(file)), /重打|重新打包|rebuild/i)
    await pack('broken', { fail: true })
    await rejected(cli(add(file)))
    await check('cli-host', 'cli-ui')
    await unchanged()
    assert.deepEqual(await terminalIds(), terminal)
    console.log('命令行连续更新 Client 与 Host、依赖变化拒绝、启动失败回退和无关终端保持运行通过')

    await pack('duplicate')
    const other = join(env.DSH_HOME, 'other')
    await rejected(cli(add(file), { ...wrapped, DSH_HOME: other }))
    await absent(join(other, 'profiles/web/node_modules', component))
    await check('cli-host', 'cli-ui')
    await rejected(run(dsh, add(file), { cwd: directory, env, timeout: 30000 }), /dsh-fixes/)
    await unchanged()
    await rejected(pnpm(), /dsh-fixes/)
    await unchanged()
    await nativeInstall(page, file)
    await unchanged()
    assert.deepEqual(await terminalIds(), terminal)
    console.log('原始 dsh、pnpm 及原生安装向导拒绝重复安装通过')

    await stop()
    await rejected(cli(add(file)))
    await rejected(pnpm(), /dsh-fixes/)
    await unchanged()
    page = await open()
    await toggle(true).waitFor()
    assert.equal(await shellCommand(), binary)
    await check('cli-host', 'cli-ui')
    await writeFile(join(env.DSH_HOME, 'slow-reinstaller'), '')
    await begin()
    await finish()
    await check('first')
    await toggle(true).waitFor()
    console.log('Host 离线保护、重启保留开关和组件、重装原总包还原通过')

    // 在临时 Profile 的测试归档内制造启动失败。保护启用时原锁文件必须仍能冻结恢复。
    await bundle('failed', 'sample')
    await begin()
    const restored = 'Reinstall failed. Original installation restored.'
    const dialog = page.locator('[role="dialog"][aria-modal="true"]')
    await dialog.getByText(restored, { exact: true }).waitFor({ timeout: 30000 })
    await dialog.getByRole('button', { name: 'Show install details' }).click()
    await dialog.getByText(/pnpm install --frozen-lockfile/).first().waitFor()
    await finish(restored)
    await check('first')
    await writeFile(archive, original)
    await toggle(true).waitFor()
    await pack('after-recovery')
    await cli(add(file))
    await check('after-recovery')
    await unchanged()
    console.log('开启保护时整包启动失败，冻结回退后命令仍能更新组件通过')
  }

  await toggle(true).click()
  await toggle(false).waitFor({ timeout: 30000 })
  await absent(binary)
  if (bundle) {
    assert.equal(await shellCommand(), originalCommand)
    await stop()
    await pnpm()
    assert.equal(JSON.parse(await readFile(installed(component))).name, component)
  }
  console.log('关闭开关撤销命令入口和保护通过')
}
