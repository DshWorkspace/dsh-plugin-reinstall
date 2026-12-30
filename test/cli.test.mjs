import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { extract } from 'tar'
import { component, disabledBundle, fixture, workspace } from './fixture.mjs'
import { plugin } from '../src/source.js'

/** 以实际入口布局运行 CLI 源码。只替换本机通信和原 dsh，PATH 不包含用户安装目录。 */
async function setup(t) {
  await mkdir('.runtime', { recursive: true })
  const home = await mkdtemp(resolve('.runtime/cli-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const profile = join(home, '.dsh/profiles/web')
  const bundle = join(profile, 'node_modules', workspace)
  const bin = join(profile, plugin, 'bin')
  const cli = join(bin, 'dsh')
  const original = join(home, 'nvm/bin')
  const file = join(home, '测试 package.tar.gz')
  await mkdir(bundle, { recursive: true })
  await mkdir(bin, { recursive: true })
  await mkdir(original, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    type: 'module', dependencies: { [workspace]: 'file:./workspace.tgz' },
  }))
  const archive = join(profile, 'workspace.tgz')
  await disabledBundle(archive, workspace, [component])
  await extract({ file: archive, cwd: bundle, strip: 1 })
  await fixture(file, 'one', { packageName: component })
  await copyFile('src/cli.js', cli)
  for (const name of ['archive.js', 'workspace.js', 'source.js']) await symlink(resolve('src', name), join(bin, name))
  await writeFile(join(bin, 'cli-connection.js'), `
    export async function requestUpdate(dir, file, name) {
      console.log(JSON.stringify({ dir, file, name }))
      if (!process.env.REPLY) throw new Error('Host 离线')
      return JSON.parse(process.env.REPLY)
    }
  `)
  await writeFile(join(original, 'dsh'), `#!${process.execPath}
    if (process.env.STOP) process.kill(process.pid, 'SIGTERM')
    console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))
    console.error('original')
    process.exitCode = 23
  `, { mode: 0o755 })
  function run(args, env) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: home, encoding: 'utf8', timeout: 5000,
      env: { HOME: home, PATH: [bin, original].join(delimiter), ...env },
    })
    assert.ifError(result.error)
    return result
  }
  return { home, profile, bin, cli, original, file, run }
}

const add = (...spec) => ['plugin', '--profile', 'web', 'add', ...spec]

test('本地归档按实际包名和 Profile 识别，支持相对路径、file:、空格和离线选项', async t => {
  const { profile, file, run } = await setup(t)
  for (const [args, status, expected] of [
    [add('./测试 package.tar.gz', '--offline', '--ignore-scripts'), 'applied', /已更新/],
    [['plugin', '--profile=web', 'add', 'file:' + file], 'disabled', /保持停用/],
    [add(file), 'reenable', /关闭再开启该组件.*同步客户端依赖/],
    [add('--ignore-scripts', 'file:./测试 package.tar.gz'), 'restart', /重启/],
    [add(pathToFileURL(file).href), 'applied', /已更新/],
  ]) {
    const result = run(args, { DSH_PROFILE: 'web', DSH_PROFILE_DIR: profile, REPLY: JSON.stringify({ status, owner: workspace }) })
    assert.equal(result.status, 0, result.stderr)
    const [request, message] = result.stdout.trim().split('\n')
    assert.deepEqual(JSON.parse(request), { dir: profile, file, name: component })
    assert.match(message, expected)
    assert.ok(message.includes(workspace))
  }
})

test('显式申请本次独立安装时仍核对 Profile 和命令语义，不发送组件更新请求', async t => {
  const { file, run } = await setup(t)
  const env = { DSH_REINSTALL_ALLOW_CONFLICT: 'confirmation' }
  const args = add(file, '--offline')
  const result = run(args, env)
  assert.equal(result.status, 23, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).args, args)
  for (const invalid of [run(add(file, 'other'), env), run(add('--global', file), env),
    run(args, { ...env, DSH_PROFILE: 'other' })]) {
    assert.equal(invalid.status, 1)
    assert.equal(invalid.stdout, '')
    assert.match(invalid.stderr, /Profile|单独添加/)
  }
})

