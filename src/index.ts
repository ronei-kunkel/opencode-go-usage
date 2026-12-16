import { Plugin } from "@opencode/plugin"
import { UsageClient, formatSummary } from "./core.js"
import { GoUsageRpc, type UsageView } from "./rpc.js"
import { INTEGRATION_ID, resolveBalanceTokens, resolveToken } from "./token.js"

export default Plugin.define({
  id: "opencode-go-usage",
  async setup(ctx) {
    const readIntegration = async () => {
      const integrationID = typeof ctx.options.integrationID === "string" ? ctx.options.integrationID : INTEGRATION_ID
      const connection = await ctx.integration.connection.active(integrationID)
      if (!connection) return undefined
      const credential = await ctx.integration.connection.resolve(connection)
      return credential?.type === "key" ? credential.key : undefined
    }

    const token = () => resolveToken({ readIntegration })
    const balanceTokens = () => resolveBalanceTokens({ readIntegration })
    const client = new UsageClient({ token, balanceTokens })

    let emitUpdated: ((fetchedAt: string) => Promise<void>) | undefined
    let lastEmitted: string | undefined

    const rpcRegistration = await ctx.rpc.register(GoUsageRpc, {
      get: async (input) => {
        const fresh = (input as { fresh?: boolean } | undefined)?.fresh === true
        const result: UsageView = await client.get({ fresh })
        if (result.meters && !result.stale && result.fetchedAt && result.fetchedAt !== lastEmitted) {
          lastEmitted = result.fetchedAt
          void emitUpdated?.(result.fetchedAt).catch(() => {})
        }
        return result
      },
    })
    emitUpdated = (fetchedAt) => rpcRegistration.events.emit("updated", { fetchedAt })

    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.namespace({ name: "go_usage", description: "OpenCode Go subscription usage quotas" })
      editor.add({
        name: "usage",
        description:
          "Read the current OpenCode Go subscription quota usage for the 5-hour rolling, weekly and monthly windows: percent used, status (ok or rate-limited) and when each window resets. Read-only. Use when the user asks about their OpenCode Go quota or limit.",
        input: {
          type: "object",
          properties: {
            fresh: { type: "boolean", description: "Bypass the 60 second cache and query the API now" },
          },
          additionalProperties: false,
        },
        options: { namespace: "go_usage", codemode: true },
        execute: async (input, context) => {
          const fresh = (input as { fresh?: boolean } | undefined)?.fresh === true
          const result = await client.get({ fresh, signal: context.signal })
          return { content: formatSummary(result) }
        },
      })
    })

    return async () => {
      client.reset()
      await toolRegistration.dispose().catch(() => {})
      await rpcRegistration.dispose().catch(() => {})
    }
  },
})
