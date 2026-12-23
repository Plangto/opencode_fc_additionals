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

test("reloadAllProviders runs at most three provider refreshes at once and queues the rest", async () => {
  const endpoints = ["a", "b", "c", "d", "e"]
  const releases = []
  const started = []
  let active = 0
  let peak = 0
  globalThis.fetch = async (url) => {
    const value = String(url)
    if (value === "https://models.dev/api.json") {
      return new Response(JSON.stringify({}), { status: 200 })
    }
    const match = /^https:\/\/([a-e])\.test\/v1\/models$/.exec(value)
    if (!match) throw new Error(`Unexpected fetch: ${value}`)
    const id = match[1]
    started.push(id)
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => releases.push(resolve))
    active--
    return new Response(JSON.stringify({ data: [{ id: `${id}-model` }] }), { status: 200 })
  }
  try {
    const providers = Object.fromEntries(endpoints.map((id) => [id, { options: { baseURL: `https://${id}.test/v1` } }]))
    const pending = reloadAllProviders(providers)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(active, 3, "only three providers start at once")
    assert.deepEqual(started.slice(0, 3).sort(), ["a", "b", "c"])
    while (releases.length > 0 || started.length < endpoints.length) {
      const release = releases.shift()
      if (release) release()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const result = await pending
    assert.equal(peak, 3, "peak concurrency is three")
    assert.equal(result.failures, 0)
    assert.equal(result.updatedProviderIds.length, endpoints.length)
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
