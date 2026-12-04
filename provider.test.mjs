import assert from "node:assert/strict"
import { test, after, beforeEach } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { KunRouterPlugin, _internal } from "./index.mjs"

const realFetch = globalThis.fetch
after(() => { globalThis.fetch = realFetch })
// 价目表是进程级缓存：每个测试从干净的缓存开始，别拿到上一个测试的价格。
beforeEach(() => _internal.forgetPricing())
const auth = { type: "api", key: "sk-abcdefghijkl", metadata: { accessToken: "pat-test", group: "old-group" } }
const getAuth = async () => auth
const plugin = (options = {}) => KunRouterPlugin({ magpie: { option: (_, key) => ({ registration_entry: false, ...options })[key] } })
const active = (overrides = {}) => ({ subscription: {
  id: 1, plan_id: 1, status: "active", end_time: Math.floor(Date.now() / 1000) + 86400,
  amount_total: 5000000, amount_used: 0, allow_wallet_overflow: true, ...overrides,
} })

function serveUsage({ wallet = 0, preference = "subscription_first", subscriptions = [active()], failPlans = false, failSubscriptions = false } = {}) {
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } })
    if (path === "/api/user/self") return Response.json({ success: true, data: { quota: wallet, used_quota: 99999999, group: "user-group" } })
    if (path === "/api/subscription/self") {
      if (failSubscriptions) throw new Error("unavailable")
      return Response.json({ success: true, data: { billing_preference: preference, subscriptions } })
    }
    if (path === "/api/subscription/plans") {
      if (failPlans) throw new Error("unavailable")
      return Response.json({ data: [{ plan: { id: 1, title: "Plan" } }] })
    }
    if (path === "/api/desktop/keys") return Response.json({ data: { items: [] } })
    throw new Error(`unexpected request ${url}`)
  }
}

// Magpie 的额度契约：aside 不参与路由；零钱包等于已用 100%。
const routing = (usage) => usage.windows.filter((w) => !w.aside)
const exhausted = (usage) => routing(usage).some((w) => w.balance === 0 || w.used >= 100)

test("zero wallet does not block a funded subscription", async () => {
  serveUsage()
  const usage = await (await plugin()).auth.usage(getAuth)
  assert.equal(exhausted(usage), false)
  assert.equal(usage.windows.find((w) => w.name === "钱包").aside, true)
  assert.equal(routing(usage)[0].name, "Plan")
  assert.doesNotMatch(usage.windows.find((w) => w.name === "钱包").display, /已用/)
})

test("billing modes and wallet overflow match the server", async () => {
  for (const [preference, wallet, overflow, used, expected] of [
    ["subscription_only", 0, true, 0, false],
    ["subscription_only", 500000, true, 5000000, true],
    ["wallet_only", 0, true, 0, true],
    ["wallet_only", 500000, false, 5000000, false],
    ["subscription_first", 500000, true, 5000000, false],
    ["subscription_first", 500000, false, 5000000, true],
    ["wallet_first", 500000, false, 5000000, false],
    ["wallet_first", 0, false, 0, false],
  ]) {
    serveUsage({ preference, wallet, subscriptions: [active({ amount_used: used, allow_wallet_overflow: overflow })] })
    assert.equal(exhausted(await (await plugin()).auth.usage(getAuth)), expected, `${preference}/${wallet}/${overflow}/${used}`)
  }
})

test("one exhausted subscription cannot block another usable subscription", async () => {
  serveUsage({ subscriptions: [active({ amount_used: 5000000, allow_wallet_overflow: false }), active({ id: 2, plan_id: 2 })] })
  const usage = await (await plugin()).auth.usage(getAuth)
  assert.equal(exhausted(usage), false)
  assert.equal(routing(usage)[0].name, "订阅 #2")
})

test("all windows of a selected subscription must have allowance", async () => {
  serveUsage({ subscriptions: [active({ allow_wallet_overflow: false, quota_windows: [{ quota_limit: 100, used: 100, window_seconds: 86400 }] })] })
  assert.equal(exhausted(await (await plugin()).auth.usage(getAuth)), true)
})

test("one strict active subscription blocks subscription-first wallet overflow", async () => {
  serveUsage({ wallet: 500000, subscriptions: [active({ amount_used: 5000000 }), active({ id: 2, amount_used: 5000000, allow_wallet_overflow: false })] })
  assert.equal(exhausted(await (await plugin()).auth.usage(getAuth)), true)
})

test("subscription details option cannot change routing availability", async () => {
  for (const used of [0, 5000000]) {
    serveUsage({ preference: "subscription_only", subscriptions: [active({ amount_used: used })] })
    const full = await (await plugin()).auth.usage(getAuth)
    const hidden = await (await plugin({ period_window: false })).auth.usage(getAuth)
    assert.equal(exhausted(hidden), exhausted(full))
  }
})

