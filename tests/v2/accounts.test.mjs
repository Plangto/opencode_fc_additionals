import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import plugin from "../../packages/v2/dist/v2/server.js"
import { isManageResult, isStatusResult } from "../../packages/v2/dist/v2/rpc.js"
import { catalogProviderModelIDs, clearModelsDevCache, refreshModelsDevCatalog } from "../../packages/v2/dist/v2/discover.js"
import { parseOptions } from "../../packages/v2/dist/v2/options.js"
import {
  assertNoSecret,
  createHost,
  jsonSchemaErrors,
  settle,
  startFixture,
  stubModelsDev,
  tempDir,
  testConfigPath,
  until,
} from "./helpers.mjs"

const KEY_ONE = "sk-test-account-one"
const KEY_TWO = "sk-test-account-two"
let restore
let fixture

beforeEach(async () => {
  clearModelsDevCache()
  restore = stubModelsDev({})
  fixture = await startFixture({ models: [] })
  fixture.state.modelsByKey = {
    [`Bearer ${KEY_ONE}`]: ["model-one"],
    [`Bearer ${KEY_TWO}`]: ["model-two"],
  }
})

afterEach(async () => {
  restore()
  await fixture.close()
  delete process.env.OPENCODE_LOCAL_PROXY_API_KEY
})

async function boot(hostOptions = {}) {
  const directory = hostOptions.directory ?? (await tempDir())
  const host = createHost({
    directory,
    configProviders: { proxy: { name: "Proxy", settings: { baseURL: fixture.baseURL } } },
    ...hostOptions,
  })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  const handlers = host.rpcs[0].handlers
  await handlers.status({})
  return { host, cleanup, directory, handlers }
}

test("default display style uses friendly model names for future discoveries", () => {
  assert.equal(parseOptions({}).displayStyle, "name")
  assert.equal(parseOptions({ displayStyle: "slug" }).displayStyle, "slug")
  assert.equal(parseOptions({ providers: { proxy: { displayStyle: "slug" } } }).providers.proxy.displayStyle, "slug")
})

test("accounts can be named, listed, switched and removed; status stays secret-free", async () => {
  const { host, cleanup, handlers } = await boot()
  try {
    const added1 = await handlers.addAccount({ providerID: "proxy", label: "Personal", apiKey: KEY_ONE })
    assert.equal(isManageResult(added1), true)
    assert.equal(added1.ok, true, JSON.stringify(added1))
    assert.deepEqual(added1.accounts?.map((a) => [a.label, a.active]), [["Personal", true]])
    assertNoSecret(added1, "addAccount result", [KEY_ONE])
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-one"])

    const added2 = await handlers.addAccount({ providerID: "proxy", label: "Work", apiKey: KEY_TWO })
    assert.equal(added2.ok, true, JSON.stringify(added2))
    assert.deepEqual(
      added2.accounts?.map((a) => [a.label, a.active]),
      [
        ["Personal", false],
        ["Work", true],
      ],
    )
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-two"])

    const status = await handlers.status({})
    assert.equal(isStatusResult(status), true)
    assert.deepEqual(jsonSchemaErrors(handlers, status), [])
    const proxy = status.providers.find((p) => p.id === "proxy")
    assert.equal(proxy.accounts.length, 2)
    assertNoSecret(status, "status", [KEY_ONE, KEY_TWO])

    const personal = proxy.accounts.find((a) => a.label === "Personal")
    const work = proxy.accounts.find((a) => a.label === "Work")
    const revealed = await handlers.getAccountKey({ providerID: "proxy", accountID: personal.id })
    assert.equal(revealed.ok, true, JSON.stringify(revealed))
    assert.equal(revealed.apiKey, KEY_ONE, "getAccountKey returns the requested account key")
    assert.equal(revealed.accountID, personal.id)
    assert.deepEqual(jsonSchemaErrors(handlers, revealed), [])
    assertNoSecret(await handlers.status({}), "status after key reveal", [KEY_ONE, KEY_TWO])
    const missingKey = await handlers.getAccountKey({ providerID: "proxy", accountID: "cred_nope" })
    assert.equal(missingKey.ok, false)
    const badKeyInput = await handlers.getAccountKey({ providerID: "proxy" })
    assert.equal(badKeyInput.ok, false)
    const switched = await handlers.switchAccount({ providerID: "proxy", accountID: personal.id })
    assert.equal(switched.ok, true, JSON.stringify(switched))
    assert.equal(switched.accounts.find((a) => a.label === "Personal").active, true)
    assert.equal(switched.accounts.find((a) => a.label === "Work").active, false)
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-one"])
    assert.equal(fixture.state.seenAuth.at(-1), `Bearer ${KEY_ONE}`)

    const removedInactive = await handlers.removeAccount({ providerID: "proxy", accountID: work.id })
    assert.equal(removedInactive.ok, true, JSON.stringify(removedInactive))
    assert.deepEqual(removedInactive.accounts?.map((a) => a.label), ["Personal"])
    assert.match(removedInactive.message, /removed/i)

    // Removing the active account switches to the remaining account first.
    const added3 = await handlers.addAccount({ providerID: "proxy", label: "Work 2", apiKey: KEY_TWO })
    assert.equal(added3.ok, true)
    const work2 = added3.accounts.find((a) => a.label === "Work 2")
    const removedActive = await handlers.removeAccount({ providerID: "proxy", accountID: work2.id })
    assert.equal(removedActive.ok, true, JSON.stringify(removedActive))
    assert.deepEqual(
      removedActive.accounts?.map((a) => [a.label, a.active]),
      [["Personal", true]],
    )
    assert.match(removedActive.message, /switched to 'Personal'/)
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-one"])

    // Only account cannot be removed while OpenCode lacks credential deletion for plugins.
    const last = await handlers.removeAccount({ providerID: "proxy", accountID: personal.id })
    assert.equal(last.ok, false)
    assert.equal(last.code, "invalid")

    const badLabel = await handlers.addAccount({ providerID: "proxy", label: "   ", apiKey: KEY_ONE })
    assert.equal(badLabel.ok, false)
    assert.equal(badLabel.code, "invalid")

    const missing = await handlers.addAccount({ providerID: "nope", label: "X", apiKey: KEY_ONE })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, "invalid")
  } finally {
    await cleanup()
  }
})

