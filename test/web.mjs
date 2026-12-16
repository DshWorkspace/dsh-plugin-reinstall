import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import pkg from '../package.json' with { type: 'json' }
import { dependency, fixture, name, path } from './fixture.mjs'

const root = resolve(import.meta.dirname, '..')
const runtime = join(root, '.runtime')
await mkdir(runtime, { recursive: true })
process.env.TMPDIR = runtime
const home = await mkdtemp(join(runtime, 'web-'))
const env = { ...process.env, HOME: home, TMPDIR: home, DSH_HOME: home, CODEX_HOME: join(home, 'codex'),
  XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local'), PNPM_HOME: join(home, 'pnpm'),
  DEEPSEEK_API_KEY: 'test', DEEPSEEK_BASE_URL: 'http://127.0.0.1:9' }
const dsh = env.DSH_BIN ?? 'dsh'
const profile = join(home, 'profiles/web')
const archive = join(home, '测试 package.tgz')
const artifact = join(root, 'artifacts', pkg.name + '-' + pkg.version + '.tgz')
const manifest = async () => JSON.parse(await readFile(join(profile, 'package.json')))
const endpoint = '/api/dsh-plugin-reinstall'
let host, exited, browser, page
const errors = []
const button = label => page.getByRole('button', { name: label, exact: true })
const card = () => page.locator('[data-plugin-package="' + name + '"]')

async function start(locale = 'en-US') {
  host = spawn(dsh, ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'],
  })
  exited = once(host, 'close')
  let url
  const lines = createInterface({ input: host.stdout, signal: AbortSignal.timeout(30000) })
  for await (const line of lines) if (line.startsWith('dsh web: ')) { url = line.slice(9); break }
  assert.ok(url, 'DSH 未启动')
  page = await browser.newPage({ locale, viewport: { width: 1320, height: 900 } })
  page.setDefaultTimeout(7500)
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource:')) console.error(msg.text().slice(0, 500))
  })
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort())
  await page.goto(url)
  const welcome = page.getByRole('button', { name: /^(Continue|继续)$/ })
  const plugins = page.getByText(/^(Plugins|插件)$/).first()
  await page.addLocatorHandler(welcome, () => welcome.click())
  await plugins.click()
  await card().waitFor()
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

async function reinstall(label = 'Reinstall') {
  const [request] = await Promise.all([
    page.waitForRequest(r => r.url().endsWith(endpoint)), button(label).click(),
  ])
  const response = await request.response()
  const result = await response.json()
  console.log(result.status, result.message?.slice(0, 120) ?? '')
  return result
}

