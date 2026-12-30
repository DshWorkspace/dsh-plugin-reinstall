import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import pkg from '../package.json' with { type: 'json' }
import { endpoint, progressType } from '../src/source.js'
import { bundleFixture, component, dependency, fixture, name, path, terminal, terminalPath, workspace } from './fixture.mjs'
import { testCli } from './cli-web.mjs'
import { addPlugin, protectionMode, testConflicts } from './conflicts-web.mjs'

const root = resolve(import.meta.dirname, '..')
const runtime = join(root, '.runtime')
await mkdir(runtime, { recursive: true })
process.env.TMPDIR = runtime
const home = await mkdtemp(join(runtime, 'web-'))
const env = { ...process.env, HOME: home, TMPDIR: home, DSH_HOME: home, CODEX_HOME: join(home, 'codex'),
  XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local'), PNPM_HOME: join(home, 'pnpm'),
  CI: '1', DEEPSEEK_API_KEY: 'test', DEEPSEEK_BASE_URL: 'http://127.0.0.1:9' }
const dsh = env.DSH_BIN ?? 'dsh'
const profile = join(home, 'profiles/web')
const bundled = process.argv.includes('--bundle')
const cli = process.argv.includes('--cli')
const conflicts = process.argv.includes('--conflicts')
const subject = bundled ? workspace : (cli || conflicts) ? pkg.name : name
const archive = join(home, bundled ? workspace + '.tgz' : '测试 package.tgz')
const artifact = join(root, 'artifacts', pkg.name + '-' + pkg.version + '.tgz')
const manifest = async () => JSON.parse(await readFile(join(profile, 'package.json')))
let host, exited, browser, page
const errors = []
const button = (label, scope = page) => scope.getByRole('button', { name: label, exact: true })
const card = () => page.locator('[data-plugin-package="' + subject + '"]')
const detail = () => page.locator('[data-plugin-detail="' + subject + '"]')
const tryFile = file => page.evaluate(path => window.tryReinstallFile(path), file)
// 窄屏收起的侧栏也有 dialog 角色，只有打开的模态弹框拥有 aria-modal。
const dialog = () => page.locator('[role="dialog"][aria-modal="true"]')

async function start(locale = 'en-US', mode = 'ask') {
  host = spawn(dsh, ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'],
  })
  exited = once(host, 'close')
  let url
  const lines = createInterface({ input: host.stdout, signal: AbortSignal.timeout(30000) })
  for await (const line of lines) if (line.startsWith('dsh web: ')) { url = line.slice(9); break }
  assert.ok(url, 'DSH 未启动')
  assert.notEqual(new URL(url).port, '3080')
  page = await browser.newPage({ locale, viewport: { width: 1320, height: 900 } })
  page.setDefaultTimeout(7500)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource:')) console.error(msg.text().slice(0, 500))
  })
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort())
  await page.goto(url)
  // 初次自动登记保护时会同步锁文件，等 Host 完成后再取各场景的初始快照。
  if (process.platform === 'linux') assert.equal(await protectionMode(page), mode)
  const welcome = page.getByRole('button', { name: /^(Continue|继续)$/ })
  const plugins = page.getByText(/^(Plugins|插件)$/).first()
  await page.addLocatorHandler(welcome, () => welcome.click())
  await plugins.click({ timeout: 30000 })
  await card().waitFor()
  return page
}

async function stop() {
  await page?.close()
  if (host?.exitCode === null) host.kill()
  await exited
}

async function check(marker, client = marker) {
  const result = await page.evaluate(async path => (await fetch(path)).text(), path)
  assert.equal(result, marker)
  await page.waitForFunction(text => document.body.textContent.includes('client-' + text), client)
}

async function openDetail() {
  await card().locator('button').first().click()
  await detail().waitFor()
}

// 双栏布局下，失败向导和背景详情页可以同时有「重装」。
async function begin(label = 'Reinstall', scope = detail()) {
  const [request] = await Promise.all([
    page.waitForRequest(r => r.url().endsWith(endpoint)), button(label, scope).click(),
  ])
  const response = await request.response()
  assert.equal(response.headers()['content-type'].split(';')[0], progressType)
  return request
}

