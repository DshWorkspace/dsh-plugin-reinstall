import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { create, extract } from 'tar'
import pkg from '../package.json' with { type: 'json' }

export const name = 'dsh-example-sample'
export const path = '/api/reinstall-sample'
export const workspace = 'sample-toolkit'
export const component = 'dsh-fixes'
export const terminal = 'dsh-global-terminal'
export const terminalPath = '/api/reinstall-terminal'
export const shellPath = '/api/reinstall-shell'

const patch = (names, disabled = []) => '- insert:\n' + names.map(id =>
  '    - id: ' + id + '\n      name: ' + id + '\n' + (disabled.includes(id) ? '      disabled: true\n' : '')).join('')

/** 使用 npm 的 package/ 归档布局。标记同时由实际 Host 路由和 Web 插槽提供。 */
export async function fixture(file, marker, options) {
  const cwd = file + '.contents'
  await sample(join(cwd, 'package'), marker, options)
  await create({ cwd, file, gzip: true }, ['package'])
}

async function pluginFiles(dir, packageName, { version = '1.0.0', dependencies, engines, external, row = packageName } = {}) {
  await mkdir(dir, { recursive: true })
  const manifest = {
    name: packageName, version, type: 'module', dependencies, engines,
    exports: { '.': './host.js', './client': './client.js', './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', external } },
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'cordis.patch.yml'), patch([row]))
}

async function sample(dir, marker, { packageName = name, fail = false, client = marker, ...options } = {}) {
  await pluginFiles(dir, packageName, options)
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
    window.__ModuleLoader__.load({ id: '${packageName}', factory: () => ({
      inject: ['slots', 'remote', 'remote.pluginManager'],
      apply(ctx) {
        // 模拟文件增强的调用方，使用当前 Profile 的真实包列表。
        ctx.effect(() => {
          window.tryReinstallFile = async file => {
            const bundles = await ctx.remote.pluginManager.listBundles({})
            if (!bundles.ok) throw new Error(bundles.error.message)
            return await ctx.get('pluginReinstall').tryReinstall(file, bundles.value, new AbortController().signal)
          }
          // 首次启动快照不会反映热更新，读取当前页面实际使用的模块清单。
          window.sampleDependencies = () => ctx.get('modules').manifest.modules.find(row => row.id === '${packageName}').external ?? []
          return () => { delete window.tryReinstallFile; delete window.sampleDependencies }
        })
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: '${packageName}'
        }, () => 'client-${client}'))
      }
    }) })
  `)
}

/** 总包只提供插件行，三个模块都从随包依赖加载。终端默认关闭，由测试 Profile 显式开启。 */
export async function bundleFixture(file, artifact, marker, failure) {
  const cwd = file + '.contents'
  const dir = join(cwd, 'package')
  const modules = join(dir, 'node_modules')
  const plugin = join(modules, pkg.name)
  await mkdir(plugin, { recursive: true })
  await extract({ file: artifact, cwd: plugin, strip: 1 })
  await appendFile(join(plugin, pkg.exports['./client']), '\nwindow.reinstallMarker = ' + JSON.stringify(marker) + '\n')
  // CLI 单组件自更新需确实替换 Host，覆盖持有本机连接的插件自身被卸载的场景。
  await appendFile(join(plugin, pkg.exports['.']), `
    // 模拟装入整包时 Client 先于 Host 的路由恢复。
    if ((await import('node:fs')).existsSync(process.env.DSH_HOME + '/slow-reinstaller')) {
      await (await import('node:timers/promises')).setTimeout(1500)
    }
  `)
  if (failure === 'reinstaller') await appendFile(join(plugin, pkg.exports['.']), '\nthrow new Error("embedded startup failure")\n')
  await sample(join(modules, component), marker, { packageName: component, fail: failure === 'sample' })
  await pluginFiles(join(modules, terminal), terminal)
  // 每次 apply 都重新分配，区分实例被重建和原进程继续运行，即使版本和文件都没变。
  await writeFile(join(modules, terminal, 'host.js'), `
    import { randomUUID } from 'node:crypto'
    export const inject = ['connection']
    export function apply(ctx) {
      const id = randomUUID()
      // 通过真实的 DSH Shell 服务检查命令位置，只执行固定探针。
      ctx.effect(() => ctx.connection.fetch.register({
        path: '${shellPath}', methods: ['GET'], requestBody: 'buffered',
        async fetch() {
          const shell = ctx.get('shell')
          const spec = shell.resolve({ command: 'command -v dsh', dshEnv: ctx.get('shellEnv').collect({}) })
          const result = await (await shell.execute(spec)).result()
          return new Response((result.stdout.text || result.stderr.text).trim())
        }
      }))
      ctx.effect(() => ctx.connection.fetch.register({
        path: '${terminalPath}', methods: ['GET'], requestBody: 'buffered',
        async fetch() { return new Response(id) }
      }))
    }
  `)
  await writeFile(join(modules, terminal, 'client.js'), `
    window.__ModuleLoader__.load({ id: '${terminal}', factory: () => ({
      apply(ctx) {
        window.terminalId = crypto.randomUUID()
        ctx.effect(() => () => { delete window.terminalId })
      }
    }) })
  `)
  await packBundle(file, workspace, { [component]: '1.0.0', [pkg.name]: pkg.version, [terminal]: '1.0.0' }, [terminal])
}

/** 已停用的组件仍是安装来源。多个组合包可提供同一行，测试时不让它们注册相同路由。 */
export async function disabledBundle(file, packageName, members) {
  const dependencies = {}
  for (const id of members) {
    await sample(join(file + '.contents', 'package/node_modules', id), 'embedded', { packageName: id })
    dependencies[id] = '1.0.0'
  }
  await packBundle(file, packageName, dependencies, members)
}

async function packBundle(file, packageName, dependencies, disabled) {
  const cwd = file + '.contents'
  const dir = join(cwd, 'package')
  const bundleDependencies = Object.keys(dependencies)
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: packageName, version: '0.0.0', private: true, dependencies, bundleDependencies,
    exports: { './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(dir, 'cordis.patch.yml'), patch(bundleDependencies, disabled))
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
