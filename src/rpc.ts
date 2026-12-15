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

export interface UsageView {
  readonly fetchedAt: string | null
  readonly stale: boolean
  readonly meters: MetersView | null
  readonly error: UsageErrorInfo | null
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
        },
        required: ["fetchedAt", "stale", "meters", "error"],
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