test("accounts can be edited: rename and re-key, keep the active account, stay secret-free", async () => {
  const { host, cleanup, handlers } = await boot()
  try {
    const added1 = await handlers.addAccount({ providerID: "proxy", label: "Personal", apiKey: KEY_ONE })
    assert.equal(added1.ok, true, JSON.stringify(added1))
    const added2 = await handlers.addAccount({ providerID: "proxy", label: "Work", apiKey: KEY_TWO })
    assert.equal(added2.ok, true, JSON.stringify(added2))
    const accounts = added2.accounts
    const personal = accounts.find((a) => a.label === "Personal")
    const work = accounts.find((a) => a.label === "Work")
    assert.equal(work.active, true)

    // Rename the inactive account without sending a key; it keeps its stored key.
    const renamed = await handlers.editAccount({ providerID: "proxy", accountID: personal.id, label: "Personal 2" })
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    assertNoSecret(renamed, "editAccount result", [KEY_ONE, KEY_TWO])
    assert.deepEqual(
      renamed.accounts
        .map((a) => [a.label, a.active])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ["Personal 2", false],
        ["Work", true],
      ],
    )
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-two"], "active account did not change")

    // Change the active account's key: it replaces the old credential, stays active and reloads models.
    const rekeyed = await handlers.editAccount({ providerID: "proxy", accountID: work.id, label: "Work 2", apiKey: KEY_ONE })
    assert.equal(rekeyed.ok, true, JSON.stringify(rekeyed))
    assertNoSecret(rekeyed, "editAccount result", [KEY_ONE, KEY_TWO])
    assert.deepEqual(
      rekeyed.accounts
        .map((a) => [a.label, a.active])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ["Personal 2", false],
        ["Work 2", true],
      ],
    )
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-one"])

    // Switching back to the renamed inactive account uses its preserved original key.
    const switched = await handlers.switchAccount({
      providerID: "proxy",
      accountID: renamed.accounts.find((a) => a.label === "Personal 2").id,
    })
    assert.equal(switched.ok, true, JSON.stringify(switched))
    assert.deepEqual([...host.records().get("proxy").models.keys()], ["model-one"])

    const nothing = await handlers.editAccount({ providerID: "proxy", accountID: work.id })
    assert.equal(nothing.ok, false)
    const emptyLabel = await handlers.editAccount({ providerID: "proxy", accountID: work.id, label: "   " })
    assert.equal(emptyLabel.ok, false)
    const missing = await handlers.editAccount({ providerID: "proxy", accountID: "cred_nope", label: "X" })
    assert.equal(missing.ok, false)
  } finally {
    await cleanup()
  }
})

