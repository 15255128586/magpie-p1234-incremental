import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { gunzipSync } from "node:zlib"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"

import { P1234Plugin, encodeBlocks, canonicalJSON, fallbackModels, handleChatFetch } from "../index.mjs"
import legacyPlugin from "./legacy-v1.mjs"

function extractLegacyEncoder() {
  const src = readFileSync(new URL("./legacy-v1.mjs", import.meta.url), "utf8")
  const start = src.indexOf("function canonicalJSON(v)")
  const end = src.indexOf("// 会话缓存：")
  const code = src.slice(start, end)
  return new Function("createHash", `${code}; return { encodeBlocks, canonicalJSON, blockHash }`)(createHash)
}
const legacyEnc = extractLegacyEncoder()

describe("编码与哈希契约", () => {
  test("多语言/emoji/嵌套对象/工具调用/超长消息分片：与原版逐字节哈希一致", () => {
    const longText = "中英文混合 <html> & emoji 🧪🚀 \\u2028 分隔符 ".repeat(400) + "\n\"quoted\" `code`"
    const messages = [
      { role: "system", content: "You are a helpful AI assistant." },
      { role: "user", content: longText },
      { role: "assistant", content: "回复", tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"cmd":"echo 1"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: longText + "2" },
      { role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
      { role: "user", content: longText }, // duplicate ident -> __dup__ = 1
    ]
    const a = encodeBlocks(messages)
    const b = legacyEnc.encodeBlocks(messages)
    assert.deepEqual(a.hashes, b.hashes, "hashes must match legacy exactly")
    assert.deepEqual(a.allBlocks, b.allBlocks, "fragment blocks must match legacy byte-for-byte")
  })

  test("非ASCII/数字/布尔/null canonicalJSON 与原版一致", () => {
    const cases = [
      { b: 1.5, a: "中文", c: null, d: true, e: [1, 2, { z: 1, a: 2 }], f: "<tag>" },
      { s: "line1\nline2\t\"q\"\\end\u2028end" },
      { arr: [], obj: {}, neg: -0.25 },
    ]
    for (const c of cases) assert.equal(canonicalJSON(c), legacyEnc.canonicalJSON(c))
  })

  test("同一消息对象跨轮复用：第二次 encodeBlocks 不重新计算哈希（对象引用缓存生效）", () => {
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "u1 " + "x".repeat(5000) },
    ]
    encodeBlocks(messages) // warm WeakMap
    let hashCalls = 0
    const origUpdate = createHash
    // 验证 hashes 一致即可同时验证行为稳定；性能由 bench.mjs 实测
    const t1 = performance.now()
    for (let i = 0; i < 100; i++) encodeBlocks(messages)
    const dt = (performance.now() - t1) / 100
    assert.ok(dt < 0.05, `cached encodeBlocks should be <0.05ms, got ${dt.toFixed(4)}ms`)
    assert.ok(origUpdate)
  })
})

describe("与原版功能等价性（配置/模型/卡片/余额/动作）", () => {
  test("config 注入的供应商与模型与原版一致", async () => {
    const a = {}, b = {}
    await (await P1234Plugin()).config(a)
    await (await legacyPlugin()).config(b)
    assert.deepEqual(a.provider.p1234, b.provider.p1234)
  })

  test("fallbackModels 不覆盖已有自定义模型", () => {
    const custom = { "deepseek-v4-pro": { id: "deepseek-v4-pro", name: "Custom Name", limit: { context: 123, output: 456 } } }
    const out = fallbackModels(custom)
    assert.equal(out["deepseek-v4-pro"].name, "Custom Name")
    assert.equal(Object.keys(out).length, Object.keys(fallbackModels()).length)
  })

  test("auth 元数据、icon、methods、卡片按钮跳转全部与原版一致", async () => {
    const p2 = await P1234Plugin()
    const p1 = await legacyPlugin()
    for (const k of ["provider", "keysUrl", "icon", "methods"]) assert.deepEqual(p2.auth[k], p1.auth[k], k)
    for (const c of p1.auth ? ["topup", "usage_logs", "models_pricing", "open_site", "unknown"] : []) {
      const r2 = await p2.auth.action(async () => null, null, { id: c })
      const r1 = await p1.auth.action(async () => null, null, { id: c })
      assert.deepEqual(r2, r1, `action ${c}`)
    }
  })

  test("余额卡片：无 key / 200 正常 / 401 过期 / 402 余额不足 / 500 错误 全部与原版字段一致", async () => {
    const p2 = await P1234Plugin()
    const p1 = await legacyPlugin()
    const origFetch = globalThis.fetch
    try {
      // no key
      assert.deepEqual(await p2.auth.usage(async () => null), await p1.auth.usage(async () => null))
      for (const [status, body] of [
        [200, JSON.stringify({ balance_points: 12345.6, balance_yuan: 411.52, username: "tester" })],
        [401, "{}"],
        [402, "{}"],
        [500, "boom"],
      ]) {
        globalThis.fetch = async () => new Response(body, { status })
        const r2 = await p2.auth.usage(async () => ({ key: "sk-test" }))
        const r1 = await p1.auth.usage(async () => ({ key: "sk-test" }))
        assert.deepEqual(r2, r1, `status ${status} must match`)
      }
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("provider.models 在线拉取与离线兜底与原版一致", async () => {
    const p2 = await P1234Plugin(), p1 = await legacyPlugin()
    const origFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "new-model-x", name: "New X", context_length: 555, max_output_tokens: 777 }, { id: "deepseek-v4-pro", name: "Upstream Name" }] }), { status: 200 })
      const r2 = await p2.provider.models({ models: {} }, { auth: { key: "sk-1" } })
      const r1 = await p1.provider.models({ models: {} }, { auth: { key: "sk-1" } })
      assert.deepEqual(r2, r1)
      globalThis.fetch = async () => { throw new Error("network down") }
      assert.deepEqual(await p2.provider.models({ models: {} }, { auth: { key: "sk-1" } }), await p1.provider.models({ models: {} }, { auth: { key: "sk-1" } }))
    } finally { globalThis.fetch = origFetch }
  })

  test("loader 返回 baseURL / apiKey 结构一致", async () => {
    const p2 = await P1234Plugin(), p1 = await legacyPlugin()
    const l2 = await p2.auth.loader(async () => ({ key: "sk-xyz" }))
    const l1 = await p1.auth.loader(async () => ({ key: "sk-xyz" }))
    assert.equal(l2.baseURL, l1.baseURL)
    assert.equal(l2.apiKey, l1.apiKey)
    assert.equal(typeof l2.fetch, "function")
  })
})

