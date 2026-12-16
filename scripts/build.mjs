import { build } from 'esbuild'
import { copyFile, readdir } from 'node:fs/promises'
import pkg from '../package.json' with { type: 'json' }

// 客户端工厂使用 DSH 注入的 React 和原生组件。归档读取器随 Host 打包，避免改动用户的公共依赖。
await build({
  entryPoints: ['src/client.jsx'], outfile: 'dist/client.js', bundle: true,
  platform: 'browser', format: 'cjs', jsx: 'automatic', external: pkg.dsh.client.external,
  banner: { js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory: (require) => { const module = { exports: {} };` },
  footer: { js: 'return module.exports; } });' },
})
await build({
  entryPoints: ['src/host.js'], outfile: 'dist/host.mjs', bundle: true, platform: 'node', format: 'esm',
})
for (const name of ['tar', 'minizlib', 'minipass', '@isaacs/fs-minipass', 'chownr', 'yallist']) {
  const dir = 'node_modules/' + name
  const license = (await readdir(dir)).find(file => /^license(\.md)?$/i.test(file))
  await copyFile(dir + '/' + license, 'dist/LICENSE-' + name.replace('/', '-') + '.txt')
}