test("missing or expired subscriptions cannot fund subscription-only requests", async () => {
  for (const subscriptions of [[], [active({ end_time: 1 })], [active({ end_time: "Infinity" })], [active({ end_time: 1e100 })]]) {
    serveUsage({ wallet: 500000, preference: "subscription_only", subscriptions })
    const usage = await (await plugin()).auth.usage(getAuth)
    assert.equal(exhausted(usage), true)
    assert.equal(usage.until, undefined)
  }
})

test("plan names can fail without losing subscription allowance", async () => {
  serveUsage({ failPlans: true })
  const usage = await (await plugin()).auth.usage(getAuth)
  assert.equal(routing(usage)[0].name, "订阅 #1")
  assert.equal(exhausted(usage), false)
  assert.equal(usage.windows.some((w) => /暂不可用/.test(w.display)), false)
})

test("successful allowance body is consumed before optional plan lookup finishes", async () => {
  let consumed = false
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/subscription/self")) return {
      status: 200, ok: true, async json() { consumed = true; return { success: true, data: { subscriptions: [active()] } } },
    }
    await delay(0)
    assert.equal(consumed, true)
    throw new Error("optional plan lookup timed out")
  }
  assert.equal((await _internal.fetchSubscriptions("pat")).subscriptions.length, 1)
})

test("wallet permission failure preserves successful subscription data", async () => {
  serveUsage()
  const serve = globalThis.fetch
  globalThis.fetch = async (url) => String(url).endsWith("/api/user/self")
    ? Response.json({ message: "permission denied" }, { status: 403 }) : serve(url)
  const usage = await (await plugin()).auth.usage(getAuth)
  assert.equal(exhausted(usage), false)
  assert.equal(routing(usage)[0].name, "Plan")
  assert.equal(usage.balance, undefined)
  assert.match(usage.windows.find((w) => w.name === "钱包").display, /暂不可用/)
})

test("unknown subscription state cannot turn zero wallet into exhausted account", async () => {
  serveUsage({ failSubscriptions: true })
  const usage = await (await plugin()).auth.usage(getAuth)
  assert.equal(exhausted(usage), false)
  assert.match(usage.windows.find((w) => w.name === "订阅").display, /暂不可用/)
  assert.match(usage.plan, /old-group（授权时）/)
})

test("non-finite counters and dates do not crash the usage card", async () => {
  serveUsage({ wallet: "Infinity", subscriptions: [active({ start_time: "bad", quota_windows: [{ quota_limit: 100, used: "Infinity", window_seconds: "bad", next_release_at: "bad" }] })] })
  const usage = await (await plugin()).auth.usage(getAuth)
  for (const window of usage.windows) for (const value of Object.values(window)) {
    if (typeof value === "number") assert.equal(Number.isFinite(value), true)
  }
})

test("all usage reads begin together and obey host cancellation", async () => {
  const fresh = await import(`./index.mjs?parallel-usage`)
  const hooks = await fresh.KunRouterPlugin({ magpie: { option: () => false } })
  const controller = new AbortController()
  const paths = []
  globalThis.fetch = async (url, { signal }) => {
    paths.push(new URL(url).pathname)
    await new Promise((resolve, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }
  const pending = hooks.auth.usage(getAuth, {}, { signal: controller.signal })
  await delay(0)
  assert.deepEqual(paths.sort(), ["/api/status", "/api/user/self", "/api/subscription/self", "/api/subscription/plans", "/api/desktop/keys"].sort())
  controller.abort()
  assert.match((await pending).error, /连不上/)
})

test("403 is permission denied, while 401 and explicit expired codes require sign-in", async () => {
  globalThis.fetch = async () => Response.json({ message: "permission denied" }, { status: 403 })
  assert.equal((await _internal.fetchSelf("pat")).expired, undefined)
  globalThis.fetch = async () => Response.json({}, { status: 401 })
  assert.equal((await _internal.fetchSelf("pat")).expired, true)
  globalThis.fetch = async () => Response.json({ success: false, code: "ACCESS_TOKEN_EXPIRED" })
  assert.equal((await _internal.fetchSelf("pat")).expired, true)
})

test("check-in is skipped when disabled and a forbidden check-in does not expire login", async () => {
  for (const enabled of [false, true]) {
    const fresh = await import(`./index.mjs?checkin-${enabled}`)
    const hooks = await fresh.KunRouterPlugin({ magpie: { option: () => false } })
    let hits = 0
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/api/status")) return Response.json({ data: { checkin_enabled: enabled } })
      hits++
      return Response.json({ success: false, message: "permission denied" }, { status: 403 })
    }
    const outcome = await hooks.auth.checkin(getAuth)
    assert.equal(outcome.outcome, enabled ? "failed" : "inactive")
    assert.equal(hits, enabled ? 1 : 0)
  }
})

test("browser authorization times out and releases its loopback port", async () => {
  let callbackURL
  globalThis.fetch = async (_url, init) => {
    callbackURL = JSON.parse(init.body).redirect_uri
    return Response.json({ success: true, data: { authorization_url: "https://wcnmb.si/desktop/authorize" } })
  }
  const authFlow = await _internal.startBrowserAuthorization(undefined, { timeoutMs: 30 })
  const result = await authFlow.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /超时/)
  await assert.rejects(realFetch(callbackURL))
})

