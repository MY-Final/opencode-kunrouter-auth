import assert from "node:assert/strict"

import { KunRouterPlugin, _internal } from "./index.mjs"

const realFetch = globalThis.fetch
let startBody
let exchangeBody

globalThis.fetch = async (input, init = {}) => {
  const url = String(input)
  if (url.endsWith("/api/desktop/auth/start")) {
    startBody = JSON.parse(String(init.body))
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          authorization_url: "https://wcnmb.si/desktop/authorize?flow=test-flow",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (url.endsWith("/api/desktop/auth/exchange")) {
    exchangeBody = JSON.parse(String(init.body))
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          access_token: "nap_browser_access",
          api_key: "sk-browser_api_key",
          group: "vip",
          expires_at: 2000000000,
          user: { id: 42, username: "owner", email: "owner@example.com" },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  throw new Error(`unexpected fetch: ${url}`)
}

const authorization = await _internal.startBrowserAuthorization()
assert.equal(
  authorization.url,
  "https://wcnmb.fun/desktop/authorize?flow=test-flow",
)
assert.equal(authorization.method, "auto")
assert.deepEqual(_internal.AUTHORIZATION_ORIGINS, [
  "https://wcnmb.fun",
  "https://wcnmb.si",
  "https://kuncode.120403.xyz",
])
assert.match(
  startBody.installation_id,
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
)
for (const url of [
  "https://wcnmb.si/desktop/authorize?flow=test",
  "https://wcnmb.fun/desktop/authorize?flow=test",
  "https://kuncode.120403.xyz/desktop/authorize?flow=test",
]) {
  assert.equal(_internal.isAllowedAuthorizationURL(url), true)
}
for (const origin of _internal.AUTHORIZATION_ORIGINS) {
  assert.equal(
    _internal.authorizationPageURL(
      "https://kuncode.120403.xyz/desktop/authorize?flow=one-time",
      origin,
    ).toString(),
    `${origin}/desktop/authorize?flow=one-time`,
  )
}
assert.equal(
  _internal.isAllowedAuthorizationURL(
    "https://direct.wcnmb.fun/desktop/authorize?flow=test",
  ),
  false,
)
assert.equal(
  _internal.isAllowedAuthorizationURL(
    "https://attacker.example/desktop/authorize?flow=test",
  ),
  false,
)
assert.equal(
  _internal.isAllowedAuthorizationURL(
    "https://wcnmb.fun.attacker.example/desktop/authorize?flow=test",
  ),
  false,
)

const callbackBase = new URL(startBody.redirect_uri)
const badState = new URL(callbackBase)
badState.searchParams.set("state", "wrong-state")
badState.searchParams.set("code", "bad-code")
assert.equal((await realFetch(badState)).status, 400)

const callback = new URL(callbackBase)
callback.searchParams.set("state", startBody.state)
callback.searchParams.set("code", "one-time-code")
const resultPromise = authorization.callback()
assert.equal((await realFetch(callback)).status, 200)
const result = await resultPromise
assert.equal(result.type, "success")
assert.equal(result.key, "sk-browser_api_key")
assert.equal(result.accountId, "42")
assert.equal(result.metadata.accessToken, "nap_browser_access")
assert.equal(result.metadata.group, "vip")
assert.equal(exchangeBody.code, "one-time-code")
assert.equal(exchangeBody.redirect_uri, startBody.redirect_uri)

const registrationController = new AbortController()
const registration = await _internal.startBrowserAuthorization(
  registrationController.signal,
  { registration: true },
)
const registrationURL = new URL(registration.url)
assert.equal(registrationURL.searchParams.get("mode"), "register")
assert.equal(
  registrationURL.searchParams.get("invite_code"),
  _internal.INVITE_CODE,
)
registrationController.abort()
assert.equal((await registration.callback()).type, "failed")

const controller = new AbortController()
const cancelled = await _internal.startBrowserAuthorization(controller.signal)
assert.equal(cancelled.type, undefined)
controller.abort()
assert.equal((await cancelled.callback()).type, "failed")

assert.equal(
  _internal.tokenOf({
    key: "sk-browser_api_key",
    metadata: { accessToken: "nap_browser_access" },
  }),
  "nap_browser_access",
)
assert.equal(
  _internal.apiKeyOf({
    key: "sk-browser_api_key",
    metadata: { accessToken: "nap_browser_access" },
  }),
  "sk-browser_api_key",
)

// 浏览器授权：用访问令牌重签本机这把，站点原地换 Key，路径里不带 Key id。
let rotateURL = ""
globalThis.fetch = async (url, init = {}) => {
  rotateURL = String(url)
  assert.equal(init.method, "POST")
  assert.equal(String(init.body), "{}")
  return new Response(
    JSON.stringify({
      success: true,
      data: { id: 88, name: "Magpie", key: "sk-recovered_key", group: "vip", models: [] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}
const recovered = await _internal.recoverApiKey("nap_browser_access", "vip", false)
assert.equal(rotateURL, "https://wcnmb.si/api/desktop/keys/rotate")
assert.deepEqual(recovered, { key: "sk-recovered_key", group: "vip", id: 88 })

// 站点没回 group 时不给分组：授权时的 "vip" 只是快照，拿它顶替会把
// 已经改过的分组写回账号。空串让调用方保留原值。
globalThis.fetch = async () =>
  new Response(
    JSON.stringify({ success: true, data: { id: 90, key: "sk-no_group" } }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
const noGroup = await _internal.recoverApiKey("nap_no_group", "vip", false)
assert.deepEqual(noGroup, { key: "sk-no_group", group: "", id: 90 })

// 手工填的整账号令牌：老路，新建一把同名 Key。
let keyCreateBody
globalThis.fetch = async (url, init = {}) => {
  if (String(url).endsWith("/api/desktop/keys")) {
    keyCreateBody = JSON.parse(String(init.body))
    return new Response(
      JSON.stringify({
        success: true,
        data: { id: 89, name: "Magpie", key: "sk-manual_key", group: "vip", models: [] },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  throw new Error(`unexpected fetch: ${url}`)
}
const manualRecovered = await _internal.recoverApiKey("manual_pat", "vip", true)
assert.deepEqual(manualRecovered, { key: "sk-manual_key", group: "vip", id: 89 })
assert.deepEqual(keyCreateBody, { name: "Magpie", group: "vip" })
assert.equal(await _internal.recoverApiKey("", "vip", false), null)

// #11 收紧授权路径：信任域上的非授权路径不再放行。
assert.equal(_internal.isAllowedAuthorizationURL("https://wcnmb.si/anything"), false)
assert.equal(
  _internal.isAllowedAuthorizationURL("https://wcnmb.si/desktop/authorize?mode=register"),
  true,
)

// #10 maskKey 与站点的 MaskTokenKey 对齐（站点存的是不带 sk- 的 Key）。
assert.equal(_internal.maskKey("sk-abcdefghijkl"), "abcd**********ijkl")
assert.equal(_internal.maskKey("abcde"), "ab****de")
assert.equal(_internal.maskKey("abc"), "***")

// #6 邀请码不可用时注册入口应隐藏；网络异常按未知、仍然放行。
globalThis.fetch = async (url) => {
  if (String(url).includes("/api/invite_codes/public/")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { available: false, reason: "registration_full", remaining_registrations: 0 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  throw new Error(`unexpected fetch: ${url}`)
}
let inviteState = await _internal.inviteCodeState("full-code")
assert.equal(inviteState.available, false)
assert.equal(inviteState.reason, "registration_full")
// 第二次命中缓存，不再打网络（这里的 fetch 会抛错）。
inviteState = await _internal.inviteCodeState("full-code")
assert.equal(inviteState.available, false)

globalThis.fetch = async () => new Response("{}", { status: 404 })
inviteState = await _internal.inviteCodeState("missing-code")
assert.equal(inviteState.available, false)

globalThis.fetch = async () => {
  throw new Error("boom")
}
inviteState = await _internal.inviteCodeState("offline-code")
assert.equal(inviteState.available, true)
assert.equal(inviteState.unknown, true)

// #10 用访问令牌读真实分组，按遮罩匹配。
globalThis.fetch = async (url) => {
  if (String(url).includes("/api/desktop/keys")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          items: [
            { masked_key: "abcd**********ijkl", group: "付费组" },
            { masked_key: "zzzz**********yyyy", group: "其他" },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  throw new Error(`unexpected fetch: ${url}`)
}
assert.equal(await _internal.currentGroup("nap_x", "sk-abcdefghijkl"), "付费组")
assert.equal(await _internal.currentGroup("", "sk-abcdefghijkl"), "")

// 钱包和订阅额度分别展示；#7 单位跟随站点币种。
globalThis.fetch = async (url) => {
  const u = String(url)
  if (u.endsWith("/api/status")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { quota_per_unit: 500000, custom_currency_symbol: "🥚", system_name: "KunRouter" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.includes("/api/desktop/keys")) {
    return new Response(JSON.stringify({ success: true, data: { items: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  if (u.endsWith("/api/user/self")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { id: 1, username: "u", group: "免费鸡蛋", quota: 500000, used_quota: 250000 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.endsWith("/api/subscription/self")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          billing_preference: "subscription_first",
          subscriptions: [
            {
              subscription: {
                id: 9,
                user_id: 1,
                plan_id: 3,
                status: "active",
                start_time: 4000000000,
                end_time: 4002592000,
                amount_total: 15000000,
                amount_used: 4500000,
                allow_wallet_overflow: true,
                quota_windows: [
                  {
                    window_seconds: 86400,
                    quota_limit: 500000,
                    used: 125000,
                    remaining: 375000,
                    next_release_at: 4001000000,
                    sort_order: 0,
                  },
                ],
              },
            },
          ],
          all_subscriptions: [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.endsWith("/api/subscription/plans")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: [{ plan: { id: 3, title: "Coding 月卡" } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  throw new Error(`unexpected fetch: ${url}`)
}
const usageHooks = await KunRouterPlugin({})
const browserLoginMethods = usageHooks.auth.methods.filter(
  (method) =>
    method.type === "oauth" && method.label?.startsWith("浏览器登录"),
)
assert.deepEqual(
  browserLoginMethods.map((method) => method.label),
  [
    "浏览器登录（推荐） · wcnmb.fun",
    "浏览器登录 · wcnmb.si",
    "浏览器登录 · kuncode.120403.xyz",
  ],
)
const usage = await usageHooks.auth.usage(async () => ({
  type: "api",
  key: "sk-ssekey",
  metadata: { apiKey: "sk-ssekey", accessToken: "nap_x" },
}))
const wallet = usage.windows.find((w) => w.name === "钱包")
assert.equal(wallet?.unit, "🥚")
assert.equal(wallet?.balance, 1)
const subscription = usage.windows.find((w) => w.name === "Coding 月卡")
assert.equal(subscription?.used, 30)
assert.equal(subscription?.limit, 30)
assert.equal(subscription?.amount, 9)
assert.equal(subscription?.balance, undefined)
assert.equal(subscription?.unit, "🥚")
assert.match(subscription?.display || "", /剩余 🥚 21\.00/)
assert.equal(usage.plan, "Coding 月卡 · 免费鸡蛋（账号默认）")
assert.ok(usage.until)
const daily = usage.windows.find((w) => w.name === "日额度")
assert.equal(daily?.used, 25)
assert.equal(daily?.limit, 1)
assert.equal(daily?.amount, 0.25)
assert.equal(daily?.balance, undefined)
assert.equal(daily?.span, 86400)
assert.ok(daily?.resetsAt)
assert.equal(daily?.aside, false)
assert.equal(usage.windows.some((w) => w.name === "账号"), false)
assert.equal(usage.windows.some((w) => w.name === "说明"), false)
assert.equal(usage.windows.some((w) => w.name === "本期配额"), false)

// 滚动窗口套餐的 amount_total 是 0：不显示空总窗口，31 天认作月额度。
globalThis.fetch = async (url) => {
  const u = String(url)
  if (u.endsWith("/api/status")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { quota_per_unit: 500000, custom_currency_symbol: "🥚" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.includes("/api/desktop/keys")) {
    return new Response(JSON.stringify({ success: true, data: { items: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  if (u.endsWith("/api/user/self")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { id: 1, username: "u", group: "kunrouter", quota: 0, used_quota: 0 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.endsWith("/api/subscription/self")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          subscriptions: [
            {
              subscription: {
                id: 10,
                plan_id: 4,
                status: "active",
                amount_total: 0,
                amount_used: 0,
                quota_windows: [
                  {
                    window_seconds: 31 * 86400,
                    quota_limit: 15000000,
                    used: 750000,
                  },
                ],
              },
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.endsWith("/api/subscription/plans")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: [{ plan: { id: 4, title: "Lite 月卡" } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  throw new Error(`unexpected fetch: ${url}`)
}
const rollingUsage = await usageHooks.auth.usage(async () => ({
  type: "api",
  key: "sk-rolling",
  metadata: { apiKey: "sk-rolling", accessToken: "nap_x" },
}))
assert.equal(rollingUsage.windows.some((w) => w.name === "Lite 月卡"), false)
const month = rollingUsage.windows.find((w) => w.name === "月额度")
assert.equal(month?.used, 5)
assert.equal(month?.limit, 30)
assert.equal(month?.amount, 1.5)
assert.equal(month?.balance, undefined)

// 老服务端没有给 Magpie 开放订阅读取时，钱包照常显示，不能误判成登录过期。
globalThis.fetch = async (url) => {
  const u = String(url)
  if (u.endsWith("/api/status")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { quota_per_unit: 500000, custom_currency_symbol: "🥚" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.includes("/api/desktop/keys")) {
    return new Response(JSON.stringify({ success: false }), { status: 403 })
  }
  if (u.endsWith("/api/user/self")) {
    return new Response(
      JSON.stringify({
        success: true,
        data: { id: 1, username: "u", group: "免费鸡蛋", quota: 500000, used_quota: 250000 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  if (u.includes("/api/subscription/")) {
    return new Response(JSON.stringify({ success: false }), { status: 403 })
  }
  throw new Error(`unexpected fetch: ${url}`)
}
const fallbackUsage = await usageHooks.auth.usage(async () => ({
  type: "api",
  key: "sk-ssekey",
  metadata: { apiKey: "sk-ssekey", accessToken: "nap_x" },
}))
assert.equal(fallbackUsage.signIn, "kept")
assert.equal(fallbackUsage.plan, "免费鸡蛋（账号默认）")
assert.ok(fallbackUsage.windows.some((w) => w.name === "钱包"))
assert.equal(
  fallbackUsage.windows.find((w) => w.name === "订阅")?.display,
  "订阅额度暂不可用",
)

// #5 只有访问令牌、没有 sk- 时，loader 直接返回一个清楚的 401，而不是打出去被拒。
const viewOnlyLoader = await usageHooks.auth.loader(async () => ({
  type: "api",
  key: "nap_only_token",
  metadata: { accessToken: "nap_only_token" },
}))
const blocked = await viewOnlyLoader.fetch("https://direct.wcnmb.fun/v1/chat/completions", {
  method: "POST",
})
assert.equal(blocked.status, 401)
assert.match((await blocked.json()).error.message, /访问令牌/)

// #9 直连域名网络层挂了，回退一次主站。
let directHits = 0
let siteHits = 0
globalThis.fetch = async (url) => {
  const u = String(url)
  if (u.startsWith("https://direct.wcnmb.fun")) {
    directHits++
    throw new Error("ECONNREFUSED")
  }
  if (u.startsWith("https://wcnmb.si/v1")) {
    siteHits++
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  throw new Error(`unexpected fetch: ${url}`)
}
const fallbackLoader = await usageHooks.auth.loader(async () => ({
  type: "api",
  key: "sk-directkey",
  metadata: { apiKey: "sk-directkey" },
}))
const fallbackRes = await fallbackLoader.fetch(
  "https://direct.wcnmb.fun/v1/chat/completions",
  { method: "POST", body: "{}" },
)
assert.equal(fallbackRes.status, 200)
assert.equal(directHits, 1)
assert.equal(siteHits, 1)

// #12 registration_entry 开关能直接关掉注册入口，不用改代码。
const noRegister = await KunRouterPlugin({
  magpie: { option: (_provider, key) => ({ registration_entry: false })[key] },
})
assert.equal(noRegister.auth.methods.some((m) => /注册/.test(m.label || "")), false)
// 默认（邀请码可用 / 未知）时注册入口存在。
assert.equal(usageHooks.auth.methods.some((m) => /注册/.test(m.label || "")), true)

// 模型发现必须返回宿主读取的完整能力和推理档位，而非 config 简写。
let modelURL
let modelList = [{ id: "gpt-6.1-sol" }, { id: "plain-chat" },
  { id: "custom-thinker", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
  { id: "gpt-6-no-think", reasoning: false }]
globalThis.fetch = async (url) => {
  modelURL = String(url)
  return Response.json({ data: modelList })
}
const modelAuth = { auth: { type: "api", key: "sk-model-test" } }
const discovered = await usageHooks.provider.models({ models: {} }, modelAuth)
assert.equal(discovered["gpt-6.1-sol"].capabilities.reasoning, true)
// GPT-5.6 起（含 GPT-6）的 API 收 reasoning_effort 到 max；Codex 的 Ultra 由 Magpie 加。
assert.deepEqual(Object.keys(discovered["gpt-6.1-sol"].variants), ["low", "medium", "high", "xhigh", "max"])
assert.equal(discovered["gpt-6.1-sol"].variants.high.reasoningEffort, "high")
assert.equal(discovered["plain-chat"].capabilities.reasoning, false)
assert.deepEqual(Object.keys(discovered["custom-thinker"].variants), ["low", "high"])
assert.deepEqual(discovered["gpt-6-no-think"].variants, {})
modelList = [{ id: "new-model" }]
assert.deepEqual(Object.keys(await usageHooks.provider.models({ models: discovered }, modelAuth)), ["new-model"])
globalThis.fetch = async () => { throw new Error("offline") }
const offlineModels = await usageHooks.provider.models({ models: discovered }, modelAuth)
assert.deepEqual(offlineModels, discovered)
assert.equal(offlineModels[Symbol.for("magpie.fellBack")], true)

// 授权页默认跟随服务端 ServerAddress；显式配置时只改写已信任的授权入口。
const previousAuthOrigin = process.env.KUNROUTER_AUTH_ORIGIN
try {
  process.env.KUNROUTER_AUTH_ORIGIN = "https://wcnmb.si"
  const preferredOrigin = await import("./index.mjs?auth-origin=wcnmb-si")
  assert.deepEqual(preferredOrigin._internal.AUTHORIZATION_ORIGINS, [
    "https://wcnmb.si",
    "https://wcnmb.fun",
    "https://kuncode.120403.xyz",
  ])
  assert.equal(
    preferredOrigin._internal.authorizationPageURL(
      "https://kuncode.120403.xyz/desktop/authorize?flow=one-time",
    ).toString(),
    "https://wcnmb.si/desktop/authorize?flow=one-time",
  )
  assert.throws(
    () => preferredOrigin._internal.authorizationPageURL(
      "https://attacker.example/desktop/authorize?flow=one-time",
    ),
    /无效的授权地址/,
  )

  process.env.KUNROUTER_AUTH_ORIGIN = "https://user:pass@wcnmb.fun"
  const invalidOrigin = await import("./index.mjs?auth-origin=invalid")
  const invalidResult = await invalidOrigin._internal.startBrowserAuthorization()
  assert.equal(invalidResult.type, "failed")
  assert.match(invalidResult.error, /必须是 https:\/\/wcnmb\.fun/)

  process.env.KUNROUTER_AUTH_ORIGIN = "https://attacker.example"
  const untrustedOrigin = await import("./index.mjs?auth-origin=untrusted")
  globalThis.fetch = async () => {
    throw new Error("授权来源校验失败前不应请求网络")
  }
  const untrustedResult = await untrustedOrigin._internal.startBrowserAuthorization()
  assert.equal(untrustedResult.type, "failed")
  assert.match(untrustedResult.error, /必须是 https:\/\/wcnmb\.fun/)
} finally {
  if (previousAuthOrigin === undefined) delete process.env.KUNROUTER_AUTH_ORIGIN
  else process.env.KUNROUTER_AUTH_ORIGIN = previousAuthOrigin
}

globalThis.fetch = realFetch
console.log("browser authorization tests passed")
