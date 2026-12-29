// custom-providers.mjs — provedor personalizado pelo app (Connections).
//
// O app anuncia/consome integrações no contrato wire (WIRE-CONTRACT §5):
// a ponte anuncia UMA integração ("Provedor personalizado", método
// type:"key" com form) e cada provedor gravado em <agentDir>/models.json
// vira uma "connection" type:"credential" method:"key". Conectar grava/
// mescla no models.json do Pi (formato docs/models-configuration.md);
// remover apaga o provedor; renomear troca o `name`.
//
// Segurança:
//  - a apiKey NUNCA é logada nem devolvida em GET (connections só têm
//    id/label/method);
//  - models.json é escrito atomicamente com 0600 (contém chaves);
//  - chave começando com "$" ou "!" é escapada ($$ / $!) para o Pi gravar
//    o literal em vez de interpolar variável de ambiente ou EXECUTAR um
//    comando ("!command" no models.json roda no host em request time);
//  - models.json existente corrompido nunca é sobrescrito: conectar falha
//    com erro honesto e o arquivo do usuário fica intacto;
//  - provedores built-in do Pi (override em models.json, ex. baseUrl de
//    proxy) não são listados nem removíveis pelo app — só ids customizados.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { HttpError, base64urlDecode, base64urlEncode, isPlainObject } from "./util.mjs";

