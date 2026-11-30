import assert from "node:assert/strict"
import { test } from "node:test"
import { cachedPricing, entryEndpoints, entryExprPrice, entryPrice, groupRatioOf, pricingTable } from "./pricing.mjs"

// new-api：model_ratio 1 = $0.002 / 1K = $2 / 1M token；
// 输出按 completion_ratio 乘，缓存读/写按 cache_ratio / create_cache_ratio 乘。

test("group ratios use the account's own group, a lone entry, or one", () => {
  assert.equal(groupRatioOf({ default: 1, vip: 0.8 }, "vip"), 0.8)
  // 只是分隔符写法不同（站点显示名和键名不一样）时按去掉分隔符后唯一命中的算。
  assert.equal(groupRatioOf({ "gpt_0.125全模型甩卖": 0.125, default: 1 }, "gpt-0.125全模型甩卖"), 0.125)
  assert.equal(groupRatioOf({ default: 1, vip: 0.8 }, "vip "), 0.8) // 空白不算另一个分组
  assert.equal(groupRatioOf({ default: 1, "gpt_vip": 0.5, "gpt-vip": 0.8 }, "gpt vip"), 1) // 两个都像就不猜
  assert.equal(groupRatioOf({ default: 1, vip: 0.8 }, ""), 1)
  assert.equal(groupRatioOf({ vip: 0.8 }, "unknown-group"), 0.8) // 只有一项时就是它
  assert.equal(groupRatioOf({ default: 0 }, ""), 1) // 0 不是倍率
  assert.equal(groupRatioOf(null, "x"), 1)
  assert.equal(groupRatioOf({ vip: "0.8" }, "vip"), 0.8)
})

test("a model ratio becomes USD per million tokens, with cache defaults", () => {
  assert.deepEqual(entryPrice({ model_ratio: 1, completion_ratio: 2 }), {
    input: 2, output: 4, cache: { read: 2, write: 2.5 },
  })
  // 站点给了缓存倍率就以它为准。
  assert.deepEqual(entryPrice({ model_ratio: 0.5, completion_ratio: 4, cache_ratio: 0.25, create_cache_ratio: 2 }), {
    input: 1, output: 4, cache: { read: 0.25, write: 2 },
  })
  // 账号分组倍率乘在两边。
  assert.deepEqual(entryPrice({ model_ratio: 1, completion_ratio: 1 }, 0.5), {
    input: 1, output: 1, cache: { read: 1, write: 1.25 },
  })
})

// 本站（new-api 的 tiered_expr）把真实单价写成表达式，系数就是美元 / 1M token；
// 这些表达式是从站点 /api/pricing 原样摘的，model_ratio 在那几行只是 37.5 的占位值。
test("billing expressions are the price, not the placeholder model ratio", () => {
  // 分段：标准上下文那一档才是常态价（>272K 的档位另算）。
  assert.deepEqual(entryExprPrice({
    model_ratio: 37.5, billing_mode: "tiered_expr",
    billing_expr: 'len <= 272000 ? tier("standard", p * 2 + c * 10 + cr * 0.1 + cc * 2.5) : tier("long_context", p * 4 + c * 20 + cr * 0.2 + cc * 5)',
  }), { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } })
  // 1 小时缓存写另有一档，宿主只有一个缓存写价：取 5/30 分钟的 cc。
  assert.deepEqual(entryExprPrice({
    billing_expr: 'tier("standard", p * 8 + c * 40 + cr * 0.4 + cc * 10 + cc1h * 16)',
  }), { input: 8, output: 40, cache: { read: 0.4, write: 10 } })
  // 只有 1 小时档时用它；没有缓存写的模型就是 0（Magpie 把 0 当没有缓存价）。
  assert.deepEqual(entryExprPrice({ billing_expr: 'tier("standard", p * 10 + c * 50 + cr * 0.25 + cc1h * 20)' }),
    { input: 10, output: 50, cache: { read: 0.25, write: 20 } })
  assert.deepEqual(entryExprPrice({ billing_expr: 'tier("standard", p*0.75 + c*3.75 + cr*0.075)' }),
    { input: 0.75, output: 3.75, cache: { read: 0.075, write: 0 } })
  // 高峰/低谷：两个档位都写在一个表达式里，取第一个（高峰）。
  assert.deepEqual(entryExprPrice({
    billing_expr: '((((hour("Asia/Shanghai") >= 9)) && ((hour("Asia/Shanghai") < 12))) || (((hour("Asia/Shanghai") >= 14)) && ((hour("Asia/Shanghai") < 18)))) ? tier("peak", p * 2 + c * 8 + cr * 0.04) : tier("off_peak", p * 1 + c * 4 + cr * 0.02)',
  }), { input: 2, output: 8, cache: { read: 0.04, write: 0 } })
  // 账号分组倍率乘在每一项上（本站 0.125 的分组）。
  assert.deepEqual(entryExprPrice({ billing_expr: 'tier("standard", p * 2 + c * 10 + cr * 0.1 + cc * 2.5)' }, 0.125),
    { input: 2 * 0.125, output: 10 * 0.125, cache: { read: 0.1 * 0.125, write: 2.5 * 0.125 } })
})

