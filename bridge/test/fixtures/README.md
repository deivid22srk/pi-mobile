# Fixtures de teste da ponte Pi Mobile

Dois dublês determinísticos, Node ESM, zero dependências:

| Arquivo | O que é |
|---|---|
| `fake-pi.mjs` | Executável que imita `pi --mode rpc` (Pi 1.12.0): JSONL só-LF em stdin/stdout, sessões persistidas no formato real (header v3 + entries `id`/`parentId`), respostas guiadas por marcadores no texto do prompt. |
| `mock-openai.mjs` | Servidor HTTP OpenAI-compatível mínimo para apontar o **Pi real** (via `models.json`) para um provider falso local. Ver `CUSTOM-PROVIDER.md`. |

Shapes seguem `~/workspace/pi-mobile/PI-PROTOCOL.md` §2 (RPC), §3.2
(arquivo de sessão) e §4.2 (details de subagent).

## fake-pi.mjs

```bash
# como a ponte spawnaria o Pi de verdade:
./fake-pi.mjs --mode rpc --session-dir /tmp/sessoes --session-id teste-1
./fake-pi.mjs --version   # -> 1.12.0-fake
```

Args aceitos (ignorados ou registrados): `--mode rpc`, `--session <path|id>`,
`--session-id <id>`, `--session-dir <dir>`, `--agent-dir <dir>`,
`--extension <path>` (repetível), `--model`, `--provider`, `--thinking`,
`--name`, `--approve`/`--no-approve`, `--no-session`, `--fork <path|id>`.
Flags desconhecidas são toleradas.

Sessão: se `--session` aponta para arquivo existente, lê header/entries e
continua (restaurando modelo/thinking/nome). Senão cria
`<sessionDir>/--<cwd-encodado>--/<timestamp>_<id>.jsonl` com header
`{type:"session",version:3,id,timestamp,cwd,parentSession?}` e appenda uma
entry por mensagem (`message`, `model_change`, `thinking_level_change`,
`session_info`, `compaction`) com `id` de 8 hex e `parentId` encadeado —
a ponte pode reler do disco. `--no-session` mantém tudo em memória e omite
`sessionFile` do `get_state`.

Comandos RPC implementados: `get_state`, `get_messages`,
`get_available_models`, `set_model`, `cycle_model`, `set_thinking_level`,
`cycle_thinking_level`, `get_available_thinking_levels`, `prompt`, `steer`,
`follow_up`, `abort`, `clear_queue`, `compact`, `new_session`,
`switch_session`, `fork`, `clone`, `get_fork_messages`, `get_entries`
(com cursor `since`), `get_tree`, `get_last_assistant_text`,
`set_session_name`, `get_session_stats`, `get_commands`, `bash`,
`abort_bash`, `export_html`, `set_steering_mode`, `set_follow_up_mode`,
`set_auto_compaction`, `set_auto_retry`, `abort_retry` e o subprotocolo
`extension_ui_request`/`extension_ui_response`. Modelo falso único:
`fake/fake-1` ("Fake One", reasoning, input text+image, 128k/8192,
custo 1/2/0.1/0.2). `cycle_model` retorna `null` (um modelo só, como no
Pi real).

### Marcadores no texto do prompt

| Marcador | Comportamento |
|---|---|
| _(nenhum)_ | Stream de texto em 3 deltas: `Olá `, `do Pi `, `falso.` → `Olá do Pi falso.`, usage completo, `agent_settled {aborted:false}`. |
| `USE_TOOL` | Turno com toolCall `bash {command:"echo oi"}` (toolcall_start/delta/end, tool_execution_start/update/end com resultado `oi\n`), toolResult persistido, turno final `Resultado: oi`. |
| `USE_EDIT` | toolCall `edit {path:"a.txt",edits:[{oldText:"velho",newText:"novo"}]}`, resultado com `details {diff, patch, firstChangedLine:1}`, final `Editei a.txt.`. |
| `USE_SUBAGENT` | toolCall `subagent {agent:"scout",task:"investigar X"}`; `tool_execution_update` com `partialResult.details` single/running (transcript parcial), depois update completed e `tool_execution_end` com details final (transcript completo incl. toolResult interno); toolResult persistido com details. |
| `SUBAGENT_PARALLEL` | Idem, `mode:"parallel"` com 2 results (scout + worker). |
| `ASK_CONFIRM` | `extension_ui_request {method:"confirm",title:"Permitir bash?",message:"echo oi"}` e espera a response: `confirmed` → texto `confirmado`; cancelado/false → `negado`. |
| `ASK_SELECT` | `select` com options `["Azul","Verde"]`; o `value` respondido é ecoado no texto final. |
| `ASK_INPUT` | `input` com placeholder; value ecoado. |
| `ASK_EDITOR` | `editor` com prefill; value ecoado. |
| `NOTIFY` | Emite `notify` + `setStatus` + `setWidget` + `setTitle` + `set_editor_text` (fire-and-forget) antes do texto. |
| `SLOW` | Streaming com delay entre deltas (env `FAKE_PI_DELAY_MS`, default 400). Para testar steer/fila/abort: `steer`/`follow_up`/`prompt` com `streamingBehavior` durante o streaming entram na fila (`queue_update`) e rodam depois como novo run; `prompt` durante streaming **sem** `streamingBehavior` → `success:false`. `abort` para o stream (`stopReason:"aborted"`, `agent_settled {aborted:true}`). |
| `FAIL` | Assistant `stopReason:"error"`, `errorMessage:"provider exploded"`, depois `agent_settled`. |
| `/skill:fake-skill <args>` | Expandido para `[skill:fake-skill] <args>`, persistido como user message e ecoado no texto final. |
| `/fake-template <args>` | Idem com `[template:fake-template] <args>`. |
| `/fake-ext <args>` | Comando de extensão: emite `notify`, responde `disposition:"handled"`, nenhum run. |
| imagens em `images[]` | Aceitas, persistidas como blocos image na user message; texto final ganha `recebi N imagem(ns)`. |