test("a provider with models: {} stays eligible even when the host already carries its models", async () => {
  fixture.state.modelsByKey = undefined
  fixture.state.models = ["alpha", "beta"]
  const directory = await tempDir()
  const configFile = testConfigPath(directory, "opencode.jsonc")
  await fs.writeFile(configFile, JSON.stringify({ providers: { proxy: { settings: { baseURL: fixture.baseURL } } } }, null, 2))
  const { host, cleanup, handlers } = await boot({ directory, configFromFile: true })
  try {
    const config = JSON.parse(await fs.readFile(configFile, "utf8"))
    config.providers.proxy.models = {}
    await fs.writeFile(configFile, JSON.stringify(config, null, 2))
    await host.configReload()
    const refreshed = await handlers.refresh({ providerID: "proxy" })
    assert.deepEqual(refreshed.updatedProviderIds, ["proxy"], JSON.stringify(refreshed))
    assert.deepEqual(refreshed.errors, [])
    assert.deepEqual([...host.records().get("proxy").models.keys()].sort(), ["alpha", "beta"])
    const status = await handlers.status({})
    const proxy = status.providers.find((p) => p.id === "proxy")
    assert.equal(proxy.models, 2)
    assert.deepEqual(proxy.modelIDs.slice().sort(), ["alpha", "beta"])
  } finally {
    await cleanup()
  }
})

test("a configured provider without a models map stays eligible when the host catalog already has models with that ID", async () => {
  fixture.state.modelsByKey = undefined
  fixture.state.models = ["alpha", "beta"]
  const directory = await tempDir()
  const configFile = testConfigPath(directory, "opencode.jsonc")
  const catalogCache = path.join(process.env.XDG_CACHE_HOME, "opencode-fc-additionals-v2", "models-dev.json")
  await fs.mkdir(path.dirname(catalogCache), { recursive: true })
  await fs.writeFile(
    catalogCache,
    JSON.stringify({
      timestamp: Date.now(),
      data: { sandbase: { id: "sandbase", models: { catalogModel: { id: "catalogModel", name: "Catalog Model" } } } },
    }),
  )
  await fs.writeFile(
    configFile,
    JSON.stringify(
      {
        providers: {
          sandbase: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: fixture.baseURL },
          },
        },
      },
      null,
      2,
    ),
  )
  const host = createHost({
    directory,
    configFromFile: true,
    catalogProviders: { sandbase: { baseURL: fixture.baseURL, models: { catalogModel: {} } } },
  })
  host.options = {}
  const cleanup = await plugin.setup(host)
  await settle()
  const handlers = host.rpcs[0].handlers
  try {
    const status = await handlers.status({})
    const sandbase = status.providers.find((provider) => provider.id === "sandbase")
    assert.ok(sandbase, `sandbase missing from status: ${JSON.stringify(status.providers.map((p) => p.id))}`)
    assert.ok(sandbase.modelIDs.includes("alpha"), JSON.stringify(sandbase.modelIDs))
    assert.ok(sandbase.modelIDs.includes("beta"), JSON.stringify(sandbase.modelIDs))
  } finally {
    await cleanup()
  }
})

