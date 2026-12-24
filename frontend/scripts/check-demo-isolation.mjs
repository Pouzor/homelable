/**
 * Fails when code or data of the live demo (src/demo) ends up in another build.
 *
 * Usage: node scripts/check-demo-isolation.mjs <demo build> <other build>...
 *
 * The strings to look for are read from src/demo itself, so new demo content is
 * covered without touching this file. Only strings found in the demo build count:
 * that proves they survive minification and that the search can see them.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const DEMO = path.join(SRC, 'demo')
const MIN_LENGTH = 6
// Sentences, sample addresses and storage keys. A lone word such as an event
// name or an icon id can legitimately come from the app or from a library.
const DISTINCTIVE = /\S\s+\S|\.lan\b|^\d+\.\d+\.\d+\.\d+$|^homelable_demo/
// Far below the real count: a lower one means the search itself is broken.
const MIN_MARKERS = 50

const files = (dir, pattern) => fs.readdirSync(dir, { recursive: true })
  .map((file) => path.join(dir, file))
  .filter((file) => pattern.test(file) && !file.includes('__tests__'))
const read = (list) => list.map((file) => fs.readFileSync(file, 'utf8')).join('\n')

function strings(file) {
  const found = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return
    if (ts.isJsxAttribute(node) && node.name.getText() === 'className') return
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) found.push(node.text.trim())
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true))
  return found
}

function bundle(dir) {
  const js = files(dir, /\.js$/)
  if (js.length === 0) throw new Error(`No JavaScript in ${dir}: build it first`)
  return read(js)
}

const [demoDir, ...otherDirs] = process.argv.slice(2)
if (otherDirs.length === 0) {
  console.error('Usage: check-demo-isolation.mjs <demo build> <other build>...')
  process.exit(2)
}

const demoBundle = bundle(demoDir)
const appSource = read(files(SRC, /\.tsx?$/).filter((file) => !file.startsWith(DEMO + path.sep)))
const markers = [...new Set(files(DEMO, /\.tsx?$/).flatMap(strings))]
  .filter((text) => text.length >= MIN_LENGTH && DISTINCTIVE.test(text)
    && demoBundle.includes(text) && !appSource.includes(text))

if (markers.length < MIN_MARKERS) {
  console.error(`Only ${markers.length} demo strings found in ${demoDir}: is it a demo build?`)
  process.exit(1)
}

let failed = false
for (const dir of otherDirs) {
  const code = bundle(dir)
  const leaks = markers.filter((text) => code.includes(text))
  console.log(`${dir}: ${leaks.length} of ${markers.length} demo strings`)
  for (const text of leaks.slice(0, 20)) console.log(`  ${JSON.stringify(text.slice(0, 100))}`)
  failed ||= leaks.length > 0
}
process.exit(failed ? 1 : 0)