test("per-image and per-call expressions have no per-token price", () => {
  assert.equal(entryExprPrice({ billing_expr: 'tier("image", fixed(0.045)) * image_count' }), null)
  assert.equal(entryExprPrice({ billing_expr: 'tier("upscale", fixed(0.008)) * image_count' }), null)
  assert.equal(entryExprPrice({ billing_expr: "tier(\"standard\", img * 0.01)" }), null)
  // 没有表达式：这一行交给 model_ratio。
  assert.equal(entryExprPrice({ model_ratio: 1 }), undefined)
  assert.equal(entryExprPrice(null), undefined)
  // 有表达式但没有能用的每 token 系数：宁可说「无价」。
  assert.equal(entryExprPrice({ billing_expr: "tier(\"x\", 1)" }), null)
  assert.equal(entryExprPrice({ billing_expr: 'tier("x", p * 2' }), null)
})

test("fixed, free and unreadable rows never invent a per-token price", () => {
  assert.equal(entryPrice({ model_price: 0.1, quota_type: 1, model_ratio: 1 }), null)
  assert.equal(entryPrice({ quota_type: 1 }), null)
  assert.deepEqual(entryPrice({ model_ratio: 0 }), { free: true })
  assert.equal(entryPrice({}), null)
  assert.equal(entryPrice({ model_ratio: -1 }), null)
  assert.equal(entryPrice(null), null)
})

test("endpoint declarations are kept as the site wrote them, once each", () => {
  assert.deepEqual(entryEndpoints({ supported_endpoint_types: ["openai", "openai", "gemini", "", 3] }), ["openai", "gemini"])
  assert.deepEqual(entryEndpoints({}), [])
  assert.deepEqual(entryEndpoints(null), [])
})

test("the price list becomes cost, free, endpoint and unpriced tables", () => {
  const body = {
    group_ratio: { default: 1, vip: 0.5 },
    data: [
      { model_name: "chat-cheap", model_ratio: 1, completion_ratio: 3, supported_endpoint_types: ["openai"] },
      { model_name: "native", model_ratio: 2, completion_ratio: 1, supported_endpoint_types: ["anthropic", "gemini"] },
      { model_name: "free-model", model_ratio: 0 },
      { model_name: "per-call", model_price: 0.05, quota_type: 1, model_ratio: 1 },
      { model_name: "draw", model_ratio: 1, supported_endpoint_types: ["image-generation"] },
      { model_name: "unknown-ratio" },
      { model_name: "" },
    ],
  }
  const table = pricingTable(body, { group: "vip" })
  assert.deepEqual(table.cost.get("chat-cheap"), { input: 1, output: 3, cache: { read: 1, write: 1.25 } })
  assert.deepEqual(table.cost.get("native"), { input: 2, output: 2, cache: { read: 2, write: 2.5 } })
  assert.equal(table.cost.has("free-model"), false)
  assert.equal(table.free.has("free-model"), true)
  assert.deepEqual(table.endpoints.get("native"), ["anthropic", "gemini"])
  assert.equal(table.cost.has("per-call"), false)
  // 按张计价的模型没有每 token 价：说「无价」，而不是给一个错的。
  assert.equal(table.cost.has("draw"), false)
  assert.equal(table.unpriced.has("draw"), true)
  assert.equal(table.unpriced.has("per-call"), true)
  assert.equal(table.unpriced.has("unknown-ratio"), true)
  assert.equal(table.endpoints.size, 3)
})

