import assert from 'node:assert/strict'
import { appendFile, lstat, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cliEndpoint, plugin } from '../src/source.js'
import { component, disabledBundle, fixture, name, terminal, workspace } from './fixture.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const modal = page => page.locator('[role="dialog"][aria-modal="true"]')
const force = 'Install anyway (once)'
const protection = page => button(page, 'Duplicate installation protection')
const modes = { ask: 'Ask', block: 'Always block', off: 'Off' }

export async function protectionMode(page) {
  return page.evaluate(async url => {
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }),
    })
    if (!response.ok) throw new Error('Protection status: HTTP ' + response.status)
    return (await response.json()).mode
  }, cliEndpoint)
}

export async function addPlugin(page, file) {
  if (!await button(page, 'Add plugin').isVisible()) await button(page, 'Back to plugins').click()
  await button(page, 'Add plugin').click()
  await page.getByRole('textbox', { name: 'Package name or address' }).fill(file)
  await button(page, 'Install').click()
}

export async function expectConflict(page, names, mode = 'ask') {
  const dialog = modal(page)
  await button(dialog, 'Manage plugins').waitFor({ timeout: 30000 })
  await button(dialog, 'Cancel').waitFor()
  if (mode === 'ask') await button(dialog, force).waitFor()
  else assert.equal(await button(dialog, force).count(), 0)
  for (const id of names) assert.ok((await dialog.innerText()).includes(id), '未列出冲突来源或组件 ' + id)
  return dialog
}

/** 同一向导会复用节点。等本轮原生安装响应结束后再找按钮，避免误读上一轮仍可见的错误。 */
async function retry(page, action) {
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/pluginManager/installBundle'), { timeout: 30000 }),
    button(modal(page), action).click(),
  ])
}

