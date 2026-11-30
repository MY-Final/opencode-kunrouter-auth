import { createHash } from "node:crypto"

// 一个模型到底说哪种协议，由站点说了算，不由模型名猜。
// new-api 的 /api/pricing 给每个模型一份 supported_endpoint_types
// （openai / openai-response / anthropic / gemini / embeddings /
//  image-generation / openai-video / jina-rerank …），这里把它翻成
// 宿主认识的 AI SDK 包名，再按路径签好每一种协议的头。
//
// 没有声明时保留宿主已有的（默认 Chat 兼容）；要用钱探活的协议检测是可选开关，
// 见 createProtocolDetector。

const SDK = {
  chat: "@ai-sdk/openai-compatible",
  responses: "@ai-sdk/openai",
  anthropic: "@ai-sdk/anthropic",
  gemini: "@ai-sdk/google",
}
const ORDER = Object.keys(SDK)

// 站点端点名 -> 协议。embeddings / image-generation / openai-video /
// jina-rerank 不是聊天协议，它们只管模态，见 applyEndpoints。
const ENDPOINT_PROTOCOL = {
  openai: "chat",
  "openai-response": "responses",
  "openai-response-compact": "responses",
  anthropic: "anthropic",
  gemini: "gemini",
}

function protocolOf(value) {
  if (typeof value !== "string") return undefined
  const s = value.toLowerCase().replace(/\/+$/, "")
  return ENDPOINT_PROTOCOL[s]
    ?? ORDER.find((p) => SDK[p] === s)
    ?? ({ openai: "chat", "openai-response": "responses", messages: "anthropic" })[s]
    ?? (ORDER.includes(s) ? s : undefined)
    ?? (s.endsWith("/chat/completions") ? "chat"
      : s.endsWith("/responses") ? "responses"
      : s.endsWith("/messages") ? "anthropic"
      : /:(?:streamgeneratecontent|generatecontent)$/.test(s) ? "gemini" : undefined)
}

// Only consume explicit endpoint declarations. A model name is not evidence of an API.
export function readProtocols(model) {
  const values = [
    ...(Array.isArray(model.supported_endpoint_types) ? model.supported_endpoint_types : []),
    ...(Array.isArray(model.native_endpoints) ? model.native_endpoints : []),
    model.api?.npm,
    ...(Array.isArray(model.also) ? model.also : []),
  ]
  const protocols = [...new Set(values.map(protocolOf).filter(Boolean))]
  return protocols.length ? protocols : undefined
}

export function applyProtocols(info, protocols, base) {
  const supported = [...new Set(protocols.filter((p) => SDK[p]))]
  if (!supported.length) return info
  const primary = supported.includes(protocolOf(info.api?.npm)) ? protocolOf(info.api.npm) : supported[0]
  return {
    ...info,
    api: { ...info.api, npm: SDK[primary], url: `${base}/${primary === "gemini" ? "v1beta" : "v1"}` },
    also: supported.filter((p) => p !== primary).map((p) => SDK[p]),
  }
}

const AUDIO = ["audio", "tts", "speech", "openai-audio", "audio-speech"]

// 端点声明里除了协议还有模态：embeddings 和 rerank 不给文本，
// image-generation 给图，openai-video 给视频，audio / tts 给声音。
// 说了「不给文本」的模型才会离开聊天列表（宿主据此把它从聊天列表里去掉），
// 同时它能被 /v1/embeddings、/v1/rerank、/v1/audio/* 这些路由调到。
export function applyEndpoints(info, endpoints, base) {
  const said = [...new Set((Array.isArray(endpoints) ? endpoints : []).filter((e) => typeof e === "string"))]
  if (!said.length) return info
  const protocols = said.map(protocolOf).filter(Boolean)
  const chatty = protocols.length > 0
  let out = chatty ? applyProtocols(info, protocols, base) : info
  const capabilities = out.capabilities ? { ...out.capabilities } : {}
  const output = { ...(capabilities.output ?? {}) }
  let told = false
  if (said.includes("embeddings") || said.includes("jina-rerank")) {
    output.text = false
    told = true
  }
  if (said.includes("image-generation")) {
    output.image = true
    if (!chatty) output.text = false
    told = true
  }
  if (said.includes("openai-video")) {
    output.video = true
    if (!chatty) output.text = false
    told = true
  }
  if (said.some((e) => AUDIO.includes(e))) {
    output.audio = true
    output.text = chatty
    told = true
  }
  if (told) out = { ...out, capabilities: { ...capabilities, output } }
  return out
}

