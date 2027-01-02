// 真宿主验收测试：直接拉起 Magpie 官方插件宿主进程（host-*.js + magpie-bun.exe），
// 通过 Magpie 与插件宿主通信的原生 stdin/stdout 协议（init / apiKey / load / providers / usage / action / fetch）
// 对真实安装的插件目录做端到端验证。
//
// 运行前提：本机安装过 Magpie（或设 MAGPIE_BUN_BIN 与 MAGPIE_HOST_JS 指定路径）。
// 未找到 Magpie 运行时的机器（如其他开发者电脑）自动 skip，CI 环境可配置变量启用。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(HERE, "..")

function findBun() {
  if (process.env.MAGPIE_BUN_BIN && fs.existsSync(process.env.MAGPIE_BUN_BIN)) return process.env.MAGPIE_BUN_BIN
  const bunRoot = path.join(os.homedir(), ".cache", "magpie", "bun")
  if (!fs.existsSync(bunRoot)) return null
  const vers = fs.readdirSync(bunRoot).filter((v) => fs.existsSync(path.join(bunRoot, v, "magpie-bun.exe"))).sort()
  return vers.length ? path.join(bunRoot, vers[vers.length - 1], "magpie-bun.exe") : null
}

function findHostJs() {
  if (process.env.MAGPIE_HOST_JS && fs.existsSync(process.env.MAGPIE_HOST_JS)) return process.env.MAGPIE_HOST_JS
  const hostDir = path.join(os.homedir(), ".cache", "magpie", "plugin-host")
  if (!fs.existsSync(hostDir)) return null
  const files = fs.readdirSync(hostDir).filter((f) => f.startsWith("host-") && f.endsWith(".js"))
    .map((f) => ({ f, m: fs.statSync(path.join(hostDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
  return files.length ? path.join(hostDir, files[0].f) : null
}

// preload 脚本：把指向 https://api.p1234.cloud 的真实请求重定向到本地 mock 上游，其余原样走原生 fetch。
// 插件代码本身不做任何 mock，所有 gzip 编码、哈希、409 补块与透传都在真 Bun 进程里原样运行。
const PRELOAD = `
const REAL_FETCH = globalThis.fetch.bind(globalThis);
const MOCK = process.env.MOCK_UPSTREAM_URL;
globalThis.fetch = function (input, init) {
  let u = typeof input === "string" ? input : (input?.url || String(input));
  if (u.startsWith("https://api.p1234.cloud")) {
    const next = MOCK + u.slice("https://api.p1234.cloud".length);
    input = next;
  }
  return REAL_FETCH(input, init);
};
`

function makeUpstream(calls) {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBuf = Buffer.concat(chunks)
    const enc = (req.headers["content-encoding"] || "").toLowerCase()
    let text = ""
    try {
      text = enc === "gzip" ? gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8")
    } catch (e) {
      res.writeHead(400); res.end("bad gzip"); return
    }
    let parsed = null
    try { parsed = JSON.parse(text) } catch {}
    calls.push({ method: req.method, url: req.url, enc, headers: req.headers, body: parsed || text })

    if (req.url.startsWith("/v1/balance")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ balance_points: 1234.56, balance_yuan: 41.15, username: "test-user" }))
      return
    }
    if (req.url.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash", name: "DeepSeek" }, { id: "kimi-k3.2-flash", name: "Kimi" }] }))
      return
    }
    if (req.url.startsWith("/v1/chat/completions")) {
      const mode = req.headers["x-test-mode"] || ""
      if (mode === "missing-one" && req.headers["x-seen-missing"] !== "1") {
        // 模拟服务端缺 1 个块：首轮 409，下一轮补块请求通过
        if (!globalThis.__already409) {
          globalThis.__already409 = true
          res.writeHead(409, { "content-type": "application/json" })
          res.end(JSON.stringify({ missing_hashes: ["deadbeefdeadbeef"], error: { code: "blocks_missing", missing_hashes: ["deadbeefdeadbeef"] } }))
          return
        }
      }
      if (mode === "always-409-first" && !req.headers["x-no-first"] && !globalThis.__m409) {
        globalThis.__m409 = true
        const mb = parsed?.messages_blocks || {}
        const firstH = Array.isArray(mb.hashes) && mb.hashes.length > 2 ? mb.hashes[0] : "nonexistent"
        res.writeHead(409, { "content-type": "application/json" })
        res.end(JSON.stringify({ missing_hashes: [firstH] }))
        return
      }
      if (mode === "hard-error") {
        res.writeHead(503, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "temporary upstream overload" }))
        return
      }
      res.writeHead(200, { "content-type": "application/json", "x-upstream-ok": "1" })
      res.end(JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "OK-REPLY" }, finish_reason: "stop" }], got_messages: parsed?.messages ? parsed.messages.length : (Array.isArray(parsed?.messages_blocks?.hashes) ? parsed.messages_blocks.hashes.length : -1), got_blocks: Object.keys(parsed?.messages_blocks?.blocks || {}).length }))
      return
    }
    res.writeHead(404); res.end("{}")
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })))
}

