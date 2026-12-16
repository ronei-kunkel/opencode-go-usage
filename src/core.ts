import { z } from "zod"
import type { BalanceView, MeterView, MetersView, UsageErrorInfo, UsageView } from "./rpc.js"

export const USAGE_ENDPOINT = "https://opencode.ai/inference/go/v1/usage"
export const BALANCE_ENDPOINT = "https://opencode.ai/console/api/billing/status"
export const USER_AGENT = "opencode-go-usage/0.1"
export const METER_NAMES = ["rolling", "weekly", "monthly"] as const
export type MeterName = (typeof METER_NAMES)[number]

export const DEFAULT_TTL_MS = 60_000
export const REQUEST_TIMEOUT_MS = 10_000
export const RETRY_DELAY_MS = 500

const RawMeterSchema = z.object({
  status: z.string().min(1),
  percent: z.number().finite().min(0).max(100),
  resetsAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), "resetsAt must be an ISO date"),
})

const RawUsageSchema = z.object({
  usage: z.object({
    rolling: RawMeterSchema,
    weekly: RawMeterSchema,
    monthly: RawMeterSchema,
  }),
})

const MicroCentsSchema = z.union([z.string().regex(/^-?\d+$/), z.number().finite()])

const RawBalanceSchema = z.object({
  billingMode: z.string().optional(),
  mode: z.string().optional(),
  balanceMicroCents: MicroCentsSchema,
  availableMicroCents: MicroCentsSchema.optional(),
  creditLimitMicroCents: z.union([MicroCentsSchema, z.null()]).optional(),
  canPurchaseCredits: z.boolean().optional(),
  canEnableAutoRecharge: z.boolean().optional(),
})

export type UsageErrorCode =
  | "no-token"
  | "unauthorized"
  | "forbidden"
  | "api-rate-limit"
  | "server"
  | "network"
  | "timeout"
  | "invalid-response"
  | "no-balance-token"
  | "balance-unauthorized"
  | "balance-forbidden"
  | "balance-api"
  | "balance-invalid-response"
  | "unknown"

export class UsageError extends Error {
  readonly code: UsageErrorCode
  readonly retryAfterSec?: number

  constructor(code: UsageErrorCode, message: string, retryAfterSec?: number) {
    super(message)
    this.name = "UsageError"
    this.code = code
    this.retryAfterSec = retryAfterSec
  }

  get info(): UsageErrorInfo {
    return { code: this.code, message: this.message }
  }
}

export interface UsageClientOptions {
  token: () => Promise<string | undefined> | string | undefined
  balanceTokens?: () => Promise<string[]> | string[]
  balanceEndpoint?: string
  endpoint?: string
  ttlMs?: number
  timeoutMs?: number
  retryDelayMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface GetUsageOptions {
  fresh?: boolean
  signal?: AbortSignal
}

interface ApiErrorBody {
  message?: string
  error?: { message?: string }
}

function apiErrorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined
  const parsed = body as ApiErrorBody
  if (typeof parsed.error?.message === "string" && parsed.error.message.trim()) return parsed.error.message.trim()
  if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim()
  return undefined
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds)
  const at = Date.parse(value)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

function toMetersView(raw: z.infer<typeof RawUsageSchema>["usage"]): MetersView {
  const convert = (meter: z.infer<typeof RawMeterSchema>): MeterView => ({
    status: meter.status,
    percent: meter.percent,
    remainingPercent: Math.round((100 - meter.percent) * 100) / 100,
    resetsAt: meter.resetsAt,
  })
  return {
    rolling: convert(raw.rolling),
    weekly: convert(raw.weekly),
    monthly: convert(raw.monthly),
  }
}

interface BalanceOutcome {
  readonly balance: BalanceView | null
  readonly error: UsageErrorInfo | null
}

