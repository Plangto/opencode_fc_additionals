import type { Plugin } from "@opencode/plugin/tui"
import { errorMessage, type Context } from "./client.js"
import { runAddModel, runAddProvider, runReload } from "./flows.js"
import { openProviders, renderProvidersButton } from "./providers-ui.js"

export const id = "opencode-fc-additionals-v2"

export { runAddModel, runAddProvider, runReload } from "./flows.js"

type ContextAlias = Context

function commands(ctx: ContextAlias) {
  return [
    {
      id: "dynamic-providers.providers",
      title: "Providers+ — manage providers and models",
      description: "List configured providers, add models, toggle 5h auto refresh, or add a provider",
      group: "Providers",
      palette: true as const,
      slash: { name: "providers" },
      run: () => {
        openProviders(ctx)
      },
    },
    {
      id: "dynamic-providers.add",
      title: "Add provider (OpenAI-compatible or Anthropic-style)",
      description: "Discover models from an API endpoint and save it to the project config",
      group: "Providers",
      palette: true as const,
      slash: { name: "add-provider" },
      run: async () => {
        await runAddProvider(ctx)
      },
    },
    {
      id: "dynamic-providers.add-model",
      title: "Add model IDs to a provider",
      description: "Manually add model IDs to a configured provider, saved to the project config",
      group: "Providers",
      palette: true as const,
      slash: { name: "add-model", aliases: ["add-models"] },
      run: async () => {
        await runAddModel(ctx)
      },
    },
    {
      id: "dynamic-providers.reload",
      title: "Reload dynamic provider models",
      description: "Re-discover models from all dynamic providers without restarting",
      group: "Providers",
      palette: true as const,
      slash: { name: "reload-models", aliases: ["refresh-models"] },
      run: async () => {
        await runReload(ctx)
      },
    },
  ]
}

const setup: Plugin.Definition["setup"] = (ctx) => {
  // OpenCode 2.0.21 requires keymap layers to be created by a mounted component
  // ("Keymap.Provider is missing" when called from setup). Mount a render-only claim
  // on the app slot, as the built-in TUI plugins do; it renders nothing.
  const releaseApp = ctx.ui.slot({
    append: "app",
    render: () => {
      ctx.keymap.layer(() => ({ mode: "global", commands: commands(ctx) }))
      return null
    },
  })
  // Clickable "providers+" entries in the host's status areas. Rendering happens inside
  // the host's renderer; a failing claim only costs the button, never the session.
  const buttons: Array<() => void> = []
  for (const path of ["prompt.footer.status", "home.footer.status"] as const) {
    try {
      buttons.push(
        ctx.ui.slot({
          append: path,
          render: () => renderProvidersButton(ctx),
        }),
      )
    } catch (error) {
      ctx.ui.toast.show({ title: "Providers+ button unavailable", message: errorMessage(error), variant: "warning" })
    }
  }
  return () => {
    releaseApp()
    for (const release of buttons) release()
  }
}

const plugin: Plugin.Definition = { id, setup }

export default plugin
