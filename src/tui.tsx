import { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
import {
  METER_NAMES,
  WARNING_PERCENT,
  formatAbsolute,
  formatDuration,
  formatIndicator,
  formatReset,
  indicatorLevel,
  meterLabel,
  meterLevel,
  type MeterLevel,
  type MeterName,
} from "./core.js"
import { GoUsageRpc, type MeterView, type UsageView } from "./rpc.js"

const POLL_OK_MS = 60_000
const POLL_RETRY_MS = 10_000
const BAR_CELLS = 20

function progressBar(percent: number): string {
  const filled = Math.max(0, Math.min(BAR_CELLS, Math.round((percent / 100) * BAR_CELLS)))
  return "█".repeat(filled) + "░".repeat(BAR_CELLS - filled)
}

export default Plugin.define({
  id: "opencode-go-usage.tui",
  async setup(context) {
    const [view, setView] = createSignal<UsageView | null>(null)
    const [loading, setLoading] = createSignal(false)
    const [requestError, setRequestError] = createSignal<string | null>(null)
    const [alerted, updateAlerted] = context.storage.memory<Record<string, boolean>>("alerted", { initial: {} })

    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => void) | undefined

    const rpc = () => context.client.rpc(GoUsageRpc)

    function colorFor(level: MeterLevel) {
      if (level === "error") return context.theme.text.feedback.error.base
      if (level === "warning") return context.theme.text.feedback.warning.base
      return context.theme.text.base
    }

    function notify(result: UsageView) {
      if (!result.meters) return
      const nowMs = Date.now()
      for (const name of METER_NAMES) {
        const meter: MeterView = result.meters[name]
        const level = meterLevel(meter)
        if (level === "ok") continue
        const key = `${name}:${meter.resetsAt}:${level}`
        if (alerted[key] === true) continue
        updateAlerted((draft) => {
          draft[key] = true
        })
        const label = meterLabel(name)
        const reset = formatReset(meter.resetsAt, nowMs)
        if (level === "error") {
          context.ui.toast.show({
            title: "OpenCode Go",
            message: `Limite ${label} atingido (${meter.percent}%). Reseta ${reset}.`,
            variant: "error",
            duration: 10_000,
          })
        } else {
          context.ui.toast.show({
            title: "OpenCode Go",
            message: `Cota ${label} em ${meter.percent}% (aviso a partir de ${WARNING_PERCENT}%). Reseta ${reset}.`,
            variant: "warning",
            duration: 8_000,
          })
        }
      }
    }

    async function refresh(fresh = false) {
      if (disposed || loading()) return
      setLoading(true)
      try {
        const result = (await rpc().get({ fresh })) as UsageView
        if (disposed) return
        setView(result)
        setRequestError(null)
        notify(result)
      } catch (error) {
        if (disposed) return
        setRequestError(error instanceof Error ? error.message : String(error))
      } finally {
        if (!disposed) setLoading(false)
      }
    }

    function schedule(delayMs: number) {
      if (disposed) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        void tick()
      }, delayMs)
    }

    async function tick() {
      await refresh(false)
      if (disposed) return
      const hasMeters = view()?.meters != null
      schedule(hasMeters ? POLL_OK_MS : POLL_RETRY_MS)
    }

    function openDialog() {
      context.ui.dialog.show(() => <QuotaDialog />)
      context.ui.dialog.set({ size: "large", centered: true })
      void refresh(false)
    }

    function MeterRow(props: { name: MeterName }) {
      const meter = () => view()?.meters?.[props.name]
      const level = () => meterLevel(meter() as MeterView)
      return (
        <Show when={meter()}>
          {(m) => (
            <box flexDirection="column">
              <box flexDirection="row" gap={1}>
                <text fg={context.theme.text.muted}>{meterLabel(props.name).padEnd(6)}</text>
                <text fg={colorFor(level())}>{progressBar(m().percent)}</text>
                <text fg={colorFor(level())}>
                  {`${String(m().percent).padStart(3)}%  ${level() === "error" ? "LIMITE ATINGIDO" : "ok"}`}
                </text>
              </box>
              <text fg={context.theme.text.muted}>
                {`       reseta ${formatReset(m().resetsAt, Date.now())} (em ${formatDuration(Date.parse(m().resetsAt) - Date.now())})`}
              </text>
            </box>
          )}
        </Show>
      )
    }

    function QuotaDialog() {
      context.keymap.layer(() => ({
        mode: "global",
        priority: 50,
        commands: [
          {
            id: "opencode-go-usage.refresh",
            title: "Atualizar cotas do OpenCode Go",
            bind: "r",
            run: () => {
              void refresh(true)
            },
          },
        ],
        bindings: ["opencode-go-usage.refresh"],
      }))

      const failure = () => view()?.error?.message ?? requestError()
      return (
        <box flexDirection="column" gap={1}>
          <text fg={context.theme.text.base}>OpenCode Go — cotas de uso</text>
          <Show
            when={view()?.meters}
            fallback={
              <text fg={context.theme.text.feedback.error.base}>
                {failure() ?? (loading() ? "Carregando…" : "Aguardando a primeira consulta…")}
              </text>
            }
          >
            <MeterRow name="rolling" />
            <MeterRow name="weekly" />
            <MeterRow name="monthly" />
          </Show>
          <Show when={view()?.meters && view()?.error}>
            <text fg={context.theme.text.feedback.warning.base}>
              {`Desatualizado: ${view()!.error!.message}`}
            </text>
          </Show>
          <text fg={context.theme.text.muted}>
            {view()?.fetchedAt
              ? `Atualizado às ${formatAbsolute(view()!.fetchedAt!)}${loading() ? " · atualizando…" : ""}`
              : loading()
                ? "Carregando…"
                : ""}
          </text>
          <text fg={context.theme.text.faint}>r atualizar · Esc fechar</text>
        </box>
      )
    }

    function Indicator() {
      const text = () => formatIndicator(view())
      const color = () => {
        if (!view()?.meters) return context.theme.text.muted
        const level = indicatorLevel(view())
        return level === "ok" ? context.theme.text.muted : colorFor(level)
      }
      return <text fg={color()}>{text()}</text>
    }

    // Initial fetch + periodic refresh (slower once we have data, fast retry on failure).
    void tick()

    try {
      unsubscribe = rpc().events.on("updated", () => {
        void refresh(false)
      })
    } catch {
      // Events are an optimization; polling still keeps the indicator current.
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "opencode-go-usage.show",
          title: "OpenCode Go: cotas de uso",
          description: "Mostra o uso das janelas de 5h, semanal e mensal da assinatura OpenCode Go",
          group: "OpenCode Go",
          palette: true,
          suggested: true,
          slash: { name: "cota", aliases: ["cotas", "quota"] },
          run: () => {
            openDialog()
          },
        },
      ],
    }))

    const disposers: Array<() => void> = []
    disposers.push(
      context.ui.slot({
        append: "home.footer.status",
        render: () => <Indicator />,
      }),
    )
    disposers.push(
      context.ui.slot({
        append: "prompt.footer.status",
        render: () => <Indicator />,
      }),
    )

    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      try {
        unsubscribe?.()
      } catch {
        // ignore
      }
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // ignore
        }
      }
    }
  },
})
