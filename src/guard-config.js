import { readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMap, isSeq, parse, parseDocument } from 'yaml'
import { digest, snapshot, writeAtomic } from './cli-files.js'
import { plugin } from './source.js'

const guard = './' + plugin + '/guard.mjs'
const record = plugin + '/guard.json'
const settings = 'pnpm-workspace.yaml'
const lockfile = 'pnpm-lock.yaml'

function registrations(doc) {
  const value = doc.get('pnpmfile')
  const list = isSeq(value) ? value.toJSON() : value == null ? [] : [value]
  if (list.some(item => typeof item !== 'string' || !item)) throw new Error('无法识别已有的 pnpmfile 配置')
  return list
}

/** 只有登记、脚本和所有权记录三者一致，才能自动替换或移除保护文件。 */
async function guardState(dir) {
  const [script, marker, config] = await Promise.all([guard, record, settings].map(file => snapshot(join(dir, file))))
  if (!config) {
    if (!script && !marker) return {}
    throw new Error('找不到 ' + settings)
  }
  const doc = parseDocument(config.text)
  if (doc.errors.length || !isMap(doc.contents)) throw new Error('无法读取 ' + settings)
  const list = registrations(doc)
  const own = list.filter(item => resolve(dir, item) === join(dir, guard))
  if (!own.length && !script && !marker) return { config, doc, list }
  const saved = marker && JSON.parse(marker.text)
  if (!script || saved?.hash !== digest(script.text) || own.length !== 1 || own[0] !== guard) {
    throw new Error('pnpm 保护文件或登记已被改动，无法确认归属')
  }
  return { config, doc, list, script, marker, saved }
}

export async function guardEnabled(dir) {
  const { saved, doc } = await guardState(dir)
  if (saved && doc.get('ignorePnpmfile')) throw new Error('请先取消 ignorePnpmfile 设置')
  return !!saved
}

async function register(dir, doc, list) {
  // 配置 pnpmfile 会关闭默认探测。pnpm 11 只加载首先存在的一个默认文件。
  const value = doc.get('pnpmfile')
  const implicit = value == null
  if (implicit) {
    for (const file of ['.pnpmfile.mjs', '.pnpmfile.cjs']) {
      if (await snapshot(join(dir, file))) {
        list.push('./' + file)
        break
      }
    }
  }
  if (isSeq(value)) value.add(guard)
  else if (implicit) doc.set('pnpmfile', [...list, guard])
  else doc.set('pnpmfile', doc.createNode([doc.get('pnpmfile', true), guard]))
  return { implicit: implicit ? list : undefined, single: typeof value === 'string' }
}

function unregister(doc, list, saved) {
  const entries = doc.get('pnpmfile')
  // 恢复原有默认探测或单个入口，用户另外添加的 hook 始终保留。
  if (!isSeq(entries)) return doc.delete('pnpmfile')
  entries.delete(list.indexOf(guard))
  if (isDeepStrictEqual(saved.implicit, entries.toJSON())) doc.delete('pnpmfile')
  else if (saved.single && entries.items.length === 1) doc.set('pnpmfile', entries.items[0])
}

/** 由 pnpm 自己计算脚本校验和。若重新解析改变了任何依赖，拒绝本次开关。 */
async function syncLock(dir, oldLock, enabled, runPnpm) {
  const args = ['install', '--offline', '--ignore-scripts', '--lockfile-only']
  await runPnpm([...args, '--no-frozen-lockfile'])
  const before = parse(oldLock)
  const after = parse(await readFile(join(dir, lockfile), 'utf8'))
  if (enabled && !after.pnpmfileChecksum) throw new Error('pnpm 未加载保护脚本')
  delete before.pnpmfileChecksum
  delete after.pnpmfileChecksum
  if (!isDeepStrictEqual(before, after)) throw new Error('依赖解析发生变化，无法安全更新 pnpm 保护')
  await runPnpm([...args, '--frozen-lockfile'])
}

/** 调用方持有 Profile 写锁。已启用时只在随包脚本确有变化时同步。 */
export async function setGuard(dir, enabled, artifact, runPnpm) {
  const { config, doc, list, script, marker, saved } = await guardState(dir)
  if (!enabled && !saved) return
  if (!config) throw new Error('找不到 ' + settings)
  if (enabled && doc.get('ignorePnpmfile')) throw new Error('请先取消 ignorePnpmfile 设置')
  const code = enabled ? await readFile(artifact, 'utf8') : undefined
  if (enabled && code === script?.text) return
  const lock = await snapshot(join(dir, lockfile))
  if (!lock) throw new Error('找不到 ' + lockfile)
  const original = { [settings]: config, [lockfile]: lock, [guard]: script, [record]: marker }
  try {
    if (enabled) {
      const registration = saved ?? await register(dir, doc, list)
      await writeAtomic(join(dir, guard), code)
      await writeAtomic(join(dir, record), JSON.stringify({ ...registration, hash: digest(code) }))
    } else unregister(doc, list, saved)
    if (!enabled || !saved) await writeAtomic(join(dir, settings), doc.toString(), config.mode)
    await syncLock(dir, lock.text, enabled, runPnpm)
    if (!enabled) {
      await rm(join(dir, guard))
      await rm(join(dir, record))
    }
  } catch (error) {
    for (const [name, entry] of Object.entries(original)) {
      const path = join(dir, name)
      if (!entry) await rm(path, { force: true })
      else await writeAtomic(path, entry.text, entry.mode)
    }
    throw error
  }
}