test('优先保留同一归档已登记的独立来源，普通依赖不触发更新', async t => {
  const { file, profile, run } = await setup(t)
  const manifest = join(profile, 'package.json')
  const dependencies = { [workspace]: 'file:./workspace.tgz' }
  await writeFile(manifest, JSON.stringify({ type: 'module', dependencies: { ...dependencies, [component]: 'file:' + file } }))
  assert.equal(run(add(file)).status, 23)
  await writeFile(manifest, JSON.stringify({ type: 'module', dependencies }))
  await writeFile(join(profile, 'node_modules', workspace, 'cordis.patch.yml'), '- id: ' + component + '\n  disabled: false\n')
  assert.equal(run(add(file)).status, 23)
})

test('无关安装、整包、其他 Profile 和其他命令原样执行，跳过重复入口并保留退出状态和信号', async t => {
  const { home, bin, cli, original, file, run } = await setup(t)
  const soft = join(home, 'soft')
  const hard = join(home, 'hard')
  await mkdir(soft)
  await mkdir(hard)
  await symlink(cli, join(soft, 'dsh'))
  await link(cli, join(hard, 'dsh'))
  const PATH = [soft, bin, hard, original].join(delimiter)
  const other = join(home, component + '.tgz')
  const full = join(home, 'workspace.tgz')
  await fixture(other, 'other')
  await fixture(full, 'full', { packageName: workspace })
  for (const args of [
    ['web', '--no-open'], ['plugin', '--profile', 'web', 'remove', component],
    ['plugin', '--profile', 'other', 'add', file], add('https://example.org/other.tgz'),
    add(other, '--offline'), add('file:' + full), add('name', '--registry=https://example.org'),
  ]) {
    const result = run(args, { PATH })
    assert.equal(result.status, 23, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { args, cwd: home })
    assert.equal(result.stderr.trim(), 'original')
  }
  assert.equal(run(['--help'], { PATH, STOP: '1' }).signal, 'SIGTERM')
  assert.match(run(['--help'], { PATH: [bin, soft, hard].join(delimiter) }).stderr, /找不到原始 dsh/)
})

test('Profile 冲突、混装、未知参数和来源不明时不提交更新也不转交原命令', async t => {
  const { home, profile, file, run } = await setup(t)
  const other = join(home, 'other')
  await mkdir(join(other, 'profiles/web'), { recursive: true })
  for (const [args, env] of [
    [add(file), { DSH_HOME: other }], [add(file), { DSH_PROFILE_DIR: other }], [add(file), { DSH_PROFILE: 'other' }],
    [add(file, 'other')], [add('other', file)], [add('--global', file)], [add('alias@file:' + file)],
  ]) {
    const result = run(args, env)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Profile|单独添加/)
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    type: 'module', dependencies: { [workspace]: 'file:./workspace.tgz', [component]: '1.0.0' },
  }))
  const ambiguous = run(add(file))
  assert.equal(ambiguous.status, 1)
  assert.equal(ambiguous.stdout, '')
})

test('Host 离线、返回未匹配或失败时不降级安装，不重试，保留重打和备份提示', async t => {
  const { file, run } = await setup(t)
  for (const [reply, reason] of [
    [undefined, /Host 离线/], [{ status: 'unmatched' }, /来源已变化/], [{ status: 'error' }, /无法确认/],
    [{ status: 'unchanged', rebuild: true }, /重新打包/], [{ status: 'restored' }, /已恢复/],
    [{ status: 'recoveryFailed', backupPath: 'backup-location' }, /backup-location/],
  ]) {
    const result = run(add(file), { REPLY: JSON.stringify(reply) })
    assert.equal(result.status, 1)
    assert.equal(result.stdout.trim().split('\n').length, 1)
    assert.equal(JSON.parse(result.stdout).name, component)
    assert.match(result.stderr, reason)
  }
})