test("key lookup requires a match, follows pagination and prefers key id", async () => {
  globalThis.fetch = async () => Response.json({ data: { items: [{ masked_key: "someone-else", group: "wrong" }] } })
  assert.equal(await _internal.currentGroup("pat", auth.key), "")
  const paths = []
  globalThis.fetch = async (url) => {
    paths.push(String(url))
    if (String(url).endsWith("/42")) return Response.json({ data: { masked_key: _internal.maskKey(auth.key), group: "by-id" } })
    return Response.json({ data: { total: 101, items: new URL(url).searchParams.get("p") === "1"
      ? Array.from({ length: 100 }, () => ({ masked_key: "someone-else" }))
      : [{ masked_key: _internal.maskKey(auth.key), group: "page-two" }] } })
  }
  assert.equal(await _internal.currentGroup("pat", auth.key), "page-two")
  assert.equal(paths.length, 2)
  paths.length = 0
  assert.equal(await _internal.currentGroup("pat", auth.key, 42), "by-id")
  assert.equal(paths.length, 1)
})

test("model discovery consumes advertised limits, modalities and explicit reasoning", async () => {
  const hooks = await plugin()
  globalThis.fetch = async () => Response.json({ data: [
    { id: "gpt-6-custom", reasoning_levels: [], reasoning: true },
    { id: "vision", context_window: 1000000, max_output_tokens: 32000, tool_call: false,
      modalities: { input: ["text", "image"], output: ["text"] }, supported_reasoning_levels: [{ effort: "high" }] },
    { id: "known" },
  ] })
  const previous = { capabilities: { reasoning: true }, variants: { high: { custom: true } }, limit: { context: 200000, output: 10000 } }
  const models = await hooks.provider.models({ models: { known: previous } }, { auth })
  assert.equal(models["gpt-6-custom"].capabilities.reasoning, false)
  assert.deepEqual(models["gpt-6-custom"].variants, {})
  assert.equal(models.vision.limit.context, 1000000)
  assert.equal(models.vision.limit.output, 32000)
  assert.equal(models.vision.capabilities.input.image, true)
  assert.equal(models.vision.capabilities.toolcall, false)
  assert.deepEqual(Object.keys(models.vision.variants), ["high"])
  assert.deepEqual(models.known.variants.high, { custom: true })
})

test("gpt models the site gives no levels get the ones their API takes, up to max", async () => {
  const hooks = await plugin()
  globalThis.fetch = async () => Response.json({ data: [
    { id: "gpt-6.2-sol" }, { id: "gpt-5.6-sol" }, { id: "gpt-5.5" }, { id: "claude-x" },
  ] })
  // 宿主存着上一版给的四个档位：站点没说时按 Codex 的目录重算，不被旧档位冻住。
  const stale = { variants: { low: {}, medium: {}, high: {}, xhigh: {} } }
  const models = await hooks.provider.models({ models: { "gpt-6.2-sol": stale } }, { auth })
  // GPT-5.6 起收 reasoning_effort 到 max；Codex 的 Ultra 由 Magpie 在 max 之上加，
  // 这里不加 ultra（上游收到 "ultra" 直接 502）。
  for (const id of ["gpt-6.2-sol", "gpt-5.6-sol"]) {
    assert.deepEqual(Object.keys(models[id].variants), ["low", "medium", "high", "xhigh", "max"])
    assert.equal(models[id].capabilities.reasoning, true)
  }
  assert.deepEqual(Object.keys(models["gpt-5.5"].variants), ["low", "medium", "high", "xhigh"])
  assert.deepEqual(models["claude-x"].variants, {})
})

test("unknown model windows stay unknown in config, discovery and failed discovery", async () => {
  const hooks = await plugin()
  const config = {}
  await hooks.config(config)
  const placeholders = config.provider.kunrouter.models
  for (const model of Object.values(placeholders)) assert.equal(model.limit.context, 0)

  const ids = [...Object.keys(placeholders), "unlisted-alias"]
  globalThis.fetch = async () => Response.json({ data: ids.map((id) => ({ id })) })
  const models = await hooks.provider.models({ models: placeholders }, { auth })
  for (const id of ids) {
    assert.equal(models[id].limit.context, 0, id)
    assert.equal(models[id].limit.output, 8192, id)
  }

  const refreshed = await hooks.provider.models({ models }, { auth })
  for (const id of ids) assert.equal(refreshed[id].limit.context, 0, id)

  globalThis.fetch = async () => new Response(null, { status: 503 })
  const fallback = await hooks.provider.models({ models: placeholders }, { auth })
  assert.equal(fallback[Symbol.for("magpie.fellBack")], true)
  for (const model of Object.values(fallback)) assert.equal(model.limit.context, 0)
})