test("a configured provider hidden before the catalog loads is rediscovered after the catalog fetch", async () => {
  fixture.state.modelsByKey = undefined
  fixture.state.models = ["alpha", "beta"]
  const directory = await tempDir()
  const configFile = testConfigPath(directory, "opencode.jsonc")
  await fs.writeFile(
    configFile,
    JSON.stringify(
      {
        providers: {
          sandbase: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: fixture.baseURL },
          },
        },
      },
      null,
      2,
    ),
  )
  restore()
  restore = stubModelsDev({
    sandbase: { id: "sandbase", models: { catalogModel: { id: "catalogModel", name: "Catalog Model" } } },
  })
  const host = createHost({
    directory,
    configFromFile: true,
    catalogProviders: { sandbase: { baseURL: fixture.baseURL, models: { catalogModel: {} } } },
  })
  host.options = {}
  const cleanup = await plugin.setup(host)
  const handlers = host.rpcs[0].handlers
  try {
    const sandbase = await until(async () => {
      const status = await handlers.status({})
      return status.providers.find((provider) => provider.id === "sandbase")
    }, 3000, "sandbase visible after catalog fetch")
    await until(() => sandbase.modelIDs.includes("alpha") || models(host, "sandbase")?.includes("alpha"), 3000, "sandbase discovered")
    const latest = await handlers.status({})
    assert.ok(latest.providers.find((provider) => provider.id === "sandbase").modelIDs.includes("alpha"))
  } finally {
    await cleanup()
  }
})

test("refreshing models.dev clears the cached catalog model index", async () => {
  const catalog = { first: { id: "first", models: { oldmodel: { id: "oldmodel", name: "Old" } } } }
  restore()
  restore = stubModelsDev(catalog)
  refreshModelsDevCatalog()
  await until(() => catalogProviderModelIDs("first")?.has("oldmodel"), 3000, "first catalog loaded")
  catalog.second = { id: "second", models: { newmodel: { id: "newmodel", name: "New" } } }
  refreshModelsDevCatalog()
  await until(() => catalogProviderModelIDs("second")?.has("newmodel"), 3000, "refreshed catalog indexed")
})

function models(host, id) {
  const record = host.records().get(id)
  return record ? [...record.models.keys()].sort() : undefined
}

test("updateProvider edits name and baseURL, keeps models and options, and renames with accounts", async () => {
  const directory = await tempDir()
  const configFile = testConfigPath(directory, "opencode.jsonc")
  await fs.writeFile(
    configFile,
    JSON.stringify(
      {
        plugins: [
          {
            package: "@plangto/opencode_fc_additionals_v2@1.7.15",
            options: { providers: { proxy: { autoRefresh: false } } },
          },
        ],
        providers: {
          proxy: {
            name: "Proxy",
            settings: { baseURL: fixture.baseURL },
          },
        },
      },
      null,
      2,
    ),
  )
  const { host, cleanup, handlers } = await boot({ directory, configFromFile: true })
  try {
    // Simulate core reacting to config.updated: re-read the config file on integration reload.
    const originalIntegrationReload = host.integration.reload
    host.integration.reload = async () => {
      await host.configReload()
      await originalIntegrationReload()
    }
    const added1 = await handlers.addAccount({ providerID: "proxy", label: "Personal", apiKey: KEY_ONE })
    assert.equal(added1.ok, true, JSON.stringify(added1))
    const added2 = await handlers.addAccount({ providerID: "proxy", label: "Work", apiKey: KEY_TWO })
    assert.equal(added2.ok, true, JSON.stringify(added2))

    const edited = await handlers.updateProvider({ providerID: "proxy", name: "My Proxy", baseURL: "https://api2.example.com/v1" })
    assert.equal(edited.ok, true, JSON.stringify(edited))
    assert.equal(edited.providerID, "proxy")
    let config = JSON.parse(await fs.readFile(configFile, "utf8"))
    assert.equal(config.providers.proxy.name, "My Proxy")
    assert.equal(config.providers.proxy.settings.baseURL, "https://api2.example.com/v1")
    // Point back to the local fixture so the rename refresh finds models.
    const restored = await handlers.updateProvider({ providerID: "proxy", baseURL: fixture.baseURL })
    assert.equal(restored.ok, true, JSON.stringify(restored))

    const renamed = await handlers.updateProvider({ providerID: "proxy", newProviderID: "proxy2" })
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    assert.equal(renamed.providerID, "proxy2")
    assert.match(renamed.message, /Copied 2 account\(s\) to 'proxy2'/)
    config = JSON.parse(await fs.readFile(configFile, "utf8"))
    assert.equal(config.providers.proxy, undefined)
    assert.equal(config.providers.proxy2.name, "My Proxy")
    assert.equal(config.plugins[0].options.providers.proxy2.autoRefresh, false)
    assert.equal(config.plugins[0].options.providers.proxy, undefined)

    const status = await handlers.status({})
    const renamedProvider = status.providers.find((p) => p.id === "proxy2")
    assert.ok(renamedProvider, "renamed provider is listed")
    assert.deepEqual(
      renamedProvider.accounts.map((a) => [a.label, a.active]),
      [
        ["Personal", false],
        ["Work", true],
      ],
    )
    const renamedRecord = host.records().get("proxy2")
    assert.ok(renamedRecord, "renamed provider is loaded by the host")
    assert.deepEqual(
      [...renamedRecord.models.keys()],
      ["model-two"],
      "models reload under the new ID with the migrated active account",
    )

    const switched = await handlers.switchAccount({
      providerID: "proxy2",
      accountID: renamedProvider.accounts.find((a) => a.label === "Personal").id,
    })
    assert.equal(switched.ok, true, JSON.stringify(switched))
    assert.deepEqual([...host.records().get("proxy2").models.keys()], ["model-one"])

    const invalid = await handlers.updateProvider({ providerID: "proxy2", newProviderID: "bad id!" })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, "invalid")
  } finally {
    await cleanup()
  }
})