export const CUSTOM_PROVIDER_INTEGRATION_ID = "pi-custom-provider";
export const CUSTOM_PROVIDER_APIS = Object.freeze([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);

// Chave dummy p/ provedor local sem chave (Ollama/LM Studio): sem apiKey
// resolvível o Pi carrega o modelo mas NÃO o lista como disponível
// (docs/models.md, "The dummy key makes the model available to Pi").
export const LOCAL_PROVIDER_DUMMY_KEY = "local";

// IDs built-in conhecidos do Pi (docs/providers.md). Slug igual a um deles
// mudaria o provedor built-in em vez de criar um customizado, então o slug
// ganha sufixo. Lista aproximada de propósito: id novo do Pi que falte aqui
// só colide se o usuário nomear o provedor exatamente igual a ele.
const BUILTIN_PROVIDER_IDS = new Set([
  "anthropic", "ant-ling", "openai", "openai-codex", "azure-openai-responses",
  "deepseek", "nvidia", "google", "google-vertex", "github-copilot", "mistral",
  "groq", "cerebras", "xai", "openrouter", "vercel-ai-gateway", "zai",
  "zai-coding-cn", "opencode", "opencode-go", "radius", "typesafe",
  "huggingface", "fireworks", "together", "baseten", "kimi-coding", "meta",
  "minimax", "minimax-cn", "moonshotai", "moonshotai-cn", "amazon-bedrock",
  "qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn", "xiaomi", "xiaomi-token-plan-cn",
  "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp",
]);

function authError(message, status = 400) {
  return new HttpError(status, "InvalidRequestError", message, {
    kind: "integration_authorization",
  });
}

/** Slug estável a partir do nome: minúsculas, sem acento, [a-z0-9-]. */
export function slugifyProviderName(name) {
  const slug = String(name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "provedor";
}

const CREDENTIAL_PREFIX = "custom-provider.";

/** credentialID wire de um provider id (base64url: qualquer id vira path-safe). */
export function credentialIdForProvider(providerId) {
  return CREDENTIAL_PREFIX + base64urlEncode(String(providerId));
}

/** Inverso de credentialIdForProvider; id estranho -> null. */
export function providerIdFromCredentialId(credentialId) {
  if (typeof credentialId !== "string" || !credentialId.startsWith(CREDENTIAL_PREFIX)) return null;
  const encoded = credentialId.slice(CREDENTIAL_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const decoded = base64urlDecode(encoded).toString("utf8");
  // Round-trip estrito: base64url inválido/forjado não vira provider id.
  if (!decoded || credentialIdForProvider(decoded) !== credentialId) return null;
  return decoded;
}

function escapeLiteralApiKey(key) {
  // Pi interpola $VAR/${VAR} em qualquer posição e executa !comando no
  // início; "$$" é $ literal e "$!" é ! literal (resolve-config-value).
  const escaped = key.replaceAll("$", () => "$$"); // função: "$$" como replacement seria só "$"
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

function validateConnectInput(body) {
  const answer = isPlainObject(body?.answer) ? body.answer : {};
  const name = typeof answer.name === "string" ? answer.name.trim() : "";
  if (!name) throw authError("Informe o nome do provedor.");
  if (name.length > 80) throw authError("O nome do provedor é longo demais (máx. 80 caracteres).");

  const baseUrlRaw = typeof answer.baseUrl === "string" ? answer.baseUrl.trim() : "";
  let url;
  try {
    url = new URL(baseUrlRaw);
  } catch {
    throw authError("A URL base não é válida. Exemplo: https://api.exemplo.com/v1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw authError("A URL base precisa começar com http:// ou https://.");
  }
  if (url.username || url.password) {
    throw authError("Não coloque usuário/senha na URL base; use o campo da chave de API.");
  }
  if (url.search || url.hash) {
    throw authError("A URL base não pode ter query (?...) nem fragmento (#...). Exemplo: https://api.exemplo.com/v1");
  }
  const baseUrl = baseUrlRaw.replace(/\/+$/, "");

  const modelsRaw = typeof answer.models === "string" ? answer.models : "";
  const modelIds = [...new Set(modelsRaw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean))];
  if (modelIds.length === 0) {
    throw authError("Informe pelo menos um ID de modelo (vários separados por vírgula).");
  }
  if (modelIds.length > 50) throw authError("Modelos demais (máx. 50 por provedor).");
  for (const id of modelIds) {
    if (id.length > 200 || /\s/.test(id)) {
      throw authError(`ID de modelo inválido: "${id}". Use o ID exato que a API espera, sem espaços.`);
    }
  }

  const apiRaw = typeof answer.api === "string" && answer.api.trim() !== ""
    ? answer.api.trim()
    : "openai-completions";
  if (!CUSTOM_PROVIDER_APIS.includes(apiRaw)) {
    throw authError(`Tipo de API não suportado: "${apiRaw}". Use um de: ${CUSTOM_PROVIDER_APIS.join(", ")}.`);
  }

  // O app exige chave não vazia na tela; a ponte aceita vazia também
  // (provedor local) e grava a dummy — ver LOCAL_PROVIDER_DUMMY_KEY.
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  return { name, baseUrl, modelIds, api: apiRaw, key };
}

export class CustomProviderStore {
  constructor(agentDir) {
    this.agentDir = agentDir;
    this.modelsPath = join(agentDir, "models.json");
    this._chain = Promise.resolve(); // serializa mutações
  }

  /** Payload da integração p/ GET /api/integration (sem nenhuma chave). */
  async integrationPayload() {
    const providers = await this._listCustomProviders().catch(() => []);
    return {
      id: CUSTOM_PROVIDER_INTEGRATION_ID,
      name: "Provedor personalizado",
      connections: providers.map((p) => ({
        type: "credential",
        id: credentialIdForProvider(p.id),
        label: p.name,
        method: "key",
      })),
      methods: [this._keyMethod()],
    };
  }

  _keyMethod() {
    return {
      type: "key",
      form: [
        {
          key: "name",
          type: "string",
          title: "Nome do provedor",
          description: "Nome exibido no seletor de modelos. Na etapa da chave, provedor local sem chave (Ollama, LM Studio): digite local.",
          placeholder: "Meu provedor",
          required: true,
        },
        {
          key: "baseUrl",
          type: "string",
          title: "URL base da API",
          description: "Endereço da API compatível, geralmente terminando em /v1.",
          placeholder: "https://api.exemplo.com/v1",
          required: true,
        },
        {
          key: "models",
          type: "string",
          title: "ID do modelo",
          description: "O ID exato que a API espera. Vários modelos: separe por vírgula.",
          placeholder: "modelo-1, modelo-2",
          required: true,
        },
        {
          key: "api",
          type: "string",
          title: "Tipo de API",
          description: "Quase todo provedor compatível usa OpenAI Chat Completions.",
          required: true,
          default: "openai-completions",
          options: [
            { value: "openai-completions", label: "OpenAI Chat Completions", description: "Padrão p/ Ollama, LM Studio, OpenRouter e afins" },
            { value: "openai-responses", label: "OpenAI Responses" },
            { value: "anthropic-messages", label: "Anthropic Messages" },
            { value: "google-generative-ai", label: "Google Generative AI" },
          ],
        },
      ],
    };
  }

  /** POST connect/key: valida, mescla no models.json, retorna {providerId}. */
  async connect(body) {
    const input = validateConnectInput(body);
    return this._mutate(async () => {
      const doc = await this._readModelsDoc();
      const providers = doc.providers;
      const providerId = this._resolveProviderId(providers, input.name);
      const existing = isPlainObject(providers[providerId]) ? providers[providerId] : {};
      const existingModels = Array.isArray(existing.models) ? existing.models : [];
      const models = input.modelIds.map((id) => {
        const prev = existingModels.find((m) => isPlainObject(m) && m.id === id);
        // Preserva campos que o usuário ajustou no host (contextWindow,
        // reasoning, cost...) ao reconectar o mesmo modelo.
        return {
          ...(prev ?? {}),
          id,
          name: typeof prev?.name === "string" && prev.name !== "" ? prev.name : id,
          cost: isPlainObject(prev?.cost)
            ? prev.cost
            : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      });
      providers[providerId] = {
        ...existing, // campos desconhecidos do provedor sobrevivem
        name: input.name,
        baseUrl: input.baseUrl,
        api: input.api,
        apiKey: input.key ? escapeLiteralApiKey(input.key) : LOCAL_PROVIDER_DUMMY_KEY,
        models,
      };
      await this._writeModelsDoc(doc);
      return { providerId };
    });
  }

  /** DELETE credential: remove o provedor. Retorna providerId removido. */
  async remove(credentialId) {
    const providerId = this._requireCustomProviderId(credentialId);
    return this._mutate(async () => {
      const doc = await this._readModelsDoc();
      if (!isPlainObject(doc.providers[providerId])) {
        throw authError("Provedor não encontrado (já removido?).", 404);
      }
      delete doc.providers[providerId];
      await this._writeModelsDoc(doc);
      return { providerId };
    });
  }

  /** PATCH credential {label}: renomeia o `name` (id fica estável). */
  async rename(credentialId, label) {
    const providerId = this._requireCustomProviderId(credentialId);
    const name = typeof label === "string" ? label.trim() : "";
    if (!name) throw authError("Informe o novo nome do provedor.");
    if (name.length > 80) throw authError("O nome do provedor é longo demais (máx. 80 caracteres).");
    return this._mutate(async () => {
      const doc = await this._readModelsDoc();
      const existing = doc.providers[providerId];
      if (!isPlainObject(existing)) {
        throw authError("Provedor não encontrado (já removido?).", 404);
      }
      const clash = Object.entries(doc.providers).some(
        ([id, p]) => id !== providerId && isPlainObject(p) && p.name === name,
      );
      if (clash) {
        throw authError(`Já existe um provedor chamado "${name}". Escolha outro nome.`);
      }
      doc.providers[providerId] = { ...existing, name };
      await this._writeModelsDoc(doc);
      return { providerId };
    });
  }

  /**
   * POST activate: provedor customizado já está ativo no Pi assim que entra
   * no models.json (todos coexistem; não há "conta ativa" única) — no-op
   * honesto p/ credencial existente, 404 p/ desconhecida.
   */
  async activate(credentialId) {
    const providerId = this._requireCustomProviderId(credentialId);
    const providers = await this._listCustomProviders();
    if (!providers.some((p) => p.id === providerId)) {
      throw authError("Provedor não encontrado (já removido?).", 404);
    }
    return { providerId };
  }

  // -- internos -------------------------------------------------------------

  _requireCustomProviderId(credentialId) {
    const providerId = providerIdFromCredentialId(credentialId);
    if (!providerId || BUILTIN_PROVIDER_IDS.has(providerId)) {
      throw authError("Credencial desconhecida nesta ponte.", 404);
    }
    return providerId;
  }

  _resolveProviderId(providers, name) {
    // Reconectar o mesmo nome atualiza o provedor existente (mesmo que o
    // id tenha ganhado sufixo numa colisão anterior).
    for (const [id, provider] of Object.entries(providers)) {
      if (BUILTIN_PROVIDER_IDS.has(id)) continue;
      if (isPlainObject(provider)
        && typeof provider.name === "string"
        && provider.name.trim().toLowerCase() === name.toLowerCase()) {
        return id;
      }
    }
    const base = slugifyProviderName(name);
    let candidate = base;
    for (let n = 2; BUILTIN_PROVIDER_IDS.has(candidate) || candidate in providers; n += 1) {
      candidate = `${base}-${n}`;
    }
    return candidate;
  }

  /**
   * Modelos dos provedores personalizados direto do models.json. O catálogo
   * da ponte mescla isto com o get_available_models do Pi: se o Pi não
   * listar (versão/ambiente), o modelo que o usuário acabou de adicionar
   * pelo app aparece no seletor mesmo assim.
   */
  async catalogModels() {
    let doc;
    try {
      doc = await this._readModelsDoc();
    } catch {
      return [];
    }
    const out = [];
    for (const [providerId, provider] of Object.entries(doc.providers)) {
      if (BUILTIN_PROVIDER_IDS.has(providerId) || !isPlainObject(provider)) continue;
      const models = Array.isArray(provider.models) ? provider.models : [];
      for (const model of models) {
        if (!isPlainObject(model) || typeof model.id !== "string" || model.id === "") continue;
        if (model.type !== undefined && model.type !== "chat") continue;
        out.push({
          id: model.id,
          name: typeof model.name === "string" && model.name !== "" ? model.name : model.id,
          provider: providerId,
          providerName: typeof provider.name === "string" && provider.name.trim() !== ""
            ? provider.name.trim()
            : providerId,
          contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : undefined,
          reasoning: model.reasoning === true,
          input: Array.isArray(model.input) ? model.input : undefined,
        });
      }
    }
    return out;
  }

  async _listCustomProviders() {
    let doc;
    try {
      doc = await this._readModelsDoc();
    } catch {
      return []; // models.json corrompido não derruba GET /api/integration
    }
    return Object.entries(doc.providers)
      .filter(([id, provider]) => !BUILTIN_PROVIDER_IDS.has(id) && isPlainObject(provider))
      .map(([id, provider]) => ({
        id,
        name: typeof provider.name === "string" && provider.name.trim() !== ""
          ? provider.name.trim()
          : id,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Lê models.json preservando tudo. Ausente -> documento novo com $schema.
   * Corrompido/forma errada -> erro (nunca sobrescrever o arquivo do usuário).
   */
  async _readModelsDoc() {
    let raw;
    try {
      raw = await readFile(this.modelsPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { $schema: "https://pi.dev/schemas/models.schema.json", providers: {} };
      }
      throw authError("Não consegui ler o models.json no host do Pi.", 500);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw authError("O models.json no host do Pi está com JSON inválido; corrija-o no host antes de adicionar provedores pelo app.");
    }
    if (!isPlainObject(parsed)) {
      throw authError("O models.json no host do Pi não é um objeto JSON; corrija-o no host antes de adicionar provedores pelo app.");
    }
    if (parsed.providers !== undefined && !isPlainObject(parsed.providers)) {
      throw authError("O campo providers do models.json no host do Pi não é um objeto; corrija-o no host antes de adicionar provedores pelo app.");
    }
    if (!isPlainObject(parsed.providers)) parsed.providers = {};
    return parsed;
  }

  /** Escrita atômica (tmp no mesmo dir + rename) com 0600: contém chaves. */
  async _writeModelsDoc(doc) {
    const dir = dirname(this.modelsPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.models.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, this.modelsPath);
    await chmod(this.modelsPath, 0o600).catch(() => {});
  }

  _mutate(fn) {
    const run = () => fn();
    const result = this._chain.then(run, run);
    this._chain = result.catch(() => {});
    return result;
  }
}