test("a tiered_expr site is priced by its expressions, group ratio included", () => {
  const body = {
    group_ratio: { "gpt_0.125全模型甩卖": 0.125, default: 1 },
    data: [
      {
        model_name: "gpt-6.2-sol", model_ratio: 37.5, billing_mode: "tiered_expr",
        billing_expr: 'len <= 272000 ? tier("standard", p * 2 + c * 10 + cr * 0.1 + cc * 2.5) : tier("long_context", p * 4 + c * 20 + cr * 0.2 + cc * 5)',
        supported_endpoint_types: ["openai", "anthropic"],
      },
      {
        model_name: "gpt-image-2.6-flare", model_ratio: 37.5, billing_mode: "tiered_expr",
        billing_expr: 'tier("image", fixed(0.05)) * image_count',
        supported_endpoint_types: ["image-generation", "openai"],
      },
      { model_name: "BAAI/bge-m3", model_ratio: 0, supported_endpoint_types: ["openai"] },
    ],
  }
  // 授权时存的分组名和键名只差分隔符，仍然按账号真正的 0.125 算。
  const table = pricingTable(body, { group: "gpt-0.125全模型甩卖" })
  assert.deepEqual(table.cost.get("gpt-6.2-sol"), {
    input: 2 * 0.125, output: 10 * 0.125, cache: { read: 0.1 * 0.125, write: 2.5 * 0.125 },
  })
  // 按张的模型即使同时声明了 openai 也没有每 token 价。
  assert.equal(table.cost.has("gpt-image-2.6-flare"), false)
  assert.equal(table.unpriced.has("gpt-image-2.6-flare"), true)
  assert.equal(table.free.has("BAAI/bge-m3"), true)
})

test("an account group the site does not list prices at the default", () => {
  const body = { group_ratio: { default: 1, vip: 0.5 }, data: [{ model_name: "m", model_ratio: 1 }] }
  assert.equal(pricingTable(body, { group: "stranger" }).cost.get("m").input, 2)
})

test("tables that say nothing at all are no table", () => {
  assert.equal(pricingTable({ data: [{ model_name: "" }] }), null)
  assert.equal(pricingTable({ data: [] }), null)
  assert.equal(pricingTable(null), null)
  assert.equal(pricingTable({ success: false, message: "no" }), null)
})

test("the cached reader keeps its last good table and forgets a first failure", async () => {
  let answer = { data: [{ model_name: "a", model_ratio: 1 }] }
  let reads = 0
  let clock = 0
  const now = () => clock
  const read = cachedPricing({ ttlMs: 1000, now, load: async () => { reads++; return pricingTable(answer) } })

  const first = await read()
  assert.equal(first.cost.get("a").input, 2)
  assert.equal(reads, 1)
  clock += 500
  assert.equal(await read(), first) // 缓存窗口里不再读
  assert.equal(reads, 1)
  clock += 600
  assert.deepEqual(await read(), first) // 过期后重读，同一个答案
  assert.equal(reads, 2)

  // 站点出错时保留上一次读到的价目，不把「读失败」当成「没有价格」。
  let fail = false
  const flaky = cachedPricing({ ttlMs: 1000, now, load: async () => { if (fail) throw new Error("blocked"); return pricingTable(answer) } })
  const good = await flaky()
  fail = true
  clock += 5000
  assert.equal(await flaky(), good) // 读失败那一次原样交回上一次的价目
})

test("a reader that has never succeeded answers nothing, quietly", async () => {
  const read = cachedPricing({ load: async () => { throw new Error("no /api/pricing") } })
  assert.equal(await read(), null)
  const empty = cachedPricing({ load: async () => null })
  assert.equal(await empty(), null)
})