test("updateProvider rename moves config models and plugin options to the new ID", async () => {
  const directory = await tempDir()
  const configFile = testConfigPath(directory, "opencode.jsonc")
  await fs.writeFile(
    configFile,
    JSON.stringify(
      {
        plugins: [{ package: "@plangto/opencode_fc_additionals_v2@1.7.15", options: { providers: { proxy: { autoRefresh: false } } } }],
        providers: {
          proxy: {
            name: "Proxy",
            settings: { baseURL: fixture.baseURL },
            models: { "custom-model": { name: "Custom", limit: { input: 1000, output: 100 } } },
          },
        },
      },
      null,
      2,
    ),
  )
  const { host, cleanup, handlers } = await boot({ directory, configFromFile: true })
  try {
    const originalIntegrationReload = host.integration.reload
    host.integration.reload = async () => {
      await host.configReload()
      await originalIntegrationReload()
    }
    const renamed = await handlers.updateProvider({ providerID: "proxy", newProviderID: "proxy2" })
    assert.equal(renamed.ok, true, JSON.stringify(renamed))
    assert.equal(renamed.providerID, "proxy2")
    const config = JSON.parse(await fs.readFile(configFile, "utf8"))
    assert.equal(config.providers.proxy, undefined)
    assert.equal(config.providers.proxy2.models["custom-model"].name, "Custom")
    assert.equal(config.providers.proxy2.models["custom-model"].limit.input, 1000)
    assert.equal(config.plugins[0].options.providers.proxy2.autoRefresh, false)
    assert.equal(config.plugins[0].options.providers.proxy, undefined)
  } finally {
    await cleanup()
  }
})

test("removeProvider deletes providers.<id> globally, reloads the host and drops status", async () => {
  const { host, cleanup, directory, handlers } = await boot({ configFromFile: true })
  try {
    const configFile = testConfigPath(directory, "opencode.jsonc")
    await fs.writeFile(configFile, '{\n  // keep this comment\n  "providers": {\n    "proxy": { "settings": { "baseURL": "' + fixture.baseURL + '" } }\n  }\n}\n')
    await host.configReload()
    await handlers.status({})

    const removed = await handlers.removeProvider({ providerID: "proxy" })
    assert.equal(removed.ok, true, JSON.stringify(removed))
    const text = await fs.readFile(configFile, "utf8")
    assert.match(text, /keep this comment/)
    assert.equal(text.includes('"proxy"'), false)
    // Even before the host finishes folding the config write, status no longer lists the
    // removed provider (no stale entry until the next refresh).
    const immediate = await handlers.status({})
    assert.equal(immediate.providers.some((p) => p.id === "proxy"), false)
    await host.configReload()
    assert.equal(host.records().get("proxy"), undefined)
    const status = await handlers.status({})
    assert.equal(status.providers.some((p) => p.id === "proxy"), false)

    const again = await handlers.removeProvider({ providerID: "proxy" })
    assert.equal(again.ok, false)
    assert.equal(again.code, "invalid")
  } finally {
    await cleanup()
  }
})
