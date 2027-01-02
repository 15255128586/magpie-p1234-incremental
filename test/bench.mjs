import { gzipSync } from "node:zlib"
import { performance } from "node:perf_hooks"

import { encodeBlocks } from "../index.mjs"
import legacy from "./legacy-v1.mjs"

function makeSession(n = 160, textLen = 4200) {
  const unit = "这是一段典型的多轮 Agent 对话上下文，包含工具调用输出、代码片段和英文 path C:\\project\\src\\index.ts 说明。"
  const pad = unit.repeat(Math.ceil(textLen / unit.length)).slice(0, textLen)
  const msgs = []
  for (let i = 0; i < n; i++) {
    const role = i % 3 === 1 ? "assistant" : i % 3 === 2 ? "tool" : "user"
    const m = { role, content: `[turn ${i}] ` + pad }
    if (role === "tool") m.tool_call_id = `call_${i}`
    if (role === "assistant" && i % 7 === 1) m.tool_calls = [{ id: `call_${i}`, type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }]
    msgs.push(m)
  }
  return msgs
}

// Load legacy encodeBlocks directly via Function constructor for identical bench conditions
function legacyEncoder() {
  const fs = awaitFs()
  const src = fs.readFileSync(new URL("./legacy-v1.mjs", import.meta.url), "utf8")
  const s = src.indexOf("function canonicalJSON(v)")
  const e = src.indexOf("// 会话缓存：")
  return new Function("createHash", src.slice(s, e) + "; return { encodeBlocks }")(cryptoMod().createHash).encodeBlocks
}
import fs from "node:fs"
import { createHash } from "node:crypto"
const awaitFs = () => fs
const cryptoMod = () => ({ createHash })

const legacyEncode = legacyEncoder()
const messages = makeSession(160)
const obj = { model: "deepseek-v4.1-flash", stream: true, messages }

// 1. Legacy steady-state incremental (encode + filter + JSON + gzip)
const legacyConfirmed = new Set(legacyEncode(messages).hashes)
function legacyRound(extraMsg) {
  const list = extraMsg ? [...messages, extraMsg] : messages
  const { hashes, allBlocks } = legacyEncode(list)
  const tail = {}
  for (const h of hashes) if (!legacyConfirmed.has(h)) tail[h] = allBlocks[h]
  const doc = { model: obj.model, stream: true, session_id: "wbpl-bench", messages_blocks: { hashes, blocks: tail } }
  const gz = gzipSync(Buffer.from(JSON.stringify(doc)), { level: 6 })
  return gz.length
}

// 2. New v2.0.0 steady-state incremental (encodeBlocks + filter + JSON + gzip)
const warm = encodeBlocks(messages)
const newConfirmed = new Set(warm.hashes)
function newRound(extraMsg) {
  const list = extraMsg ? [...messages, extraMsg] : messages
  const { hashes, allBlocks } = encodeBlocks(list)
  const tail = {}
  for (const h of hashes) if (!newConfirmed.has(h)) tail[h] = allBlocks[h]
  const doc = { model: obj.model, stream: true, session_id: "wbpl-bench", messages_blocks: { hashes, blocks: tail } }
  const gz = gzipSync(Buffer.from(JSON.stringify(doc)), { level: 6 })
  return gz.length
}

// Warmup
for (let i = 0; i < 30; i++) { legacyRound(); newRound() }

const N = 300
let t0 = performance.now()
for (let i = 0; i < N; i++) legacyRound()
const legacyMs = (performance.now() - t0) / N

t0 = performance.now()
for (let i = 0; i < N; i++) newRound()
const newMs = (performance.now() - t0) / N

// Pure encodeBlocks comparison (excluding gzip which is native)
t0 = performance.now()
for (let i = 0; i < N; i++) legacyEncode(messages)
const legacyEncodeMs = (performance.now() - t0) / N
t0 = performance.now()
for (let i = 0; i < N; i++) encodeBlocks(messages)
const newEncodeMs = (performance.now() - t0) / N

// Simulated 1ms synchronous disk read/write per turn in legacy vs in-memory Map in new
console.log(JSON.stringify({
  legacyEncodeOnlyMs: +legacyEncodeMs.toFixed(4),
  newEncodeOnlyMs: +newEncodeMs.toFixed(4),
  encodeSpeedupX: +(legacyEncodeMs / Math.max(newEncodeMs, 1e-6)).toFixed(1),
  legacyEncodePlusGzipMs: +legacyMs.toFixed(4),
  newEncodePlusGzipMs: +newMs.toFixed(4),
}, null, 2))
