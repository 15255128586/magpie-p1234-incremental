// P1234 增量加速专线插件 v2.0.0 — Magpie provider 插件（登录即用，零第三方依赖）
// 登录配模型/余额卡片/一键直达，增量块编码 + gzip 上行，内存+磁盘确认缓存，409 精准补块自愈。
import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"
import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const DATA = JSON.parse(readFileSync(new URL("./data.json", import.meta.url), "utf8"))
const BASE_URL = "https://api.p1234.cloud/v1"
const SITE_URL = "https://api.p1234.cloud/v2/"
const FRAG_BYTES = 4096
const CACHE_DIR = join(tmpdir(), "magpie-p1234-block-cache")
const CARDS = DATA.actions.map(([id, label, tw, en]) => ({ id, label, labels: { zh: label, "zh-TW": tw, en } }))
const CARD_URLS = Object.fromEntries(DATA.actions.map((a) => [a[0], a[4]]))
const BALANCE_PLAN = "P1234 按量计费"

const cloneModels = (base) => JSON.parse(JSON.stringify(base))
export function fallbackModels(was = {}) {
  const out = { ...cloneModels(DATA.models), ...(was || {}) }
  return out
}

// ── 块哈希与分片（与 wbpanel block_dedup.go 逐字节一致；WeakMap 按对象引用记忆化） ──
export function canonicalJSON(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null"
  if (Array.isArray(v)) return "[" + v.map(canonicalJSON).join(",") + "]"
  return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonicalJSON(v[k])).join(",") + "}"
}
const sha16 = (s) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16)
const objMemo = new WeakMap()
const baseMemo = new Map()

function encodeOne(msg) {
  if (objMemo.has(msg)) return objMemo.get(msg)
  const canon = canonicalJSON(msg)
  const content = msg.content
  let entry
  if (Buffer.byteLength(canon, "utf8") > FRAG_BYTES && typeof content === "string" && Buffer.byteLength(content, "utf8") > FRAG_BYTES) {
    const identObj = {}
    for (const k of Object.keys(msg)) if (k !== "content") identObj[k] = msg[k]
    const ident = canonicalJSON(identObj)
    const chunks = []
    let buf = "", size = 0
    for (const ch of content) {
      const n = Buffer.byteLength(ch, "utf8")
      if (size + n > FRAG_BYTES && size > 0) { chunks.push(buf); buf = ""; size = 0 }
      buf += ch; size += n
    }
    if (size) chunks.push(buf)
    entry = { frag: true, ident, chunks }
  } else {
    entry = { frag: false, h: sha16(canon) }
  }
  objMemo.set(msg, entry)
  return entry
}

export function encodeBlocks(messages) {
  const outHashes = [], allBlocks = {}, seenIdent = new Map()
  let hn = 0
  for (let mi = 0; mi < messages.length; mi++) {
    const msg = messages[mi]
    if (!msg || typeof msg !== "object") continue
    const e = encodeOne(msg)
    if (!e.frag) {
      outHashes[hn++] = e.h
      allBlocks[e.h] = msg
      continue
    }
    const dup = seenIdent.get(e.ident) || 0
    seenIdent.set(e.ident, dup + 1)
    // 按 (消息对象引用, dup 序号) 缓存分片哈希与片段块：多轮重复历史 dup 固定，二次编码零 canonicalJSON 零哈希。
    const cached = e.dups && e.dups.get(dup)
    if (cached) {
      const hc = cached.hashes, bc = cached.blocks
      for (let k = 0; k < hc.length; k++) {
        const h = hc[k]
        outHashes[hn++] = h
        allBlocks[h] = bc[h]
      }
      continue
    }
    if (!baseMemo.has(e.ident + "\u0000" + dup)) baseMemo.set(e.ident + "\u0000" + dup, sha16(canonicalJSON({ __ident__: e.ident, __dup__: dup })))
    const base = baseMemo.get(e.ident + "\u0000" + dup), count = e.chunks.length
    const fh = new Array(count), fmap = {}
    for (let part = 0; part < count; part++) {
      const frag = Object.assign({}, msg, { content: e.chunks[part], __frag__: { base, part, count } })
      const h = sha16(canonicalJSON(frag))
      fh[part] = h
      fmap[h] = frag
      allBlocks[h] = frag
      outHashes[hn++] = h
    }
    if (!e.dups) e.dups = new Map()
    e.dups.set(dup, { hashes: fh, blocks: fmap })
  }
  outHashes.length = hn
  return { hashes: outHashes, allBlocks }
}

