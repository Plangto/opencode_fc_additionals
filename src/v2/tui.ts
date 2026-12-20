import type { Plugin } from "@opencode/plugin/tui"
import { errorMessage, type Context } from "./client.js"
import { openProviders, renderProvidersButton, renderSessionContextButton } from "./providers-ui.js"
import { runSessionContext, runSettingsPlus } from "./flows.js"

export const id = "opencode-fc-additionals-v2"

type ContextAlias = Context

function commands(ctx: ContextAlias) {
  return [
    {
      id: "dynamic-providers.providers",
      title: "Providers+ - providers & models",
      description:
        "opencode_fc_additionals: manage providers and models, add model IDs, pick this chat's thinking level/effort, refresh and toggle 5h auto refresh",
      group: "opencode_fc_additionals",
      palette: true as const,
      slash: { name: "providers" },
      run: () => {
        openProviders(ctx)
      },
    },
    {
      id: "dynamic-providers.settings-plus",
      title: "Settings+ - opencode_fc_additionals settings",
      description: "opencode_fc_additionals: shared plugin settings such as the provider request timeout",
      group: "opencode_fc_additionals",
      palette: true as const,
      slash: { name: "settings-plus", aliases: ["fc-settings"] },
      run: () => {
        void runSettingsPlus(ctx)
      },
    },
    {
      id: "dynamic-providers.session-context",
      title: "Session context limit - max context tokens for this session",
      description:
        "opencode_fc_additionals: set or reset the context window limit for the current session; OpenCode auto-compacts near that limit",
      group: "opencode_fc_additionals",
      palette: true as const,
      slash: { name: "session-context", aliases: ["context-limit"] },
      run: () => {
        void runSessionContext(ctx)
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
  // Clickable "Providers+" entries in the host's status areas. Rendering happens inside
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
  // Session context limit & auto-compact live in OpenCode's own composer UI, not Providers+.
  try {
    buttons.push(
      ctx.ui.slot({
        append: "session.composer.top",
        render: (input) => renderSessionContextButton(ctx, input?.sessionID),
      }),
    )
  } catch (error) {
    ctx.ui.toast.show({ title: "Session context button unavailable", message: errorMessage(error), variant: "warning" })
  }
  return () => {
    releaseApp()
    for (const release of buttons) release()
  }
}

const plugin: Plugin.Definition = { id, setup }

export default plugin