/** 浏览器可能在消费流后释放响应体，直接验证弹框里可见的结果和原因。 */
async function finish(title = 'Reinstalled', diagnostic) {
  await dialog().getByText(title, { exact: true }).waitFor()
  if (diagnostic) await dialog().getByText(diagnostic).waitFor()
  await dialog().getByRole('button', { name: /^(Done|完成)$/ }).click()
}

async function reinstall(title, diagnostic) {
  await begin()
  await finish(title, diagnostic)
}

async function install(...files) {
  const args = ['plugin', '--profile', 'web', 'add', ...files, '--offline', '--ignore-scripts']
  await promisify(execFile)(dsh, args, { cwd: home, env })
}

/** 模拟已启用的 Global Terminal，以两个 apply 实例的身份检查无关行没有被卸载再重建。 */
async function terminalIds() {
  return page.evaluate(async path => {
    const response = await fetch(path)
    if (!response.ok || !window.terminalId) throw new Error('Missing terminal instance')
    return { host: await response.text(), client: window.terminalId }
  }, terminalPath)
}

async function testComponents() {
  const directory = join(home, 'dsh-source', 'artifacts')
  await mkdir(directory, { recursive: true })
  const file = join(directory, '任意文件名.tgz')
  const modules = join(profile, 'node_modules', workspace, 'node_modules')
  const old = join(home, 'shared-host.js')
  const target = join(modules, component, 'host.js')
  await link(target, old)
  const original = await readFile(old)
  const before = await terminalIds()
  const untouched = join(modules, terminal, 'client.js')
  const previous = await stat(untouched)
  const files = [archive, ...['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml'].map(file => join(profile, file))]
  const snapshot = () => Promise.all(files.map(file => readFile(file)))
  const baseline = await snapshot()
  const update = async (marker, options, title, diagnostic) => {
    await fixture(file, marker, { packageName: component, ...options })
    assert.equal(await tryFile(file), true)
    await dialog().getByText(new RegExp(workspace)).first().waitFor()
    await finish(title, diagnostic)
    assert.deepEqual(await terminalIds(), before)
    assert.deepEqual(await snapshot(), baseline)
  }

  await fixture(file, 'other', { packageName: 'dsh-mobile' })
  assert.equal(await tryFile(file), false, '未收录的包应交回原生安装')
  const client = join(modules, component, 'client.js')
  const hostInode = (await stat(target)).ino
  const doc = await page.evaluateHandle(() => document)
  assert.deepEqual(await page.evaluate(() => window.sampleDependencies()), [])
  await update('first', { client: 'ui-only', external: ['react-dom'] })
  await check('first', 'ui-only')
  await page.waitForFunction(() => window.sampleDependencies?.().includes('react-dom'))
  assert.equal((await stat(target)).ino, hostInode, '只改 Client 时应保留原 Host 文件')
  const clientStat = await stat(client)
  await update('first', { client: 'ui-only' })
  await page.waitForFunction(() => window.sampleDependencies?.().length === 0)
  assert.equal(await doc.evaluate(original => original === document), true, '同步清单不需要刷新页面')
  assert.equal((await stat(target)).ino, hostInode)
  assert.equal((await stat(client)).ctimeMs, clientStat.ctimeMs, '只改 external 时应保留原 Client 文件')
  await update('host-only', { client: 'ui-only' })
  assert.equal((await stat(client)).ctimeMs, clientStat.ctimeMs, '只改 Host 时应保留原 Client 文件')
  await check('host-only', 'ui-only')
  assert.notDeepEqual(await readFile(target), original)
  assert.deepEqual(await readFile(old), original, '不能写穿旧文件的硬链接')
  for (const change of [{ dependencies: { missing: '1.0.0' } }, { row: 'dsh-changed' }]) {
    await update('incompatible', change, 'Could not reinstall. Original installation unchanged.', new RegExp('Rebuild ' + workspace, 'i'))
    await check('host-only', 'ui-only')
  }
  await update('broken', { fail: true }, 'Reinstall failed. Original installation restored.')
  await check('host-only', 'ui-only')
  assert.equal((await stat(untouched)).ctimeMs, previous.ctimeMs)
  console.log('组件同版本 Client 和 Host 分别更新、在线同步外部模块增删、拒绝缺失依赖和加载变化、启动失败回退、其他组件保持运行通过')

  await stop()
  await start()
  await check('host-only', 'ui-only')
  await openDetail()
  const toggle = page.locator('[data-plugin-row$=":' + terminal + '"]').getByRole('switch')
  await toggle.click()
  await page.waitForFunction(() => !window.terminalId)
  const off = await readFile(files.at(-1))
  await fixture(file, 'disabled', { packageName: terminal })
  assert.equal(await tryFile(file), true)
  await finish('Reinstalled and still disabled')
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  assert.equal(await page.evaluate(async path => (await fetch(path)).status, terminalPath), 404)
  assert.deepEqual(await readFile(files.at(-1)), off)
  assert.deepEqual(await readFile(untouched), await readFile(file + '.contents/package/client.js'))
  await reinstall()
  await check('first')
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await toggle.click()
  await page.waitForFunction(() => window.terminalId)
  await terminalIds()
  assert.deepEqual(await readFile(target), original)
  assert.deepEqual(await readFile(archive), baseline[0])
  console.log('组件重启后保留、重装原总包还原归档内容通过')
}

