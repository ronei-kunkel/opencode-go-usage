import { describe, expect, test } from "bun:test"
import {
  UsageClient,
  formatDuration,
  formatIndicator,
  formatReset,
  formatSummary,
  indicatorLevel,
  meterLevel,
} from "../src/core.js"
import type { UsageView } from "../src/rpc.js"

const NOW = Date.parse("2026-12-15T12:00:00.000Z")

const validBody = {
  usage: {
    rolling: { status: "ok", percent: 30, resetsAt: "2026-12-15T15:00:00.000Z" },
    weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-21T00:00:00.000Z" },
    monthly: { status: "ok", percent: 50, resetsAt: "2027-01-01T00:00:00.000Z" },
  },
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch
}

function makeClient(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  overrides: Partial<ConstructorParameters<typeof UsageClient>[0]> = {},
) {
  const sleepCalls: number[] = []
  let now = NOW
  const fetchImpl = fakeFetch(handler)
  const client = new UsageClient({
    token: () => "test-token",
    fetchImpl,
    now: () => now,
    sleep: async (ms) => {
      sleepCalls.push(ms)
    },
    ...overrides,
  })
  return {
    client,
    sleepCalls,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe("UsageClient", () => {
  test("fetches, validates, maps meters and sends auth + user agent", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const { client } = makeClient((url, init) => {
      requests.push({ url, init })
      return jsonResponse(validBody)
    })

    const result = await client.get()

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe("https://opencode.ai/inference/go/v1/usage")
    const headers = requests[0]!.init!.headers as Record<string, string>
    expect(headers.Authorization).toBe("Bearer test-token")
    expect(headers["User-Agent"]).toContain("opencode-go-usage")
    expect(result.stale).toBe(false)
    expect(result.error).toBeNull()
    expect(result.fetchedAt).toBe(new Date(NOW).toISOString())
    expect(result.meters).toEqual({
      rolling: { status: "ok", percent: 30, remainingPercent: 70, resetsAt: validBody.usage.rolling.resetsAt },
      weekly: {
        status: "rate-limited",
        percent: 100,
        remainingPercent: 0,
        resetsAt: validBody.usage.weekly.resetsAt,
      },
      monthly: { status: "ok", percent: 50, remainingPercent: 50, resetsAt: validBody.usage.monthly.resetsAt },
    })
  })

  test("uses the cache within TTL and bypasses it with fresh", async () => {
    let calls = 0
    const { client, advance } = makeClient(() => {
      calls += 1
      return jsonResponse(validBody)
    })

    await client.get()
    await client.get()
    expect(calls).toBe(1)

    advance(59_000)
    await client.get()
    expect(calls).toBe(1)

    advance(2_000)
    await client.get()
    expect(calls).toBe(2)

    await client.get({ fresh: true })
    expect(calls).toBe(3)
  })

  test("single-flight: concurrent calls share one request", async () => {
    let calls = 0
    let resolveFetch: (response: Response) => void = () => {}
    const pending = new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })
    const { client } = makeClient(() => {
      calls += 1
      return pending
    })

    const first = client.get()
    const second = client.get()
    const third = client.get({ fresh: true })
    resolveFetch(jsonResponse(validBody))
    const results = await Promise.all([first, second, third])

    expect(calls).toBe(1)
    for (const result of results) expect(result.meters?.rolling.percent).toBe(30)
  })

  test("maps HTTP 401 without retrying", async () => {
    let calls = 0
    const { client, sleepCalls } = makeClient(() => {
      calls += 1
      return jsonResponse({ error: { message: "bad key" } }, 401)
    })

    const result = await client.get()
    expect(calls).toBe(1)
    expect(sleepCalls).toHaveLength(0)
    expect(result.meters).toBeNull()
    expect(result.error?.code).toBe("unauthorized")
    expect(result.error?.message).toContain("401")
  })

  test("maps HTTP 403 with API message", async () => {
    const { client } = makeClient(() =>
      jsonResponse({ type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } }, 403),
    )
    const result = await client.get()
    expect(result.error?.code).toBe("forbidden")
    expect(result.error?.message).toContain("OpenCode Go subscription required.")
  })

  test("maps HTTP 429 with Retry-After and does not retry", async () => {
    let calls = 0
    const { client } = makeClient(() => {
      calls += 1
      return jsonResponse({ message: "slow down" }, 429, { "retry-after": "7" })
    })
    const result = await client.get()
    expect(calls).toBe(1)
    expect(result.error?.code).toBe("api-rate-limit")
    expect(result.error?.message).toContain("7s")
  })

  test("retries HTTP 5xx once with backoff", async () => {
    let calls = 0
    const { client, sleepCalls } = makeClient(() => {
      calls += 1
      return new Response("nope", { status: 500 })
    })
    const result = await client.get()
    expect(calls).toBe(2)
    expect(sleepCalls).toEqual([500])
    expect(result.error?.code).toBe("server")
  })

  test("retries network errors once and succeeds on the second attempt", async () => {
    let calls = 0
    const { client, sleepCalls } = makeClient(() => {
      calls += 1
      if (calls === 1) throw new TypeError("fetch failed")
      return jsonResponse(validBody)
    })
    const result = await client.get()
    expect(calls).toBe(2)
    expect(sleepCalls).toEqual([500])
    expect(result.error).toBeNull()
    expect(result.meters?.rolling.percent).toBe(30)
  })

  test("maps network failure after retry", async () => {
    const { client } = makeClient(() => {
      throw new TypeError("fetch failed")
    })
    const result = await client.get()
    expect(result.error?.code).toBe("network")
    expect(result.meters).toBeNull()
  })

  test("maps invalid JSON and malformed payloads", async () => {
    const badJson = makeClient(() => new Response("<html>oops</html>", { status: 200 }))
    expect((await badJson.client.get()).error?.code).toBe("invalid-response")

    const malformed = makeClient(() => jsonResponse({ usage: { rolling: { status: "ok", percent: 30 } } }))
    expect((await malformed.client.get()).error?.code).toBe("invalid-response")

    const outOfRange = makeClient(() =>
      jsonResponse({ usage: { ...validBody.usage, rolling: { ...validBody.usage.rolling, percent: 140 } } }),
    )
    expect((await outOfRange.client.get()).error?.code).toBe("invalid-response")
  })

  test("returns a stale snapshot with error attached when a later refresh fails", async () => {
    let calls = 0
    const { client, advance } = makeClient(() => {
      calls += 1
      if (calls === 1) return jsonResponse(validBody)
      return new Response("down", { status: 503 })
    })

    const good = await client.get()
    expect(good.stale).toBe(false)
    expect(calls).toBe(1)

    advance(61_000)
    const stale = await client.get()
    expect(calls).toBe(3) // initial + 2 attempts for the failed refresh
    expect(stale.stale).toBe(true)
    expect(stale.meters).toEqual(good.meters)
    expect(stale.fetchedAt).toBe(good.fetchedAt)
    expect(stale.error?.code).toBe("server")
  })

  test("does not fetch when no token is available", async () => {
    let calls = 0
    const { client } = makeClient(
      () => {
        calls += 1
        return jsonResponse(validBody)
      },
      { token: async () => undefined },
    )
    const result = await client.get()
    expect(calls).toBe(0)
    expect(result.error?.code).toBe("no-token")
    expect(result.meters).toBeNull()
  })

  test("treats whitespace-only tokens as missing", async () => {
    const { client } = makeClient(() => jsonResponse(validBody), { token: () => "   " })
    expect((await client.get()).error?.code).toBe("no-token")
  })
})

