# Extensão `subagent` (ponte Pi Mobile)

Adaptação da extensão de exemplo oficial `subagent` do Pi
(`earendil-works/pi`, `packages/coding-agent/examples/extensions/subagent`,
MIT — ver [NOTICE](./NOTICE)) para a ponte Pi Mobile.

Ela registra a ferramenta **`subagent`**, que delega tarefas a subagentes
especializados, cada um em um processo `pi` separado com janela de contexto
isolada. É a partir do `details` dessa ferramenta que a ponte materializa as
sessões filhas virtuais exibidas no app (subagentes aninhados visíveis).

## Estrutura

```
subagent/
├── README.md     # este arquivo
├── NOTICE        # atribuição e texto da licença MIT do Pi
├── index.ts      # a extensão (entry point)
├── agents.ts     # descoberta de agentes (bundled/user/project)
└── agents/       # agentes empacotados (cópias oficiais, sem alteração)
    ├── scout.md      # reconhecimento rápido, contexto comprimido
    ├── planner.md    # planos de implementação (só leitura)
    ├── reviewer.md   # revisão de código
    └── worker.md     # uso geral (capacidades completas)
```

Os arquivos em `agents/` são cópias byte a byte dos oficiais. Atenção: eles
fixam modelos no frontmatter (`claude-haiku-4-5` / `claude-sonnet-4-5`); se
o provider configurado não tiver esses modelos, sobrescreva o agente (ver
abaixo) removendo/ajustando `model:` — sem `model`, o filho herda o modelo e
o thinking level da sessão que despachou.

## Como a ponte carrega

A ponte inicia o Pi passando o caminho absoluto deste `index.ts`:

```bash
pi --mode rpc --extension <...>/bridge/extensions/subagent/index.ts
```

Os agentes empacotados são resolvidos relativos ao arquivo da extensão
(`./agents`), então funcionam de qualquer diretório de instalação, sem o
usuário precisar copiar nada para `~/.pi/agent/agents`.

## Modos da ferramenta

| Modo     | Parâmetro                                          | Descrição                                        |
|----------|----------------------------------------------------|--------------------------------------------------|
| Single   | `{ agent, task }`                                  | Um agente, uma tarefa                            |
| Parallel | `{ tasks: [...] }`                                 | Vários agentes concorrentes (máx. 8, 4 por vez)  |
| Chain    | `{ chain: [...] }`                                 | Sequencial, com placeholder `{previous}`         |

Parâmetros opcionais: `agentScope` (`"user"` default, `"project"`,
`"both"`), `confirmProjectAgents` (default `true`) e `cwd` (por tarefa ou
no modo single).

Cada filho roda como
`pi --mode json -p --no-session [--model <m>] [--thinking <level>]
[--tools <lista>] [--append-system-prompt <tmpfile>] "Task: <task>"`.
Abort do pai envia SIGTERM ao filho e escala para SIGKILL após 5 s. A saída
para o modelo é limitada (single/chain: 50 KB/2000 linhas; parallel: 50 KB
por tarefa); o transcript completo fica no `details`.

## Descoberta de agentes e precedência

Definições são markdown com frontmatter YAML
(`name`, `description`, `tools?`, `model?`) e corpo = system prompt.
Locais, da maior para a menor precedência (mesmo nome):

1. **project** — `.pi/agents/*.md` mais próximo do `cwd` da tarefa; só
   participa quando `agentScope` inclui project (`"project"` ou `"both"`).
2. **user** — `~/.pi/agent/agents/*.md`; participa com `"user"` (default)
   ou `"both"`.
3. **bundled** — `./agents/*.md` desta extensão; **sempre disponível como
   fallback**, qualquer que seja o `agentScope`.

Ou seja: `scout`/`planner`/`worker`/`reviewer` funcionam sem instalar nada,
e qualquer definição do usuário ou do projeto com o mesmo nome sobrescreve
a empacotada — nada do usuário é apagado ou sombreado. A origem aparece em
`details.results[].agentSource` (`"bundled" | "user" | "project" |
"unknown"`).

### Como o usuário sobrescreve um agente

