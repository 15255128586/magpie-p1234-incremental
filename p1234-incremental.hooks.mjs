// wb-block-slim.hooks.js — P1234 增量加速插件（单文件版，适配 magpie）
//
// 作用：客户端（Claude Code / Codex / DSH / WorkBuddy 等任意 Agent）无需打补丁，
// 只要通过 magpie 连接我们的中转站（默认 provider ID 为 p1234，模型名形如 p1234/deepseek-v4.1-flash），
// 插件自动在客户端把历史压成「前缀哈希 + 新增消息」小包发到中转站，由中转站服务器还原全量并以官方格式 gzip 发上游。
//
// 安全设计：
//   - 只对本站 provider（默认 model 前缀为 "p1234/"，可通过 magpie plugin options 设置 providerIds 自定义）生效；
//   - 其它任何 provider（如用户自己的 OpenAI、Claude 官方等）一律原样透传，零影响；
//   - 内置自愈：若服务器返回缺块错误，下一轮自动补传全量重建服务端缓存，绝不卡住对话。

import { createHash } from "node:crypto"
import { deflateSync } from "node:zlib"

function canonicalJSON(v) {
  if (v === null) return "null"
  const t = typeof v
  if (t === "string") return JSON.stringify(v)
  if (t === "number") return Number.isFinite(v) ? String(v) : "null"
  if (t === "boolean") return v ? "true" : "false"
  if (Array.isArray(v)) return "[" + v.map(canonicalJSON).join(",") + "]"
  if (t === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort()
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJSON(v[k])).join(",") + "}"
  }
  return "null"
}

function blockHash(obj) {
  return createHash("sha256").update(canonicalJSON(obj), "utf8").digest("hex").slice(0, 16)
}

function shortHash(s) {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16)
}

function splitUTF8(text, maxBytes) {
  const out = []
  let buf = ""
  let size = 0
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8")
    if (size + n > maxBytes && size > 0) { out.push(buf); buf = ""; size = 0 }
    buf += ch
    size += n
  }
  if (size > 0) out.push(buf)
  return out
}

const FRAG_THRESHOLD = 4096

function encodeBlocks(messages) {
  const hashes = []
  const allBlocks = {}
  const msgStartBlock = []
  const seenIdent = new Map()
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
    msgStartBlock.push(hashes.length)
    const canon = canonicalJSON(msg)
    const content = msg.content
    if (Buffer.byteLength(canon, "utf8") > FRAG_THRESHOLD && typeof content === "string" && Buffer.byteLength(content, "utf8") > FRAG_THRESHOLD) {
      const identObj = {}
      for (const k of Object.keys(msg)) if (k !== "content") identObj[k] = msg[k]
      const ident = canonicalJSON(identObj)
      const dup = seenIdent.get(ident) || 0
      seenIdent.set(ident, dup + 1)
      const base = blockHash({ __ident__: ident, __dup__: dup })
      const chunks = splitUTF8(content, FRAG_THRESHOLD)
      for (let part = 0; part < chunks.length; part++) {
        const frag = Object.assign({}, msg, { content: chunks[part], __frag__: { base, part, count: chunks.length } })
        const h = blockHash(frag)
        hashes.push(h)
        allBlocks[h] = frag
      }
    } else {
      const h = blockHash(msg)
      hashes.push(h)
      allBlocks[h] = msg
    }
  }
  return { hashes, allBlocks, msgStartBlock }
}

const SESSIONS = new Map()