test("model discovery resolves context aliases without inventing or shrinking windows", async () => {
  const hooks = await plugin()
  const cases = [
    { id: "nested", limit: { context: 1000000 }, expected: 1000000 },
    { id: "window", context_window: 1000000, expected: 1000000 },
    { id: "length", context_length: "1000000", expected: 1000000 },
    { id: "precedence", limit: { context: 200000 }, context_window: 400000, context_length: 1000000, expected: 200000 },
    { id: "zero-nested", limit: { context: 0 }, context_window: 1000000, expected: 1000000 },
    { id: "bad-window", context_window: "invalid", context_length: 1000000, expected: 1000000 },
    { id: "negative-nested", limit: { context: -1 }, context_length: 1000000, expected: 1000000 },
    { id: "known", expected: 400000 },
    { id: "bad-previous", expected: 0 },
    { id: "explicit-128k", context_window: 128000, expected: 128000 },
    { id: "replace-old-default", context_length: 1000000, expected: 1000000 },
    ...[null, 0, -1, "", "invalid", "Infinity", true, [], {}].map((value, i) => ({
      id: `invalid-${i}`, limit: { context: value }, context_window: value, context_length: value, expected: 0,
    })),
  ]
  const previous = {
    known: { limit: { context: 400000, input: 350000, output: 32000 } },
    "bad-previous": { limit: { context: -1 } },
    "explicit-128k": { limit: { context: 1000000 } },
    "replace-old-default": { limit: { context: 128000 } },
  }
  globalThis.fetch = async () => Response.json({ data: cases.map(({ expected, ...model }) => model) })
  const models = await hooks.provider.models({ models: previous }, { auth })
  for (const { id, expected } of cases) assert.equal(models[id].limit.context, expected, id)
  assert.deepEqual(models.known.limit, previous.known.limit)
  assert.equal(previous["replace-old-default"].limit.context, 128000)

  // A later response containing only ids must retain previously advertised limits.
  globalThis.fetch = async () => Response.json({ data: [{ id: "length" }] })
  const refreshed = await hooks.provider.models({ models }, { auth })
  assert.equal(refreshed.length.limit.context, 1000000)
})

test("standalone OpenCode keeps its compaction-compatible default and honors configured windows", async () => {
  globalThis.fetch = async () => Response.json({ data: [{ id: "unknown" }, { id: "configured" }, { id: "advertised", context_length: 1000000 }] })
  const hooks = await KunRouterPlugin({})
  const config = {}
  await hooks.config(config)
  for (const model of Object.values(config.provider.kunrouter.models)) assert.equal(model.limit.context, 128000)
  const models = await hooks.provider.models({ models: { configured: { limit: { context: 1000000 } } } }, { auth })
  assert.equal(models.unknown.limit.context, 128000)
  assert.equal(models.configured.limit.context, 1000000)
  assert.equal(models.advertised.limit.context, 1000000)
})

test("model verification and discovery use selected domain, with one network fallback", async () => {
  const paths = []
  const hooks = await plugin({ direct_api: false })
  globalThis.fetch = async (url) => {
    paths.push(String(url))
    return String(url).endsWith("/api/user/self")
      ? Response.json({ success: true, data: { id: 1 } }) : Response.json({ data: [{ id: "current" }] })
  }
  assert.equal((await hooks.auth.methods.find((m) => m.type === "api").authorize({ accessToken: "pat-test", apiKey: auth.key })).type, "success")
  await hooks.provider.models({ models: {} }, { auth })
  assert.equal(paths.filter((url) => url.endsWith("/v1/models")).every((url) => url.startsWith("https://wcnmb.si/")), true)
  paths.length = 0
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/pricing")) return Response.json({ data: [] })
    paths.push(String(url))
    if (String(url).startsWith("https://direct.wcnmb.fun")) throw new Error("DNS unavailable")
    return Response.json({ data: [{ id: "current" }] })
  }
  assert.ok((await (await plugin()).provider.models({ models: {} }, { auth })).current)
  assert.equal(paths.length, 2)
})

test("cancelled discovery and model requests never retry another domain", async () => {
  const hooks = await plugin()
  const controller = new AbortController()
  let hits = 0
  globalThis.fetch = async (url) => {
    // 价目表与模型列表并行：这里只数模型列表的请求。
    if (String(url).endsWith("/api/pricing")) return Response.json({ data: [] })
    hits++
    controller.abort()
    throw controller.signal.reason
  }
  const models = await hooks.provider.models({ models: { old: {} } }, { auth, signal: controller.signal })
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
  assert.equal(hits, 1)
  const loader = await hooks.auth.loader(getAuth)
  await assert.rejects(loader.fetch("https://direct.wcnmb.fun/v1/responses", { method: "POST", body: "{}", signal: controller.signal }))
  assert.equal(hits, 2)
})