Criar `~/.pi/agent/agents/scout.md` (ou `.pi/agents/scout.md` no projeto,
com `agentScope: "both"`) com o mesmo `name:` no frontmatter. Exemplo:

```markdown
---
name: scout
description: Meu scout
tools: read, grep, find, ls
---

System prompt customizado aqui.
```

## `details` e a sessão filha virtual

`tool_execution_update` (partialResult substituindo o anterior, a cada
`message_end` do filho) e o resultado final carregam:

```ts
interface SubagentDetails {
  mode: "single" | "parallel" | "chain";
  results: SingleResult[];
  isError: boolean;
}
interface SingleResult {
  agent: string;
  agentSource: "user" | "project" | "bundled" | "unknown";
  task: string;
  step?: number;               // chain
  status: "pending" | "running" | "completed" | "failed" | "aborted";
  exitCode: number | null;
  terminationSignal?: string;
  messages: Message[];         // transcript completo do filho
  stderr: string;
  usage: { input, output, cacheRead, cacheWrite, cost, contextTokens, turns };
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  // Adições Pi Mobile (details é livre; o Pi ignora campos extras):
  startedAt: number;           // epoch ms
  endedAt?: number;            // epoch ms; ausente enquanto pending/running
  cwd: string;                 // diretório efetivo do processo filho
}
```

Semântica dos tempos: em resultados que nunca começaram (agente
desconhecido, abort antes de spawnar), `startedAt == endedAt`. Em
placeholders `pending` do modo parallel, `startedAt` é o instante do
despacho e é substituído pelo início real do filho quando ele começa.

## Aninhamento (subagente chamando subagente)

Por padrão o processo filho **não** recebe esta extensão — igual ao oficial —
para não haver recursão sem limite. Para permitir aninhamento, defina
`PI_MOBILE_SUBAGENT_NESTED=1` no ambiente do Pi pai: a extensão passa
`--extension <este index.ts>` ao filho. A variável é herdada, então níveis
mais profundos também aninham; **não há limite de profundidade embutido** —
o controle é de quem despacha (modelo/usuário/ponte).

## Segurança

- **Agentes de projeto são prompts controlados pelo repositório**: um
  `.pi/agents/*.md` pode instruir o modelo a ler arquivos, rodar bash etc.
  Por isso o default é `agentScope: "user"` (projeto fora; só user +
  bundled). Ao habilitar project, a ferramenta pede confirmação interativa
  antes de rodar agente de projeto (`ctx.ui.confirm`, que em RPC vira
  `extension_ui_request`), salvo quando a sessão já reporta o projeto como
  confiável e os agentes vêm do `.pi/agents` dessa sessão; agentes vindos
  de outro `cwd` continuam pedindo confirmação. `confirmProjectAgents:
  false` desliga a confirmação — só para repositórios confiáveis.
- Agentes bundled e de user são código/prompt de quem instalou a ponte ou
  do próprio usuário; mesmo assim, `worker` tem capacidades completas e
  `scout`/`reviewer` têm `bash` (o prompt do reviewer manda usar só
  comandos de leitura, mas isso é instrução ao modelo, não sandbox).
- O system prompt do agente vai para um arquivo temporário `0600` apagado
  ao fim da execução, como no oficial.

## Limitações

- **Filho efêmero**: `--no-session` — não grava arquivo de sessão, não tem
  `parentSession`, não é retomável e não aceita prompt novo. O transcript
  só existe dentro do `details`; é dele que a ponte materializa a filha
  virtual (somente leitura).
- **Update por mensagem, não por token**: os deltas de streaming do filho
  não são repassados; `tool_execution_update` sai a cada `message_end` do
  filho (user/assistant/toolResult).
- Usage dos filhos aparece no `details`, mas não entra nos totais da sessão
  pai.
- Parallel: máx. 8 tarefas, 4 concorrentes. Caps de saída como acima; o
  `details` guarda o completo e pode ficar grande (cuidado de memória ao
  renderizar `results[].messages`).
- Agentes são resolvidos a partir do `cwd` efetivo de cada tarefa no início
  da chamada; `cwd` relativo resolve a partir do cwd da sessão.
