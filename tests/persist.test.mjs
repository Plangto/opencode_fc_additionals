import { test } from "node:test"
import assert from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parse as parseJsonc } from "jsonc-parser"
import { persistProvidersToLocalConfig, removeModelFromLocalConfig, updateProviderInLocalConfig } from "../dist/persist.js"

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

test("updateProviderInLocalConfig edits name and baseURL and renames provider.<id>", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-edit-"))
  const filePath = path.join(directory, "opencode.jsonc")
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = directory

  try {
    await fs.writeFile(
      filePath,
      [
        "{",
        "  // keep this comment",
        '  "provider": {',
        '    "proxy": {',
        '      "name": "Old Name",',
        '      "api": "https://api.example.com/v1",',
        '      "options": { "baseURL": "https://api.example.com/v1" }',
        "    },",
        '    "other": { "options": { "baseURL": "https://other.example/v1" } }',
        "  }",
        "}",
      ].join("\n"),
    )

    const edited = await updateProviderInLocalConfig("proxy", {
      name: "New Name",
      baseURL: "https://api2.example.com/v1",
    })
    assert.equal(edited.providerId, "proxy")
    const afterEdit = await fs.readFile(filePath, "utf8")
    assert.match(afterEdit, /keep this comment/, "comments survive the edit")
    const parsedEdit = parseJsonc(afterEdit)
    assert.equal(parsedEdit.provider.proxy.name, "New Name")
    assert.equal(parsedEdit.provider.proxy.api, "https://api2.example.com/v1")
    assert.equal(parsedEdit.provider.proxy.options.baseURL, "https://api2.example.com/v1")
    assert.equal(parsedEdit.provider.other.options.baseURL, "https://other.example/v1")

    const renamed = await updateProviderInLocalConfig("proxy", { name: "", newProviderId: "proxy2" })
    assert.equal(renamed.providerId, "proxy2")
    const parsedRename = parseJsonc(await fs.readFile(filePath, "utf8"))
    assert.equal("proxy" in parsedRename.provider, false, "old ID is removed")
    assert.equal(parsedRename.provider.proxy2.options.baseURL, "https://api2.example.com/v1")
    assert.equal("name" in parsedRename.provider.proxy2, false, "empty name removes the field")

    await assert.rejects(
      () => updateProviderInLocalConfig("proxy2", { newProviderId: "other" }),
      /already exists/,
    )
    await assert.rejects(() => updateProviderInLocalConfig("missing", { name: "x" }), /does not exist/)
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test("removeModelFromLocalConfig deletes one provider model while preserving comments and siblings", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-model-"))
  const filePath = path.join(directory, "opencode.jsonc")
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = directory

  try {
    await fs.writeFile(
      filePath,
      [
        "{",
        "  // keep this comment",
        '  "provider": {',
        '    "proxy": {',
        '      "options": { "baseURL": "https://api.example.com/v1" },',
        '      "models": {',
        '        "drop-me": { "name": "Drop Me" },',
        '        "keep-me": { "name": "Keep Me", "limit": { "context": 128000 } }',
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    )

    const removed = await removeModelFromLocalConfig("proxy", "drop-me")
    assert.equal(removed.path, filePath)
    const after = await fs.readFile(filePath, "utf8")
    assert.match(after, /keep this comment/, "comments survive the delete")
    const parsed = parseJsonc(after)
    assert.deepEqual(Object.keys(parsed.provider.proxy.models), ["keep-me"])
    assert.equal(parsed.provider.proxy.models["keep-me"].limit.context, 128000)
    assert.equal(parsed.provider.proxy.options.baseURL, "https://api.example.com/v1")

    await assert.rejects(() => removeModelFromLocalConfig("proxy", "missing"), /does not exist/)
    await assert.rejects(() => removeModelFromLocalConfig("missing", "keep-me"), /does not exist/)
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})
