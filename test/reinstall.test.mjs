import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { reinstall } from '../src/reinstall.js'
import { fixture } from './fixture.mjs'

// 实际包和目录操作走重装流程，仅控制 DSH 返回的安装错误和依赖恢复结果。
for (const hasLock of [false, true]) {
  test((hasLock ? '依赖恢复失败' : '原安装没有锁文件') + '时保留作用域包备份并报告恢复不完整', async t => {
    await mkdir('.runtime', { recursive: true })
    const dir = await mkdtemp('.runtime/reinstall-')
    t.after(() => rm(dir, { recursive: true, force: true }))
    const name = '@example/plugin'
    const archive = join(dir, 'plugin.tgz')
    const source = 'file:' + archive
    await fixture(archive, 'new', { packageName: name })
    const target = join(dir, 'node_modules', name)
    const sibling = join(dir, 'node_modules/@example/other')
    const manifest = join(dir, 'package.json')
    const lock = join(dir, 'pnpm-lock.yaml')
    const workspace = join(dir, 'pnpm-workspace.yaml')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'host.js'), 'old')
    await writeFile(sibling, 'untouched')
    await writeFile(manifest, '{}')
    if (hasLock) await writeFile(lock, 'old lock')
    const calls = []
    const pluginManager = {
      async change(operation) {
        try { await operation({}) } catch (error) {
          return { application: 'failed', error: { diagnostic: error.message } }
        }
      },
      listBundles: () => [{ name, source, installed: true, availability: 'profile', removable: true }],
      readRestoredFiles: () => new Map([[manifest, '{}'], [lock, hasLock ? 'old lock' : undefined]]),
      async restoreFiles(files) {
        for (const [path, text] of files) {
          if (text === undefined) await rm(path, { force: true })
          else await writeFile(path, text)
        }
      },
      async runPnpm(args) {
        calls.push(args)
        if (args[0] === 'add') {
          await mkdir(target)
          await writeFile(join(target, 'new.js'), 'partial')
          await writeFile(manifest, '{"changed":true}')
          await writeFile(lock, 'new lock')
          await writeFile(workspace, 'allowBuilds: {}')
          return { exitCode: 1, output: 'ERR_PNPM_ADD' }
        }
        return { exitCode: 1, output: 'ERR_PNPM_REPAIR' }
      },
    }
    const result = await reinstall({ profileContext: { dir }, pluginManager }, name, source)
    assert.equal(result.status, 'recoveryFailed')
    assert.match(result.message, /ERR_PNPM_ADD/)
    assert.match(result.message, hasLock ? /ERR_PNPM_REPAIR/ : /pnpm-lock\.yaml/)
    assert.deepEqual(calls, hasLock ? [['add', archive], ['install', '--frozen-lockfile']] : [['add', archive]])
    const saved = join(result.backupPath, 'node_modules/@example')
    assert.deepEqual(await readdir(saved), ['plugin'])
    assert.equal(await readFile(join(saved, 'plugin/host.js'), 'utf8'), 'old')
    assert.deepEqual(await readdir(target), ['host.js'])
    assert.equal(await readFile(join(target, 'host.js'), 'utf8'), 'old')
    assert.equal(await readFile(sibling, 'utf8'), 'untouched')
    assert.equal(await readFile(workspace, 'utf8'), 'allowBuilds: {}')
    assert.equal(await readFile(manifest, 'utf8'), '{}')
    if (hasLock) assert.equal(await readFile(lock, 'utf8'), 'old lock')
    else await assert.rejects(readFile(lock), { code: 'ENOENT' })
  })
}