function emptyView(error: UsageErrorInfo, balanceOutcome?: BalanceOutcome): UsageView {
  return {
    fetchedAt: null,
    stale: false,
    meters: null,
    error,
    balance: balanceOutcome?.balance ?? null,
    balanceError: balanceOutcome?.error ?? null,
  }
}

class SnapshotError extends UsageError {
  readonly balanceOutcome: BalanceOutcome

  constructor(cause: UsageError, balanceOutcome: BalanceOutcome) {
    super(cause.code, cause.message, cause.retryAfterSec)
    this.name = "SnapshotError"
    this.balanceOutcome = balanceOutcome
  }
}

const MICRO_CENTS_PER_USD = 100_000_000

function toUsd(raw: string | number): number {
  return Math.round((Number(raw) / MICRO_CENTS_PER_USD) * MICRO_CENTS_PER_USD) / MICRO_CENTS_PER_USD
}

function toBalanceView(raw: z.infer<typeof RawBalanceSchema>): BalanceView {
  const balanceUsd = toUsd(raw.balanceMicroCents)
  const availableUsd = raw.availableMicroCents !== undefined ? toUsd(raw.availableMicroCents) : balanceUsd
  return {
    balanceUsd,
    availableUsd,
    creditLimitUsd: raw.creditLimitMicroCents == null ? null : toUsd(raw.creditLimitMicroCents),
    canPurchaseCredits: raw.canPurchaseCredits ?? null,
    canEnableAutoRecharge: raw.canEnableAutoRecharge ?? null,
  }
}

function noBalanceTokenError(): UsageErrorInfo {
  return {
    code: "no-balance-token",
    message:
      "No Console billing key found. Set OPENCODE_CONSOLE_TOKEN to a personal API key with Read only or Full access, or create ~/.config/opencode-go-usage/console-token (0600 permissions).",
  }
}

export class UsageClient {
  private readonly token: UsageClientOptions["token"]
  private readonly balanceTokens: UsageClientOptions["balanceTokens"]
  private readonly endpoint: string
  private readonly balanceEndpoint: string
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly retryDelayMs: number
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  private last: { at: number; view: UsageView } | null = null
  private inflight: Promise<UsageView> | null = null