Marcadores combinam onde faz sentido (ex.: `NOTIFY USE_TOOL`, `SLOW` com
tool/ASK atrasa o texto final). Precedência: ASK_* > FAIL >
SUBAGENT_PARALLEL/USE_SUBAGENT > USE_EDIT > USE_TOOL > texto.

`bash` (comando RPC) **não executa nada**: emite `bash_execution_update`
com `fake bash: <cmd>\n`, grava a mensagem `bashExecution` e responde
`exitCode:0`. `get_commands` lista `skill:fake-skill` (skill),
`fake-template` (prompt) e `fake-ext` (extension).

Fechar stdin encerra limpo (espera o run assentar; cancela diálogos de UI
pendentes). `SIGTERM`/`SIGINT` saem na hora.

### Envs

| Env | Efeito |
|---|---|
| `FAKE_PI_NO_MODELS=1` | `get_available_models` retorna `[]`, `get_state` omite `model`, thinking levels = `["off"]`. Para testar o estado "sem modelo configurado". |
| `FAKE_PI_DELAY_MS=<n>` | Delay entre deltas do marcador `SLOW` (default 400). |
| `FAKE_PI_LOG=<path>` | Appenda cada comando recebido (JSON por linha) no arquivo, para asserts. |

### Diferenças conhecidas para o Pi real (de propósito ou simplificação)

- Sem mensagem `system`: o Pi real emite/persiste uma mensagem system no
  primeiro prompt e entries iniciais `model_change`/`thinking_level_change`;
  o fake começa direto no user. `messageCount` após 1 prompt: fake 2, real 3.
- Com `--session-dir` explícito, o fake cria a subpasta `--<cwd>--` dentro
  dele; o Pi real grava o arquivo **direto** no `--session-dir` (verificado
  em `CUSTOM-PROVIDER.md`). Sem `--session-dir`, os dois coincidem
  (`~/.pi/agent/sessions/--<cwd>--/...`).
- Ferramentas nunca executam de verdade; `durationMs` é fixo (1).
- `agentSource` do subagent é `"bundled"`; a extensão de exemplo real usa
  `"user"|"project"|"unknown"`.
- Entry ids são sequenciais (`00000001`, ...) em vez de aleatórios.
- Compactação é instantânea e o resumo é fixo; fila roda um item por vez
  mesmo com `steeringMode:"all"`.

## mock-openai.mjs

```js
import { startMockOpenAI } from "./mock-openai.mjs";
const mock = await startMockOpenAI({ port: 0 });
mock.url;       // "http://127.0.0.1:<porta>/v1"
mock.requests;  // [{method, url, body}] de tudo que chegou
await mock.close();
```

Ou standalone: `node mock-openai.mjs [porta]` (imprime a URL base).

- `GET /v1/models` → lista com `fake-1`.
- `POST /v1/chat/completions` com `stream:true` → SSE
  `chat.completion.chunk` com texto `Olá do mock.` em 3 deltas, usage no
  chunk de finish e chunk final só-de-usage; sem stream → JSON completo.
- Se a última mensagem user contém `USE_TOOL` e ainda não há tool result:
  responde `tool_calls` para `bash {"command":"echo oi"}` (streaming com
  argumentos em 2 deltas). Depois do tool result (role `tool`), responde
  texto final `Ferramenta retornou: <conteúdo>`.
- Usage determinístico `{prompt_tokens:10, completion_tokens:5, total_tokens:15}`.

Para ligar o Pi real neste mock, ver `CUSTOM-PROVIDER.md` (models.json
exato + saída de um teste real ponta a ponta).