test("Request headers and signal survive the loader and streaming uploads are not replayed", async () => {
  const hooks = await plugin()
  const loader = await hooks.auth.loader(getAuth)
  const controller = new AbortController()
  let hits = 0
  globalThis.fetch = async (request, init) => {
    hits++
    assert.equal(request.method, "POST")
    assert.equal(init.headers.get("content-type"), "application/json")
    assert.equal(init.headers.get("authorization"), `Bearer ${auth.key}`)
    assert.equal(await request.text(), "{}")
    controller.abort()
    throw new Error("network interrupted")
  }
  const request = new Request("https://direct.wcnmb.fun/v1/responses", {
    method: "POST", body: "{}", headers: { "content-type": "application/json" }, signal: controller.signal,
  })
  await assert.rejects(loader.fetch(request))
  assert.equal(hits, 1)
})

test("key recovery after direct-domain failure retries the working main site", async () => {
  const hooks = await plugin()
  const loader = await hooks.auth.loader(async () => ({ ...auth, metadata: { ...auth.metadata, accessToken: "pat-fallback-recovery", mode: "browser" } }))
  const paths = []
  globalThis.fetch = async (url, init) => {
    paths.push(String(url))
    if (String(url).startsWith("https://direct.wcnmb.fun")) throw new Error("direct unavailable")
    // 浏览器令牌的恢复只走重签本机这把，不会新建 Key。
    if (String(url).endsWith("/api/desktop/keys/rotate")) return Response.json({ success: true, data: { key: "sk-new" } })
    return new Response("", { status: init.headers.get("authorization") === "Bearer sk-new" ? 200 : 401 })
  }
  const result = await loader.fetch("https://direct.wcnmb.fun/v1/responses", { method: "POST", body: "{}" })
  assert.equal(result.status, 200)
  assert.equal(paths.filter((url) => url.startsWith("https://direct.wcnmb.fun")).length, 1)
  assert.equal(paths.includes("https://wcnmb.si/api/desktop/keys"), false, "a browser PAT never mints a second key")
})

test("streaming usage, cached tokens, tool calls and charge fields pass through unchanged", async () => {
  const hooks = await plugin()
  const chunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"id":"call-1","function":{"name":"shell"}}]}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":80},"quota":42,"cost":0.1}}\n\n',
    'data: [DONE]\n\n',
  ]
  const response = new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
    controller.close()
  } }), { headers: { "content-type": "text/event-stream" } })
  globalThis.fetch = async () => response
  const loader = await hooks.auth.loader(getAuth)
  const result = await loader.fetch("https://direct.wcnmb.fun/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(result, response)
  assert.equal(await result.text(), chunks.join(""))
})

test("model discovery takes prices, endpoint protocols and free models from the site's price list", async () => {
  const paths = []
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    paths.push(path)
    if (path === "/v1/models") return Response.json({ data: [
      { id: "chat-model" }, { id: "native-model" }, { id: "free-model" }, { id: "draw-model" }, { id: "per-call-model" },
    ] })
    if (path === "/api/pricing") return Response.json({ success: true, group_ratio: { default: 1 }, data: [
      { model_name: "chat-model", model_ratio: 1, completion_ratio: 2, supported_endpoint_types: ["openai"] },
      { model_name: "native-model", model_ratio: 0.5, supported_endpoint_types: ["anthropic"] },
      { model_name: "free-model", model_ratio: 0 },
      { model_name: "draw-model", model_ratio: 1, supported_endpoint_types: ["image-generation"] },
      { model_name: "per-call-model", model_price: 0.1, quota_type: 1, model_ratio: 1 },
    ] })
    throw new Error(`unexpected request ${url}`)
  }
  const models = await (await plugin()).provider.models({ models: {} }, { auth })

  // model_ratio 1 = $2 / 1M token；输出乘 completion_ratio，缓存默认 1 / 1.25。
  assert.deepEqual(models["chat-model"].cost, { input: 2, output: 4, cache: { read: 2, write: 2.5 } })
  assert.equal(models["chat-model"].api.npm, "@ai-sdk/openai-compatible")

  // 站点说这个模型只会 Anthropic：宿主按 Messages 协议去说它。
  assert.equal(models["native-model"].api.npm, "@ai-sdk/anthropic")
  assert.deepEqual(models["native-model"].cost, { input: 1, output: 1, cache: { read: 1, write: 1.25 } })

  assert.equal(models["free-model"].free, true)
  assert.equal(models["free-model"].cost.input, 0)

  // 按张计价的模型离开聊天列表，但没有拿到一个编出来的每 token 价。
  assert.deepEqual(models["draw-model"].capabilities.output, { text: false, image: true })
  assert.equal(models["draw-model"].cost.input, 0)

  // 按次计价：认识这个模型，但没有每 token 价。
  assert.equal(models["per-call-model"].cost.input, 0)
  assert.equal(models["per-call-model"].cost.output, 0)
  assert.ok(paths.includes("/api/pricing"))
})

