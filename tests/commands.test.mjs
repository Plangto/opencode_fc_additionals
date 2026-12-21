import { test } from "node:test"
import assert from "node:assert"
import { reloadAllProviders, validateEditProviderParams } from "../dist/commands.js"

const originalFetch = globalThis.fetch

test("reloadAllProviders merges discovered models and keeps manually added ones", async () => {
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
    const providers = {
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
    }

    const result = await reloadAllProviders(providers)

    assert.strictEqual(result.providerCount, 1)
    assert.strictEqual(result.failures, 0)
    assert.strictEqual(result.totalModels, 2)
    assert.deepStrictEqual(result.updatedProviderIds, ["custom"])
    assert.deepStrictEqual(Object.keys(providers.custom.models), ["stale-model", "fresh-model"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("reloadAllProviders includes providers with baseURL even without dynamic flag", async () => {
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
    const providers = {
      custom: {
        options: { baseURL: "https://example.test/v1" },
        models: {
          "stale-model": {
            name: "stale-model",
            limit: { context: 128000, output: 4096 },
          },
        },
      },
    }

    const result = await reloadAllProviders(providers)

    assert.strictEqual(result.providerCount, 1)
    assert.strictEqual(result.failures, 0)
    assert.deepStrictEqual(result.updatedProviderIds, ["custom"])
    assert.deepStrictEqual(Object.keys(providers.custom.models), ["stale-model", "fresh-model"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("validateEditProviderParams accepts valid edits and rejects bad IDs, URLs and empty changes", () => {
  assert.strictEqual(
    validateEditProviderParams({
      providerId: "proxy",
      newProviderId: "proxy2",
      name: "My Proxy",
      baseURL: "https://api.example.com/v1",
    }),
    null,
  )
  assert.strictEqual(validateEditProviderParams({ providerId: "proxy", name: "" }), null)
  assert.match(validateEditProviderParams({ providerId: "proxy", newProviderId: "bad id!" }), /Invalid Provider ID/)
  assert.match(validateEditProviderParams({ providerId: "proxy", baseURL: "not-a-url" }), /Invalid Base URL/)
  assert.match(validateEditProviderParams({ providerId: "proxy" }), /Nothing to update/)
  assert.match(validateEditProviderParams({ providerId: "proxy", name: "x".repeat(257) }), /256 characters/)
})
