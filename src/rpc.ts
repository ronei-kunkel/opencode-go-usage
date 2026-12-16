import { Rpc } from "@opencode/plugin/rpc"

/** Shared view-model returned by the server plugin, the RPC, and the agent tool. */
export interface MeterView {
  readonly status: string
  readonly percent: number
  readonly remainingPercent: number
  readonly resetsAt: string
}

export interface MetersView {
  readonly rolling: MeterView
  readonly weekly: MeterView
  readonly monthly: MeterView
}

export interface UsageErrorInfo {
  readonly code: string
  readonly message: string
}

export interface BalanceView {
  readonly balanceUsd: number
  readonly availableUsd: number
  readonly creditLimitUsd: number | null
  readonly canPurchaseCredits: boolean | null
  readonly canEnableAutoRecharge: boolean | null
}

export interface UsageView {
  readonly fetchedAt: string | null
  readonly stale: boolean
  readonly meters: MetersView | null
  readonly error: UsageErrorInfo | null
  readonly balance: BalanceView | null
  readonly balanceError: UsageErrorInfo | null
}

const meterSchema = {
  type: "object",
  properties: {
    status: { type: "string" },
    percent: { type: "number" },
    remainingPercent: { type: "number" },
    resetsAt: { type: "string" },
  },
  required: ["status", "percent", "remainingPercent", "resetsAt"],
  additionalProperties: false,
} as const

const metersSchema = {
  type: "object",
  properties: {
    rolling: meterSchema,
    weekly: meterSchema,
    monthly: meterSchema,
  },
  required: ["rolling", "weekly", "monthly"],
  additionalProperties: false,
} as const

const errorSchema = {
  anyOf: [
    {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
      },
      required: ["code", "message"],
      additionalProperties: false,
    },
    { type: "null" },
  ],
} as const

const nullableNumberSchema = {
  anyOf: [{ type: "number" }, { type: "null" }],
} as const

const nullableBooleanSchema = {
  anyOf: [{ type: "boolean" }, { type: "null" }],
} as const

const balanceSchema = {
  type: "object",
  properties: {
    balanceUsd: { type: "number" },
    availableUsd: { type: "number" },
    creditLimitUsd: nullableNumberSchema,
    canPurchaseCredits: nullableBooleanSchema,
    canEnableAutoRecharge: nullableBooleanSchema,
  },
  required: ["balanceUsd", "availableUsd", "creditLimitUsd", "canPurchaseCredits", "canEnableAutoRecharge"],
  additionalProperties: false,
} as const

export const GoUsageRpc = Rpc.define({
  id: "opencode-go-usage",
  methods: {
    get: {
      input: {
        type: "object",
        properties: {
          fresh: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          fetchedAt: {
            anyOf: [{ type: "string" }, { type: "null" }],
          },
          stale: { type: "boolean" },
          meters: {
            anyOf: [metersSchema, { type: "null" }],
          },
          error: errorSchema,
          balance: {
            anyOf: [balanceSchema, { type: "null" }],
          },
          balanceError: errorSchema,
        },
        required: ["fetchedAt", "stale", "meters", "error", "balance", "balanceError"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          fetchedAt: { type: "string" },
        },
        required: ["fetchedAt"],
        additionalProperties: false,
      },
    },
  },
})
