// Builds the `task-pane` npm package into dist/: the core, the terminal pane and the
// Codex, Antigravity, OpenCode and pi adapters, compiled to JavaScript (Node won't run
// TypeScript from node_modules). The Claude Code plugin installs from GitHub instead.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const here = import.meta.dirname
const root = path.resolve(here, '../..')
const dist = path.join(here, 'dist')
const { version } = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'))

fs.rmSync(dist, { recursive: true, force: true })
const tsc = createRequire(import.meta.url).resolve('typescript/lib/tsc.js')
execFileSync(process.execPath, [tsc, '-p', path.join(here, 'tsconfig.build.json')], { stdio: 'inherit' })

// The workspace imports the core as @task-pane/core; in the package it's a relative path.
const core = path.join(dist, 'packages/core/src')
const walk = dir =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
for (const file of walk(dist).filter(f => /\.jsx?$/.test(f))) {
  const rel = target => {
    const r = path.relative(path.dirname(file), path.join(core, target))
    return r.startsWith('.') ? r : `./${r}`
  }
  const src = fs.readFileSync(file, 'utf8')
  const out = src
    .replace(/(['"])@task-pane\/core\/node\1/g, `'${rel('node.js')}'`)
    .replace(/(['"])@task-pane\/core\1/g, `'${rel('index.js')}'`)
  if (out !== src) fs.writeFileSync(file, out)
}

// Files read at run time, and a package.json per folder: ES modules, and the version
// the Codex installer reads.
fs.copyFileSync(
  path.join(root, 'adapters/antigravity/src/view.html'),
  path.join(dist, 'adapters/antigravity/src/view.html'),
)
fs.copyFileSync(
  path.join(root, 'adapters/codex/tracker-instructions.md'),
  path.join(dist, 'adapters/codex/tracker-instructions.md'),
)
for (const dir of [
  'packages/core',
  'packages/tui',
  'adapters/codex',
  'adapters/antigravity',
  'adapters/opencode',
  'adapters/pi',
])
  fs.writeFileSync(path.join(dist, dir, 'package.json'), JSON.stringify({ type: 'module', version }, null, 2) + '\n')
fs.chmodSync(path.join(dist, 'packages/tui/src/cli.js'), 0o755)

// npm shows the package's README; image paths point at GitHub so they resolve there.
const readme = fs
  .readFileSync(path.join(root, 'README.md'), 'utf8')
  .replace(/src="assets\//g, 'src="https://raw.githubusercontent.com/Amir-Abushanab/task-pane/main/assets/')
  .replace(/\]\((?!https?:)([^)]+)\)/g, '](https://github.com/Amir-Abushanab/task-pane/blob/main/$1)')
fs.writeFileSync(path.join(here, 'README.md'), readme)
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(here, 'LICENSE'))
console.log(`built task-pane ${version} into ${path.relative(root, dist)}`)
