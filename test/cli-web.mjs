import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { plugin } from '../src/source.js'
import { component, fixture, name, shellPath, workspace } from './fixture.mjs'
import { expectConflict, addPlugin, protectionMode } from './conflicts-web.mjs'

const run = promisify(execFile)
const flags = ['--offline', '--ignore-scripts']
const add = file => ['plugin', '--profile', 'web', 'add', file, ...flags]
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' })

/** 只接受实际命令的非零退出，超时、找不到程序或进程被终止都属于测试失败。 */
async function rejected(command, reason) {
  let output
  await assert.rejects(command, error => {
    assert.ok(Number.isInteger(error.code) && error.code !== 0 && !error.killed, error.message)
    output = error.stdout + error.stderr
    if (reason) assert.match(output, reason)
    return true
  })
  return output
}

/** 在外部进程模拟继承入口目录的 shell。原始 dsh 和 pnpm 始终保留未经包装的 PATH。 */
export async function testCli({ env, profile, dsh, artifact, archive, bundle, open, stop, check, terminalIds, begin, finish }) {
  const directory = join(env.DSH_HOME, 'dsh-output')
  await mkdir(directory)
  const relative = "./测试 'package' $HOME.tgz"
  const file = join(directory, relative)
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
  const row = () => page.locator(`[data-plugin-row-detail="${workspace}#${plugin}"]`)
  async function openSettings() {
    if (bundle) {
      const configure = page.locator(`[data-plugin-row$=":${plugin}"]`).getByRole('button', { name: /^Configure / })
      await configure.waitFor()
      assert.equal(await toggle().count(), 0, '总包外层不应再显示组件设置')
      await configure.click()
      await row().waitFor()
    }
    const config = page.locator('[data-plugin-config]')
    await config.getByRole('switch', { name: 'Command-line component updates' }).waitFor()
    const path = config.getByText(binary, { exact: true })
    assert.equal(await path.evaluate(el => getComputedStyle(el).fontSize), '12px')
    assert.equal(await config.getByText(/^Allow local processes/).evaluate(el => getComputedStyle(el).fontSize), '12px')
    await config.getByText(/terminals and agents.*full path.*PATH/).waitFor()
  }
  const back = () => row().getByRole('button', { name: /^Back to / }).click()
  await openSettings()
  await toggle(false).waitFor()
  assert.equal(await toggle().count(), 1)
  const font = await page.addStyleTag({ content: 'body { --dsh-font-family-code: ReinstallMono; }' })
  const path = page.getByText(binary, { exact: true })
  assert.match(await path.evaluate(el => getComputedStyle(el).fontFamily), /^ReinstallMono,/)
  await font.evaluate(el => el.remove())
  if (!bundle && await page.locator('[data-package-info]').count()) {
    // 0.4 窄屏下信息与设置分别占一个标签，切换时原生配置保持挂载。
    await page.setViewportSize({ width: 790, height: 900 })
    await page.locator('[role=tab][id$="-information"]').click()
    await toggle().waitFor({ state: 'hidden' })
    await page.locator('[role=tab][id$="-settings"]').click()
    await toggle(false).waitFor()
    await page.setViewportSize({ width: 1320, height: 900 })
  }
  await absent(binary)
  await toggle(false).click()
  await toggle(true).waitFor({ timeout: 30000 })
  assert.ok((await lstat(binary)).mode & 0o100)
  if (!bundle) {
    await fixture(file, 'unrelated')
    await cli(add(relative))
    assert.equal(JSON.parse(await readFile(installed(name))).name, name)
    console.log('单装时在重装器详情启用，原命令从当前工作目录安装无关包通过')
  } else {
    await back()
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
    await cli(add(relative))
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
    const output = await rejected(run(dsh, add(relative), { cwd: directory, env, timeout: 30000 }), /dsh-fixes/)
    const command = output.split('\n').find(line => line.includes(binary + ' plugin --profile web add '))
    assert.ok(command?.endsWith(' --offline --ignore-scripts'), '冲突提示应给出本 Profile 的完整组件更新命令')
    assert.ok(output.indexOf(command) < output.indexOf('DSH_REINSTALL_ALLOW_CONFLICT='))
    assert.ok(!command.includes('DSH_REINSTALL_ALLOW_CONFLICT'))
    await unchanged()
    assert.ok((await rejected(pnpm(), /dsh-fixes/)).includes(command))
    const mixed = await rejected(cli(['plugin', '--profile', 'web', 'add', file, artifact, ...flags], env), /插件来源冲突/)
    assert.ok(!mixed.includes(binary), '不能把混装命令引导成单组件更新')
    await unchanged()
    await addPlugin(page, file)
    const conflict = await expectConflict(page, [component])
    await conflict.getByRole('button', { name: 'Cancel', exact: true }).click()
    await conflict.waitFor({ state: 'hidden' })
    await unchanged()
    assert.deepEqual(await terminalIds(), terminal)
    console.log('原始 dsh、pnpm 及原生安装向导拒绝重复安装通过')

    // 从其他目录、未继承 Web 环境的 shell 原样执行测试 Profile 返回的命令，验证路径和引号。
    const shell = { ...env }
    delete shell.DSH_HOME
    const updated = await run('sh', ['-c', command], { cwd: profile, env: shell, timeout: 30000 })
    assert.match(updated.stdout, /组件已更新/)
    await check('duplicate')
    await unchanged()
    assert.deepEqual(await terminalIds(), terminal)
    console.log('按冲突提示直接调用绝对路径，带空格、单引号和美元符号的同版本组件更新通过')

    await stop()
    await rejected(cli(add(file)))
    await rejected(pnpm(), /dsh-fixes/)
    await unchanged()
    page = await open()
    await openSettings()
    await toggle(true).waitFor()
    await back()
    assert.equal(await shellCommand(), binary)
    await check('duplicate')
    await writeFile(join(env.DSH_HOME, 'slow-reinstaller'), '')
    await begin()
    await finish()
    await check('first')
    await openSettings()
    await toggle(true).waitFor()
    await back()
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
    await openSettings()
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
  assert.equal(await protectionMode(page), 'ask')
  if (bundle) {
    assert.equal(await shellCommand(), originalCommand)
    await stop()
    const output = await rejected(pnpm(), /命令行组件更新/)
    assert.ok(!output.includes(binary), '关闭入口后不能再提示执行该命令')
    await absent(installed(component))
  }
  console.log('关闭命令入口后仍保留默认防重复安装保护通过')
}
