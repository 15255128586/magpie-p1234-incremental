import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { gunzipSync } from "node:zlib"
import assertStrict from "node:assert/strict"
import plugin from "../index.mjs"

test("与 Python 标准库 json.dumps(sort_keys=True) 生成的哈希逐字节一致", async () => {
  const cases = [
    { role: "user", content: "你好，世界 🌍\n第二行" },
    { role: "assistant", content: [{ type: "text", text: "回复 <tag> & \"引号\"" }], tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
  ]
  const b64 = Buffer.from(JSON.stringify(cases), "utf8").toString("base64")
  const pyCode = `import base64,json,hashlib\nmsgs=json.loads(base64.b64decode("${b64}"))\nprint(json.dumps([hashlib.sha256(json.dumps(m,sort_keys=True,separators=(",",":"),ensure_ascii=False).encode("utf-8")).hexdigest()[:16] for m in msgs]))`
  const py = spawnSync("python", ["-c", pyCode], { input: JSON.stringify(cases), encoding: "utf8" })
  assertStrict.equal(py.status, 0, py.stderr)
  const expected = JSON.parse(py.stdout.trim())

  const orig = globalThis.fetch
  let wire = null
  globalThis.fetch = async (_url, init) => {
    wire = JSON.parse(gunzipSync(Buffer.from(init.body)).toString("utf8"))
    return new Response("{}", { status: 200 })
  }
  try {
    const loader = await plugin().then((p) => p.auth.loader(async () => ({ key: "sk-py" })))
    await loader.fetch("https://api.p1234.cloud/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: cases }) })
  } finally {
    globalThis.fetch = orig
  }
  for (const h of expected) assertStrict.ok(wire.messages_blocks.hashes.includes(h), `哈希 ${h} 未在发送的块列表中找到`)
})
