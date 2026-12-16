import assert from 'node:assert/strict'
import test from 'node:test'
import { duplicateTarget, localPackage } from '../src/source.js'

const target = { name: 'example', installed: true, availability: 'profile', removable: true, source: 'file:/build/example.tgz' }
const install = { phase: 'failed', open: true, subject: { spec: '/build/example.tgz', kind: 'tarball' },
  failure: { error: { code: 'already-installed' } } }

test('重复安装按来源匹配，忽略同名文件、其他错误、已关闭的弹窗和多义来源', () => {
  const other = { ...target, name: 'other', source: 'file:/other/example.tgz' }
  assert.equal(duplicateTarget(install, [other, target]), target)
  assert.equal(duplicateTarget({ ...install, subject: { ...install.subject, spec: target.source } }, [target]), target)
  assert.equal(duplicateTarget(install, [other]), undefined)
  assert.equal(duplicateTarget(install, [target, { ...target, name: 'duplicate' }]), undefined)
  assert.equal(duplicateTarget({ ...install, open: false }, [target]), undefined)
  assert.equal(duplicateTarget({ ...install, phase: 'running' }, [target]), undefined)
  assert.equal(duplicateTarget({ ...install, failure: { error: { code: 'permission' } } }, [target]), undefined)
})

test('只允许重装可管理的本地压缩包', () => {
  assert.ok(localPackage(target))
  for (const change of [{ name: 'dsh-plugin-reinstall' }, { installed: false }, { readOnlyReason: 'management-required' },
    { availability: 'installation' }, { removable: false }, { source: 'https://example.org/example.tgz' },
    { source: 'file:/dir' }, { source: 'link:/dir' }, { source: 'example@latest' }]) {
    assert.ok(!localPackage({ ...target, ...change }))
  }
})
