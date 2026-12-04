import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"

const read = async (name) => readFile(new URL(name, import.meta.url), "utf8")

test("engines.magpie names one lowest version, in the form magpie reads", async () => {
  // magpie 的 needs.go（needsOf）只认 ">=0.1.x"：别的写法等于没写，
  // 老版本 magpie 就会照常装上需要新宿主的版本。
  const pkg = JSON.parse(await read("./package.json"))
  const engine = pkg.engines?.magpie
  assert.equal(typeof engine, "string")
  assert.match(engine, /^>=\d+\.\d+\.\d+$/)
})

test("VERSION, what the site is told, is package.json's version", async () => {
  // x-kunrouter-client 报的版本必须和 package.json 一致，否则站点侧
  // 看到的是上一个版本。
  const pkg = JSON.parse(await read("./package.json"))
  const index = await read("./index.mjs")
  const version = index.match(/const VERSION = "([^"]+)"/)?.[1]
  assert.equal(version, pkg.version)
})