// ── 已确认哈希缓存：内存优先（零同步磁盘 I/O），250ms 防抖原子合并写盘 ──
const memConfirmed = new Map(), dirtyConfirmed = new Set()
let flushTimer = null
const cacheFile = (k) => join(CACHE_DIR, createHash("sha256").update(k, "utf8").digest("hex").slice(0, 24) + ".json")

function getConfirmed(k) {
  if (memConfirmed.has(k)) return memConfirmed.get(k)
  try {
    const arr = JSON.parse(readFileSync(cacheFile(k), "utf8"))
    if (!Array.isArray(arr)) return null
    const set = new Set(arr)
    if (memConfirmed.size >= 512) memConfirmed.delete(memConfirmed.keys().next().value)
    memConfirmed.set(k, set)
    return set
  } catch { return null }
}

function noteConfirmed(k, hashes) {
  const set = getConfirmed(k) || new Set()
  for (const h of hashes) set.add(h)
  memConfirmed.set(k, set)
  dirtyConfirmed.add(k)
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null
      for (const key of Array.from(dirtyConfirmed)) {
        dirtyConfirmed.delete(key)
        const cur = memConfirmed.get(key)
        if (!cur) continue
        try {
          let prev = []
          try { prev = JSON.parse(readFileSync(cacheFile(key), "utf8")) } catch {}
          const merged = Array.from(new Set([...(Array.isArray(prev) ? prev : []), ...cur]))
          mkdirSync(CACHE_DIR, { recursive: true })
          const tmp = cacheFile(key) + "." + process.pid + ".tmp"
          writeFileSync(tmp, JSON.stringify(merged), "utf8")
          renameSync(tmp, cacheFile(key))
        } catch {}
      }
    }, 250)
    if (flushTimer.unref) flushTimer.unref()
  }
}

function clearConfirmed(k) {
  memConfirmed.delete(k)
  dirtyConfirmed.delete(k)
  try { unlinkSync(cacheFile(k)) } catch {}
}

// ── 出站与 409 精准补块 ──
async function readBody(input, init) {
  if (typeof init?.body === "string") return init.body
  if (init?.body?.text) return init.body.text()
  if (init?.body) return Buffer.from(await (init.body.arrayBuffer ? init.body.arrayBuffer() : init.body)).toString("utf8")
  return typeof input?.clone === "function" ? input.clone().text() : ""
}
const gzipOfficial = (text) => { const gz = gzipSync(Buffer.from(text, "utf8"), { level: 6 }); gz[9] = 0x03; return gz }

function wireJSON(obj, hashes, blocks, sessionID) {
  const doc = {}
  for (const k of Object.keys(obj)) if (!["messages", "session_id", "messages_blocks", "wb_delta_hashes"].includes(k)) doc[k] = obj[k]
  return JSON.stringify(Object.assign(doc, { session_id: sessionID, messages_blocks: { hashes, blocks } }))
}
const isOK = (r) => r.status >= 200 && r.status < 300

async function missingFrom(res) {
  try { const j = JSON.parse(await res.text()); return j?.missing_hashes || j?.error?.missing_hashes || [] } catch { return [] }
}

