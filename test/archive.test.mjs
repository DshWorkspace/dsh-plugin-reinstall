import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, name } from './fixture.mjs'
import { inspectArchive } from '../src/archive.js'

test('同名同版本也必须真正安装归档里的新内容', async t => {
  await mkdir('.runtime', { recursive: true })
  const root = await mkdtemp('.runtime/archive-')
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'sample.tgz')
  const dir = file + '.contents/package'
  await fixture(file, 'initial')
  const before = await inspectArchive(file, name)
  await before.verify(dir)
  await fixture(file, 'updated')
  await assert.rejects(before.verify(dir), /client.js|host.js/)
  await assert.rejects(inspectArchive(file, 'other'), /dsh-example-sample/)
  await writeFile(file, 'damaged')
  await assert.rejects(inspectArchive(file, name))
})