const bundle = (marker, failure) => bundleFixture(archive, artifact, marker, failure)

async function installBundle() {
  await bundle('first')
  await install(archive)
  await writeFile(join(profile, 'cordis.patch.yml'),
    '- id: ' + terminal + '\n  disabled: false\n- id: ' + component + '\n  config:\n    value: 42\n')
}

/** 重装器和被更新的行在同一个包内。新客户端要能接续旧请求，成功和回退后都可再次重装。 */
async function testBundle() {
  const current = async marker => {
    await page.waitForFunction(value => window.reinstallMarker === value, marker)
    await check(marker)
  }
  await installBundle()
  const before = await manifest()
  assert.equal(before.dependencies[pkg.name], undefined)
  await start()
  await current('first')
  await testComponents()
  await bundle('second')
  await begin()
  await current('second')
  await finish()
  const restored = 'Reinstall failed. Original installation restored.'
  for (const failure of ['sample', 'reinstaller']) {
    await bundle('broken-' + failure, failure)
    await begin()
    await dialog().getByText(restored).waitFor()
    await current('second')
    await button('Show install details').click()
    await dialog().getByText(/pnpm install --frozen-lockfile/).first().waitFor()
    await finish(restored)
  }
  await bundle('third')
  await begin()
  await button('Run in background').click()
  await current('third')
  await button('View result').click()
  await finish()
  assert.deepEqual(await manifest(), before)
  assert.deepEqual(errors, [])
  console.log('内置重装器热替换后结果弹框、启动失败恢复和连续后台重装通过')
}