export async function handleChatFetch(fetchImpl, baseUrl, authKey, input, init = {}) {
  const url = String(input?.url || input), method = String(init.method || input?.method || "POST").toUpperCase()
  const headers = new Headers(init.headers || {})
  if (authKey) headers.set("Authorization", `Bearer ${authKey}`)
  headers.delete("Content-Length"); headers.delete("content-encoding")
  const reqPath = url.split("?")[0]
  if (method === "GET" || !reqPath.endsWith("/chat/completions")) {
    const tail = reqPath.replace(/^.*\/v1/, "") || "", qs = url.includes("?") ? "?" + url.split("?")[1] : ""
    return fetchImpl(`${baseUrl}${tail}${qs}`, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : await readBody(input, init), signal: init.signal, redirect: "error" })
  }

  const rawBody = await readBody(input, init)
  let obj = null, confirmedKey = "", sessionID = "", allHashes = null, allBlocks = null
  try { obj = JSON.parse(rawBody) } catch {}
  let wireText = rawBody

  if (obj?.messages?.length > 0 && Array.isArray(obj.messages) && !obj.messages_blocks) {
    const explicit = obj.conversation_id || obj.conversationId || obj.session_id || obj.sessionId ||
      obj.prompt_cache_key || obj.metadata?.conversation_id || obj.metadata?.session_id || ""
    const firstUser = obj.messages.find((m) => m?.role === "user")
    const userTxt = firstUser ? (typeof firstUser.content === "string" ? firstUser.content : canonicalJSON(firstUser.content)) : ""
    // 仅在显式会话 ID 缺失时回退：拼接首条 user 完整哈希 + 前两条消息摘要 + model，避免前 4000 字截断碰撞，
    // 同时保证同一对话多轮增长时该键稳定不变（不随末尾新消息变化）。
    const fallbackSeed = userTxt.length + ":" + userTxt + "|" + (obj.model || "")
    confirmedKey = explicit ? "s:" + sha16(explicit) : "u:" + sha16(fallbackSeed)
    sessionID = "wbpl-" + sha16("p1234:" + confirmedKey)
    const enc = encodeBlocks(obj.messages)
    allHashes = enc.hashes; allBlocks = enc.allBlocks
    const confirmed = getConfirmed(confirmedKey)
    const delta = {}
    if (confirmed) for (const h of allHashes) if (!confirmed.has(h)) delta[h] = allBlocks[h]
    wireText = wireJSON(obj, allHashes, confirmed ? delta : allBlocks, sessionID)
  }

  headers.set("Content-Encoding", "gzip")
  headers.set("Content-Type", "application/json")
  headers.set("Accept-Encoding", "identity")
  const doSend = (buf) => fetchImpl(`${baseUrl}/chat/completions`, { method: "POST", headers, body: buf, signal: init.signal, redirect: "error" })
  let res = await doSend(gzipOfficial(wireText))

  if (res.status === 409 && sessionID) {
    const missing = await missingFrom(res)
    if (missing.length) {
      const patch = {}
      for (const h of missing) if (allBlocks[h] !== undefined) patch[h] = allBlocks[h]
      res = await doSend(gzipOfficial(wireJSON(obj, allHashes, patch, sessionID)))
    }
    if (res.status === 409) res = await doSend(gzipOfficial(wireJSON(obj, allHashes, allBlocks, sessionID)))
    if (!isOK(res)) { clearConfirmed(confirmedKey); allHashes = null }
  } else if (res.status === 409 && confirmedKey) {
    clearConfirmed(confirmedKey)
  }

  if (confirmedKey && allHashes && isOK(res)) noteConfirmed(confirmedKey, allHashes)
  return res
}

