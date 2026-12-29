# Pi real → mock OpenAI local via models.json

Como apontar o **Pi real** (1.12.0) para o `mock-openai.mjs` desta pasta,
sem rede externa e sem chave de verdade. Testado de verdade em 2026-12-29
(saída resumida no fim): prompt de texto e prompt com tool call `bash`
executada pelo Pi real, tudo contra o mock local.

## O que a documentação oficial diz

Fontes: `docs/models.md` e `docs/custom-provider.md` do pacote
`@earendil-works/pi-coding-agent` (em
`~/workspace/pi-mobile/pi-runtime/node_modules/@earendil-works/pi-coding-agent/docs/`),
mais `docs/models-configuration.md` para os campos/defaults.

- Endpoint compatível com API já suportada vai em `models.json`, sem
  extensão: "Use `models.json` when an endpoint speaks an API Pi already
  supports. This includes most Ollama, LM Studio, vLLM, SGLang, and proxy
  deployments." (`models.md`, "Configure a compatible endpoint"). O
  `custom-provider.md` reforça: "If the service already speaks a supported
  API, configure it in `models.json` instead."
- O exemplo oficial é exatamente o nosso caso (servidor local, chave
  dummy): provider com `baseUrl`, `api: "openai-completions"`,
  `apiKey: "ollama"` e `models: [{ "id": ... }]`; "The dummy key makes the
  model available to Pi; Ollama ignores it." (`models.md`). Sem chave
  resolvível o modelo carrega mas não aparece como disponível
  (`models.md`, "A model does not appear") — por isso a `apiKey` dummy é
  obrigatória mesmo o mock ignorando autenticação.
- `models.json` mora no agent dir (`~/.pi/agent/models.json`, ou o dir de
  `--agent-dir`/`PI_CODING_AGENT_DIR`).
- Campos do modelo (`models-configuration.md`): só `id` é obrigatório;
  defaults `input:["text"]`, `reasoning:false`, `contextWindow:128000`,
  `maxTokens:16384`. `cost.*` é "USD per million tokens". Declaramos tudo
  explicitamente para o modelo do mock ser idêntico ao `fake/fake-1` do
  `fake-pi.mjs` (reasoning ligado, imagem, 128k/8192, custo 1/2/0.1/0.2).

## models.json exato

`<agentDir>/models.json`, com `<porta>` = porta do mock
(`mock.url` já inclui o `/v1`):

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "fake": {
      "baseUrl": "http://127.0.0.1:<porta>/v1",
      "api": "openai-completions",
      "apiKey": "fake-key",
      "models": [
        {
          "id": "fake-1",
          "name": "Fake One",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 128000,
          "maxTokens": 8192,
          "cost": { "input": 1, "output": 2, "cacheRead": 0.1, "cacheWrite": 0.2 }
        }
      ]
    }
  }
}
```

Provider id `fake` + modelo `fake-1` de propósito: é o mesmo par que o
`fake-pi.mjs` anuncia, então a ponte pode spawnar fake ou real com os
mesmos `--provider fake --model fake-1`.

## Como rodar

```bash
# 1. sobe o mock (imprime a URL base com a porta)
node mock-openai.mjs 0
# -> mock-openai ouvindo em http://127.0.0.1:43957/v1

# 2. agent dir temporário com o models.json acima (baseUrl = URL do mock)
mkdir -p /tmp/pi-agent && $EDITOR /tmp/pi-agent/models.json

# 3. Pi real em modo RPC contra o mock
PI_OFFLINE=1 pi --mode rpc \
  --provider fake --model fake-1 \
  --agent-dir /tmp/pi-agent \
  --session-dir /tmp/pi-sessions \
  --no-approve
```

`PI_OFFLINE=1` desliga os pedidos de rede de startup ao pi.dev (checagem
de versão e refresh do catálogo de modelos — `docs/environment-variables.md`),
para o teste ser hermético. Em código, o padrão é: `startMockOpenAI({port:0})`,
escrever o `models.json` com `baseUrl: mock.url` num agent dir temporário e
spawnar o `pi` como acima.

## Teste real executado (2026-12-29, Pi 1.12.0, Node v24.22.1)

Driver: sobe o mock em porta efêmera, cria agent dir temporário com o
`models.json` acima, spawna o Pi real `--mode rpc`, manda `get_state`,
`get_available_models`, prompt `oi`, prompt `USE_TOOL`,
`get_session_stats`, `get_messages`, fecha stdin. Saída resumida (eventos
na ordem; deltas e usage abreviados):

```
mock url: http://127.0.0.1:43957/v1
get_state.model: {"id":"fake-1","name":"Fake One","provider":"fake",
  "baseUrl":"http://127.0.0.1:43957/v1","input":["text","image"],
  "cost":{"input":1,"output":2,"cacheRead":0.1,"cacheWrite":0.2},
  "api":"openai-completions","reasoning":true,
  "contextWindow":128000,"maxTokens":8192}
