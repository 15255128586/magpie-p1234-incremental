// P1234 增量加速供应商插件（登录即用版，基于 magpie / OpenCode 标准 provider plugin 接口）
//
// 客户体验：
//   1. 在 magpie「插件 → 发现 / 底部输入框」安装本插件（输入 github:15255128586/magpie-p1234-incremental）；
//   2. 打开 magpie「插件」或「供应商」页面，找到「P1234 加速专线」，点击【登录】，输入自己的 sk- 客户 Key（URL 已内置，无需填写）；
//   3. 登录后自动把 https://api.p1234.cloud/v1 配好为供应商，并自动从网站拉取最新可用模型列表；
//   4. 客户使用 DSH / Codex / Claude Code / WorkBuddy 等任意客户端（免补丁）连接本机 magpie、选用 p1234/xxx 模型时：
//      本插件自动在本地维护会话完整历史，仅将「新增消息 + 前缀哈希清单」压缩为 messages_blocks，
//      再用 zlib.gzipSync 压缩并贴上 Content-Encoding: gzip 发往网站，网站解 gzip、按缓存拼回完整全量，
//      正常鉴权扣费，并用官方 WorkBuddy gzip 压缩发往腾讯上游。

import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const PROVIDER_ID = "p1234"
const BASE_URL = "https://api.p1234.cloud/v1"

const FALLBACK_MODELS = [
  ["deepseek-v4-pro", "DeepSeek V4 Pro", 1000000, 393216],
  ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1000000, 393216],
  ["glm-5.2", "GLM-5.2", 1000000, 131072],
  ["glm-5.3", "GLM-5.3", 1000000, 131072],
  ["glm-5.3-flash", "GLM-5.3 Flash", 1000000, 131072],
  ["glm-5.4", "GLM-5.4", 1000000, 32768],
  ["hy4flash", "HY4 Flash", 960000, 64000],
  ["hy4std", "HY4 Std", 960000, 64000],
  ["kimi-k2.8-preview", "Kimi K2.8 Preview", 1000000, 131072],
  ["kimi-k3-1", "Kimi K3.1", 1000000, 131072],
  ["kimi-k3.1-pro", "Kimi K3.1 Pro", 1000000, 32768],
  ["kimi-k3.2-flash", "Kimi K3.2 Flash", 1000000, 32768],
  ["mimo-v2.6-pro", "MiMo V2.6 Pro", 1000000, 128000],
  ["minimax-m3.1-flash", "MiniMax M3.1 Flash", 1000000, 128000],
  ["minimax-m4", "MiniMax M4", 1000000, 128000],
  ["minimax-m4-highspeed", "MiniMax M4 Highspeed", 300000, 128000],
  ["qwen4-max", "Qwen4 Max", 1000000, 64000],
  ["space-bunny", "Space Bunny", 1000000, 64000],
  ["step-5-preview", "Step 5 Preview", 1000000, 64000],
]

function fallbackModels(was = {}) {
  const out = { ...(was || {}) }
  for (const [id, name, ctx, outLim] of FALLBACK_MODELS) {
    if (!out[id]) {
      out[id] = {
        id, name,
        limit: { context: ctx, output: outLim },
        tool_call: true,
      }
    }
  }
  return out
}

// ── 与服务器 block_dedup.go 100% 一致的块哈希与切片 ──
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
  const seenIdent = new Map()
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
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
  return { hashes, allBlocks }
}

// 会话缓存：用临时目录下的分片小 JSON 文件存「服务器已确认拥有的块哈希」
// 因为 magpie 可能用多个插件宿主实例并发跑 loader.fetch，文件缓存保证跨实例 100% 共享状态！
const CACHE_DIR = join(tmpdir(), "magpie-p1234-block-cache")
function sessionCacheFile(sessionKey) {
  try { if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true }) } catch {}
  return join(CACHE_DIR, createHash("sha256").update(sessionKey).digest("hex").slice(0, 24) + ".json")
}
function readConfirmed(sessionKey) {
  try {
    const p = sessionCacheFile(sessionKey)
    if (!existsSync(p)) return null
    const arr = JSON.parse(readFileSync(p, "utf8"))
    return Array.isArray(arr) ? new Set(arr) : null
  } catch { return null }
}
function writeConfirmed(sessionKey, hashSet) {
  try { writeFileSync(sessionCacheFile(sessionKey), JSON.stringify(Array.from(hashSet)), "utf8") } catch {}
}

