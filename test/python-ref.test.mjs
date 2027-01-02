import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { encodeBlocks, canonicalJSON } from "../index.mjs"

// 三方互证测试：读取由 Python 标准库 json.dumps(sort_keys=True) + hashlib.sha256 生成的参考向量，
// 验证本 Node 插件计算出的 canonicalJSON、块哈希和分片块与 Python 标准库逐字节一致。
// 环境变量 WB_PYTHON_REF 可覆盖向量路径；默认尝试 ../wb-stack 标准布局。
const candidates = [
  process.env.WB_PYTHON_REF,
  "C:/Users/pan/wb-stack/wbp/source/workbuddy2api-panel/internal/server/testdata/python_dedup_ref.json",
  "../wb-stack/wbp/source/workbuddy2api-panel/internal/server/testdata/python_dedup_ref.json",
].filter(Boolean)
const refPath = candidates.find((p) => existsSync(p))

test("Node 插件哈希与 Python 官方标准库参考向量逐字节一致", { skip: refPath ? false : "reference fixture not found" }, () => {
  const ref = JSON.parse(readFileSync(refPath, "utf8"))
  for (let i = 0; i < ref.messages.length; i++) {
    assert.equal(canonicalJSON(ref.messages[i]), ref.expected_canonical[i], `canonical mismatch at ${i}`)
  }
  const got = encodeBlocks(ref.messages)
  assert.deepEqual(got.hashes, ref.expected_hashes)
  assert.deepEqual(got.allBlocks, ref.expected_blocks)
})
