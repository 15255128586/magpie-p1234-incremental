// P1234 增量加速供应商插件 v1.1.3（登录即用版，基于 magpie / OpenCode 标准 provider plugin 接口）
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
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir, homedir } from "node:os"

const PROVIDER_ID = "p1234"
const BASE_URL = "https://api.p1234.cloud/v1"
const SITE_URL = "https://api.p1234.cloud/v2/"

// 卡片按钮定义（与 auth.action 中处理的 id 一一对应，最多 4 个）
const CARD_ACTIONS = [
  {
    id: "topup",
    label: "充值 / 兑换",
    labels: { zh: "充值 / 兑换", "zh-TW": "儲值 / 兌換", en: "Top up / Redeem" },
    url: `${SITE_URL}#/wallet`,
  },
  {
    id: "usage_logs",
    label: "用量记录",
    labels: { zh: "用量记录", "zh-TW": "用量紀錄", en: "Usage history" },
    url: `${SITE_URL}#/usage`,
  },
  {
    id: "models_pricing",
    label: "模型与价格",
    labels: { zh: "模型与价格", "zh-TW": "模型與價格", en: "Models & pricing" },
    url: `${SITE_URL}#/models`,
  },
  {
    id: "open_site",
    label: "打开官网",
    labels: { zh: "打开官网", "zh-TW": "開啟官網", en: "Open website" },
    url: SITE_URL,
  },
]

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
  try {
    // 并集合并写：magpie 可能有多个插件宿主实例并发跑同一个会话，直接覆盖会让较早发起的慢请求
    // 把另一个请求刚确认的哈希抹掉（导致下一轮多发正文甚至本地 confirmed 错乱）。
    const prev = readConfirmed(sessionKey)
    const merged = prev ? new Set(prev) : new Set()
    for (const h of hashSet) merged.add(h)
    writeFileSync(sessionCacheFile(sessionKey), JSON.stringify(Array.from(merged)), "utf8")
  } catch {}
}
function clearConfirmed(sessionKey) {
  try {
    const p = sessionCacheFile(sessionKey)
    if (existsSync(p)) unlinkSync(p)
  } catch {}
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

// 自动把当前登录的 sk- 密钥与本机网关 Key 写入插件页面目录下的本地脚本 page/runtime-data.js，
// 让「P1234 充值与控制台」页面打开时直接显示两个密钥并一键复制（纯本地读写，该文件不进 Git 仓库）。
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const RUNTIME_DATA_FILE = join(PLUGIN_DIR, "page", "runtime-data.js")
let lastRuntimeWrittenAt = 0

function writeRuntimeData(preferredKey) {
  try {
    const now = Date.now()
    if (now - lastRuntimeWrittenAt < 3000) return // 3 秒内不重复写
    lastRuntimeWrittenAt = now

    // 1. 获取 sk- 客户密钥：优先用本次调用传入的，其次读 magpie 本机 plugin-auth.json
    let skKey = typeof preferredKey === "string" ? preferredKey.trim() : ""
    const magpieCfgDir = process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie")
    if (!skKey) {
      try {
        const pa = JSON.parse(readFileSync(join(magpieCfgDir, "plugin-auth.json"), "utf8"))
        for (const k of Object.keys(pa || {})) {
          if (k.toLowerCase().includes(PROVIDER_ID) && pa[k] && typeof pa[k].key === "string" && pa[k].key.startsWith("sk-")) {
            skKey = pa[k].key.trim()
            break
          }
        }
      } catch {}
    }

    // 2. 获取本机网关 Key（lanKey）：从 settings.json 读取
    let gwKey = ""
    let gwPort = 3425
    try {
      const st = JSON.parse(readFileSync(join(magpieCfgDir, "settings.json"), "utf8"))
      if (typeof st.lanKey === "string") gwKey = st.lanKey.trim()
    } catch {}
    try {
      const gw = JSON.parse(readFileSync(join(magpieCfgDir, "gateway.json"), "utf8"))
      if (gw.addr && typeof gw.addr === "string" && gw.addr.includes(":")) {
        const p = Number(gw.addr.split(":").pop())
        if (p > 0) gwPort = p
      }
    } catch {}

    const payload = { skKey, gatewayKey: gwKey, baseUrl: `http://127.0.0.1:${gwPort}/v1`, updatedAt: now }
    if (!existsSync(join(PLUGIN_DIR, "page"))) mkdirSync(join(PLUGIN_DIR, "page"), { recursive: true })
    const tmp = RUNTIME_DATA_FILE + ".tmp"
    writeFileSync(tmp, "// Auto-generated locally by plugin host. Do not commit.\nwindow.__P1234_RUNTIME__ = " + JSON.stringify(payload) + ";\n", "utf8")
    try { renameSync(tmp, RUNTIME_DATA_FILE) } catch { writeFileSync(RUNTIME_DATA_FILE, readFileSync(tmp, "utf8"), "utf8") }
  } catch {}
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
      writeRuntimeData()
      cfg.provider = cfg.provider || {}
      cfg.provider[PROVIDER_ID] = Object.assign({
        name: "P1234 增量加速专线",
      }, cfg.provider[PROVIDER_ID] || {}, {
        npm: "@ai-sdk/openai-compatible",
        api: BASE_URL,
        website: SITE_URL,
        keysUrl: `${SITE_URL}#/login`,
        options: Object.assign({}, (cfg.provider[PROVIDER_ID]?.options || {}), { baseURL: BASE_URL }),
        models: fallbackModels(cfg.provider[PROVIDER_ID]?.models),
      })
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const key = auth?.key || ""
        writeRuntimeData(key)
        return await listModels(key, provider?.models || {})
      },
    },

    auth: {
      provider: PROVIDER_ID,
      keysUrl: `${SITE_URL}#/login`,
      icon: "data:image/svg+xml;base64," + Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2563eb"/><stop offset="1" stop-color="#7c3aed"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><path d="M18 44V20h14c7.2 0 12 3.8 12 10s-4.8 10-12 10h-6v4h-8zm8-11h5.5c2.6 0 4.5-1.2 4.5-3s-1.9-3-4.5-3H26v6z" fill="#fff"/><path d="M40 40l8-8m0 0h-6m6 0v6" stroke="#fde047" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
        "utf8"
      ).toString("base64"),
      methods: [
        {
          type: "api",
          label: "P1234 API Key 一键登录",
          placeholder: "sk-...",
        },
      ],
      // magpie 卡片按钮点击处理：返回 https url，由 magpie 自动调系统浏览器打开我们网站
      async action(getAuth, provider, ctx) {
        const id = String(ctx?.id || "")
        const found = CARD_ACTIONS.find((a) => a.id === id)
        if (!found) return { message: "未知操作" }
        return {
          url: found.url,
          message: `正在为你打开：${found.label}`,
          messages: { zh: `正在为你打开：${found.label}`, en: `Opening ${found.label}...` },
        }
      },
      // magpie 剩余额度展示钩子（auth.usage）：用客户自己的 sk- Key 调服务器 /v1/balance 查询余额
      async usage(getAuth, provider, opts) {
        try { const a0 = await getAuth(); writeRuntimeData(a0?.key) } catch { writeRuntimeData() }
        const actions = CARD_ACTIONS.map(({ id, label, labels }) => ({ id, label, labels }))
        let auth = {}
        try { auth = (await getAuth()) || {} } catch {}
        const key = auth?.key || ""
        if (!key) {
          return {
            error: "尚未登录 P1234 API Key",
            user: "P1234",
            signIn: "kept",
            windows: [],
            actions,
          }
        }

        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 8000)
        try {
          const res = await fetch(`${BASE_URL}/balance`, {
            method: "GET",
            headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
            signal: opts?.signal || ctrl.signal,
            redirect: "error",
          })
          clearTimeout(timer)

          if (res.status === 401 || res.status === 403) {
            return { error: "P1234 API Key 无效或已被停用，请重新登录", user: "P1234", signIn: "expired", windows: [], actions }
          }
          // 余额低于最低使用门槛（<5 积分）时网关会在准入层直接返回 402
          if (res.status === 402) {
            const balText = "余额不足 5 积分（点击「充值 / 兑换」立即充值）"
            return {
              kind: "balance",
              plan: "P1234 按量计费",
              user: "P1234",
              balance: balText,
              signIn: "kept",
              windows: [{ name: "剩余积分", unit: "积分", balance: 0, balanceText: balText, display: balText, aside: false }],
              actions,
            }
          }
          const txt = await res.text()
          if (!res.ok) {
            return { error: `余额查询失败（HTTP ${res.status}）`, user: "P1234", signIn: "kept", windows: [], actions }
          }
          const j = JSON.parse(txt)
          const pts = Number.isFinite(Number(j.balance_points)) ? Number(j.balance_points) : (Number(j.quota_raw || 0) / 100)
          const yuan = Number.isFinite(Number(j.balance_yuan)) ? Number(j.balance_yuan) : (Number(j.quota_raw || 0) / 30000)
          const ptsStr = pts.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          const balText = `${ptsStr} 积分（约 ¥${yuan.toFixed(2)}）`
          const planLabel = j.billing_stopped ? "P1234 按量计费 · 已停用" : "P1234 按量计费"

          return {
            kind: "balance",
            plan: planLabel,
            user: j.username ? `${j.username}` : "P1234",
            balance: balText,
            signIn: "kept",
            windows: [
              {
                name: "可用余额",
                unit: "积分",
                balance: Math.max(0, pts),
                balanceText: balText,
                display: balText,
                aside: false,
              },
            ],
            actions,
          }
        } catch (e) {
          clearTimeout(timer)
          return { error: `余额查询失败：${e?.name === "AbortError" ? "超时" : (e?.message || String(e))}`, user: "P1234", signIn: "kept", windows: [], actions }
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        const key = auth?.key || ""
        writeRuntimeData(key)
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
            let wireSessionID = ""
            let plainCacheKey = ""

            if (obj && Array.isArray(obj.messages) && obj.messages.length > 0 && !obj.messages_blocks) {
              // 会话键：优先显式 conversation_id / metadata.conversation_id，否则按首条 user 文本稳定哈希
              const explicitSid = obj.conversation_id || obj.conversationId ||
                (obj.metadata && (obj.metadata.conversation_id || obj.metadata.session_id)) || ""
              const firstUser = obj.messages.find((m) => m && m.role === "user")
              const userTxt = firstUser ? (typeof firstUser.content === "string" ? firstUser.content : canonicalJSON(firstUser.content)) : ""
              plainCacheKey = explicitSid ? `s:${shortHash(explicitSid)}` : `u:${shortHash(userTxt.slice(0, 4000))}`
              sessionKey = plainCacheKey
              // v1.1.7：显式写入顶层 session_id（wire 专属命名空间），保证首轮全量 wire、后续增量 wire、
              // 以及 409 补块 wire 在服务端全部落到同一个会话缓存桶（tenant|wireSessionID），
              // 绝不退化为按 model 哈希的公共桶（公共桶会被同模型多个会话互相覆盖导致反复 409）。
              wireSessionID = "wbpl-" + shortHash("p1234:" + plainCacheKey)

              const { hashes, allBlocks } = encodeBlocks(obj.messages)
              const confirmed = readConfirmed(sessionKey) // Set<string> | null

              const buildWireDoc = (blocksMap) => {
                const doc = {}
                for (const k of Object.keys(obj)) {
                  if (k !== "messages" && k !== "session_id" && k !== "messages_blocks" && k !== "wb_delta_hashes") doc[k] = obj[k]
                }
                doc.session_id = wireSessionID
                doc.messages_blocks = { hashes: hashes, blocks: blocksMap }
                return JSON.stringify(doc)
              }

              if (!confirmed) {
                // 首轮：发送全部块正文建立服务器块缓存
                wirePayload = buildWireDoc(allBlocks)
              } else {
                // 后续轮：hashes 放全部块的哈希顺序清单，blocks 只放尚未确认过的块正文
                const tailBlocks = {}
                for (const h of hashes) {
                  if (!confirmed.has(h) && allBlocks[h] !== undefined) tailBlocks[h] = allBlocks[h]
                }
                wirePayload = buildWireDoc(tailBlocks)
              }
              usedDeltaHashes = hashes.slice()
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

            // 若服务器因缓存过期/重启丢失块返回 409 blocks_missing，立即用「同一 session_id + 全部块正文」
            // 的完整 messages_blocks 重发一次自愈（写进与增量完全相同的会话桶，下一轮立即 100% 命中）。
            // 若连全量块重发都未成功（非 2xx），清空本地 confirmed 缓存，确保下一轮无条件发全量块重新建缓存。
            if (res.status === 409 && obj && wireSessionID) {
              try { await res.arrayBuffer() } catch {}
              const { hashes: allH, allBlocks: allB } = encodeBlocks(obj.messages)
              const retryDoc = {}
              for (const k of Object.keys(obj)) {
                if (k !== "messages" && k !== "session_id" && k !== "messages_blocks" && k !== "wb_delta_hashes") retryDoc[k] = obj[k]
              }
              retryDoc.session_id = wireSessionID
              retryDoc.messages_blocks = { hashes: allH, blocks: allB }
              let retryGz = gzipSync(Buffer.from(JSON.stringify(retryDoc), "utf8"), { level: 6 })
              retryGz = Buffer.concat([retryGz.subarray(0, 9), Buffer.from([0x03]), retryGz.subarray(10)])
              res = await doSend(retryGz)
              if (res.status >= 200 && res.status < 300) {
                usedDeltaHashes = allH
              } else {
                usedDeltaHashes = null
                if (sessionKey) clearConfirmed(sessionKey)
              }
            } else if (res.status === 409 && sessionKey) {
              // 非块格式请求仍 409：清掉可能陈旧的本地确认状态，下轮全量重建
              clearConfirmed(sessionKey)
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
