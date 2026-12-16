import { describe, expect, test } from "bun:test"
import { balanceTokenFilePath, resolveBalanceTokens, resolveToken, tokenFilePath } from "../src/token.js"

const never = async () => undefined

describe("resolveToken", () => {
  test("prefers OPENCODE_GO_TOKEN over OPENCODE_API_KEY", async () => {
    const token = await resolveToken({
      env: { OPENCODE_GO_TOKEN: "  go-token  ", OPENCODE_API_KEY: "api-token" },
      readTokenFile: never,
      readIntegration: never,
    })
    expect(token).toBe("go-token")
  })

  test("falls back to OPENCODE_API_KEY", async () => {
    const token = await resolveToken({
      env: { OPENCODE_API_KEY: "api-token" },
      readTokenFile: never,
      readIntegration: never,
    })
    expect(token).toBe("api-token")
  })

  test("reads the token file when env is empty", async () => {
    const token = await resolveToken({
      env: { OPENCODE_GO_TOKEN: "   " },
      readTokenFile: async () => "file-token\n",
      readIntegration: async () => "integration-token",
    })
    expect(token).toBe("file-token")
  })

  test("falls back to the stored OpenCode Go integration", async () => {
    const token = await resolveToken({
      env: {},
      readTokenFile: never,
      readIntegration: async () => "integration-token",
    })
    expect(token).toBe("integration-token")
  })

  test("returns undefined when integration lookup throws or is empty", async () => {
    expect(
      await resolveToken({
        env: {},
        readTokenFile: never,
        readIntegration: async () => {
          throw new Error("boom")
        },
      }),
    ).toBeUndefined()
    expect(await resolveToken({ env: {}, readTokenFile: never, readIntegration: never })).toBeUndefined()
  })

  test("tokenFilePath lives under the config directory", () => {
    expect(tokenFilePath("/home/example/.config")).toBe("/home/example/.config/opencode-go-usage/token")
  })
})

describe("resolveBalanceTokens", () => {
  test("orders dedicated env, Go env vars, console-token file, token file and integration", async () => {
    const tokens = await resolveBalanceTokens({
      env: {
        OPENCODE_CONSOLE_TOKEN: "console-env",
        OPENCODE_GO_TOKEN: "go-env",
        OPENCODE_API_KEY: "api-env",
      },
      readConsoleTokenFile: async () => "console-file",
      readTokenFile: async () => "token-file",
      readIntegration: async () => "integration-key",
    })
    expect(tokens).toEqual(["console-env", "go-env", "api-env", "console-file", "token-file", "integration-key"])
  })

  test("deduplicates repeated keys and trims whitespace", async () => {
    const tokens = await resolveBalanceTokens({
      env: { OPENCODE_CONSOLE_TOKEN: "  same-key  ", OPENCODE_GO_TOKEN: "   " },
      readConsoleTokenFile: async () => "same-key",
      readTokenFile: async () => "other-key",
      readIntegration: async () => "other-key",
    })
    expect(tokens).toEqual(["same-key", "other-key"])
  })

  test("returns an empty list when nothing is configured", async () => {
    expect(await resolveBalanceTokens({ env: {}, readConsoleTokenFile: async () => undefined })).toEqual([])
  })

  test("console token file lives under the config directory", () => {
    expect(balanceTokenFilePath("/home/example/.config")).toBe(
      "/home/example/.config/opencode-go-usage/console-token",
    )
  })
})