  constructor(options: UsageClientOptions) {
    this.token = options.token
    this.balanceTokens = options.balanceTokens
    this.endpoint = options.endpoint ?? USAGE_ENDPOINT
    this.balanceEndpoint = options.balanceEndpoint ?? BALANCE_ENDPOINT
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  /**
   * Returns a snapshot of the Go quota meters. Expected failures are returned as
   * data (`error` set, `meters` null) instead of throwing. When a previous good
   * snapshot exists it is served with `stale: true` and the error attached.
   */
  async get(options: GetUsageOptions = {}): Promise<UsageView> {
    const fresh = options.fresh === true

    if (!fresh && this.last && this.now() - this.last.at < this.ttlMs) {
      return this.last.view
    }
    if (this.inflight) return this.inflight

    const request = this.fetchSnapshot(options.signal)
      .then((view) => {
        if (view.meters) this.last = { at: this.now(), view }
        return view
      })
      .catch((error: unknown) => {
        const info = toErrorInfo(error)
        const balanceOutcome = error instanceof SnapshotError ? error.balanceOutcome : undefined
        if (this.last) {
          return {
            ...this.last.view,
            stale: true,
            error: info,
            balance: balanceOutcome?.balance ?? this.last.view.balance,
            balanceError: balanceOutcome?.error ?? this.last.view.balanceError,
          }
        }
        return emptyView(info, balanceOutcome)
      })
      .finally(() => {
        if (this.inflight === request) this.inflight = null
      })

    this.inflight = request
    return request
  }

  /** Drops the cached snapshot (used on unload and in tests). */
  reset(): void {
    this.last = null
    this.inflight = null
  }

  private async fetchSnapshot(signal?: AbortSignal): Promise<UsageView> {
    const [usage, balanceOutcome] = await Promise.all([
      this.fetchUsage(signal).then(
        (meters) => ({ ok: true as const, meters }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      this.fetchBalance(signal),
    ])

    if (!usage.ok) {
      const error = usage.error instanceof UsageError ? usage.error : new UsageError("unknown", toErrorInfo(usage.error).message)
      throw new SnapshotError(error, balanceOutcome)
    }

    return {
      fetchedAt: new Date(this.now()).toISOString(),
      stale: false,
      meters: usage.meters,
      error: null,
      balance: balanceOutcome.balance,
      balanceError: balanceOutcome.error,
    }
  }

  private async fetchUsage(signal?: AbortSignal): Promise<MetersView> {
    const token = (await this.token())?.trim()
    if (!token) {
      throw new UsageError(
        "no-token",
        "No OpenCode Go credential found. Set OPENCODE_GO_TOKEN, create ~/.config/opencode-go-usage/token (0600 permissions) or connect OpenCode Go with /connect.",
      )
    }

    let attempt = 0
    for (;;) {
      attempt += 1
      try {
        return await this.requestOnce(token, signal)
      } catch (error) {
        const retryable =
          error instanceof UsageError && (error.code === "network" || error.code === "timeout" || error.code === "server")
        if (!retryable || attempt >= 2 || signal?.aborted) throw error
        await this.sleep(this.retryDelayMs)
        if (signal?.aborted) throw error
      }
    }
  }

  private async fetchBalance(signal?: AbortSignal): Promise<BalanceOutcome> {
    let tokens: string[] = []
    try {
      tokens = ((await this.balanceTokens?.()) ?? []).map((token) => token.trim()).filter(Boolean)
    } catch {
      tokens = []
    }
    if (tokens.length === 0) return { balance: null, error: noBalanceTokenError() }

    let lastError: UsageErrorInfo | null = null
    for (const token of tokens) {
      try {
        const balance = await this.requestBalanceWithRetry(token, signal)
        return { balance, error: null }
      } catch (error) {
        lastError = toErrorInfo(error)
        if (signal?.aborted) break
      }
    }
    return { balance: null, error: lastError ?? noBalanceTokenError() }
  }

  private async requestBalanceWithRetry(token: string, signal?: AbortSignal): Promise<BalanceView> {
    let attempt = 0
    for (;;) {
      attempt += 1
      try {
        return await this.requestBalanceOnce(token, signal)
      } catch (error) {
        const retryable =
          error instanceof UsageError &&
          (error.code === "network" || error.code === "timeout" || error.code === "balance-api")
        if (!retryable || attempt >= 2 || signal?.aborted) throw error
        await this.sleep(this.retryDelayMs)
        if (signal?.aborted) throw error
      }
    }
  }

  private async requestBalanceOnce(token: string, externalSignal?: AbortSignal): Promise<BalanceView> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    const onAbort = () => controller.abort()
    externalSignal?.addEventListener("abort", onAbort, { once: true })

    try {
      let response: Response
      try {
        response = await this.fetchImpl(this.balanceEndpoint, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          signal: controller.signal,
        })
      } catch (error) {
        if (timedOut || isAbortError(error)) {
          throw new UsageError("timeout", `Timed out reading the credit balance (${Math.round(this.timeoutMs / 1000)}s).`)
        }
        throw new UsageError("network", "Could not connect to the Console billing API.")
      }

      if (!response.ok) {
        if (response.status === 401) {
          throw new UsageError("balance-unauthorized", "The Console rejected the billing key (HTTP 401).")
        }
        if (response.status === 403) {
          throw new UsageError(
            "balance-forbidden",
            "The Console denied the credit balance read (HTTP 403). Use a personal API key with Read only or Full access from an owner or admin, and set OPENCODE_CONSOLE_TOKEN.",
          )
        }
        if (response.status === 429) {
          const retryAfterSec = parseRetryAfter(response.headers.get("retry-after"))
          throw new UsageError(
            "api-rate-limit",
            `Console billing rate limit reached (HTTP 429).${retryAfterSec !== undefined ? ` Try again in ${retryAfterSec}s.` : ""}`,
            retryAfterSec,
          )
        }
        if (response.status >= 500) {
          throw new UsageError("balance-api", `Console billing API unavailable (HTTP ${response.status}).`)
        }
        throw new UsageError("balance-api", `Failed to read the credit balance (HTTP ${response.status}).`)
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw new UsageError("balance-invalid-response", "The Console billing API returned invalid JSON.")
      }
      const parsed = RawBalanceSchema.safeParse(payload)
      if (!parsed.success) {
        throw new UsageError(
          "balance-invalid-response",
          "The Console billing API returned data in an unexpected format.",
        )
      }
      return toBalanceView(parsed.data)
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener("abort", onAbort)
    }
  }

  private async requestOnce(token: string, externalSignal?: AbortSignal): Promise<MetersView> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    const onAbort = () => controller.abort()
    externalSignal?.addEventListener("abort", onAbort, { once: true })

    try {
      let response: Response
      try {
        response = await this.fetchImpl(this.endpoint, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          signal: controller.signal,
        })
      } catch (error) {
        if (timedOut || isAbortError(error)) {
          throw new UsageError("timeout", `Timed out querying the usage API (${Math.round(this.timeoutMs / 1000)}s).`)
        }
        throw new UsageError("network", "Could not connect to the OpenCode Go usage API.")
      }

      if (!response.ok) {
        const body = await safeJson(response)
        const detail = apiErrorMessage(body)
        if (response.status === 401) {
          throw new UsageError(
            "unauthorized",
            `Invalid or expired OpenCode Go key (HTTP 401).${detail ? ` ${detail}` : ""}`,
          )
        }
        if (response.status === 403) {
          throw new UsageError(
            "forbidden",
            `This key does not cover an active OpenCode Go subscription (HTTP 403).${detail ? ` ${detail}` : ""}`,
          )
        }
        if (response.status === 429) {
          const retryAfterSec = parseRetryAfter(response.headers.get("retry-after"))
          throw new UsageError(
            "api-rate-limit",
            `Usage API rate limit reached (HTTP 429).${retryAfterSec !== undefined ? ` Try again in ${retryAfterSec}s.` : ""}`,
            retryAfterSec,
          )
        }
        if (response.status >= 500) {
          throw new UsageError("server", `OpenCode Go usage API unavailable (HTTP ${response.status}).`)
        }
        throw new UsageError(
          "unknown",
          `Failed to query the usage API (HTTP ${response.status}).${detail ? ` ${detail}` : ""}`,
        )
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw new UsageError("invalid-response", "The usage API returned invalid JSON.")
      }

      const parsed = RawUsageSchema.safeParse(payload)
      if (!parsed.success) {
        throw new UsageError("invalid-response", "The usage API returned data in an unexpected format.")
      }
      return toMetersView(parsed.data.usage)
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener("abort", onAbort)
    }
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError" || error.message.toLowerCase().includes("abort"))
  )
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

