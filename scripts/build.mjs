import { build } from 'esbuild'
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import pkg from '../package.json' with { type: 'json' }

// 客户端工厂使用 DSH 注入的 React 和原生组件。归档读取器随 Host 打包，避免改动用户的公共依赖。
const client = await build({
  entryPoints: ['src/client.jsx'], outfile: 'dist/client.js', bundle: true,
  platform: 'browser', format: 'cjs', jsx: 'automatic', write: false, external: pkg.dsh.client.external,
  banner: { js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory: (require) => { const module = { exports: {} };` },
  footer: { js: 'return module.exports; }' },
})
// 安装向导和设置行的 CSS Module 由 DSH 随客户端工厂装卸，不依赖运行时生成的类名。
const [js, css] = ['js', 'css'].map(ext => client.outputFiles.find(file => file.path.endsWith('.' + ext)).text)
await mkdir('dist', { recursive: true })
await writeFile('dist/client.js', js + `, meta: () => ({ stylesheets: { 'client.css': { text: () => ${JSON.stringify(css)} } } }) });\n`)
// 包装入口可独立于安装树运行，不向 Profile 的 node_modules/.bin 注册命令。
await Promise.all(['host', 'cli', 'guard'].map(name => build({
  entryPoints: ['src/' + name + '.js'], outfile: 'dist/' + name + '.mjs', bundle: true, platform: 'node', format: 'esm',
  // yaml 的 Node 入口使用 CommonJS 加载内置模块。
  banner: { js: (name === 'cli' ? '#!/usr/bin/env node\n' : '') +
    "import { createRequire as createCjsRequire } from 'node:module'; const require = createCjsRequire(import.meta.url);" },
})))
for (const name of [
  'tar', 'yaml', 'semver', 'minizlib', 'minipass', '@isaacs/fs-minipass', 'chownr', 'yallist',
  '@deepseek-ai/dsh-client-ui-plugin-manager', '@deepseek-ai/dsh-client-ui-settings-general',
]) {
  const dir = 'node_modules/' + name
  const license = (await readdir(dir)).find(file => /^license(\.md)?$/i.test(file))
  await copyFile(dir + '/' + license, 'dist/LICENSE-' + name.replace('/', '-') + '.txt')
}
