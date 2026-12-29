import assert from 'node:assert/strict'
import test from 'node:test'
import { duplicateTarget, localPackage, localTarget } from '../src/source.js'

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

test('文件入口和重复安装弹框都识别带空格的 .tar.gz 来源，保留原路径和启停状态', () => {
  const path = '/out/测试 包.TAR.GZ'
  const pkg = { ...target, enabled: false, source: 'file:' + path }
  assert.equal(localTarget(path, [pkg]), pkg)
  assert.equal(duplicateTarget({ ...install, subject: { kind: 'tarball', spec: path } }, [pkg]), pkg)
  assert.equal(localTarget('/other/测试 包.TAR.GZ', [pkg]), undefined)
  assert.equal(localTarget(path, [pkg, { ...pkg, name: 'other' }]), undefined)
  assert.equal(localTarget(path, [{ ...pkg, readOnlyReason: 'management-required' }]), undefined)
})

test('只允许重装可管理的本地压缩包', () => {
  assert.ok(localPackage(target))
  for (const change of [{ name: 'dsh-plugin-reinstall' }, { installed: false }, { readOnlyReason: 'management-required' },
    { availability: 'installation' }, { removable: false }, { source: 'https://example.org/example.tgz' },
    { source: 'file:/dir' }, { source: 'link:/dir' }, { source: 'example@latest' },
    { source: 'file:/build/example.tar.gz.bak' }, { source: 'file:/build/example.tar' }]) {
    assert.ok(!localPackage({ ...target, ...change }))
  }
})

test('独立包和组合包声明相同行时，按各自登记的归档重装', () => {
  const owner = { ...target, name: '@tools/suite', source: 'file:/build/suite.tgz',
    rows: [{ rowId: target.name, moduleName: target.name }] }
  const packages = [owner, target]
  assert.equal(localTarget(target.source, packages), target)
  assert.equal(localTarget(owner.source, packages), owner)
  assert.equal(duplicateTarget(install, packages), target)
})