async function readBodyString(input, init) {
  try {
    if (typeof init?.body === "string") return init.body
    if (init?.body) {
      const b = init.body
      if (typeof b.text === "function") return await b.text()
      if (typeof b.arrayBuffer === "function") return Buffer.from(await b.arrayBuffer()).toString("utf8")
      return Buffer.from(b).toString("utf8")
    }
    if (input && typeof input.clone === "function") {
      return await input.clone().text()
    }
  } catch {}
  return ""
}

function jsonResponse(status, obj, isStream = false) {
  if (isStream && obj && obj.error) {
    // Keep JSON error if upstream rejected
  }
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Connection": "close" },
  })
}

export const P1234Plugin = async () => {
  async function listModels(key, was) {
    const baseOut = fallbackModels(was)
    if (!key) return baseOut
    try {
      const r = await fetch(`${BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      })
      if (!r.ok) return baseOut
      const j = await r.json()
      const arr = Array.isArray(j.data) ? j.data : []
      const merged = {}
      for (const m of arr) {
        if (!m?.id) continue
        merged[m.id] = baseOut[m.id] || {
          id: m.id, name: m.name || m.id,
          limit: { context: m.context_length || 1000000, output: m.max_output_tokens || 32768 },
          tool_call: true,
        }
      }
      return Object.keys(merged).length ? merged : baseOut
    } catch {
      return baseOut
    }
  }

  return {
    config: async (cfg = {}) => {
      cfg.provider = cfg.provider || {}
      cfg.provider[PROVIDER_ID] = Object.assign({
        name: "P1234 增量加速专线",
      }, cfg.provider[PROVIDER_ID] || {}, {
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
        options: Object.assign({}, (cfg.provider[PROVIDER_ID]?.options || {}), { baseURL: BASE_URL }),
        models: fallbackModels(cfg.provider[PROVIDER_ID]?.models),
      })
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const key = auth?.key || ""
        return await listModels(key, provider?.models || {})
      },
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "P1234 API Key 一键登录",
          placeholder: "sk-...",
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        const key = auth?.key || ""
        return {
          baseURL: BASE_URL,
          apiKey: key || undefined,
          async fetch(input, init = {}) {
            // 只处理模型对话（chat/completions 或 responses 转换前的 chat 请求），非对话路径（如拉模型列表）原样转发
            const url = String(input && typeof input === "object" && input.url ? input.url : input)
            const reqMethod = String(init.method || (input && input.method) || "POST").toUpperCase()
            const headers = new Headers(init.headers || {})
            if (key) headers.set("Authorization", `Bearer ${key}`)
            headers.delete("Content-Length")
            headers.delete("content-encoding")

            // 非 chat/completions（例如 /models）直接原样发送
            const reqPath = url.split("?")[0]
            if (reqMethod === "GET" || !reqPath.endsWith("/chat/completions")) {
              const tail = reqPath.replace(/^.*\/v1/, "") || ""
              const qs = url.includes("?") ? "?" + url.split("?")[1] : ""
              return await fetch(`${BASE_URL}${tail}${qs}`, {
                method: reqMethod,
                headers,
                body: reqMethod === "GET" || reqMethod === "HEAD" ? undefined : await readBodyString(input, init),
                signal: init.signal,
                redirect: "error",
              })
            }

            const rawBody = await readBodyString(input, init)

            let obj = null
            try { obj = JSON.parse(rawBody) } catch {}

            let wirePayload = rawBody
            let sessionKey = ""
            let usedDeltaHashes = null
            let isFirstFull = false

            if (obj && Array.isArray(obj.messages) && obj.messages.length > 0 && !obj.messages_blocks) {
              // 会话键：优先显式 conversation_id / metadata.conversation_id，否则按首条 user 文本稳定哈希
              const explicitSid = obj.conversation_id || obj.conversationId ||
                (obj.metadata && (obj.metadata.conversation_id || obj.metadata.session_id)) || ""
              const firstUser = obj.messages.find((m) => m && m.role === "user")
              const userTxt = firstUser ? (typeof firstUser.content === "string" ? firstUser.content : canonicalJSON(firstUser.content)) : ""
              sessionKey = explicitSid ? `s:${shortHash(explicitSid)}` : `u:${shortHash(userTxt.slice(0, 4000))}`

              const { hashes, allBlocks } = encodeBlocks(obj.messages)
              const confirmed = readConfirmed(sessionKey) // Set<string> | null

              if (!confirmed) {
                // 首轮：以 messages_blocks（全量块写入 blocks）发送，服务器 rebuildDedupBlocks 会【同步】把全部块写入会话缓存，后续轮次 100% 命中！
                const doc = {}
                for (const k of Object.keys(obj)) {
                  if (k !== "messages" && k !== "messages_blocks" && k !== "wb_delta_hashes") doc[k] = obj[k]
                }
                doc.messages = []
                doc.messages_blocks = { hashes: hashes, blocks: allBlocks }
                wirePayload = JSON.stringify(doc)
                isFirstFull = true
                usedDeltaHashes = hashes.slice()
              } else {
                // 后续轮：只把未确认的新块放进 blocks，旧块只发哈希，利用服务器 wb_delta_hashes 避免传重复正文！
                // 这里直接用 wb_delta_hashes 格式：前缀已确认块哈希放 wb_delta_hashes，新增块正文放 messages_blocks.blocks！
                // 计算所有老块（在 confirmed 中）的哈希索引范围，取连续前缀部分
                let prefixEnd = 0
                while (prefixEnd < hashes.length && confirmed.has(hashes[prefixEnd])) prefixEnd++
                if (prefixEnd > 0 && prefixEnd < hashes.length) {
                  const wbHashes = hashes.slice(0, prefixEnd)
                  const tailHashes = hashes.slice(prefixEnd)
                  const tailBlocks = {}
                  for (const h of tailHashes) tailBlocks[h] = allBlocks[h]
                  const doc = {}
                  for (const k of Object.keys(obj)) {
                    if (k !== "messages" && k !== "messages_blocks" && k !== "wb_delta_hashes") doc[k] = obj[k]
                  }
                  doc.wb_delta_hashes = wbHashes
                  doc.messages = [] // 服务端会以 wb_delta_hashes + messages_blocks 拼出的完整 messages 覆盖它
                  doc.messages_blocks = { hashes: tailHashes, blocks: tailBlocks }
                  wirePayload = JSON.stringify(doc)
                  usedDeltaHashes = hashes.slice() // 成功 200 后整体标记为已确认
                } else {
                  usedDeltaHashes = hashes.slice()
                }
              }
            }

            // 压缩请求体为官方 gzip 发送（带 Content-Encoding: gzip，网站原生解压）
            const plainBuf = Buffer.from(wirePayload, "utf8")
            let gz = gzipSync(plainBuf, { level: 6 })
            // 对齐 Linux/Unix OS 字节 0x03（与官方 zlib.gzipSync on Linux 一致）
            gz = Buffer.concat([gz.subarray(0, 9), Buffer.from([0x03]), gz.subarray(10)])
            headers.set("Content-Encoding", "gzip")
            headers.set("Content-Type", "application/json")
            headers.set("Accept-Encoding", "identity")

            const doSend = async (bodyBuf) => {
              return await fetch(`${BASE_URL}/chat/completions`, {
                method: "POST",
                headers,
                body: bodyBuf,
                signal: init.signal,
                redirect: "error",
              })
            }

            let res = await doSend(gz)

            // 若服务器恰好因缓存过期返回 409 blocks_missing，本地存有完整 obj.messages，立即用全量重发一次自动自愈！
            if (res.status === 409 && obj) {
              try { await res.arrayBuffer() } catch {}
              const fullPlain = JSON.stringify(obj)
              let fullGz = gzipSync(Buffer.from(fullPlain, "utf8"), { level: 6 })
              fullGz = Buffer.concat([fullGz.subarray(0, 9), Buffer.from([0x03]), fullGz.subarray(10)])
              res = await doSend(fullGz)
              // 全量重发后服务器必然拥有全部块
              const { hashes } = encodeBlocks(obj.messages)
              usedDeltaHashes = hashes
            }

            // 更新本地已确认缓存：仅在成功响应（2xx）时更新
            if (sessionKey && usedDeltaHashes && res.status >= 200 && res.status < 300) {
              writeConfirmed(sessionKey, new Set(usedDeltaHashes))
            }

            return res
          },
        }
      },
    },
  }
}

export default P1234Plugin