class RealHost {
  constructor(bunBin, hostJs, extraEnv = {}) {
    this.proc = spawn(bunBin, [hostJs], {
      cwd: os.tmpdir(),
      env: { ...process.env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.nextId = 1
    this.pending = new Map()
    this.buffers = new Map()
    this.stderrLines = []
    this.logs = []
    let lineBuf = ""
    this.proc.stdout.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8")
      let idx
      while ((idx = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, idx)
        lineBuf = lineBuf.slice(idx + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        this.onMsg(msg)
      }
    })
    this.proc.stderr.on("data", (d) => {
      this.stderrLines.push(d.toString("utf8"))
    })
  }

  onMsg(msg) {
    if (msg.id === undefined) { this.logs.push(msg); return }
    // fetch 流式回包优先于普通 RPC 应答判断
    if (msg.event === "head") {
      this.buffers.set(msg.id, { status: msg.status, headers: msg.headers || {}, chunks: [], done: false })
      return
    }
    if (msg.event === "chunk") {
      const b = this.buffers.get(msg.id)
      if (b) {
        const buf = Buffer.from(msg.data, "base64")
        b.chunks.push(buf)
        this.proc.stdin.write(JSON.stringify({ method: "credit", params: { id: msg.id, n: buf.length + 2048 } }) + "\n")
      }
      return
    }
    if (msg.result === null && this.buffers.has(msg.id)) {
      const b = this.buffers.get(msg.id)
      this.buffers.delete(msg.id)
      b.body = Buffer.concat(b.chunks)
      const p = this.pending.get(msg.id)
      if (p) { this.pending.delete(msg.id); p.resolve(b) }
      return
    }
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
    else p.resolve(msg.result)
  }

  call(method, params = {}, bodyBuf = null) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`RPC ${method} timeout; stderr=${this.stderrLines.join("").slice(-1500)}`)) }
      }, 20000)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      if (method === "fetch") params = { ...params, bytes: bodyBuf ? bodyBuf.length : 0, window: 4 * 1024 * 1024 }
      this.proc.stdin.write(JSON.stringify({ id, method, params }) + "\n")
      if (bodyBuf) this.proc.stdin.write(bodyBuf)
    })
  }

  async stop() {
    try { this.proc.stdin.end() } catch {}
    await new Promise((r) => setTimeout(r, 300))
    try { spawn('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
  }
}

test("静态守卫：index.mjs 只允许导出 1 个插件函数（Magpie servers() 规则防回归）", async () => {
  const mod = await import(pathToFileURL(path.join(PKG_DIR, "index.mjs")).href + `?t=${Date.now()}`)
  const exportedFns = Object.values(mod).filter((v) => typeof v === "function")
  assert.equal(exportedFns.length, 1, "index.mjs 中 export 的函数必须恰好只有插件主函数一个，否则 Magpie 会把工具函数当插件工厂调用！")
  assert.equal(typeof mod.default, "function")
})

test("真宿主（magpie-bun + 官方 host.js）端到端：加载、登录、模型、余额卡片、充值动作、增量与 409 自愈、异常透传", { skip: (!findBun() || !findHostJs()) ? "本机未找到 Magpie Bun 运行时或宿主脚本" : false, timeout: 60000 }, async (t) => {
  const bunBin = findBun()
  const hostJs = findHostJs()
  const calls = []
  const { server, port } = await makeUpstream(calls)

  // 在全新临时目录安装 npm 包（模拟 npm install 到 Magpie plugins/node_modules 的真实布局）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p1234-host-e2e-"))
  const installRoot = path.join(tmp, "plugins")
  fs.mkdirSync(installRoot, { recursive: true })
  fs.writeFileSync(path.join(installRoot, "package.json"), JSON.stringify({ name: "test-plugins", version: "1.0.0", private: true }))
  const target = path.join(installRoot, "node_modules", "magpie-p1234-incremental")
  fs.mkdirSync(target, { recursive: true })
  const pkgJson = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"))
  // 按 npm 包 files 白名单复制发布文件（与 npm pack 解压布局一致，无 npm 递归嵌套卡死风险）
  for (const f of [...pkgJson.files, "package.json"]) {
    fs.copyFileSync(path.join(PKG_DIR, f), path.join(target, f))
  }
  assert.ok(!fs.existsSync(path.join(target, "core.mjs")), "单文件版本不应遗留多余的 core.mjs")

  // preload 重定向脚本
  const preloadFile = path.join(tmp, "mock-preload.mjs")
  fs.writeFileSync(preloadFile, PRELOAD, "utf8")

  const host = new RealHost(bunBin, hostJs, {
    MOCK_UPSTREAM_URL: `http://127.0.0.1:${port}`,
    BUN_OPTIONS: `--preload=${preloadFile}`,
  })
  t.after(async () => {
    await host.stop()
    server.closeAllConnections?.()
    server.close()
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  // 1. init：宿主加载插件（本次 v2.0.0 就是死在这一步！）
  const initRes = await host.call("init", {
    authPath: path.join(tmp, "plugin-auth.json"),
    directory: tmp,
    plugins: [{ spec: "magpie-p1234-incremental", target }],
  })
  assert.ok(Array.isArray(initRes.plugins), "init 必须返回 plugins 数组")
  const pEntry = initRes.plugins.find((p) => p.spec === "magpie-p1234-incremental")
  assert.ok(pEntry, "插件列表中必须有 magpie-p1234-incremental")
  assert.ok(!pEntry.error, `插件加载报错（真宿主）：${pEntry.error}`)
  assert.deepEqual(pEntry.provides, ["p1234"], "应提供 p1234 供应商")

  // 2. apiKey 登录
  const authRes = await host.call("apiKey", { provider: "p1234", method: 0, key: "sk-test-fake-key-for-local-e2e" })
  assert.equal(authRes.ok, true, "apiKey 登录必须成功")

  // 3. providers 拉模型列表（触发 models hook）
  const provs = await host.call("providers", {})
  assert.ok(JSON.stringify(provs).includes("p1234"), "providers 列表应包含 p1234")

  // 4. load 确认 loader 正常返回
  const loadRes = await host.call("load", { provider: "p1234", account: "p1234" })
  assert.equal(loadRes.baseURL, "https://api.p1234.cloud/v1")
  assert.equal(loadRes.fetch, true, "loader 返回的 fetch 必须被宿主识别为 function")

  // 5. usage 余额卡片 & 卡片 action
  const usage = await host.call("usage", { provider: "p1234", account: "p1234" })
  assert.ok(!usage.error, `usage 不应报错: ${usage.error}，完整返回=${JSON.stringify(usage)}`)
  assert.ok(String(usage.balance).includes("1,234.56"), `余额展示应包含 1,234.56，实际：${usage.balance}`)

  await host.call("usage", { provider: "p1234", account: "p1234" }) // 确保 cardActionIDs 已登记
  const act = await host.call("action", { provider: "p1234", account: "p1234", id: "topup" })
  assert.ok(act.url.startsWith("https://"), `action 返回的跳转链接应是合法 https URL，实际：${JSON.stringify(act)}`)

  // 6. fetch：非对话路径（GET /models）经由 loader.fetch 透传成功
  const mres = await host.call("fetch", {
    provider: "p1234", account: "p1234", npm: "@ai-sdk/openai-compatible",
    url: "https://api.p1234.cloud/v1/models", method: "GET", headers: {},
  })
  assert.equal(mres?.status, 200, `GET /models 应返回 200，实际 mres=${JSON.stringify(mres)} stderr=${host.stderrLines.join("").slice(-1500)}`)

  // 7. fetch：多轮增量对话（第二轮应只传新增块的块正文！）
  const baseMsgs = [
    { role: "system", content: "You are a helpful assistant." },
    { role: "user", content: "Initial project requirement: build a real host E2E test that never regresses again. ".repeat(40) },
    { role: "assistant", content: "Understood. I will write a comprehensive verification suite. ".repeat(40) },
  ]
  const sendChat = async (msgs, extraHeaders = {}) => {
    const body = Buffer.from(JSON.stringify({ model: "deepseek-v4.1-flash", stream: false, messages: msgs }), "utf8")
    return host.call("fetch", {
      provider: "p1234", account: "p1234", npm: "@ai-sdk/openai-compatible",
      url: "https://api.p1234.cloud/v1/chat/completions", method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders }, model: "deepseek-v4.1-flash",
    }, body)
  }

  const r1 = await sendChat(baseMsgs)
  assert.equal(r1.status, 200, `第 1 轮对话应 200，实际：${r1.status} ${r1.body}`)
  const up1 = calls.filter((c) => c.url.includes("chat/completions") && c.method === "POST").at(-1)
  assert.equal(up1.enc, "gzip", "上行应使用 gzip 压缩")
  assert.equal(up1.body.messages, undefined, "增量请求不应携带完整 messages 明文")
  assert.ok(Object.keys(up1.body.messages_blocks.blocks).length >= 2, "首轮应上传全部块正文")

  const msgs2 = [...baseMsgs, { role: "user", content: "Round 2 follow-up unique question: how to verify?" }]
  const r2 = await sendChat(msgs2)
  assert.equal(r2.status, 200, `第 2 轮对话应 200，实际：${r2.status} ${r2.body}`)
  const up2 = calls.filter((c) => c.url.includes("chat/completions") && c.method === "POST").at(-1)
  assert.ok(Object.keys(up2.body.messages_blocks.blocks).length <= 2, `第 2 轮只应上传新增 1-2 个块，实际上传了 ${Object.keys(up2.body.messages_blocks.blocks).length} 个`)
  assert.equal(JSON.parse(r2.body.toString()).got_messages, 4, "上游重组后应收到完整 4 条消息（真压缩传输未丢内容）")

  // 8. 409 精准补块自愈（模拟服务端声称缺失第一个块哈希）
  globalThis.__m409 = false
  const r3 = await sendChat([...msgs2, { role: "user", content: "Round 3 trigger 409 missing block recovery" }], { "x-test-mode": "always-409-first" })
  assert.equal(r3.status, 200, `409 后自动补块应恢复 200，实际：${r3.status} ${r3.body}`)

  // 9. 上游普通业务错误（503）原样透传，不被插件吞掉或无限重试
  const beforeErrCalls = calls.length
  const r4 = await sendChat(baseMsgs, { "x-test-mode": "hard-error" })
  assert.equal(r4.status, 503, "503 必须原样返回给 Magpie")
  const errCalls = calls.slice(beforeErrCalls).filter((c) => c.url.includes("chat/completions"))
  assert.equal(errCalls.length, 1, "非 409 错误严禁插件自行重试")
})
