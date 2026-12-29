# pi-mobile-bridge

Ponte entre o app **Pi Mobile** (Android) e o **Pi** ([pi.dev](https://pi.dev),
`@earendil-works/pi-coding-agent`) rodando na sua máquina ou servidor.

O Pi não tem servidor HTTP: ele fala RPC JSONL por stdin/stdout
(`pi --mode rpc`). A ponte roda no host do Pi, expõe HTTP+SSE na raiz da
origem para o app (o mesmo contrato wire que o app espera de um servidor de
agente), e dirige **um processo `pi --mode rpc` por sessão ativa** por trás.

## Requisitos

- Node.js **>= 22.19**
- Pi instalado e logado num provedor de modelo:
  ```sh
  npm install -g @earendil-works/pi-coding-agent
  pi            # /login para autenticar um provedor
  ```
  Sem modelo configurado no Pi, o app conecta mas o catálogo vem vazio e o
  prompt falha com o erro do Pi — login é sempre no host, nunca pelo celular.
- Zero dependências de runtime da ponte (só `node:*`).

## Uso

```sh
# na pasta do projeto que você quer abrir no celular:
pi-mobile-bridge
```

Ao subir, a ponte imprime as URLs (LAN/Tailscale), um **código/link de
pareamento de uso único** (expira em ~10 min) e o JSON de pareamento.
No app Pi Mobile, escaneie/cole o link ou o JSON. Para um código novo a
qualquer hora — inclusive com a ponte já rodando em outro terminal:

```sh
pi-mobile-bridge --pair
```

Conexão manual também funciona: URL da ponte, username **`pi`** e a senha
entregue pelo pareamento (o token persistente da ponte). A ponte aceita
qualquer username e valida só a senha; `pi` é o hint que o app mostra.

### Opções principais

| Opção | Default | O que faz |
|---|---|---|
| `--host` | `0.0.0.0` | bind (LAN/Tailscale) |
| `--port` | `49374` | porta HTTP |
| `--pi-bin` | `pi` | binário do Pi (env `PI_BIN`) |
| `--cwd` | pasta atual | pasta padrão das sessões novas |
| `--agent-dir` | `~/.pi/agent` | agent dir do Pi |
| `--session-dir` | `<agent-dir>/sessions` | sessões do Pi |
| `--state-dir` | `<agent-dir>/pi-mobile-bridge` | token/estado da ponte |
| `--password` | — | senha extra aceita no Basic (env `PI_BRIDGE_PASSWORD`) |
| `--approve` / `--no-approve` | (trust do Pi) | repassa ao Pi |
| `--extension` | — | extensão extra do Pi |
| `--no-pair` | — | não gera código ao subir |

Variáveis de ambiente equivalentes: `PI_BRIDGE_HOST`, `PI_BRIDGE_PORT`,
`PI_BRIDGE_PASSWORD`, `PI_BRIDGE_STATE_DIR`, `PI_CODING_AGENT_DIR`,
`PI_CODING_AGENT_SESSION_DIR`.

## Conectar pelo celular

- **Mesma rede Wi-Fi:** use a URL LAN impressa (`http://192.168.x.x:49374`).
- **Fora de casa:** Tailscale (ou outra VPN) no host e no celular; use a URL
  `100.x.y.z` impressa. Não exponha a ponte direto na internet.
- O app só aceita HTTP puro em rede privada/loopback/CGNAT (Tailscale),
  `.local` e nomes internos — por desenho do app.

## Segurança — leia

**Quem alcança a ponte e pareia executa código nesta máquina** (ferramentas
do Pi, incluindo bash). Trate o token como senha de shell:

- Rode só em LAN confiável ou VPN/Tailscale. Nunca faça port-forward público.
- O token persiste em `<state-dir>/credentials.json` (permissão `0600`);
  o código de pareamento é de uso único, expira em ~10 min e só o hash dele
  fica em disco.
- Toda rota exige HTTP Basic (senha = token ou `--password`), inclusive o
  stream de eventos. O único endpoint sem auth é o resgate do pareamento.
- `fs/read`/`fs/find` são restritos à pasta da sessão (sem path traversal,
  symlink incluído) e upload só escreve dentro do diretório temporário.
  `fs/list` navega pastas do host para o seletor de pasta do app — quem está
  autenticado já tem, via ferramentas do Pi, acesso equivalente ao host.
- Logs da ponte não contêm token nem conteúdo de mensagens.
- Agentes de projeto (`.pi/agents`) são prompts controlados pelo repositório;
  a extensão de subagente pede confirmação antes de rodá-los (vira
  permissão no app).

## O que funciona

- Sessões do Pi listadas do disco (inclusive as criadas na TUI), busca,
  paginação, criar/retomar/renomear/arquivar/fork/mover/apagar.
- Prompt com streaming ao vivo (texto, reasoning, tool calls), imagens,
  arquivos, menções `@arquivo`, `@agente` e skills; fila steer/queue com
  inbox editável; interrupt; compactação; troca de modelo e thinking level;
  slash commands de extensões/templates/skills; pergunta lateral (generate).
- **Subagentes visíveis**: a ponte carrega uma extensão `subagent` empacotada
  (agentes `scout`, `planner`, `worker`, `reviewer`; os seus em
  `~/.pi/agent/agents` e `.pi/agents` têm precedência). Cada subagente vira
  uma **sessão filha** no app, com transcript próprio, ao vivo e depois de
  reiniciar a ponte (reconstruída do resultado persistido na sessão pai).
- Permissões e perguntas de extensões (`extension_ui_request` do Pi) viram
  o dock de permissão/form do app.
- Catálogo de modelos/providers/comandos/skills/agentes vindo do Pi;
  shells de bash e jobs de subagente no painel de background; export JSON.

## Limitações honestas

- **Subagente é somente leitura**: o processo filho do Pi é efêmero
  (`--no-session`); dá para ver o transcript, não para mandar prompt nele.
  Prompt na filha retorna erro explicando isso.
- **Revert** guarda o marcador (a UI oferece desfazer), mas não restaura
  arquivos nem apaga mensagens do contexto do Pi.
- **Goal, push, voz do servidor, client-MCP, integrações/OAuth e MCP pelo
  app** não existem no Pi: a ponte responde a degradação desenhada do
  contrato (goal vazio, push 404, listas vazias). Login de provedor e MCP
  são configurados no host (`pi`, `/login`, `models.json`).
- `setStatus`/`setWidget`/`setTitle`/`set_editor_text` de extensões não têm
  equivalente no app e são ignorados com segurança; `notify` vira aviso no
  transcript.
- Trocar de agente aplica o system prompt do agente no próximo processo da
  sessão (com o turno em andamento, vale do próximo turno em diante).
- Sem QR code no terminal: a ponte imprime link/JSON/código para colar.
- Uma ponte por host; sessões simultâneas = um processo Pi por sessão ativa.

## Desenvolvimento

```sh
npm test   # node --test test/*.test.mjs  (infra, projeção, e2e com Pi falso, Pi real sem modelo e com mock)
```

Os testes e2e usam um Pi falso determinístico (`test/fixtures/fake-pi.mjs`)
que fala RPC JSONL de verdade e grava arquivos de sessão no formato real.
