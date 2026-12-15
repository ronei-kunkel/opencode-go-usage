# opencode-go-usage

Plugin do [OpenCode](https://opencode.ai) para acompanhar as cotas da assinatura **OpenCode Go** (janelas de 5 horas, semanal e mensal), com:

- **Tool para o agente** (`tools.go_usage.usage({})` no Code Mode): resumo compacto por janela, somente leitura.
- **Indicador na TUI** (`home.footer.status` e `prompt.footer.status`): `Go 5h 5% · semana 19% · mês 32%`, colorido por nível (aviso ≥ 80%, erro em limite atingido).
- **Comando `/cota`** (também na paleta como "OpenCode Go: cotas de uso"): diálogo com barra de progresso, status, horário local de reset e contagem regressiva; `r` força atualização, `Esc` fecha.
- **Toast** uma vez por janela/reset ao cruzar 80% ou atingir o limite.

Os dados vêm de `GET https://opencode.ai/inference/go/v1/usage`. O servidor mantém cache de 60 s com single-flight e serve o último snapshot bom (marcado como desatualizado) se uma atualização falhar.

## Instalação

Requer [OpenCode](https://opencode.ai) V2 e [Bun](https://bun.sh).

```sh
git clone https://github.com/ronei-kunkel/opencode-go-usage.git ~/.config/opencode/plugins/opencode-go-usage
cd ~/.config/opencode/plugins/opencode-go-usage
bun install
```

Registre o plugin no `opencode.jsonc` global (`~/.config/opencode/opencode.jsonc`), usando o caminho absoluto do diretório clonado:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/home/SEU_USUARIO/.config/opencode/plugins/opencode-go-usage"]
}
```

Depois rode `/reload` na TUI (ou reinicie o OpenCode). Se o serviço em background já estava rodando antes do plugin ser adicionado e o comando `/cota` reclamar de RPC indisponível, reinicie o serviço com `opencode service restart`.

## Uso

- **Agente:** pergunte "quanto está minha cota do OpenCode Go?" ou peça para usar a tool `go_usage.usage`.
- **Você:** veja o indicador no rodapé ou digite `/cota` na TUI.

## Credencial

Resolvida em cascata, somente no servidor do plugin:

1. `OPENCODE_GO_TOKEN` ou `OPENCODE_API_KEY`
2. `~/.config/opencode-go-usage/token` (arquivo com permissão `0600`)
3. A conexão ativa do OpenCode Go já salva pelo OpenCode (`/connect`)

O token nunca é exposto na tool, no RPC, na TUI ou em logs.

## Estrutura

- `src/core.ts` — cliente HTTP, validação zod, cache, retentativas, formatação
- `src/rpc.ts` — contrato RPC (`opencode-go-usage.get`, evento `updated`)
- `src/token.ts` — resolução da credencial
- `src/index.ts` — plugin do servidor: RPC + tool `go_usage.usage`
- `src/tui.tsx` — plugin da TUI: indicador, diálogo `/cota`, toasts

## Desenvolvimento

```sh
bun install
bun test
bun run typecheck
```

## Licença

MIT — veja [LICENSE](LICENSE).
