import { test } from "node:test"
import assert from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { persistProvidersToLocalConfig } from "../dist/persist.js"

test("persistProvidersToLocalConfig replaces provider models in the global config", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-"))
  const filePath = path.join(directory, "opencode.jsonc")
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = directory

  try {
    await fs.writeFile(filePath, JSON.stringify({
      provider: {
        "llm-proxy": {
          options: { baseURL: "https://example.test/v1" },
          models: {
            stale: { name: "stale", limit: { context: 1, output: 1 } },
          },
        },
      },
    }, null, 2))

    await persistProvidersToLocalConfig(
      {
        path: {
          get: async () => ({ data: { directory } }),
        },
      },
      {
        "llm-proxy": {
          options: { baseURL: "https://example.test/v1" },
          models: {
            fresh: { name: "fresh", limit: { context: 2, output: 2 } },
          },
        },
      },
      ["llm-proxy"],
    )

    const written = JSON.parse(await fs.readFile(filePath, "utf8"))
    assert.deepStrictEqual(Object.keys(written.provider["llm-proxy"].models), ["fresh"])
    assert.equal(await fs.stat(path.join(directory, "config.json")).then(() => true, () => false), false)
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})