// The host's global loader base is /v1, even when a model's alternate API is Gemini.
// SDK headers may also belong to the primary API rather than the API being requested.
export function protocolRequest(url, headers, key) {
  const target = new URL(url)
  const h = new Headers(headers)
  h.set("authorization", `Bearer ${key}`)
  h.delete("x-api-key")
  h.delete("x-goog-api-key")
  if (/\/models\/.+:(?:streamGenerateContent|generateContent)$/.test(target.pathname)) {
    target.pathname = target.pathname.replace(/\/v1\/models\//, "/v1beta/models/")
    target.searchParams.delete("key")
    h.set("x-goog-api-key", key)
  } else if (target.pathname.endsWith("/messages")) {
    h.set("x-api-key", key)
    if (!h.has("anthropic-version")) h.set("anthropic-version", "2023-06-01")
  }
  return { url: target.toString(), headers: h }
}

function probeRequest(protocol, id, base) {
  const message = { role: "user", content: "hi" }
  switch (protocol) {
    case "chat": return { url: `${base}/v1/chat/completions`, body: { model: id, messages: [message], max_tokens: 16 } }
    case "responses": return { url: `${base}/v1/responses`, body: {
      model: id, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], max_output_tokens: 16,
    } }
    case "anthropic": return { url: `${base}/v1/messages`, body: { model: id, messages: [message], max_tokens: 16 } }
    case "gemini": return { url: `${base}/v1beta/models/${encodeURIComponent(id)}:generateContent`, body: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 16 },
    } }
  }
}

function validReply(protocol, body) {
  if (!body || body.error || body.success === false) return false
  switch (protocol) {
    case "chat": return Array.isArray(body.choices)
    case "responses": return body.object === "response" && Array.isArray(body.output)
    case "anthropic": return body.type === "message" && Array.isArray(body.content)
    case "gemini": return Array.isArray(body.candidates)
  }
  return false
}

// Opt-in generation probes: small requests, bounded work, per-credential cache, no credentials on disk.
// onProbe({model, protocol, status, ms}) is called for every request that went out, so the
// plugin can tell magpie what the detection cost: a probe is a real, billable call.
export function createProtocolDetector({ timeoutMs = 8000, budgetMs = 10000, ttlMs = 300000, concurrency = 4, maxModels = 20, onProbe } = {}) {
  const cache = new Map()
  return async (models, key, base, signal) => {
    const out = new Map()
    if (signal?.aborted || !key) return out
    const credential = createHash("sha256").update(key).digest("hex")
    const now = Date.now()
    // Keep stale verified evidence while refreshing: a 429 must not turn a Responses-only model into Chat.
    for (const [k, v] of cache) if (v.until + 86400000 <= now) cache.delete(k)
    const pending = []
    const seen = new Set()
    for (const model of models) {
      if (!model?.id || seen.has(model.id)) continue
      seen.add(model.id)
      const cacheKey = JSON.stringify([base, credential, model.id])
      const remembered = cache.get(cacheKey)
      if (remembered?.until > now) {
        out.set(model.id, mergeProtocols(model, remembered.results))
      } else if (pending.length < maxModels) pending.push({ model, cacheKey, results: {}, previous: remembered?.results })
      else if (remembered) out.set(model.id, mergeProtocols(model, remembered.results))
    }
    const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(budgetMs)])
    const queue = pending.flatMap((item) => ORDER.map((protocol) => ({ item, protocol })))
    let cursor = 0
    const worker = async () => {
      while (!bounded.aborted && cursor < queue.length) {
        const { item, protocol } = queue[cursor++]
        const request = probeRequest(protocol, item.model.id, base)
        const wire = protocolRequest(request.url, { "content-type": "application/json" }, key)
        const probeSignal = AbortSignal.any([bounded, AbortSignal.timeout(timeoutMs)])
        const began = Date.now()
        let result = "unknown"
        let status = 0
        try {
          const res = await fetch(wire.url, {
            method: "POST", headers: wire.headers, body: JSON.stringify(request.body), signal: probeSignal,
          })
          status = res.status
          if ([404, 405, 501].includes(res.status)) {
            result = "unsupported"
            await res.body?.cancel()
          } else if (res.ok) {
            const body = await res.json().catch(() => null)
            if (validReply(protocol, body)) result = "supported"
          } else {
            await res.body?.cancel()
          }
        } catch { /* timeout, refusal and rate limits say nothing certain about an API */ }
        if (typeof onProbe === "function") {
          try {
            onProbe({ model: item.model.id, protocol, status, ms: Date.now() - began })
          } catch { /* reporting is never allowed to break detection */ }
        }
        item.results[protocol] = result
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
    for (const item of pending) {
      const results = { ...item.previous }
      for (const [protocol, result] of Object.entries(item.results)) {
        if (result !== "unknown" || !results[protocol]) results[protocol] = result
      }
      out.set(item.model.id, mergeProtocols(item.model, results))
      if (!signal?.aborted && Object.keys(item.results).length === ORDER.length) {
        // Transient failures are retried sooner; an aborted detection never becomes cached truth.
        const unknown = Object.values(item.results).includes("unknown")
        cache.set(item.cacheKey, { results, until: Date.now() + (unknown ? Math.min(ttlMs, 15000) : ttlMs) })
      }
    }
    // Keep memory bounded across key rotations and changing model lists.
    while (cache.size > 512) cache.delete(cache.keys().next().value)
    return out
  }
}

function mergeProtocols(model, results) {
  const known = new Set(readProtocols(model) ?? [])
  for (const [protocol, result] of Object.entries(results)) {
    if (result === "supported") known.add(protocol)
    else if (result === "unsupported") known.delete(protocol)
  }
  return ORDER.filter((p) => known.has(p))
}