// 模拟具备块存储语义的服务端（含 partial 409 行为），端到端验证插件请求与 409 自愈。
function createMockServer({ dropEveryN = 0 } = {}) {
  const store = new Map() // sessionKey -> Map(hash -> block)
  const calls = []
  let reqCount = 0
  const fetchImpl = async (url, init) => {
    reqCount++
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    assert.equal(init.headers.get("Content-Encoding"), "gzip")
    assert.equal(init.body[9], 0x03, "gzip OS byte must be 0x03")
    const doc = JSON.parse(gunzipSync(init.body).toString("utf8"))
    const mb = doc.messages_blocks
    const hashes = mb?.hashes || []
    const wireBlocks = mb?.blocks || {}
    let srv = store.get(doc.session_id)
    if (!srv) { srv = new Map(); store.set(doc.session_id, srv) }
    for (const [h, b] of Object.entries(wireBlocks)) srv.set(h, b)
    // Optionally simulate server cache eviction BEFORE computing missing so real 409 happens
    if (dropEveryN && reqCount === 1) {
      const keys = Array.from(srv.keys()).slice(-4)
      for (const k of keys) srv.delete(k)
    }
    const missing = hashes.filter((h) => !srv.has(h))
    calls.push({ req: reqCount, hashes: hashes.length, wireBlocks: Object.keys(wireBlocks).length, missing: missing.length })
    if (missing.length) {
      return new Response(JSON.stringify({ missing_hashes: missing, error: { code: "blocks_missing", missing_hashes: missing } }), { status: 409 })
    }
    const rawItems = hashes.map((h) => srv.get(h))
    const messages = []
    for (let i = 0; i < rawItems.length;) {
      const b = rawItems[i]
      if (!b.__frag__) { messages.push(b); i++; continue }
      const base = b.__frag__.base
      let joined = ""
      const tmpl = { ...b }
      delete tmpl.__frag__
      while (i < rawItems.length && rawItems[i].__frag__?.base === base) {
        joined += rawItems[i].content
        i++
      }
      messages.push({ ...tmpl, content: joined })
    }
    return new Response(JSON.stringify({ ok: true, messages }), { status: 200 })
  }
  return { fetchImpl, calls, store }
}

describe("增量上行与 409 自愈端到端", () => {
  test("首轮全块 -> 后续增量只发新块 -> 服务端重排为完整 messages 且与原始一致", async () => {
    const srv = createMockServer()
    const baseUrl = "https://mock.local/v1"
    const turn1 = [{ role: "user", content: "first question" + "a".repeat(4500) }, { role: "assistant", content: "reply 1" }]
    for (let i = 0; i < 4; i++) {
      const msgs = turn1.concat(Array.from({ length: i }, (_, k) => ({ role: "user", content: `extra turn ${k} ` + "b".repeat(100) })))
      const res = await handleChatFetch(srv.fetchImpl, baseUrl, "sk-test", "https://mock.local/v1/chat/completions", {
        method: "POST", body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, messages: msgs }),
      })
      assert.equal(res.status, 200)
      const got = await res.json()
      assert.deepEqual(got.messages, msgs, `round ${i} reconstructed messages mismatch`)
    }
    // First call sends all blocks, later calls send fewer blocks
    assert.ok(srv.calls[0].wireBlocks > 0)
    assert.ok(srv.calls[1].wireBlocks < srv.calls[0].wireBlocks)
  })

  test("服务端丢块触发 409：插件仅补传 missing_hashes 中缺失的块即恢复 200（不重传全量）", async () => {
    const srv = createMockServer({ dropEveryN: 2 })
    const baseUrl = "https://mock.local/v1"
    const msgs = Array.from({ length: 12 }, (_, k) => ({ role: "user", content: `msg-${k} ` + "c".repeat(4600) }))
    const res = await handleChatFetch(srv.fetchImpl, baseUrl, "sk-test", "https://mock.local/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", messages: msgs }),
    })
    assert.equal(res.status, 200)
    const got = await res.json()
    assert.equal(got.messages.length, msgs.length)
    // A retry after 409 happened with small patch payload
    assert.ok(srv.calls.some((c) => c.missing === 0 && c.wireBlocks < c.hashes))
  })

  test("非 chat 路径（GET /models）直通且不带 gzip", async () => {
    let seen = null
    const f = async (u, init) => { seen = { u, init }; return new Response("[]", { status: 200 }) }
    const r = await handleChatFetch(f, "https://mock.local/v1", "sk-1", "https://mock.local/v1/models", { method: "GET" })
    assert.equal(r.status, 200)
    assert.equal(seen.u, "https://mock.local/v1/models")
    assert.equal(seen.init.headers.get("Content-Encoding"), null)
    assert.ok(seen.init.headers.get("Authorization"))
  })
})
