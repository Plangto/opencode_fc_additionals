import { test } from "node:test"
import assert from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { server } from "../dist/server.js"

const originalFetch = globalThis.fetch

test("server config discovery merges discovered models and keeps manually added ones", async () => {
  globalThis.fetch = async (url) => {
    const value = String(url)
    if (value === "https://models.dev/api.json") {
      return new Response(JSON.stringify({}), { status: 200 })
    }
    if (value === "https://example.test/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "fresh-model" }] }), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${value}`)
  }

  try {
    const plugin = await server({
      client: {
        app: { log: async () => undefined },
      },
    })

    const config = {
      provider: {
        custom: {
          dynamic: true,
          options: { baseURL: "https://example.test/v1" },
          models: {
            "stale-model": {
              name: "stale-model",
              limit: { context: 128000, output: 4096 },
            },
          },
        },
      },
    }

    await plugin.config(config)

    assert.deepStrictEqual(Object.keys(config.provider.custom.models), ["stale-model", "fresh-model"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("edit-provider tool updates the global config provider name, base URL and ID", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-tool-"))
  const filePath = path.join(directory, "opencode.jsonc")
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = directory

  try {
    await fs.writeFile(
      filePath,
      JSON.stringify(
        {
          provider: {
            proxy: {
              name: "proxy",
              api: "https://api.example.com/v1",
              options: { baseURL: "https://api.example.com/v1" },
            },
          },
        },
        null,
        2,
      ),
    )
    const plugin = await server({ client: { app: { log: async () => undefined } } })
    const editTool = plugin.tool["edit-provider"]
    assert.ok(editTool, "edit-provider tool is registered")

    const invalid = await editTool.execute({ providerId: "proxy", newProviderId: "bad id!" }, {})
    assert.match(invalid, /Invalid Provider ID/)
    assert.equal(JSON.parse(await fs.readFile(filePath, "utf8")).provider.proxy.name, "proxy", "invalid input writes nothing")

    const result = await editTool.execute(
      { providerId: "proxy", newProviderId: "proxy2", name: "My Proxy", baseURL: "https://api2.example.com/v1" },
      {},
    )
    assert.match(result, /renamed to 'proxy2'/)
    const written = JSON.parse(await fs.readFile(filePath, "utf8"))
    assert.equal("proxy" in written.provider, false)
    assert.equal(written.provider.proxy2.name, "My Proxy")
    assert.equal(written.provider.proxy2.options.baseURL, "https://api2.example.com/v1")
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})
