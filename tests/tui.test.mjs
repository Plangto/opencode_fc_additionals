import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parse as parseJsonc } from "jsonc-parser"
import { tui } from "../dist/tui.js"

function createApi({ providers, selects = [], confirms = [] }) {
  const commands = []
  const toasts = []
  const selectCalls = []
  const confirmCalls = []
  let selectIndex = 0
  let confirmIndex = 0
  let closeCurrent = null

  const api = {
    command: {
      register(fn) {
        commands.push(...fn())
      },
    },
    client: {
      config: {
        get: async () => ({ data: { provider: providers } }),
      },
    },
    ui: {
      toast: (entry) => toasts.push(entry),
      dialog: {
        replace(render, onClose) {
          closeCurrent = onClose
          render()
        },
      },
      DialogSelect(props) {
        selectCalls.push(props)
        const answer = selects[selectIndex++]
        setTimeout(() => {
          const option = props.options.find((entry) => entry.value === answer)
          if (option) option.onSelect()
          else closeCurrent?.()
        }, 0)
        return { kind: "select", props }
      },
      DialogConfirm(props) {
        confirmCalls.push(props)
        const answer = confirms[confirmIndex++]
        setTimeout(() => {
          if (answer) props.onConfirm()
          else props.onCancel()
        }, 0)
        return { kind: "confirm", props }
      },
    },
  }
  return { api, commands, toasts, selectCalls, confirmCalls }
}

test("V1 /delete-model command removes one model and preserves comments and siblings", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-tui-"))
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
        '        "keep-me": { "name": "Keep Me" }',
        "      }",
        "    },",
        '    "empty": { "options": { "baseURL": "https://empty.example/v1" } }',
        "  }",
        "}",
      ].join("\n"),
    )
    const providers = {
      proxy: {
        options: { baseURL: "https://api.example.com/v1" },
        models: { "drop-me": { name: "Drop Me" }, "keep-me": { name: "Keep Me" } },
      },
      empty: { options: { baseURL: "https://empty.example/v1" } },
    }
    const env = createApi({ providers, selects: ["proxy", "drop-me"], confirms: [true] })
    await tui(env.api)
    const command = env.commands.find((entry) => entry.value === "delete-model")
    assert.ok(command, "/delete-model is registered")
    await command.onSelect()

    const after = await fs.readFile(filePath, "utf8")
    assert.match(after, /keep this comment/)
    const parsed = parseJsonc(after)
    assert.deepEqual(Object.keys(parsed.provider.proxy.models), ["keep-me"])
    assert.ok(parsed.provider.empty, "other providers are preserved")
    assert.equal(parsed.provider.proxy.options.baseURL, "https://api.example.com/v1")

    assert.equal(env.selectCalls[0].title, "Delete model - which provider?")
    assert.deepEqual(
      env.selectCalls[0].options.map((option) => option.value),
      ["proxy"],
      "providers without models are not offered",
    )
    assert.equal(env.selectCalls[1].title, "Delete model - proxy")
    assert.deepEqual(
      env.selectCalls[1].options.map((option) => option.value),
      ["drop-me", "keep-me"],
    )
    assert.match(env.confirmCalls[0].title, /proxy\/drop-me/)
    assert.equal(env.toasts.at(-1).variant, "success")
    assert.match(env.toasts.at(-1).message, /drop-me/)
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test("V1 Providers+ menu dispatches Delete model to the delete-model flow", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-tui-"))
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
              options: { baseURL: "https://api.example.com/v1" },
              models: { "drop-me": { name: "Drop Me" }, "keep-me": { name: "Keep Me" } },
            },
          },
        },
        null,
        2,
      ),
    )
    const providers = {
      proxy: {
        options: { baseURL: "https://api.example.com/v1" },
        models: { "drop-me": { name: "Drop Me" }, "keep-me": { name: "Keep Me" } },
      },
    }
    const env = createApi({
      providers,
      selects: ["provider:proxy", "delete-model", "drop-me", "back"],
      confirms: [true],
    })
    await tui(env.api)
    const providersCommand = env.commands.find((entry) => entry.value === "providers")
    assert.ok(providersCommand, "/providers is registered")
    await providersCommand.onSelect()

    const parsed = parseJsonc(await fs.readFile(filePath, "utf8"))
    assert.deepEqual(Object.keys(parsed.provider.proxy.models), ["keep-me"])
    assert.ok(
      env.selectCalls.some((call) => call.options.some((option) => option.value === "delete-model")),
      "provider menu offers Delete model",
    )
    assert.equal(env.toasts.at(-1).variant, "success")
    assert.match(env.toasts.at(-1).message, /drop-me/)
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test("V1 delete-model flow cancels safely and warns when there are no models", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-fc-additionals-tui-"))
  const filePath = path.join(directory, "opencode.jsonc")
  const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = directory

  try {
    const original = JSON.stringify(
      {
        provider: {
          proxy: {
            options: { baseURL: "https://api.example.com/v1" },
            models: { "drop-me": { name: "Drop Me" } },
          },
        },
      },
      null,
      2,
    )
    await fs.writeFile(filePath, original)
    const providers = {
      proxy: {
        options: { baseURL: "https://api.example.com/v1" },
        models: { "drop-me": { name: "Drop Me" } },
      },
    }
    const cancelled = createApi({ providers, selects: ["proxy", "drop-me"], confirms: [false] })
    await tui(cancelled.api)
    await cancelled.commands.find((entry) => entry.value === "delete-model").onSelect()
    assert.equal(await fs.readFile(filePath, "utf8"), original, "config is untouched when cancelled")
    assert.equal(cancelled.toasts.some((entry) => entry.variant === "success"), false)

    const none = createApi({ providers: { proxy: { options: { baseURL: "https://api.example.com/v1" } } } })
    await tui(none.api)
    await none.commands.find((entry) => entry.value === "delete-model").onSelect()
    assert.equal(none.toasts.at(-1).variant, "warning")
    assert.match(none.toasts.at(-1).message, /No provider models configured yet/)
  } finally {
    if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    await fs.rm(directory, { recursive: true, force: true })
  }
})
