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
import { MAX_PROVIDER_KEYS, generateProxyToken } from "./provider-proxy.mjs";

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
  // Várias chaves: uma por linha em body.key (app junta a lista assim);
  // failover entre elas é do proxy local (provider-proxy.mjs).
  const rawKeys = [
    ...(typeof body?.key === "string" ? body.key.split(/\r?\n/) : []),
    ...(typeof answer.keys === "string" ? answer.keys.split(/\r?\n/) : []),
  ].map((k) => k.trim()).filter(Boolean);
  const keys = [...new Set(rawKeys)];
  if (keys.length > MAX_PROVIDER_KEYS) {
    throw authError(`Chaves demais (máx. ${MAX_PROVIDER_KEYS} por provedor).`);
  }
  for (const key of keys) {
    if (key.length > 500) {
      throw authError("Uma das chaves de API é longa demais (máx. 500 caracteres).");
    }
  }
  return { name, baseUrl, modelIds, api: apiRaw, keys };
}

export class CustomProviderStore {
  constructor(agentDir, { keyStore = null, proxyPort = () => 0 } = {}) {
    this.agentDir = agentDir;
    this.modelsPath = join(agentDir, "models.json");
    this.keyStore = keyStore; // ProviderKeyStore: chaves reais do failover
    this.proxyPort = proxyPort; // porta atual da ponte (baseUrl do proxy)
    this._chain = Promise.resolve(); // serializa mutações
  }

  /** Payload da integração p/ GET /api/integration (sem nenhuma chave). */
  async integrationPayload() {
    const providers = await this._listCustomProviders().catch(() => []);
    const connections = [];
    for (const p of providers) {
      const keyCount = this.keyStore
        ? await this.keyStore.keyCount(p.id).catch(() => 0)
        : 0;
      connections.push({
        type: "credential",
        id: credentialIdForProvider(p.id),
        label: p.name,
        method: "key",
        // Só a contagem: app mostra "N chaves (failover)" sem ver valores.
        ...(keyCount > 0 ? { experimental: { keyCount } } : {}),
      });
    }
    return {
      id: CUSTOM_PROVIDER_INTEGRATION_ID,
      name: "Provedor personalizado",
      connections,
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
          description: "Nome exibido no seletor de modelos. Na etapa da chave dá p/ adicionar várias chaves (failover automático); provedor local sem chave (Ollama, LM Studio): digite local.",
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
      // Failover: 2+ chaves (ou provedor já migrado) vão p/ o proxy local;
      // models.json guarda só o token dummy e a URL loopback da ponte.
      // 1 chave nova continua direta (Pi CLI fora da ponte segue usando).
      // Arquivo de chaves corrompido bloqueia qualquer connect: sem saber
      // se há entrada migrada, conectar direto reteria chaves em silêncio.
      await this.keyStore?.assertHealthy();
      const realKeys = input.keys.filter((k) => k !== LOCAL_PROVIDER_DUMMY_KEY);
      const existingEntry = this.keyStore
        ? await this.keyStore.get(providerId).catch(() => null)
        : null;
      if (realKeys.length >= 2 && !this.keyStore) {
        throw authError("Failover de chaves indisponível nesta ponte.", 500);
      }
      const useProxy = this.keyStore !== null
        && realKeys.length > 0
        && (realKeys.length >= 2 || existingEntry !== null);
      let baseUrl = input.baseUrl;
      let apiKey = realKeys.length > 0
        ? escapeLiteralApiKey(realKeys[0])
        : LOCAL_PROVIDER_DUMMY_KEY;
      if (useProxy) {
        const port = this.proxyPort();
        if (!port) {
          throw authError("A ponte está sem porta fixa; reinicie com --port p/ usar várias chaves.", 500);
        }
        const token = existingEntry?.token ?? generateProxyToken();
        await this.keyStore.set(providerId, {
          baseUrl: input.baseUrl, api: input.api, token, keys: realKeys,
        });
        baseUrl = `http://127.0.0.1:${port}/proxy/${providerId}`;
        apiKey = token;
      } else if (existingEntry && this.keyStore) {
        // Sem chave real (local): sai do proxy, chaves reais apagadas.
        // Com 1 chave real e já migrado, continua no proxy (token estável).
        await this.keyStore.delete(providerId);
      }
      providers[providerId] = {
        ...existing, // campos desconhecidos do provedor sobrevivem
        name: input.name,
        baseUrl,
        api: input.api,
        apiKey,
        models,
      };
      try {
        await this._writeModelsDoc(doc);
      } catch (err) {
        // Compensa: sem models.json novo, entrada de chaves não fica órfã
        // nem some deixando o provedor apontando p/ proxy sem chaves.
        if (this.keyStore && (useProxy || existingEntry)) {
          if (existingEntry) await this.keyStore.set(providerId, existingEntry).catch(() => {});
          else await this.keyStore.delete(providerId).catch(() => {});
        }
        throw err;
      }
      return { providerId };
    });
  }

  /**
   * Porta da ponte mudou entre reinícios: reescreve a baseUrl loopback dos
   * provedores migrados p/ a porta atual (senão o Pi chama porta morta).
   */
  async reconcileProxyPort() {
    const port = this.proxyPort();
    if (!port || !this.keyStore) return 0;
    return this._mutate(async () => {
      const ids = await this.keyStore.ids().catch(() => []);
      if (ids.length === 0) return 0;
      let doc;
      try {
        doc = await this._readModelsDoc();
      } catch {
        return 0; // models.json corrompido: não toca
      }
      let changed = 0;
      for (const id of ids) {
        const provider = doc.providers[id];
        if (!isPlainObject(provider)) continue;
        const wanted = `http://127.0.0.1:${port}/proxy/${id}`;
        if (provider.baseUrl !== wanted) {
          provider.baseUrl = wanted;
          changed += 1;
        }
      }
      if (changed > 0) await this._writeModelsDoc(doc);
      return changed;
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
      // Chaves primeiro: se apagar falhar, provedor segue listado e o
      // usuário tenta de novo — nunca sobra relay órfão sem dono no app.
      const snapshot = this.keyStore
        ? await this.keyStore.get(providerId).catch(() => null)
        : null;
      await this.keyStore?.delete(providerId);
      delete doc.providers[providerId];
      try {
        await this._writeModelsDoc(doc);
      } catch (err) {
        // Compensa: escrita falhou, chaves voltam (usuário não redigita).
        if (snapshot && this.keyStore) {
          await this.keyStore.set(providerId, snapshot).catch(() => {});
        }
        throw err;
      }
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