async function usageCard(getAuth, opts) {
  const mk = (error, signIn = "kept", extra = {}) => Object.assign(error ? { error } : {}, { user: "P1234", signIn, windows: [], actions: CARDS }, extra)
  const auth = (await Promise.resolve().then(getAuth).catch(() => null)) || {}
  if (!auth.key) return mk("尚未登录 P1234 API Key")
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(`${BASE_URL}/balance`, { headers: { Authorization: `Bearer ${auth.key}`, Accept: "application/json" }, signal: opts?.signal || ctrl.signal, redirect: "error" })
    clearTimeout(timer)
    if (res.status === 401 || res.status === 403) return mk("P1234 API Key 无效或已被停用，请重新登录", "expired")
    const txt = await res.text()
    if (!res.ok) {
      const msg = res.status === 402 ? "余额不足 5 积分（点击「充值 / 兑换」立即充值）" : `余额查询失败（HTTP ${res.status}）`
      return res.status === 402 ? mk(undefined, "kept", { kind: "balance", plan: BALANCE_PLAN, balance: msg, windows: [{ name: "剩余积分", unit: "积分", balance: 0, balanceText: msg, display: msg, aside: false }] }) : mk(msg)
    }
    const j = JSON.parse(txt)
    const pts = Number.isFinite(Number(j.balance_points)) ? Number(j.balance_points) : Number(j.quota_raw || 0) / 100
    const yuan = Number.isFinite(Number(j.balance_yuan)) ? Number(j.balance_yuan) : Number(j.quota_raw || 0) / 30000
    const balText = `${pts.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 积分（约 ¥${yuan.toFixed(2)}）`
    return mk(undefined, "kept", {
      kind: "balance", plan: BALANCE_PLAN, user: j.username ? String(j.username) : "P1234", balance: balText,
      windows: [{ name: "可用余额", unit: "积分", balance: Math.max(0, pts), balanceText: balText, display: balText, aside: false }],
    })
  } catch (e) {
    clearTimeout(timer)
    return mk(`余额查询失败：${e?.name === "AbortError" ? "超时" : (e?.message || String(e))}`)
  }
}

export const P1234Plugin = async () => ({
  config(cfg = {}) {
    cfg.provider = cfg.provider || {}
    const prev = cfg.provider.p1234 || {}
    cfg.provider.p1234 = {
      name: "P1234 增量加速专线", ...prev, npm: "@ai-sdk/openai-compatible", api: BASE_URL, website: SITE_URL,
      keysUrl: `${SITE_URL}#/login`, options: { ...(prev.options || {}), baseURL: BASE_URL }, models: fallbackModels(prev.models),
    }
  },
  provider: {
    id: "p1234",
    async models(provider, { auth } = {}) {
      const base = fallbackModels(provider?.models)
      if (!auth?.key) return base
      try {
        const r = await fetch(`${BASE_URL}/models`, { headers: { Authorization: `Bearer ${auth.key}` }, signal: AbortSignal.timeout(8000) })
        const list = r.ok ? (await r.json())?.data : null
        if (!Array.isArray(list) || !list.length) return base
        const out = {}
        for (const m of list) if (m?.id) out[m.id] = base[m.id] || { id: m.id, name: m.name || m.id, limit: { context: m.context_length || 1000000, output: m.max_output_tokens || 32768 }, tool_call: true }
        return Object.keys(out).length ? out : base
      } catch { return base }
    },
  },
  auth: {
    provider: "p1234", keysUrl: `${SITE_URL}#/login`, icon: DATA.icon,
    methods: [{ type: "api", label: "P1234 API Key 一键登录", placeholder: "sk-..." }],
    async action(_g, _p, ctx) {
      const c = CARDS.find((x) => x.id === String(ctx?.id || ""))
      if (!c) return { message: "未知操作" }
      const target = CARD_URLS[c.id]
      return { url: target, message: `正在为你打开：${c.label}`, messages: { zh: `正在为你打开：${c.label}`, en: `Opening ${c.label}...` } }
    },
    usage: usageCard,
    async loader(getAuth) {
      const key = ((await getAuth().catch(() => null)) || {}).key || ""
      return { baseURL: BASE_URL, apiKey: key || undefined, fetch: (input, init) => handleChatFetch(fetch, BASE_URL, key, input, init) }
    },
  },
})

export default P1234Plugin