get_available_models: ["fake/fake-1"]

--- prompt 'oi' ---
response prompt ok=true started
agent_start / turn_start
message_start, message_end system
message_start, message_end user "oi"
message_start assistant
message_update text_start, text_delta "Olá ", "do ", "mock.", text_end
message_end assistant stop "Olá do mock."
turn_end / agent_end / agent_settled

--- prompt 'USE_TOOL' ---
response prompt ok=true started
agent_start / turn_start
message_end user "USE_TOOL"
message_update toolcall_start, toolcall_delta x3, toolcall_end
message_end assistant toolUse
tool_execution_start bash {"command":"echo oi"}
tool_execution_update bash x2
tool_execution_end bash [{"type":"text","text":"oi\n"}]   <- bash REAL executado
message_start/end toolResult "oi\n"
turn_end / turn_start
text_delta "Ferramen" "ta retor" "nou: oi"
message_end assistant stop "Ferramenta retornou: oi"
turn_end / agent_end / agent_settled

get_session_stats: {userMessages:2, assistantMessages:3, toolCalls:1,
  toolResults:1, totalMessages:7,
  tokens:{input:30, output:15, cacheRead:0, cacheWrite:0, total:45},
  cost:0.00006, contextUsage:{tokens:15, contextWindow:128000, percent:0.0117}}
get_messages roles: system,user,assistant,user,assistant,toolResult,assistant

mock requests:
  POST /v1/chat/completions model=fake-1 stream=true roles=[system,user]
       tools=[read,bash,edit,write] reasoning_effort=medium
  POST /v1/chat/completions ... roles=[system,user,assistant,user]
  POST /v1/chat/completions ... roles=[system,user,assistant,user,assistant,tool]

session file: <sessionDir>/2026-12-29T09-47-44-627Z_<uuid>.jsonl
  session, model_change, thinking_level_change,
  message system, message user, message assistant, message user,
  message assistant, message toolResult, message assistant
pi exit: 0
```

Observações que importam para a ponte:

- **Funciona ponta a ponta**: streaming SSE do mock vira
  `message_update`/`text_delta` no RPC; `tool_calls` do mock vira
  toolCall, o Pi **executa o bash de verdade** e manda o tool result de
  volta ao mock na chamada seguinte. Usage do mock (10/5 por chamada)
  entra nas estatísticas e o custo é calculado do `cost` do models.json
  (3 chamadas × usage = input 30/output 15, custo US$ 0,00006).
- Como o modelo declara `reasoning:true`, o Pi manda
  `reasoning_effort:"medium"` (thinking level padrão) no corpo
  OpenAI-compatível; o mock ignora. Tools padrão enviadas:
  `read,bash,edit,write`.
- `get_available_models` lista **só** `fake/fake-1`: providers built-in
  sem auth não aparecem como disponíveis.
- Com `--session-dir` explícito, o Pi real grava o arquivo da sessão
  **direto** nesse diretório (sem a subpasta `--<cwd>--` do layout padrão
  `~/.pi/agent/sessions/--<cwd>--/`). O `fake-pi.mjs` mantém a subpasta
  também com `--session-dir` (spec da fixture; diferença documentada no
  README) — quem lista sessões varrendo disco deve aceitar os dois layouts
  ou usar o `sessionFile` do `get_state`.
- O Pi real persiste mensagem `system` e entries iniciais
  `model_change`/`thinking_level_change` antes do primeiro user; o fake
  não (diferença documentada no README).
- Compatibilidade cruzada verificada à parte: o Pi real abriu uma sessão
  criada pelo `fake-pi.mjs` via `--session <arquivo>` e leu as mensagens
  (`user,assistant`, `messageCount:2`); o fake abriu a sessão criada pelo
  Pi real neste teste, leu as 7 mensagens (incl. `system`) e continuou a
  conversa com um prompt novo.