describe("formatting", () => {
  test("formatDuration", () => {
    expect(formatDuration(0)).toBe("agora")
    expect(formatDuration(-5000)).toBe("agora")
    expect(formatDuration(30_000)).toBe("1min")
    expect(formatDuration(45 * 60_000)).toBe("45min")
    expect(formatDuration(90 * 60_000)).toBe("1h30")
    expect(formatDuration(120 * 60_000)).toBe("2h")
    expect(formatDuration(130 * 60_000)).toBe("2h10")
    expect(formatDuration((3 * 24 + 4) * 3_600_000)).toBe("3d 4h")
    expect(formatDuration(3 * 24 * 3_600_000)).toBe("3d")
  })

  test("formatReset uses local time and escalates label within a week", () => {
    const localNow = new Date(2026, 11, 15, 12, 0, 0).getTime()
    const plus = (ms: number) => new Date(localNow + ms).toISOString()

    expect(formatReset(plus(2 * 3_600_000 + 10 * 60_000), localNow)).toBe("14:10")

    const threeDays = formatReset(plus(3 * 24 * 3_600_000), localNow)
    expect(threeDays).toMatch(/^(dom|seg|ter|qua|qui|sex|sáb) 12:00$/)

    expect(formatReset(plus(20 * 24 * 3_600_000), localNow)).toMatch(/^\d{2}\/\d{2} 12:00$/)
    expect(formatReset("not-a-date", localNow)).toBe("not-a-date")
  })

  test("formatSummary prints one compact line per window", () => {
    const localNow = new Date(2026, 11, 15, 12, 0, 0).getTime()
    const iso = (ms: number) => new Date(localNow + ms).toISOString()
    const view: UsageView = {
      fetchedAt: iso(-60_000),
      stale: false,
      meters: {
        rolling: { status: "ok", percent: 30, remainingPercent: 70, resetsAt: iso(2 * 3_600_000 + 10 * 60_000) },
        weekly: { status: "rate-limited", percent: 100, remainingPercent: 0, resetsAt: iso(3 * 24 * 3_600_000) },
        monthly: { status: "ok", percent: 50, remainingPercent: 50, resetsAt: iso(20 * 24 * 3_600_000) },
      },
      error: null,
    }

    const summary = formatSummary(view, localNow)
    const lines = summary.split("\n")
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe("5h: 30% · reseta 14:10 (em 2h10) · ok")
    expect(lines[1]).toContain("semana: 100%")
    expect(lines[1]).toContain("LIMITE")
    expect(lines[1]).toContain("(em 3d)")
    expect(lines[2]).toContain("mês: 50%")
    expect(lines[2]).toContain("(em 20d)")
  })

  test("formatSummary notes stale data and reports failures without data", () => {
    const localNow = new Date(2026, 11, 15, 12, 0, 0).getTime()
    const iso = (ms: number) => new Date(localNow + ms).toISOString()
    const stale: UsageView = {
      fetchedAt: iso(-120_000),
      stale: true,
      meters: {
        rolling: { status: "ok", percent: 10, remainingPercent: 90, resetsAt: iso(3_600_000) },
        weekly: { status: "ok", percent: 10, remainingPercent: 90, resetsAt: iso(3 * 24 * 3_600_000) },
        monthly: { status: "ok", percent: 10, remainingPercent: 90, resetsAt: iso(20 * 24 * 3_600_000) },
      },
      error: { code: "server", message: "API fora do ar" },
    }
    const summary = formatSummary(stale, localNow)
    expect(summary.split("\n")).toHaveLength(4)
    expect(summary).toContain("Dados desatualizados (API fora do ar)")

    const failed: UsageView = {
      fetchedAt: null,
      stale: false,
      meters: null,
      error: { code: "unauthorized", message: "Chave inválida (HTTP 401)." },
    }
    expect(formatSummary(failed, localNow)).toBe(
      "Não foi possível consultar as cotas do OpenCode Go: Chave inválida (HTTP 401).",
    )
  })

  test("indicator and level helpers", () => {
    const view: UsageView = {
      fetchedAt: new Date(NOW).toISOString(),
      stale: false,
      meters: {
        rolling: { status: "ok", percent: 30, remainingPercent: 70, resetsAt: new Date(NOW + 3_600_000).toISOString() },
        weekly: { status: "ok", percent: 85, remainingPercent: 15, resetsAt: new Date(NOW + 86_400_000).toISOString() },
        monthly: { status: "ok", percent: 50, remainingPercent: 50, resetsAt: new Date(NOW + 9e8).toISOString() },
      },
      error: null,
    }
    expect(formatIndicator(null)).toBe("Go —")
    expect(formatIndicator(view)).toBe("Go 5h 30% · semana 85% · mês 50%")
    expect(indicatorLevel(view)).toBe("warning")
    expect(indicatorLevel(null)).toBe("ok")

    const limited: UsageView = {
      ...view,
      meters: { ...view.meters!, weekly: { ...view.meters!.weekly, status: "rate-limited", percent: 100 } },
    }
    expect(formatIndicator(limited)).toBe("Go 5h 30% · semana 100%! · mês 50%")
    expect(indicatorLevel(limited)).toBe("error")
    expect(meterLevel({ status: "ok", percent: 79 })).toBe("ok")
    expect(meterLevel({ status: "ok", percent: 80 })).toBe("warning")
    expect(meterLevel({ status: "ok", percent: 100 })).toBe("error")
    expect(meterLevel({ status: "rate-limited", percent: 20 })).toBe("error")
  })
})