async function testStandalone() {
  await fixture(archive, 'first')
  await install(archive, artifact)
  const before = await manifest()
  const patch = join(profile, 'cordis.patch.yml')
  const data = join(profile, 'sample-data.json')
  await writeFile(patch, '[]\n')
  await writeFile(data, '{"value":42}')
  await start()
  await check('first')
  for (const item of [{ name, source: 'file:' + artifact }, { name: pkg.name, source: before.dependencies[pkg.name] }]) {
    const rejected = await page.evaluate(async ({ endpoint, item }) => {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(item) })
      return response.json()
    }, { endpoint, item })
    assert.equal(rejected.status, 'unchanged')
  }
  // 首次启动会将欢迎提示的已读状态写入用户覆盖层。
  const initialPatch = await readFile(patch, 'utf8')
  const untouched = join(profile, 'node_modules', pkg.name, 'dist/client.js')
  const originalClient = await stat(untouched)
  const originalPlugin = await stat(join(profile, 'node_modules', name))
  const managerDir = join(profile, '.plugin-manager')
  const backups = async () => (await readdir(managerDir)).filter(file => file.startsWith('reinstall-'))
  await openDetail()
  await fixture(archive, 'second')
  assert.equal(await button('Reinstall').count(), 1, '插件详情应提供重装')
  const hold = join(home, 'hold-startup')
  await writeFile(hold, '')
  const requests = []
  const track = request => { if (request.url().endsWith(endpoint)) requests.push(request) }
  page.on('request', track)
  const first = await begin()
  await dialog().getByText('Installing the plugin and dependencies…').waitFor()
  await dialog().getByText(archive, { exact: true }).waitFor()
  const concurrent = await page.evaluate(async ({ url, body }) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    return response.status
  }, { url: endpoint, body: first.postData() })
  assert.equal(concurrent, 409)
  await button('Show install details').click()
  await dialog().getByText('Applying configuration…').waitFor()
  // 新版暂缓启动期间，旧插件目录应当原样移到备份中，无关包不应出现。
  const pending = await backups()
  assert.equal(pending.length, 1)
  const savedDir = join(managerDir, pending[0])
  assert.deepEqual((await readdir(savedDir)).sort(), ['node_modules', 'package.json', 'pnpm-lock.yaml'])
  assert.deepEqual(await readdir(join(savedDir, 'node_modules')), [name])
  assert.equal((await stat(join(savedDir, 'node_modules', name))).ino, originalPlugin.ino)
  await dialog().getByText(/pnpm add/).first().waitFor()
  await page.keyboard.press('Escape')
  await dialog().waitFor({ state: 'hidden' })
  await button('View reinstall progress').click()
  await dialog().getByText('Applying configuration…').waitFor()
  await button('Hide install details').waitFor()
  await rm(hold)
  await finish()
  page.off('request', track)
  assert.equal(requests.length, 2, '重新查看不应产生第三个请求')
  await check('second')
  assert.equal((await stat(untouched)).ctimeMs, originalClient.ctimeMs, '备份不应让 DSH 热重载其他插件')
  assert.deepEqual(await manifest(), before)
  console.log('详情页同路径同版本替换通过')

  await addPlugin(page, archive)
  await button('Retry').waitFor()
  await button('Reinstall', dialog()).waitFor()
  await button('Retry').click()
  await button('Retry').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await fixture(archive, 'third')
  await begin('Reinstall', dialog())
  await dialog().getByText('Installing the plugin and dependencies…').waitFor()
  assert.equal(await dialog().count(), 1)
  await button('Show install details').click()
  await dialog().getByText('Reinstalled', { exact: true }).waitFor()
  assert.ok(await dialog().evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
  await finish()
  await check('third')
  assert.deepEqual(await manifest(), before)
  await page.setViewportSize({ width: 1320, height: 900 })
  console.log('原生重试和窄屏弹框重装通过')

  await openDetail()
  await button('Reinstall').waitFor()
  for (const invalid of [
    () => rm(archive),
    () => writeFile(archive, 'bad tarball'),
    () => fixture(archive, 'wrong', { packageName: 'another-package' }),
  ]) {
    await invalid()
    await reinstall('Could not reinstall. Original installation unchanged.')
    await check('third')
  }
  await fixture(archive, 'invalid', { dependencies: { missing: 'file:./unavailable.tgz' } })
  await reinstall('Reinstall failed. Original installation restored.', /unavailable\.tgz/)
  await check('third')
  await fixture(archive, 'incompatible', { engines: { dsh: '>=99.0.0' } })
  await reinstall('Reinstall failed. Original installation restored.', /engines\.dsh/)
  await check('third')
  const dep = join(profile, 'node_modules/sample-dependency/package.json')
  const dependencies = await dependency(home)
  await fixture(archive, 'broken', { fail: true, dependencies })
  await reinstall('Reinstall failed. Original installation restored.')
  await assert.rejects(readFile(dep), { code: 'ENOENT' })
  await check('third')
  assert.deepEqual(await manifest(), before)
  assert.equal((await stat(untouched)).ctimeMs, originalClient.ctimeMs, '回退不应让 DSH 热重载其他插件')
  console.log('错误来源、兼容性拒绝、安装失败和启动失败回退通过')

  await fixture(archive, 'deps', { dependencies })
  assert.equal(await tryFile(artifact), false)
  assert.equal(await tryFile(archive), true)
  await button('Run in background').click()
  await button('View result').waitFor()
  assert.equal(await dialog().count(), 0)
  await button('View result').click()
  await finish()
  assert.equal(JSON.parse(await readFile(dep)).name, 'sample-dependency')
  await check('deps')
  console.log('文件增强对接和后台重装通过')
  const lock = join(profile, 'pnpm-lock.yaml')
  const oldLock = await readFile(lock)
  await fixture(archive, 'broken-update', { version: '1.1.0', fail: true })
  await writeFile(hold, '')
  await begin()
  await dialog().getByText('Applying configuration…').waitFor()
  await assert.rejects(readFile(dep), { code: 'ENOENT' })
  await rm(hold)
  await dialog().getByText('Reinstall failed. Original installation restored.').waitFor()
  await button('Show install details').click()
  await dialog().getByText(/pnpm add/).first().waitFor()
  await dialog().getByText(/pnpm install --frozen-lockfile/).first().waitFor()
  await finish('Reinstall failed. Original installation restored.')
  assert.deepEqual(await readFile(lock), oldLock)
  assert.equal(JSON.parse(await readFile(dep)).name, 'sample-dependency')
  await check('deps')
  console.log('跨版本启动失败后旧插件、锁文件及依赖恢复通过')
  await fixture(archive, 'last', { version: '1.1.0' })
  await reinstall()
  await assert.rejects(readFile(dep), { code: 'ENOENT' })
  await check('last')
  await fixture(archive, 'last', { version: '1.1.0', client: 'ui-only' })
  await reinstall()
  await check('last', 'ui-only')
  await stop()
  await start('zh-CN')
  await check('last', 'ui-only')
  await openDetail()
  const toggle = checked => detail().getByRole('switch', { name: '启用 ' + name, exact: true, checked })
  await toggle(true).click()
  await toggle(false).waitFor()
  const disabled = await manifest()
  await fixture(archive, 'off')
  await begin('重装')
  await finish('已重装，保持停用')
  assert.deepEqual(await manifest(), disabled)
  assert.equal(await page.evaluate(async path => (await fetch(path)).status, path), 404)
  assert.equal(await readFile(patch, 'utf8'), initialPatch)
  assert.equal(await readFile(data, 'utf8'), '{"value":42}')
  console.log('跨版本、重启、中文停用重装和数据保留通过')

  assert.deepEqual(await backups(), [])
  await toggle(false).click()
  await toggle(true).waitFor()
  await check('off')
  // 同时阻止旧版启动。此时应保留备份，不能把恢复文件等同于恢复服务。
  await writeFile(join(home, 'blocked'), '')
  await fixture(archive, 'broken-again', { fail: true })
  await begin('重装')
  await dialog().getByText('正在安装插件和依赖…').waitFor()
  await page.keyboard.press('Escape')
  await dialog().getByText('重装失败，未能完整恢复，请检查备份').waitFor()
  const location = dialog().getByRole('textbox', { name: '备份目录' })
  const backupPath = await location.inputValue()
  assert.ok(backupPath.startsWith(join(profile, '.plugin-manager', 'reinstall-')))
  await location.focus()
  assert.equal(await location.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), backupPath)
  const saved = join(backupPath, 'node_modules', name, 'host.js')
  assert.deepEqual(await readFile(saved), await readFile(join(profile, 'node_modules', name, 'host.js')))
  assert.deepEqual(errors, [])
  console.log('旧版本也无法启动时保留备份并显示恢复位置')
}

try {
  browser = await chromium.launch({ executablePath: env.CHROMIUM_BIN, env, headless: true })
  if (conflicts) {
    await testConflicts({ home, profile, artifact, install, start, stop, openDetail, tryFile })
    assert.deepEqual(errors, [])
  } else if (cli) {
    if (bundled) await installBundle()
    else await install(artifact)
    await testCli({
      env, profile, dsh, artifact, archive, bundle: bundled && bundle, check, terminalIds, begin, finish, stop,
      async open() {
        await start()
        await openDetail()
        return page
      },
    })
    assert.deepEqual(errors, [])
  } else if (bundled) await testBundle()
  else await testStandalone()
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(-850))
  throw error
} finally {
  await stop()
  await browser?.close()
  await rm(home, { recursive: true, force: true })
}