function matchTargetProvider(ctx, modelFull) {
  // 默认只对 p1234 provider 生效；支持 options.providerIds（逗号分隔）自定义
  const o = (ctx && ctx.options) || {}
  const raw = o.providerIds || o.providers || "p1234"
  const list = String(raw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  const m = String(modelFull || ctx?.model || "").toLowerCase()
  return list.some((id) => m.startsWith(id + "/") || m === id)
}

function getSessionKey(body, ctx) {
  const caller = String((ctx && ctx.caller && ctx.caller.name) || "anon")
  const explicit = body.conversation_id || body.conversationId ||
    (body.metadata && (body.metadata.conversation_id || body.metadata.session_id)) ||
    (ctx && ctx.session) || ""
  if (explicit) return "wd-" + shortHash(caller + "|" + String(explicit))
  // 无显式会话 ID 时用模型名 + 首条 user 文本稳定签名（同一对话前缀稳定）
  const msgs = Array.isArray(body.messages) ? body.messages : []
  for (const m of msgs) {
    if (m && m.role === "user") {
      const t = typeof m.content === "string" ? m.content : canonicalJSON(m.content)
      if (t) return "wd-u1-" + shortHash(String(ctx?.model || "") + "|" + caller + "|" + t.slice(0, 4000))
    }
  }
  return ""
}

function bodyFingerprint(body) {
  try { return shortHash(canonicalJSON({ model: body.model, messages: body.messages, tools: body.tools })) } catch { return "" }
}

export function onRequest(body, ctx) {
  try {
    if (!matchTargetProvider(ctx, body && body.model)) return undefined
    if (!body || typeof body !== "object" || !Array.isArray(body.messages) || body.messages.length === 0) return undefined
    if (body.wb_delta_hashes || body.messages_blocks) return undefined

    const skey = getSessionKey(body, ctx)
    if (!skey) return undefined

    if (SESSIONS.size > 2000) {
      const k = SESSIONS.keys().next().value
      SESSIONS.delete(k)
    }

    const { hashes, allBlocks, msgStartBlock } = encodeBlocks(body.messages)
    const now = Date.now()
    const fp = bodyFingerprint(body)
    let st = SESSIONS.get(skey)

    if (!st) {
      st = {
        localBlocks: new Map(),
        lastMsgHashes: msgStartBlock.map((idx) => hashes[idx] || ""),
        lastBodyFp: fp,
        lastTime: now,
        confirmedAll: true,
      }
      for (const [h, b] of Object.entries(allBlocks)) st.localBlocks.set(h, b)
      SESSIONS.set(skey, st)
      if (ctx && ctx.state) ctx.state.__wbDeltaKey = skey
      // 首轮原样发全量 messages 建立服务端缓存
      return undefined
    }

    for (const [h, b] of Object.entries(allBlocks)) st.localBlocks.set(h, b)
    if (st.localBlocks.size > 3000) {
      const it = st.localBlocks.keys()
      for (let i = 0; i < 500; i++) {
        const key = it.next().value
        if (key !== undefined) st.localBlocks.delete(key)
      }
    }

    const curMsgHashes = msgStartBlock.map((idx) => hashes[idx] || "")
    // 若上一轮未确认成功，或本次为同 body 快速重试（超时/失败重发），直接发全量兜底，确保一次成功
    const isFastRetry = (st.lastBodyFp === fp && now - st.lastTime < 8000)
    let commonPrefix = commonPrefixLen(st.lastMsgHashes, curMsgHashes)
    // 至少留 1 条消息在尾部发送
    commonPrefix = Math.min(commonPrefix, body.messages.length - 1)

    if (!st.confirmedAll || isFastRetry || commonPrefix <= 0) {
      st.lastMsgHashes = curMsgHashes
      st.lastBodyFp = fp
      st.lastTime = now
      st.confirmedAll = true
      if (ctx && ctx.state) ctx.state.__wbDeltaKey = skey
      return undefined
    }

    const prefixBlockCount = msgStartBlock[commonPrefix]
    const wbDeltaHashes = hashes.slice(0, prefixBlockCount)
    const tailHashes = hashes.slice(prefixBlockCount)
    const tailBlocks = {}
    for (const h of tailHashes) tailBlocks[h] = allBlocks[h]

    // 若新增块正文本身较大，用 zlib 压缩成 blocks_z（服务端原生支持 base64+zlib 解压），进一步减小包体
    const meta = {}
    for (const k of Object.keys(body)) {
      if (k !== "messages" && k !== "messages_blocks" && k !== "wb_delta_hashes") meta[k] = body[k]
    }
    meta.wb_delta_hashes = wbDeltaHashes
    meta.messages = body.messages.slice(commonPrefix)
    const rawBlocksJson = JSON.stringify(tailBlocks)
    if (rawBlocksJson.length > 1024) {
      meta.messages_blocks = { hashes: tailHashes, blocks_z: deflateSync(Buffer.from(rawBlocksJson, "utf8")).toString("base64") }
    } else {
      meta.messages_blocks = { hashes: tailHashes, blocks: tailBlocks }
    }

    st.lastMsgHashes = curMsgHashes
    st.lastBodyFp = fp
    st.lastTime = now
    st.confirmedAll = false
    if (ctx && ctx.state) ctx.state.__wbDeltaKey = skey
    return meta
  } catch (e) {
    return undefined
  }
}

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] && a[i] === b[i]) i++
  return i
}

export function onResponse(resp, ctx) {
  try {
    const skey = ctx && ctx.state && ctx.state.__wbDeltaKey
    if (!skey) return undefined
    const st = SESSIONS.get(skey)
    if (!st) return undefined
    if (resp && typeof resp === "object" && !resp.error) {
      st.confirmedAll = true
    } else if (resp && resp.error) {
      st.confirmedAll = false
    }
  } catch {}
  return undefined
}
