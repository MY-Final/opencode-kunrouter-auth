// KunRouter 跑的是 new-api，价格在站点侧公开的 /api/pricing：每个模型一行，
// 带 model_ratio / completion_ratio / cache_ratio / create_cache_ratio，
// 还有站点为这个模型声明的 supported_endpoint_types（它到底服务哪些 API）。
//
// new-api 的计价约定（setting/ratio_setting/cache_ratio.go、service/text_quota.go）：
//   quota = (输入 + 输出 × completion_ratio) × model_ratio × group_ratio
//   model_ratio 1 = $0.002 / 1K token = $2 / 1M token
//   缓存读按 cache_ratio × model_ratio，缓存写按 create_cache_ratio × model_ratio
//   默认值：cache_ratio 1、create_cache_ratio 1.25；站点在响应里给了就以它为准。
//
// 只有站点说了才算：quota_type 1（按次定价的 model_price）没有每百万 token 价，
// model_ratio 0 是免费模型，两者都不猜。价格读不到就留空，让宿主的目录和用户设置决定。

// 表达式计费（billing_mode "tiered_expr"）：这是 new-api 较新的计费方式，站点把
// 真实单价直接写在 billing_expr 里，系数已经是美元 / 1M token，model_ratio 在这些
// 模型上只是占位值（本站几乎一律 37.5），拿它换算会贵出一个数量级。
//   p 输入、c 输出、cr 缓存读、cc 缓存写（5/30 分钟档）、cc1h / cc12h 更长的缓存档
//   fixed(x) * image_count 是按张、img / ai / ao 是按图或按次：没有每 token 价。
// 表达式里还有 len（上下文长度）和 hour()（高峰/低谷）两个条件，宿主只存得下一个
// 每 token 价，所以取第一个 tier 档位（标准上下文、标准时段），见 README「价格」。

