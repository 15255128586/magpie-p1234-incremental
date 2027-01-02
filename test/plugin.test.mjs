import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { gunzipSync } from "node:zlib"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import plugin from "../index.mjs"
import legacyPlugin from "./legacy-v1.mjs"

const DATA = JSON.parse(readFileSync(new URL("../data.json", import.meta.url), "utf8"))

function refCanonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null"
  if (Array.isArray(v)) return "[" + v.map(refCanonical).join(",") + "]"
  return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + refCanonical(v[k])).join(",") + "}"
}
const refHash = (s) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16)

// 通过真实插件 loader().fetch 捕获发往上游的请求并验证行为
async function withStubFetch(handler, fn) {
  const orig = globalThis.fetch
  globalThis.fetch = handler
  try { return await fn() } finally { globalThis.fetch = orig }
}

function decodeWire(call) {
  const raw = Buffer.isBuffer(call.init?.body) ? call.init.body : Buffer.from(call.init?.body)
  return JSON.parse(gunzipSync(raw).toString("utf8"))
}

describe("P1234 增量加速专线 — 黑盒功能等价与增量协议验证", () => {
  test("模块只默认导出一个函数，不产生命名导出函数（防 Magpie servers 误调）", async () => {
    const mod = await import("../index.mjs")
    const fns = Object.values(mod).filter((v) => typeof v === "function")
    assert.equal(fns.length, 1)
    assert.equal(mod.default, plugin)
  })

  test("config 与默认模型列表与 v1.1.8 完全一致", async () => {
    const p1 = await plugin()
    const p2 = await legacyPlugin()
    const c1 = {}, c2 = {}
    p1.config(c1); p2.config(c2)
    assert.deepEqual(c1.provider.p1234, c2.provider.p1234)
  })

  test("模型列表合并在线列表并保留本地兜底", async () => {
    const p = await plugin()
    await withStubFetch(async () => new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }, { id: "brand-new-model" }] }), { status: 200 }), async () => {
      const models = await p.provider.models({}, { auth: { key: "sk-x" } })
      assert.ok(models["deepseek-v4.1-flash"])
      assert.equal(models["brand-new-model"].id, "brand-new-model")
    })
    // 网络异常时退化为兜底模型列表
    await withStubFetch(async () => { throw new Error("offline") }, async () => {
      const models = await p.provider.models({}, { auth: { key: "sk-x" } })
      assert.ok(Object.keys(models).length >= 19)
    })
  })

  test("余额卡片、401/402/网络异常分支与四个充值/官网按钮与 v1.1.8 行为一致", async () => {
    const p = await plugin()
    // 正常余额
    await withStubFetch(async () => new Response(JSON.stringify({ balance_points: 2500.5, balance_yuan: 83.35, username: "tester" }), { status: 200 }), async () => {
      const card = await p.auth.usage(async () => ({ key: "sk-ok" }))
      assert.equal(card.kind, "balance")
      assert.ok(card.balance.includes("2,500.50"))
      assert.equal(card.actions.length, 4)
      for (const a of card.actions) {
        const res = await p.auth.action(null, null, { id: a.id })
        assert.ok(res.url.startsWith("https://api.p1234.cloud"))
      }
    })
    // 401 失效
    await withStubFetch(async () => new Response("unauthorized", { status: 401 }), async () => {
      const card = await p.auth.usage(async () => ({ key: "sk-bad" }))
      assert.equal(card.signIn, "expired")
    })
    // 402 欠费余额卡
    await withStubFetch(async () => new Response("insufficient", { status: 402 }), async () => {
      const card = await p.auth.usage(async () => ({ key: "sk-low" }))
      assert.equal(card.kind, "balance")
    })
    // 断网不抛错
    await withStubFetch(async () => { throw new Error("network down") }, async () => {
      const card = await p.auth.usage(async () => ({ key: "sk-net" }))
      assert.ok(card.error.includes("network down"))
    })
  })

  test("增量编码哈希与服务端 Python 规范逐字节一致；多轮只传增量块；409 自动补块", async () => {
    const p = await plugin()
    const calls = []
    let round = 0
    await withStubFetch(async (url, init) => {
      const w = decodeWire({ init })
      calls.push(w)
      round++
      // 第 2 轮（增量）模拟服务端声称缺首块触发 409，验证插件补块后成功
      if (round === 2 && w.messages_blocks.blocks && Object.keys(w.messages_blocks.blocks).length < 5) {
        const missing = w.messages_blocks.hashes.slice(0, 2)
        return new Response(JSON.stringify({ missing_hashes: missing }), { status: 409 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }, async () => {
      const loader = await p.auth.loader(async () => ({ key: "sk-inc" }))
      const m1 = [
        { role: "system", content: "你是 P1234 助手。" },
        { role: "user", content: "长上下文：" + "中文测试 UTF-8 内容块。".repeat(900) },
        { role: "assistant", content: "收到。" },
      ]
      const r1 = await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: m1 }) })
      assert.equal(r1.status, 200)
      const w1 = calls[0]
      assert.ok(w1.session_id.startsWith("wbpl-"))
      assert.ok(Object.keys(w1.messages_blocks.blocks).length > 5, "超长中文消息应分片成多个块")

      // 核对哈希与 canonicalJSON 参考实现一致（单块消息）：
      const hSys = refHash(refCanonical(m1[0]))
      assert.ok(w1.messages_blocks.hashes.includes(hSys))

      // 第 2 轮新增 1 条消息 → 首次只发增量 → 模拟 409 补缺失块 → 第 3 次请求补齐缺失块 → 200
      const m2 = [...m1, { role: "user", content: "第 2 轮的新问题" }]
      const r2 = await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: m2 }) })
      assert.equal(r2.status, 200)
      assert.equal(calls.length, 3, "一次增量请求 + 一次 409 补块重试成功即应停手")
      const w2Initial = calls[1]
      assert.ok(Object.keys(w2Initial.messages_blocks.blocks).length <= 2, "第 2 轮首次上行最多只包含 1-2 个新增块")
    })
  })

  test("非 409 上游错误原样透传不重试；编码异常时明文透传不抛错", async () => {
    const p = await plugin()
    const calls = []
    await withStubFetch(async (url, init) => {
      calls.push(init)
      return new Response("upstream busy", { status: 503 })
    }, async () => {
      const loader = await p.auth.loader(async () => ({ key: "sk-err" }))
      const r = await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })
      assert.equal(r.status, 503)
      assert.equal(calls.length, 1, "503 严禁插件自行重试（防重复扣费）")
    })

    // 传入循环引用导致 JSON.stringify 在内部失败时，也不应让 Magpie 报错加载失败
    await withStubFetch(async (url, init) => new Response("ok", { status: 200 }), async () => {
      const loader = await p.auth.loader(async () => ({ key: "sk-cyc" }))
      const cyc = { model: "m", messages: [{ role: "user", content: "hi" }] }
      cyc.self = cyc
      // 字符串 body 能 JSON.parse 但构造循环结构不存在；验证畸形 body 原样发送不抛异常
      const r = await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: "{broken-json" })
      assert.equal(r.status, 200)
    })
  })
})
