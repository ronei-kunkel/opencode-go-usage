import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const ENV_NAMES = ["OPENCODE_GO_TOKEN", "OPENCODE_API_KEY"] as const
export const INTEGRATION_ID = "opencode-go"

export function tokenFilePath(configHome: string = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")): string {
  return join(configHome, "opencode-go-usage", "token")
}

export interface TokenSources {
  env?: Record<string, string | undefined>
  readTokenFile?: () => Promise<string | undefined>
  readIntegration?: () => Promise<string | undefined>
}

async function defaultReadTokenFile(): Promise<string | undefined> {
  try {
    const value = await readFile(tokenFilePath(), "utf8")
    return value.trim() || undefined
  } catch {
    return undefined
  }
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Resolves the OpenCode Go credential, in order:
 * 1. OPENCODE_GO_TOKEN / OPENCODE_API_KEY environment variables
 * 2. ~/.config/opencode-go-usage/token (mode 0600)
 * 3. the active OpenCode Go connection stored by OpenCode (/connect)
 */
export async function resolveToken(sources: TokenSources = {}): Promise<string | undefined> {
  const env = sources.env ?? process.env
  for (const name of ENV_NAMES) {
    const value = clean(env[name])
    if (value) return value
  }

  const fromFile = clean(await (sources.readTokenFile ?? defaultReadTokenFile)())
  if (fromFile) return fromFile

  try {
    return clean(await sources.readIntegration?.())
  } catch {
    return undefined
  }
}
