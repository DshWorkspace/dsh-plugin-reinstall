import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { create, extract } from 'tar'
import pkg from '../package.json' with { type: 'json' }

export const name = 'dsh-example-sample'
export const path = '/api/reinstall-sample'

/** 使用 npm 的 package/ 归档布局。标记同时由实际 Host 路由和 Web 插槽提供。 */
export async function fixture(file, marker, {
  version = '1.0.0', packageName = name, dependencies, engines, fail = false, client = marker, reinstaller,
} = {}) {
  const cwd = file + '.contents'
  const dir = join(cwd, 'package')
  await mkdir(dir, { recursive: true })
  const manifest = {
    name: packageName, version, type: 'module', dependencies, engines,
    exports: { '.': './host.js', './client': './client.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }
  let patch = '- insert:\n'
  if (reinstaller) {
    // 按正式归档布局嵌入重装器，标记在新版客户端脚本运行后才可见。
    const plugin = join(dir, 'node_modules', pkg.name)
    await mkdir(plugin, { recursive: true })
    await extract({ file: reinstaller.artifact, cwd: plugin, strip: 1 })
    manifest.dependencies = { [pkg.name]: pkg.version }
    manifest.bundleDependencies = [pkg.name]
    patch += '    - id: ' + pkg.name + '\n      name: ' + pkg.name + '\n'
    await appendFile(join(plugin, pkg.exports['./client']), '\nwindow.reinstallMarker = ' + JSON.stringify(marker) + '\n')
    if (reinstaller.fail) await appendFile(join(plugin, pkg.exports['.']), '\nthrow new Error("embedded startup failure")\n')
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'cordis.patch.yml'), patch + '    - id: ' + name + '\n      name: ' + name + '\n')
  await writeFile(join(dir, 'host.js'), `
    import { existsSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    // 联调可暂缓模块加载，在 Host 尚未返回结果时操作真实进度弹框。
    const limit = Date.now() + 15000
    while (existsSync(process.env.DSH_HOME + '/hold-startup') && Date.now() < limit) await setTimeout(30)
    export const inject = ['connection']
    export function apply(ctx) {
      ${fail ? 'throw new Error("sample startup failure")' : ''}
      if (existsSync(process.env.DSH_HOME + '/blocked')) throw new Error('old version cannot start')
      ctx.effect(() => ctx.connection.fetch.register({
        path: '${path}', methods: ['GET'], requestBody: 'buffered',
        async fetch() { return new Response('${marker}') }
      }))
    }
  `)
  await writeFile(join(dir, 'client.js'), `
    window.__ModuleLoader__.load({ id: '${name}', factory: () => ({
      inject: ['slots', 'remote', 'remote.pluginManager'],
      apply(ctx) {
        // 模拟文件增强的调用方，使用当前 Profile 的真实包列表。
        ctx.effect(() => {
          window.tryReinstallFile = async file => {
            const bundles = await ctx.remote.pluginManager.listBundles({})
            if (!bundles.ok) throw new Error(bundles.error.message)
            return ctx.get('pluginReinstall').tryReinstall(file, bundles.value)
          }
          return () => { delete window.tryReinstallFile }
        })
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: '${name}'
        }, () => 'client-${client}'))
      }
    }) })
  `)
  await create({ cwd, file, gzip: true }, ['package'])
}

/** 在离线环境中真实增删一项依赖，不依赖公开注册表的发布状态。 */
export async function dependency(home) {
  const dir = join(home, 'package')
  await mkdir(dir)
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'sample-dependency', version: '1.0.0' }))
  const file = join(home, 'dep.tgz')
  await create({ cwd: home, file, gzip: true }, ['package'])
  return { 'sample-dependency': 'file:' + file }
}
