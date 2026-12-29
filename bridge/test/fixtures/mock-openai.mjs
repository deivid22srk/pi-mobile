// mock-openai.mjs — servidor HTTP OpenAI-compatível mínimo e determinístico.
//
// Serve para apontar o Pi REAL (via models.json, ver CUSTOM-PROVIDER.md)
// para um provider falso local, sem rede externa nem chave de verdade.
//
// Uso como biblioteca:
//   import { startMockOpenAI } from "./mock-openai.mjs";
//   const mock = await startMockOpenAI({ port: 0 });
//   // mock.url -> "http://127.0.0.1:<porta>/v1"
//   // mock.requests -> [{method, url, body}] de tudo que chegou
//   await mock.close();
//
// Uso standalone:  node mock-openai.mjs [porta]   (imprime a URL base)
//
// Comportamento:
//   GET  /v1/models            -> lista com fake-1
//   POST /v1/chat/completions  -> texto "Olá do mock." (stream SSE ou JSON)
//     - se a última mensagem user contém "USE_TOOL" e ainda não há tool
//       result na conversa: responde tool_calls bash {"command":"echo oi"}
//     - se já há tool result (role "tool"): responde texto final
//       "Ferramenta retornou: <conteúdo do tool result, trim>"
//   Usage determinístico {prompt_tokens:10, completion_tokens:5, total:15}
//   nos chunks finais do stream e no JSON sem stream.

import http from "node:http";
import { pathToFileURL } from "node:url";

const MODEL_ID = "fake-1";
const CREATED = 1733234401; // fixo: respostas determinísticas
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const TEXT_CHUNKS = ["Olá ", "do ", "mock."];

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  return "";
}

function decide(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const lastTool = [...messages].reverse().find((m) => m.role === "tool");
  const userText = lastUser ? textOfContent(lastUser.content) : "";
  if (userText.includes("USE_TOOL")) {
    if (lastTool) {
      const toolText = textOfContent(lastTool.content).trim();
      return { kind: "text", text: `Ferramenta retornou: ${toolText}` };
    }
    const tools = Array.isArray(body?.tools) ? body.tools : [];
    const toolName =
      tools.find((t) => t?.function?.name === "bash")?.function?.name ||
      tools[0]?.function?.name ||
      "bash";
    return {
      kind: "tool",
      toolName,
      arguments: JSON.stringify({ command: "echo oi" }),
    };
  }
  return { kind: "text", text: TEXT_CHUNKS.join("") };
}

function chunkText(text) {
  if (text === TEXT_CHUNKS.join("")) return [...TEXT_CHUNKS];
  const third = Math.ceil(text.length / 3);
  return [text.slice(0, third), text.slice(third, third * 2), text.slice(third * 2)].filter(
    (c) => c !== "",
  );
}

export async function startMockOpenAI({ port = 0, host = "127.0.0.1" } = {}) {
  const requests = [];
  let completionCounter = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${host}`);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }
      }
      requests.push({ method: req.method, url: url.pathname, body });

      const sendJson = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };

      if (req.method === "GET" && url.pathname === "/v1/models") {
        sendJson(200, {
          object: "list",
          data: [
            { id: MODEL_ID, object: "model", created: CREATED, owned_by: "fake" },
          ],
        });
        return;
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        sendJson(200, { ok: true, model: MODEL_ID });
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        sendJson(404, {
          error: { message: `Not found: ${req.method} ${url.pathname}`, type: "not_found" },
        });
        return;
      }
      if (!body || !Array.isArray(body.messages)) {
        sendJson(400, {
          error: { message: "Expected JSON body with messages[]", type: "invalid_request" },
        });
        return;
      }

      completionCounter += 1;
      const id = `chatcmpl-fake-${completionCounter}`;
      const model = typeof body.model === "string" ? body.model : MODEL_ID;
      const decision = decide(body);
      const finishReason = decision.kind === "tool" ? "tool_calls" : "stop";

      if (!body.stream) {
        const message =
          decision.kind === "tool"
            ? {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_fake_1",
                    type: "function",
                    function: { name: decision.toolName, arguments: decision.arguments },
                  },
                ],
              }
            : { role: "assistant", content: decision.text };
        sendJson(200, {
          id,
          object: "chat.completion",
          created: CREATED,
          model,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { ...USAGE },
        });
        return;
      }

      // Streaming SSE no formato chat.completion.chunk.
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const sendChunk = (delta, finish = null, usage = undefined) => {
        const chunk = {
          id,
          object: "chat.completion.chunk",
          created: CREATED,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        };
        if (usage) chunk.usage = usage;
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };
      sendChunk({ role: "assistant", content: "" });
      if (decision.kind === "tool") {
        sendChunk({
          tool_calls: [
            {
              index: 0,
              id: "call_fake_1",
              type: "function",
              function: { name: decision.toolName, arguments: "" },
            },
          ],
        });
        const mid = Math.ceil(decision.arguments.length / 2);
        sendChunk({
          tool_calls: [
            { index: 0, function: { arguments: decision.arguments.slice(0, mid) } },
          ],
        });
        sendChunk({
          tool_calls: [
            { index: 0, function: { arguments: decision.arguments.slice(mid) } },
          ],
        });
      } else {
        for (const piece of chunkText(decision.text)) sendChunk({ content: piece });
      }
      sendChunk({}, finishReason, { ...USAGE });
      // Chunk final só de usage (choices vazio), como a OpenAI faz com
      // stream_options.include_usage — parsers que param no finish_reason
      // já receberam o usage no chunk anterior.
      res.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: CREATED,
          model,
          choices: [],
          usage: { ...USAGE },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  return {
    url: `http://${host}:${actualPort}/v1`,
    port: actualPort,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// Standalone: node mock-openai.mjs [porta]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number.parseInt(process.argv[2] ?? "0", 10) || 0;
  const mock = await startMockOpenAI({ port });
  process.stdout.write(`mock-openai ouvindo em ${mock.url}\n`);
}