/** 两个已停用的组件、一个独立包和单装重装器。包名和文件名均不同，不能从来源路径猜测冲突。 */
export async function testConflicts({ home, profile, artifact, install, start, stop, openDetail, tryFile }) {
  const directory = join(home, 'dsh-build')
  await mkdir(directory)
  const [standalone, owner, reverse, first, second] = ['a', 'b', 'c', 'd', 'e'].map(id => join(directory, id + '.tgz'))
  const extras = 'sample-extras'
  await fixture(standalone, 'independent')
  await disabledBundle(owner, workspace, [component, terminal])
  await disabledBundle(reverse, extras, [name, terminal])
  await fixture(first, 'original', { packageName: component })
  await fixture(second, 'second', { packageName: terminal })
  await install(artifact, standalone, owner)
  let page = await start()
  const manifest = async () => JSON.parse(await readFile(join(profile, 'package.json')))
  const installed = id => join(profile, 'node_modules', id)
  const absent = async id => {
    assert.equal((await manifest()).dependencies[id], undefined)
    await assert.rejects(lstat(installed(id)), { code: 'ENOENT' })
  }
  const setMode = async mode => {
    if (!await button(page, 'Add plugin').isVisible()) await button(page, 'Back to plugins').click()
    await openDetail()
    await protection(page).click()
    await page.getByRole('menuitem', { name: modes[mode], exact: true }).click()
    await protection(page).and(page.locator(':enabled')).filter({ hasText: modes[mode] }).waitFor({ timeout: 30000 })
    assert.equal(await protectionMode(page), mode)
  }
  const dismiss = async action => {
    await button(modal(page), action).click()
    await modal(page).waitFor({ state: 'hidden' })
  }
  const completed = async (id, file) => {
    await modal(page).locator('[data-install-phase="done"]').waitFor({ timeout: 30000 })
    if (await protectionMode(page) !== 'off') await modal(page).getByText('Conflicting plugin sources', { exact: true }).waitFor()
    assert.ok((await manifest()).dependencies[id])
    assert.deepEqual(await readFile(join(installed(id), 'host.js')), await readFile(file + '.contents/package/host.js'))
    // 保留原生启用选择，不启用为测试复用同一路由的第二个插件。
    await page.keyboard.press('Escape')
    await modal(page).waitFor({ state: 'hidden' })
  }
  await openDetail()
  assert.equal(await protection(page).innerText(), modes.ask)
  await protection(page).press('Enter')
  await page.getByRole('menuitem', { name: modes.block, exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await protection(page).and(page.locator('[aria-expanded="false"]')).waitFor()
  assert.equal(await protectionMode(page), 'ask')
  assert.equal(await page.getByRole('switch', { name: 'Command-line component updates', exact: true }).isChecked(), false)
  await assert.rejects(lstat(join(profile, plugin, 'bin/dsh')), { code: 'ENOENT' })

  let submissions = 0
  page.on('request', request => { if (request.url().endsWith('/api/pluginManager/installBundle')) submissions++ })
  for (const action of ['Cancel', 'Manage plugins']) {
    assert.equal(await tryFile(reverse), true)
    const warning = await expectConflict(page, [name, extras, terminal, workspace])
    assert.ok((await warning.innerText()).includes(extras + ' · New install'))
    assert.ok(!(await warning.innerText()).includes(workspace + ' · New install'))
    await dismiss(action)
    await absent(extras)
  }
  assert.equal(submissions, 0, '右键预检不能先提交原生安装')
  console.log('右键添加组合包，已安装的独立插件和另一组合包的停用行均提示冲突，取消或前往管理不安装')

  const embedded = join(installed(workspace), 'node_modules', component, 'host.js')
  const original = await readFile(embedded)
  await addPlugin(page, first)
  await expectConflict(page, [component, workspace])
  await retry(page, 'Retry')
  await expectConflict(page, [component, workspace])
  await absent(component)
  // 新旧包名、版本和路径完全相同。上一次看到的冲突只授权当时的归档。
  await fixture(first, 'changed', { packageName: component })
  await retry(page, force)
  await expectConflict(page, [component, workspace])
  await absent(component)
  await retry(page, force)
  await completed(component, first)
  assert.deepEqual(await readFile(embedded), original)
  await addPlugin(page, second)
  await expectConflict(page, [terminal, workspace])
  await dismiss('Cancel')
  await absent(terminal)
  console.log('原生重试和确认前改包均重新拒绝，明确授权仅安装指定独立包并保留原组件')

  // 预检阶段尚无 pnpm 作业，确认只授权这个文件的原生添加。
  const companion = join(directory, 'menu.tgz')
  const companionName = 'sample-companion'
  await fixture(companion, 'companion', { packageName: companionName, row: terminal })
  assert.equal(await tryFile(companion), true)
  await expectConflict(page, [companionName, workspace])
  await retry(page, force)
  await completed(companionName, companion)
  const detail = page.locator('[data-plugin-detail="' + companionName + '"]')
  await page.locator('[data-plugin-package="' + companionName + '"] button').first().click()
  await detail.getByText('Conflicting plugin sources', { exact: true }).waitFor()
  assert.ok((await detail.innerText()).includes(workspace))
  console.log('右键预检可单次放行，已安装的来源冲突在详情中可见')

  // 已经存在的冲突，不能让同一归档的正常重装失败。
  await fixture(companion, 'new-content', { packageName: companionName, row: terminal })
  await button(detail, 'Reinstall').click()
  // 强制共存时 DSH 的包映射可能需要重启，以实际安装内容和原开关为准。
  await modal(page).getByText(/^Reinstalled( and still disabled|\. Restart DSH to apply\.)$/).waitFor({ timeout: 30000 })
  await dismiss('Done')
  assert.ok(!(await manifest()).dsh.profile.bundles.includes(companionName))
  assert.deepEqual(await readFile(join(installed(companionName), 'host.js')), await readFile(companion + '.contents/package/host.js'))
  await setMode('block')
  await addPlugin(page, second)
  await expectConflict(page, [terminal, workspace], 'block')
  await dismiss('Cancel')
  assert.equal(await tryFile(reverse), true)
  await expectConflict(page, [name, extras], 'block')
  await dismiss('Cancel')
  await absent(terminal)
  await absent(extras)
  await setMode('off')
  await stop()
  page = await start('en-US', 'off')
  await openDetail()
  assert.equal(await protection(page).innerText(), modes.off)
  assert.equal(await tryFile(reverse), false)
  await addPlugin(page, second)
  await completed(terminal, second)
  console.log('始终阻止不提供放行入口，关闭保护后重启保留选择，原生安装可新增独立来源')

  // 钩子不可用时，文件菜单仍需先提示。确认前归档发生变化应再次询问。
  await stop()
  await appendFile(join(profile, 'pnpm-workspace.yaml'), '\nignorePnpmfile: true\n')
  page = await start('en-US', 'off')
  await setMode('ask')
  await page.getByText(/pnpm protection is unavailable/).waitFor()
  await assert.rejects(lstat(join(profile, plugin, 'guard.mjs')), { code: 'ENOENT' })
  const fallback = join(directory, 'fallback.tgz')
  const pkg = 'sample-fallback'
  const replacement = marker => fixture(fallback, marker, { packageName: pkg, row: component })
  await replacement('initial')
  await setMode('block')
  assert.equal(await tryFile(fallback), true)
  await expectConflict(page, [pkg, component], 'block')
  await dismiss('Cancel')
  await setMode('ask')
  assert.equal(await tryFile(fallback), true)
  await expectConflict(page, [pkg, component])
  await replacement('updated')
  const inspect = page.waitForResponse(r => r.url().endsWith('/api/dsh-plugin-reinstall'))
  await button(modal(page), force).click()
  assert.equal((await (await inspect).json()).status, 'conflict')
  await absent(pkg)
  await retry(page, force)
  await completed(pkg, fallback)
  console.log('pnpm 未登记时右键仍可阻止、询问和单次继续，换包后重新确认并补查安装结果')
}
