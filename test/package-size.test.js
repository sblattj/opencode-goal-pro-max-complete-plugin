import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const manifest = JSON.parse(read("package.json"))
const bundle = read("dist/goal-plugin.js")

test("installing the package installs nothing else", () => {
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    assert.equal(manifest[field], undefined, `${field}: bundle it and list it under devDependencies instead`)
  }
})

test("the server bundle needs only node built-ins", () => {
  // Bun's own scanner, so multi-line, bare and dynamic imports all count.
  const imported = new Bun.Transpiler({ loader: "js" }).scanImports(bundle).map((entry) => entry.path)
  assert.ok(imported.length > 0, "found no imports, so this check is not reading the bundle")
  assert.deepEqual(imported.filter((name) => !name.startsWith("node:")), [])
})

test("the server bundle carries zod's English messages only", () => {
  const locales = [...bundle.matchAll(/^\/\/ .*zod\/v4\/locales\/(.+)$/gm)].map((match) => match[1])
  assert.deepEqual(locales.sort(), ["en.js", "index.js"])
  assert.ok(Buffer.byteLength(bundle) < 850_000, "the server bundle grew; see what was added")
})

test("repo-only files stay out of the package", () => {
  const listed = manifest.files.map((entry) => entry.replace(/^\.?\//, "").replace(/\/.*$/, ""))
  for (const entry of ["src", "demo", "CHANGELOG.md"]) assert.ok(!listed.includes(entry), `${entry} is listed in "files"`)
})
