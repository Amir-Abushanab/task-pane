#!/usr/bin/env node
// Keeps every package, plugin manifest and hard-coded version in step with the
// root package.json, which is the one source of truth.
//
//   node scripts/version.mjs check            fail if anything disagrees (CI)
//   node scripts/version.mjs patch|minor|major
//   node scripts/version.mjs 1.2.3
//
// Pushing a new version to main makes CI tag it and publish a GitHub Release.
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = f => fs.readFileSync(path.join(root, f), 'utf8')
const write = (f, s) => fs.writeFileSync(path.join(root, f), s)

const json = f => ({ file: f, pattern: /("version":\s*")(\d+\.\d+\.\d+)(")/ })
const targets = [
  json('packages/core/package.json'),
  json('packages/tui/package.json'),
  json('packages/task-pane/package.json'),
  ...['antigravity', 'claude-code', 'codex', 'opencode', 'pi'].map(a => json(`adapters/${a}/package.json`)),
  json('adapters/claude-code/.claude-plugin/plugin.json'),
  {
    file: 'adapters/codex/src/statusline.ts',
    pattern: /(serverInfo: \{ name: 'task-pane', version: ')(\d+\.\d+\.\d+)(')/,
  },
  { file: 'adapters/antigravity/src/mcp.ts', pattern: /(const VERSION = ')(\d+\.\d+\.\d+)(')/ },
  { file: 'adapters/antigravity/src/plugin.ts', pattern: /(version: ')(\d+\.\d+\.\d+)(')/ },
  {
    file: 'adapters/antigravity/src/view.html',
    pattern: /(Info: \{ name: 'task-pane', version: ')(\d+\.\d+\.\d+)(')/g,
  },
]

const current = JSON.parse(read('package.json')).version
const arg = process.argv[2]
if (!arg) {
  console.error('usage: node scripts/version.mjs check | patch | minor | major | <x.y.z>')
  process.exit(2)
}

if (arg === 'check') {
  const wrong = []
  for (const t of targets) {
    const found = [...read(t.file).matchAll(new RegExp(t.pattern, 'g'))].map(m => m[2])
    if (!found.length) wrong.push(`${t.file}: no version found`)
    for (const v of found) if (v !== current) wrong.push(`${t.file}: ${v}`)
  }
  if (wrong.length) {
    console.error(`Versions differ from package.json (${current}):\n  ${wrong.join('\n  ')}`)
    console.error('Run: node scripts/version.mjs ' + current)
    process.exit(1)
  }
  console.log(`All versions are ${current}`)
  process.exit(0)
}

const [major, minor, patch] = current.split('.').map(Number)
const next =
  arg === 'major'
    ? `${major + 1}.0.0`
    : arg === 'minor'
      ? `${major}.${minor + 1}.0`
      : arg === 'patch'
        ? `${major}.${minor}.${patch + 1}`
        : arg
if (!/^\d+\.\d+\.\d+$/.test(next)) {
  console.error(`Not a version: ${next}`)
  process.exit(2)
}

write('package.json', read('package.json').replace(/("version":\s*")[^"]+(")/, `$1${next}$2`))
for (const t of targets) write(t.file, read(t.file).replace(t.pattern, `$1${next}$3`))
console.log(`${current} -> ${next}. Commit and push to main to release v${next}.`)
