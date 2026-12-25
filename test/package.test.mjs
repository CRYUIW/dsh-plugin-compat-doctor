import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = path => readFileSync(join(root, path), 'utf8')
const json = path => JSON.parse(read(path))
const pkg = json('package.json')

test('package manifest declares a host-only DSH bundle', () => {
  assert.equal(pkg.name, 'dsh-plugin-compat-doctor')
  assert.match(pkg.version, /^0\.1\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.main, './index.js')
  assert.equal(pkg.icon, './icon.svg')
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.5 <0.4.0')
  assert.equal(pkg.engines.node, '>=20')
  assert.deepEqual(Object.keys(pkg.peerDependencies).sort(), [
    '@deepseek-ai/dsh-app-boot',
    '@deepseek-ai/dsh-sandbox',
    '@deepseek-ai/dsh-tools',
  ])
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.devDependencies, undefined)
  assert.equal(pkg.optionalDependencies, undefined)
  assert.equal(pkg.scripts.test, 'node --test')
  for (const lifecycle of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) {
    assert.equal(pkg.scripts[lifecycle], undefined)
  }
  assert.equal(pkg.dsh.manifestVersion, 1)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')

  const patch = read(pkg.dsh.bundle.patch)
  assert.match(patch, /^\s*-\s*insert:\s*$/m)
  assert.match(patch, /^\s*-?\s*id:\s*plugin-compat-doctor\s*$/m)
  assert.match(patch, /^\s*name:\s*dsh-plugin-compat-doctor\s*$/m)
})

test('published file list and exports resolve to repository files', () => {
  const required = [
    'index.js',
    'lib/compat.js',
    'lib/plugin.js',
    'cordis.patch.yml',
    'locale/en.json',
    'locale/zh.json',
    'detail/DETAIL.md',
    'detail/DETAIL.zh.md',
    'icon.svg',
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'SECURITY.md',
    'CHANGELOG.md',
  ]
  for (const path of required) {
    assert.equal(existsSync(join(root, path)), true, `${path} must exist`)
  }
  for (const entry of ['index.js', 'lib/*.js', 'cordis.patch.yml', 'locale/*.json', 'detail/*.md', 'icon.svg', 'README.md', 'README.zh-CN.md', 'LICENSE', 'SECURITY.md', 'CHANGELOG.md']) {
    assert.equal(pkg.files.includes(entry), true, `package.json files must include ${entry}`)
  }
  for (const entry of pkg.files) {
    if (entry.includes('*')) {
      const [prefix, suffix] = entry.split('*')
      const directory = join(root, prefix)
      assert.equal(existsSync(directory), true, `${entry} directory must exist`)
      assert.equal(
        readdirSync(directory).some(name => name.endsWith(suffix)),
        true,
        `${entry} must match at least one file`,
      )
    } else {
      assert.equal(existsSync(join(root, entry)), true, `${entry} must exist`)
    }
  }
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./package.json'], './package.json')
})

test('locale metadata, detail pages, icon, license, and changelog are publishable', () => {
  for (const [locale, detailPath] of [['en', 'detail/DETAIL.md'], ['zh', 'detail/DETAIL.zh.md']]) {
    const metadata = json(`locale/${locale}.json`)
    assert.equal(typeof metadata.meta.title, 'string')
    assert.ok(metadata.meta.title.length > 0)
    assert.equal(typeof metadata.meta.description, 'string')
    assert.ok(metadata.meta.description.length > 0)
    assert.equal(metadata.meta.detail, detailPath)
    assert.ok(read(detailPath).trim().length > 100)
  }
  const icon = read('icon.svg')
  assert.match(icon, /^<svg\b/)
  assert.doesNotMatch(icon, /<script\b|<foreignObject\b|xlink:href|\bhref\s*=|on[a-z]+\s*=/i)
  assert.match(read('LICENSE'), /^MIT License\b/)
  assert.match(read('CHANGELOG.md'), new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\]`, 'm'))
  const readme = read('README.md')
  assert.match(readme, /plugin_compat_scan/)
  assert.match(readme, /plugin_compat_disable/)
  assert.match(readme, /SECURITY\.md/)
})

test('runtime modules have no filesystem, process, network, or dynamic-code access', () => {
  const files = [
    'index.js',
    ...readdirSync(join(root, 'lib'))
      .filter(name => name.endsWith('.js'))
      .map(name => `lib/${name}`),
  ]
  for (const path of files) {
    const source = read(path)
    assert.doesNotMatch(
      source,
      /(?:from|import\()\s*['"](?:node:)?(?:fs|fs\/promises|child_process|http|https|http2|net|tls|dgram|worker_threads|module|vm)['"]/,
      `${path} must not import a privileged runtime module`,
    )
    assert.doesNotMatch(source, /\bfetch\s*\(/, `${path} must not call fetch`)
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function\s*\(/, `${path} must not use dynamic code`)
    assert.doesNotMatch(source, /process\.env|process\.binding|child_process/, `${path} must not touch process state`)
  }
})