test("a stale group snapshot is replaced by the key's live group before prices multiply", async () => {
  const paths = []
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    paths.push(path)
    if (path === "/v1/models") return Response.json({ data: [{ id: "solo" }] })
    if (path === "/api/pricing") return Response.json({
      success: true,
      group_ratio: { default: 1, "gpt_0.125全模型甩卖": 0.125 },
      data: [{ model_name: "solo", model_ratio: 37.5, billing_mode: "tiered_expr", billing_expr: 'tier("standard", p * 2 + c * 10)' }],
    })
    if (path === "/api/desktop/keys") return Response.json({ success: true, data: {
      items: [{ masked_key: _internal.maskKey(auth.key), group: "gpt_0.125全模型甩卖" }], total: 1,
    } })
    throw new Error(`unexpected request ${url}`)
  }
  const models = await (await plugin()).provider.models({ models: {} }, { auth })
  // 授权时存的 "old-group" 站点价目表里没有：按 Key 读到的实时分组才决定倍率。
  assert.equal(models.solo.cost.input, 2 * 0.125)
  assert.equal(models.solo.cost.output, 10 * 0.125)
  assert.ok(paths.includes("/api/desktop/keys"))
})

test("a price list the site refuses leaves the model list standing", async () => {
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === "/v1/models") return Response.json({ data: [{ id: "plain" }] })
    if (path === "/api/pricing") throw new Error("blocked")
    throw new Error(`unexpected request ${url}`)
  }
  const models = await (await plugin()).provider.models({ models: {} }, { auth })
  assert.ok(models.plain)
  assert.equal(models.plain.cost.input, 0)
})

test("protocol detection reports every probe to the usage ledger", async () => {
  const rows = []
  const hooks = await KunRouterPlugin({ magpie: {
    option: (_, key) => ({ registration_entry: false, detect_protocols: true })[key],
    usage: (provider, call) => rows.push({ provider, ...call }),
  } })
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === "/v1/models") return Response.json({ data: [{ id: "chatter" }, { id: "declared" }] })
    // 站点已经声明过端点的模型不花探测的钱。
    if (path === "/api/pricing") return Response.json({ data: [
      { model_name: "declared", model_ratio: 1, supported_endpoint_types: ["anthropic"] },
    ] })
    if (path.endsWith("/chat/completions")) return Response.json({ choices: [] })
    return new Response("", { status: 404 })
  }
  const models = await hooks.provider.models({ models: {} }, { auth })
  assert.equal(models.chatter.api.npm, "@ai-sdk/openai-compatible")
  assert.equal(models.declared.api.npm, "@ai-sdk/anthropic")
  assert.equal(rows.length, 4) // 只有未声明的 chatter 被探测
  assert.equal(rows.every((row) => row.model === "chatter"), true)
  for (const row of rows) {
    assert.equal(row.provider, "kunrouter")
    assert.equal(row.kind, "protocol_probe")
    assert.equal(row.model, "chatter")
    assert.equal(typeof row.status, "number")
    assert.equal(typeof row.ms, "number")
  }
})

test("direct_api is an option about the whole plugin, so it sits on top", async () => {
  const hooks = await plugin()
  const direct = hooks.auth.options.find((o) => o.key === "direct_api")
  assert.equal(direct.placement, "top")
  // magpie 只认 "top"；别的值会留在模型下面，别顺手给每个选项都标。
  for (const option of hooks.auth.options) {
    if (option.key !== "direct_api") assert.equal(option.placement, undefined, option.key)
  }
})

test("every option key and placement is one magpie keeps", async () => {
  // magpie 的 host.js 只收 [a-z0-9_-]{1,40} 的 key，placement 只认 "top"，
  // 别的拼写会被静默丢掉，选项就悄悄消失或落回模型下面。
  const hooks = await plugin()
  for (const option of hooks.auth.options) {
    assert.match(option.key, /^[a-z0-9_-]{1,40}$/)
    if (option.placement !== undefined) assert.equal(option.placement, "top")
  }
})

test("every option speaks every language the window has", async () => {
  const hooks = await plugin()
  assert.equal(hooks.auth.options.length, 4)
  for (const option of hooks.auth.options) {
    assert.equal(typeof option.label, "string")
    assert.equal(option.default !== undefined, true)
    for (const lang of ["en", "zh-TW", "ja", "de"]) {
      assert.ok(option.labels?.[lang], `${option.key} label ${lang}`)
      assert.ok(option.descriptions?.[lang], `${option.key} description ${lang}`)
    }
  }
  const detect = hooks.auth.options.find((o) => o.key === "detect_protocols")
  assert.equal(detect.default, false)
  for (const lang of ["en", "zh-TW", "ja", "de"]) assert.ok(detect.confirms?.[lang], `confirm ${lang}`)
})

