// Builds dist/goal-plugin.js. A plain `bun build` also copies in zod's error
// messages for every language it knows; the plugin only ever uses English, so
// the locale index is replaced with the English one.
//
//   bun scripts/bundle-server.mjs [outfile]
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const outfile = process.argv[2] ? resolve(process.argv[2]) : join(root, "dist", "goal-plugin.js")
// Bun writes paths relative to the working directory into the bundle.
process.chdir(root)

let replaced = 0
const englishOnly = {
  name: "zod-english-only",
  setup(build) {
    build.onLoad({ filter: /zod[/\\]v4[/\\]locales[/\\]index\.js$/ }, () => {
      replaced += 1
      return { contents: 'export { default as en } from "./en.js"\n', loader: "js" }
    })
  },
}

const result = await Bun.build({
  entrypoints: ["./src/goal-plugin.js"],
  target: "node",
  format: "esm",
  plugins: [englishOnly],
})
if (!result.success) throw new AggregateError(result.logs, "the server bundle did not build")
if (replaced !== 1) throw new Error(`expected to replace zod's locale index once, replaced it ${replaced} times`)
await Bun.write(outfile, result.outputs[0])
console.log(`${outfile} ${result.outputs[0].size} bytes`)