// new-api 的 DefaultCacheRatio / DefaultCreateCacheRatio。
const CACHE_RATIO = 1
const CREATE_CACHE_RATIO = 1.25
// model_ratio 1 对应的美元价，每 1M token。
const RATIO_BASE = 2

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function nonNegative(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// groupRatio 是账号分组的价格倍率。分组名未知、或站点给了好几个分组说不清是哪个时，
// 按 1 算：猜错分组比不猜更糟，而多数中转站的默认分组就是 1。
// 分组名偶尔只是写法不同（站点显示名 `gpt-0.125全模型甩卖`，键名
// `gpt_0.125全模型甩卖`），所以精确匹配不到时只放宽分隔符再比一次，且必须唯一命中。
export function groupRatioOf(map, group) {
  if (!map || typeof map !== "object") return 1
  const name = typeof group === "string" ? group : ""
  const keys = Object.keys(map)
  if (name && Object.prototype.hasOwnProperty.call(map, name)) {
    return positive(map[name]) ?? 1
  }
  if (name) {
    const flat = name.replace(/[\s_-]+/g, "")
    const same = keys.filter((key) => key.replace(/[\s_-]+/g, "") === flat)
    if (same.length === 1) return positive(map[same[0]]) ?? 1
  }
  if (keys.length === 1) return positive(map[keys[0]]) ?? 1
  return 1
}

// billing_expr 里的每个 tier("名字", 价格) 拆成价格那半截：名字是给站点自己看的，
// 逗号后面的才是算式。括号要配对，算式里有嵌套函数。
function tierBodies(expr) {
  const bodies = []
  for (let at = expr.indexOf("tier"); at >= 0; at = expr.indexOf("tier", at + 4)) {
    if (expr[at - 1] && /\w/.test(expr[at - 1])) continue
    let i = at + 4
    while (i < expr.length && /\s/.test(expr[i])) i++
    if (expr[i] !== "(") continue
    let depth = 0
    const start = i
    for (; i < expr.length; i++) {
      if (expr[i] === "(") depth++
      else if (expr[i] === ")" && --depth === 0) break
    }
    if (depth !== 0) continue
    const inner = expr.slice(start + 1, i)
    // 顶层的第一个逗号分开名字和价格（名字是字符串字面量，不含逗号）。
    let level = 0
    let comma = -1
    for (let j = 0; j < inner.length; j++) {
      const ch = inner[j]
      if (ch === "(") level++
      else if (ch === ")") level--
      else if (ch === '"' || ch === "'") {
        const end = inner.indexOf(ch, j + 1)
        if (end < 0) break
        j = end
      } else if (ch === "," && level === 0) { comma = j; break }
    }
    if (comma >= 0) bodies.push(inner.slice(comma + 1))
  }
  return bodies
}

// 一个档位算式里的系数。p*2 + c*10 这种线性组合就是全部形态；
// cc 是 5/30 分钟缓存写，cc1h 是 1 小时档，宿主只有一个缓存写价，取 cc。
function tierCoefficients(body) {
  const out = {}
  for (const [, name, value] of body.matchAll(/\b(p|c|cr|cc1h|cc12h|cc)\s*\*\s*(\d+(?:\.\d+)?)/g)) {
    const key = name === "p" ? "input" : name === "c" ? "output" : name === "cr" ? "cacheRead" : name
    out[key] = (out[key] ?? 0) + Number(value)
  }
  return out
}

// 一行的表达式价：{input, output, cache: {read, write}}，USD 每 1M token。
// undefined 表示这行不用表达式计价，交给 model_ratio；null 表示用表达式但没有
// 每 token 价（按张、按图、按次）。
export function entryExprPrice(entry, group = 1) {
  if (!entry || typeof entry !== "object") return undefined
  const expr = typeof entry.billing_expr === "string" ? entry.billing_expr.trim() : ""
  if (!expr) return undefined
  if (/\bfixed\s*\(|\bimage_count\b|\bimg(?:_cr|_o)?\b|\b(?:ai|ao)\b/.test(expr)) return null
  let picked
  for (const body of tierBodies(expr)) {
    const c = tierCoefficients(body)
    if (c.input > 0 || c.output > 0) { picked = c; break }
  }
  if (!picked) return null
  const times = positive(group) ?? 1
  const input = picked.input * times
  const output = picked.output * times
  const write = picked.cc ?? picked.cc1h ?? picked.cc12h ?? 0
  return {
    input,
    output,
    cache: { read: (picked.cacheRead ?? 0) * times, write: write * times },
  }
}

// 一行的价格：{input, output, cache: {read, write}}，USD 每 1M token。
// 按次计价的模型返回 null（它的钱不在 token 上），model_ratio 0 的是免费模型。
export function entryPrice(entry, group = 1) {
  if (!entry || typeof entry !== "object") return null
  const fixed = positive(entry.model_price) != null || Number(entry.quota_type) === 1
  if (fixed) return null
  const ratio = nonNegative(entry.model_ratio)
  if (ratio == null) return null
  if (ratio === 0) return { free: true }
  const times = positive(group) ?? 1
  const input = ratio * times * RATIO_BASE
  const output = input * (positive(entry.completion_ratio) ?? 1)
  return {
    input,
    output,
    cache: {
      read: input * (positive(entry.cache_ratio) ?? CACHE_RATIO),
      write: input * (positive(entry.create_cache_ratio) ?? CREATE_CACHE_RATIO),
    },
  }
}

// 站点为模型声明的 API：embeddings、image-generation 这类不是聊天协议，
// 但它们决定模型会不会被当成聊天模型、以及能被哪些路由调到。
export function entryEndpoints(entry) {
  const list = Array.isArray(entry?.supported_endpoint_types) ? entry.supported_endpoint_types : []
  const out = []
  for (const value of list) {
    if (typeof value !== "string" || !value) continue
    if (!out.includes(value)) out.push(value)
  }
  return out
}

// 按张/按秒计价的端点：这些模型的钱不在 token 上，给个每百万 token 的价只会是错的。
const NON_TOKEN = ["image-generation", "openai-video", "audio", "tts", "speech", "openai-audio", "audio-speech"]

function nonToken(said) {
  return said.some((e) => NON_TOKEN.includes(e)) && !said.some((e) => ["openai", "openai-response", "openai-response-compact", "anthropic", "gemini"].includes(e))
}

// /api/pricing 的响应变成几张表：每 token 价格、免费模型、端点声明，
// 以及「站点认识这个模型、但没有每 token 价」的那些（unpriced：
// 按次定价、按张/按秒定价——宁可说没有价，也不给一个错的）。
// group 是账号分组名，用来在 group_ratio 里取倍率。
export function pricingTable(body, { group } = {}) {
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : null
  if (!rows) return null
  const times = groupRatioOf(body?.group_ratio, group)
  const cost = new Map()
  const free = new Set()
  const endpoints = new Map()
  const unpriced = new Set()
  for (const row of rows) {
    const name = typeof row?.model_name === "string" ? row.model_name : ""
    if (!name) continue
    const said = entryEndpoints(row)
    if (said.length) endpoints.set(name, said)
    if (nonToken(said)) {
      unpriced.add(name)
      continue
    }
    // 站点写了表达式时，表达式就是它的真实价格，model_ratio 只是占位值。
    const fromExpr = entryExprPrice(row, times)
    if (fromExpr === null) {
      unpriced.add(name)
      continue
    }
    if (fromExpr) {
      cost.set(name, fromExpr)
      continue
    }
    const price = entryPrice(row, times)
    if (price?.free) free.add(name)
    else if (price) cost.set(name, price)
    else unpriced.add(name)
  }
  if (!cost.size && !free.size && !endpoints.size && !unpriced.size) return null
  return { cost, free, endpoints, unpriced }
}

// 读一次、缓存一段时间的价格表。读失败（站点没这个接口、限流、超时）保留上一次
// 读到的，第一次就没读到就是没有：模型列表照常返回，只是没有价格。
export function cachedPricing({ load, ttlMs = 10 * 60 * 1000, now = Date.now }) {
  let at = 0
  let value = null
  return async (signal) => {
    const clock = now()
    if (value && clock - at < ttlMs) return value
    try {
      const next = await load(signal)
      if (next) {
        value = next
        at = clock
      }
    } catch {
      // 保留上一次读到的价格
    }
    return value
  }
}