try {
  await fixture(archive, 'first')
  const args = ['plugin', '--profile', 'web', 'add', archive]
  args.push(artifact)
  await promisify(execFile)(dsh, [...args, '--offline', '--ignore-scripts'], { cwd: home, env })
  const before = await manifest()
  const patch = join(profile, 'cordis.patch.yml')
  const data = join(profile, 'sample-data.json')
  await writeFile(patch, '[]\n')
  await writeFile(data, '{"value":42}')
  browser = await chromium.launch({ executablePath: env.CHROMIUM_BIN, env, headless: true })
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
  await card().locator('button').first().click()
  await page.locator('[data-plugin-detail="' + name + '"]').waitFor()
  await fixture(archive, 'second')
  assert.equal(await button('Reinstall').count(), 1, '插件详情应提供重装')
  const request = page.waitForRequest(r => r.url().endsWith(endpoint))
  const first = reinstall()
  const concurrent = await page.evaluate(async ({ url, body }) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    return response.status
  }, { url: endpoint, body: (await request).postData() })
  assert.equal(concurrent, 409)
  assert.equal((await first).status, 'applied')
  await check('second')
  assert.equal((await stat(untouched)).ctimeMs, originalClient.ctimeMs, '备份不应让 DSH 热重载其他插件')
  assert.deepEqual(await manifest(), before)
  console.log('详情页同路径同版本替换通过')

  await button('Back to plugins').click()
  await button('Add plugin').click()
  await page.getByRole('textbox', { name: 'Package name or address' }).fill(archive)
  await button('Install').click()
  await button('Retry').waitFor()
  await button('Reinstall').waitFor()
  await button('Retry').click()
  await button('Retry').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await fixture(archive, 'third')
  assert.equal((await reinstall()).status, 'applied')
  await check('third')
  assert.deepEqual(await manifest(), before)
  await page.setViewportSize({ width: 1320, height: 900 })
  console.log('原生重试和窄屏弹框重装通过')

  await card().locator('button').first().click()
  await button('Reinstall').waitFor()
  for (const invalid of [
    () => rm(archive),
    () => writeFile(archive, 'bad tarball'),
    () => fixture(archive, 'wrong', { packageName: 'another-package' }),
  ]) {
    await invalid()
    assert.equal((await reinstall()).status, 'unchanged')
    await check('third')
  }
  await fixture(archive, 'invalid', { dependencies: { missing: 'file:./unavailable.tgz' } })
  const failed = await reinstall()
  assert.equal(failed.status, 'restored')
  assert.match(failed.message, /unavailable\.tgz/)
  await check('third')
  await fixture(archive, 'broken', { fail: true })
  assert.equal((await reinstall()).status, 'restored')
  await check('third')
  assert.deepEqual(await manifest(), before)
  assert.equal((await stat(untouched)).ctimeMs, originalClient.ctimeMs, '回退不应让 DSH 热重载其他插件')
  console.log('错误来源、安装失败和启动失败回退通过')

  const dep = join(profile, 'node_modules/sample-dependency/package.json')
  await fixture(archive, 'deps', { dependencies: await dependency(home) })
  assert.equal((await reinstall()).status, 'applied')
  assert.equal(JSON.parse(await readFile(dep)).name, 'sample-dependency')
  await check('deps')
  await fixture(archive, 'last', { version: '1.1.0' })
  assert.equal((await reinstall()).status, 'applied')
  await assert.rejects(readFile(dep), { code: 'ENOENT' })
  await check('last')
  await fixture(archive, 'last', { version: '1.1.0', client: 'ui-only' })
  assert.equal((await reinstall()).status, 'applied')
  await check('last', 'ui-only')
  await stop()
  await start('zh-CN')
  await check('last', 'ui-only')
  await card().getByRole('switch').click()
  await page.locator('[data-plugin-status="disabled"][data-plugin-package="' + name + '"]').waitFor()
  const disabled = await manifest()
  await card().locator('button').first().click()
  await fixture(archive, 'off')
  assert.equal((await reinstall('重装')).status, 'disabled')
  assert.deepEqual(await manifest(), disabled)
  assert.equal(await page.evaluate(async path => (await fetch(path)).status, path), 404)
  assert.equal(await readFile(patch, 'utf8'), initialPatch)
  assert.equal(await readFile(data, 'utf8'), '{"value":42}')
  console.log('跨版本、重启、中文停用重装和数据保留通过')

  assert.deepEqual((await readdir(join(profile, '.plugin-manager'))).filter(file => file.startsWith('reinstall-')), [])
  await button('返回插件').click()
  await card().getByRole('switch').click()
  await page.locator('[data-plugin-status="running"][data-plugin-package="' + name + '"]').waitFor()
  await check('off')
  await card().locator('button').first().click()
  // 同时阻止旧版启动。此时应保留备份，不能把恢复文件等同于恢复服务。
  await writeFile(join(home, 'blocked'), '')
  await fixture(archive, 'broken-again', { fail: true })
  const recovery = await reinstall('重装')
  assert.equal(recovery.status, 'recoveryFailed')
  const dialog = page.getByRole('dialog')
  const location = dialog.getByRole('textbox', { name: '备份目录' })
  assert.equal(await location.inputValue(), recovery.backupPath)
  await location.focus()
  assert.equal(await location.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), recovery.backupPath)
  const saved = join(recovery.backupPath, 'node_modules', name, 'host.js')
  assert.deepEqual(await readFile(saved), await readFile(join(profile, 'node_modules', name, 'host.js')))
  assert.deepEqual(errors, [])
  console.log('旧版本也无法启动时保留备份并显示恢复位置')
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(-850))
  throw error
} finally {
  await stop()
  await browser?.close()
  await rm(home, { recursive: true, force: true })
}