// ---- 卡片按钮（auth.usage 的 actions / auth.action）-----------------------------
// 宿主带着 input.magpie.cardActions 才有按钮；老宿主没有这个字段，只当没声明。
const cardPlugin = (magpie = {}, client) => KunRouterPlugin({ magpie: { option: (_, key) => ({ registration_entry: false })[key], ...magpie }, ...(client ? { client } : {}) })
const cardAuth = { type: "api", key: "sk-abcdefghijkl", metadata: { accessToken: "pat-card", group: "vip", mode: "browser" } }
const tokenAuth = { type: "api", key: "pat-card", metadata: { accessToken: "pat-card", group: "vip", mode: "token" } }

test("a card names the console, only where the host has card actions", async () => {
  serveUsage()
  const linked = await cardPlugin({ cardActions: true })
  const usage = await linked.auth.usage(async () => cardAuth)
  assert.deepEqual(usage.actions.map((a) => a.id), ["open-console", "reissue-key"])
  const console0 = usage.actions[0]
  // host.js 只认 [a-z0-9_-]{1,40} 的 id、40 字的标签、300 字的确认语；
  // 超出的会被静默丢掉，按钮就不见了。
  assert.match(console0.id, /^[a-z0-9_-]{1,40}$/)
  assert.ok(console0.label.length > 0 && console0.label.length <= 40)
  assert.equal(console0.confirm, undefined)
  // 「重新签发」要用户确认，确认语也守 300 字上限。
  const reissue = usage.actions[1]
  assert.match(reissue.id, /^[a-z0-9_-]{1,40}$/)
  assert.ok(reissue.label.length > 0 && reissue.label.length <= 40)
  assert.ok(reissue.confirm.length > 0 && reissue.confirm.length <= 300)

  // 只填了 sk- 的账号、访问令牌失效的账号，卡片仍能给「打开控制台」：
  // 它不需要任何凭据，控制台本身让人重新登录。没有访问令牌就没有可重签的。
  const keyOnly = await linked.auth.usage(async () => ({ type: "api", key: "sk-abcdefghijkl", metadata: {} }))
  assert.deepEqual(keyOnly.actions.map((a) => a.id), ["open-console"])
  globalThis.fetch = async () => Response.json({}, { status: 401 })
  const expired = await linked.auth.usage(async () => cardAuth)
  assert.equal(expired.signIn, "expired")
  assert.deepEqual(expired.actions.map((a) => a.id), ["open-console", "reissue-key"])

  // 手工填的整账号令牌没有「重新签发」：那把令牌重签出来是另一把新 Key，
  // 本机的这把不动，和按钮说的「作废当前这把」不是一回事。
  const manual = await linked.auth.usage(async () => tokenAuth)
  assert.deepEqual(manual.actions.map((a) => a.id), ["open-console"])
  // 老版本的浏览器授权账号没有 mode：主 key 是 sk- 密钥，仍算浏览器授权。
  const legacy = await linked.auth.usage(async () => ({ type: "api", key: "sk-abcdefghijkl", metadata: { accessToken: "pat-legacy", group: "vip" } }))
  assert.deepEqual(legacy.actions.map((a) => a.id), ["open-console", "reissue-key"])
  // 老版本手工填的账号同样没有 mode：主 key 就是那把访问令牌，不是可重签的。
  const oldManual = await linked.auth.usage(async () => ({ type: "api", key: "pat-old-manual", metadata: {} }))
  assert.deepEqual(oldManual.actions.map((a) => a.id), ["open-console"])

  // 老宿主（没有 cardActions）一条按钮都不报，免得报了个没人能点的。
  serveUsage()
  const old = await cardPlugin()
  assert.equal((await old.auth.usage(async () => cardAuth)).actions, undefined)
})

test("the console button opens an https page, and an unknown id runs nothing", async () => {
  const hooks = await cardPlugin({ cardActions: true })
  const r = await hooks.auth.action(async () => cardAuth, {}, { id: "open-console" })
  assert.equal(r.url, "https://wcnmb.si/console")
  assert.equal(new URL(r.url).protocol, "https:")
  assert.ok(r.message.length > 0)
  // host.js 只把 https 交给浏览器；本地联调的非 https 地址只写在消息里。
  const bad = await hooks.auth.action(async () => cardAuth, {}, { id: "refill-wallet" })
    .then(() => null, (e) => e)
  assert.match(bad.message, /没有这个卡片按钮/)
})

