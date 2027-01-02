import { performance } from "node:perf_hooks"
import { gzipSync } from "node:zlib"
import legacyPlugin from "./legacy-v1.mjs"
import plugin from "../index.mjs"

// Build 200 historical messages (~700KB total)
const msgs = [{ role: "system", content: "You are an assistant. " + "rules ".repeat(200) }]
for (let i = 0; i < 200; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: `turn ${i} code: ` + "function x(a){return a*2;} ".repeat(30) })

function bench(fn, n = 200) {
  for (let i = 0; i < 20; i++) fn()
  const t0 = performance.now()
  for (let i = 0; i < n; i++) fn()
  return (performance.now() - t0) / n
}

// Legacy via fetch wrapper with capturing fetch
async function measurePlugin(p) {
  const orig = globalThis.fetch
  let lastMs = []
  const loader = await p.auth.loader(async () => ({ key: "sk-bench" }))
  let ms = 0
  globalThis.fetch = async (_u, init) => { void init; return new Response("{}", { status: 200 }) }
  const bodies = []
  for (let t = 0; t < 220; t++) bodies.push(JSON.stringify({ model: "m", messages: [...msgs, { role: "user", content: `new tail ${t}` }] }))
  // warm 20 turns (same msg object refs like real agent loop!)
  const hist = [...msgs]
  for (let t = 0; t < 20; t++) {
    hist.push({ role: "user", content: `warm ${t}` })
    await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: hist }) })
  }
  // Measure steady-state encode+gzip time inside loader.fetch (excluding network Response overhead difference by measuring total loop / n)
  const t0 = performance.now()
  const N = 200
  for (let t = 0; t < N; t++) {
    hist.push({ role: "user", content: `steady unique message content ${t}` })
    await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: hist }) })
  }
  ms = (performance.now() - t0) / N
  globalThis.fetch = orig
  return ms
}

const lMs = await measurePlugin(await legacyPlugin())
const nMs = await measurePlugin(await plugin())
const nc = (txt) => txt.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("//")).length
import { readFileSync } from "node:fs"
const oldLoc = nc(readFileSync(new URL("./legacy-v1.mjs", import.meta.url), "utf8"))
const newLoc = nc(readFileSync(new URL("../index.mjs", import.meta.url), "utf8"))
console.log(`End-to-end plugin loader.fetch per turn (real encode+gzip):`)
console.log(`  v1.1.8: ${lMs.toFixed(3)} ms/turn`)
console.log(`  new:    ${nMs.toFixed(3)} ms/turn  => speedup ${(lMs/nMs).toFixed(1)}x`)
console.log(`Non-comment LOC: v1.1.8=${oldLoc}, new=${newLoc} (${((newLoc/oldLoc-1)*100).toFixed(1)}%)`)