export function toErrorInfo(error: unknown): UsageErrorInfo {
  if (error instanceof UsageError) return error.info
  if (error instanceof Error) return { code: "unknown", message: error.message || "Unexpected error." }
  return { code: "unknown", message: "Unexpected error." }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

export function meterLabel(name: MeterName): string {
  switch (name) {
    case "rolling":
      return "5h"
    case "weekly":
      return "week"
    case "monthly":
      return "month"
  }
}

export type MeterLevel = "ok" | "warning" | "error"
export const WARNING_PERCENT = 80

export function meterLevel(meter: Pick<MeterView, "status" | "percent">): MeterLevel {
  if (meter.status === "rate-limited" || meter.percent >= 100) return "error"
  if (meter.percent >= WARNING_PERCENT) return "warning"
  return "ok"
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return "now"
  const totalMinutes = Math.ceil(ms / 60_000)
  if (totalMinutes < 60) return `${totalMinutes}min`
  const totalHours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (totalHours < 24) return minutes ? `${totalHours}h${pad2(minutes)}` : `${totalHours}h`
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  return hours ? `${days}d ${hours}h` : `${days}d`
}

/** Local-time reset label: "HH:mm" today, "seg HH:mm" within a week, "dd/MM HH:mm" otherwise. */
export function formatReset(iso: string, nowMs: number): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const now = new Date(nowMs)
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  if (sameDay) return time
  const diffDays = (date.getTime() - nowMs) / 86_400_000
  if (diffDays < 7) return `${WEEKDAYS[date.getDay()]} ${time}`
  return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)} ${time}`
}

/** Local absolute timestamp "dd/MM HH:mm:ss". */
export function formatAbsolute(iso: string | number): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

export function formatUsd(amount: number): string {
  const sign = amount < 0 ? "-" : ""
  return `${sign}$${Math.abs(amount).toFixed(2)}`
}

export function formatBalanceSummary(balance: BalanceView): string {
  const extras: string[] = []
  if (balance.availableUsd !== balance.balanceUsd) extras.push(`prepaid ${formatUsd(balance.balanceUsd)}`)
  if (balance.creditLimitUsd !== null && balance.creditLimitUsd !== 0) {
    extras.push(`credit limit ${formatUsd(balance.creditLimitUsd)}`)
  }
  const base = `Credit: ${formatUsd(balance.availableUsd)} available`
  return extras.length > 0 ? `${base} (${extras.join(", ")})` : base
}

/**
 * Compact plain-text summary for the agent (one line per meter window).
 */
export function formatSummary(view: UsageView, nowMs: number = Date.now()): string {
  if (!view.meters) {
    const reason = view.error?.message ?? "unknown error"
    const lines = [`Could not query OpenCode Go quotas: ${reason}`]
    if (view.balance) lines.push(formatBalanceSummary(view.balance))
    else if (view.balanceError) lines.push(`Credit: unavailable (${view.balanceError.message})`)
    return lines.join("\n")
  }
  const lines = METER_NAMES.map((name) => {
    const meter = view.meters![name]
    const resetMs = Date.parse(meter.resetsAt)
    const limit = meterLevel(meter) === "error"
    const status = limit ? "LIMIT" : meter.status
    const reset = Number.isNaN(resetMs)
      ? meter.resetsAt
      : `${formatReset(meter.resetsAt, nowMs)} (in ${formatDuration(resetMs - nowMs)})`
    return `${meterLabel(name)}: ${meter.percent}% · resets ${reset} · ${status}`
  })
  if (view.balance) lines.push(formatBalanceSummary(view.balance))
  else if (view.balanceError) lines.push(`Credit: unavailable (${view.balanceError.message})`)
  if (view.stale && view.error) {
    lines.push(`Stale data (${view.error.message}); last snapshot ${formatAbsolute(view.fetchedAt ?? nowMs)}.`)
  }
  return lines.join("\n")
}

/** One-line status indicator for the TUI footer. */
export function formatIndicator(view: UsageView | null): string {
  if (!view?.meters) return "Go —"
  const parts = METER_NAMES.map((name) => {
    const meter = view.meters![name]
    const bang = meterLevel(meter) === "error" ? "!" : ""
    return `${meterLabel(name)} ${meter.percent}%${bang}`
  })
  return `Go ${parts.join(" · ")}`
}

/** Overall color level for the indicator. */
export function indicatorLevel(view: UsageView | null): MeterLevel {
  if (!view?.meters) return "ok"
  let level: MeterLevel = "ok"
  for (const name of METER_NAMES) {
    const current = meterLevel(view.meters[name])
    if (current === "error") return "error"
    if (current === "warning") level = "warning"
  }
  return level
}