test("reissuing asks the site for this installation's key and writes it back", async () => {
  const calls = []
  let written = null
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, auth: init?.headers?.authorization, body: init?.body })
    if (String(url).endsWith("/api/desktop/keys/rotate")) {
      // The route names no key: the PAT alone says which installation's key.
      return Response.json({ success: true, data: { id: 42, key: "sk-fresh-key-xyz", group: "vip" } })
    }
    throw new Error(`unexpected request ${url}`)
  }
  const client = { auth: { set: async (opts) => { written = opts; return { data: true } } } }
  const hooks = await cardPlugin({ cardActions: true }, client)
  const r = await hooks.auth.action(async () => cardAuth, {}, { id: "reissue-key" })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://wcnmb.si/api/desktop/keys/rotate")
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].auth, "Bearer pat-card", "the browser PAT signs the reissue, not the dead sk- key")
  assert.equal(calls[0].body, "{}", "nothing in the body may name another key")
  // 消息里是遮罩后的新 Key：整把密钥只写回账号，不出现在卡片上。
  assert.match(r.message, /fres\*+-xyz/)
  assert.equal(r.message.includes("sk-fresh-key-xyz"), false)
  assert.equal(written.path.id, "kunrouter")
  assert.equal(written.body.type, "api")
  assert.equal(written.body.key, "sk-fresh-key-xyz")
  assert.equal(written.body.accountId, undefined)
  assert.equal(written.body.metadata.apiKey, "sk-fresh-key-xyz")
  assert.equal(written.body.metadata.accessToken, "pat-card", "the access token stays with the account")
  assert.equal(written.body.metadata.group, "vip")
  assert.equal(written.body.metadata.apiKeyId, 42)
})

test("a host that cannot write a sign-in is told the key changed anyway", async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/desktop/keys/rotate")) {
      return Response.json({ success: true, data: { id: 42, key: "sk-fresh-key-xyz", group: "vip" } })
    }
    throw new Error(`unexpected request ${url}`)
  }
  // 老宿主（或别的实现）没给 input.client：站点已经换了 Key，账号里还是旧的。
  const hooks = await cardPlugin({ cardActions: true })
  const r = await hooks.auth.action(async () => cardAuth, {}, { id: "reissue-key" })
  assert.match(r.message, /没有让它写回账号/)
  assert.match(r.message, /fres\*+-xyz/)
})

test("a reissue the account cannot keep says so instead of pretending", async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/desktop/keys/rotate")) {
      return Response.json({ success: true, data: { id: 42, key: "sk-fresh-key-xyz", group: "vip" } })
    }
    throw new Error(`unexpected request ${url}`)
  }
  // host.js 的 auth.set 在写不进去时 throw（plugin-auth.json 被别的程序占着）。
  // 密钥确实换了，账号里还是旧的：消息要说出来，不能让人以为能用。
  const client = { auth: { set: async () => { throw new Error("plugin-auth.json is busy") } } }
  const hooks = await cardPlugin({ cardActions: true }, client)
  const failed = await hooks.auth.action(async () => cardAuth, {}, { id: "reissue-key" })
    .then(() => null, (e) => e)
  assert.ok(failed instanceof Error, "a write that throws reaches the host, not a cheerful message")
  assert.match(failed.message, /busy/)
})

test("reissuing says so when the site has no such route, and a manual token cannot reissue", async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/desktop/keys/rotate")) {
      return new Response(JSON.stringify({ success: false, message: "Not found" }), { status: 404, headers: { "content-type": "application/json" } })
    }
    throw new Error(`unexpected request ${url}`)
  }
  const hooks = await cardPlugin({ cardActions: true })
  const old = await hooks.auth.action(async () => cardAuth, {}, { id: "reissue-key" })
    .then(() => null, (e) => e)
  assert.match(old.message, /没有签出新密钥/)

  // 站点拒绝是因为用户在控制台禁了这把 Key（409 DESKTOP_KEY_DISABLED）：
  // 和 404 一样只是"签不出来"，同样进 60 秒冷却，不反复打站点；失败语里
  // 点了控制台，用户知道去哪儿启用。
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/desktop/keys/rotate")) {
      return Response.json(
        { success: false, code: "DESKTOP_KEY_DISABLED", message: "This key was disabled in the console. Enable it there to sign in again." },
        { status: 409 },
      )
    }
    throw new Error(`unexpected request ${url}`)
  }
  const disabled = await hooks.auth.action(async () => cardAuth, {}, { id: "reissue-key" })
    .then(() => null, (e) => e)
  assert.match(disabled.message, /没有签出新密钥/)
  assert.match(disabled.message, /控制台/)
  assert.equal(disabled.message.includes("sk-"), false, "no key in the message")

  // 手工令牌：连请求都不发，直接说清楚去哪儿处理。
  let called = 0
  globalThis.fetch = async () => { called++; throw new Error("should not be called") }
  const manual = await hooks.auth.action(async () => tokenAuth, {}, { id: "reissue-key" })
    .then(() => null, (e) => e)
  assert.match(manual.message, /手工填的访问令牌/)
  assert.equal(called, 0)
  // 没有访问令牌的账号也一样。
  const none = await hooks.auth.action(async () => ({ type: "api", key: "sk-abcdefghijkl", metadata: {} }), {}, { id: "reissue-key" })
    .then(() => null, (e) => e)
  assert.match(none.message, /手工填的访问令牌/)
})
