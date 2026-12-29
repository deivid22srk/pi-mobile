// pi-packages.test.mjs — validação de source, instalados, catálogo npm
// (fetch injetado, sem rede) e install/remove com Pi falso registrando argv.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  PiPackageStore,
  packageDisplayName,
  validatePackageSource,
} from "../src/pi-packages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(HERE, "fixtures", "fake-pi-cli.mjs");

async function tempStore(t, { fetchImpl } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-packages-test-"));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  const logPath = join(root, "argv.log");
  process.env.FAKE_PI_CLI_LOG = logPath;
  t.after(() => { delete process.env.FAKE_PI_CLI_LOG; });
  const store = new PiPackageStore(
    { agentDir, sessionDir: join(agentDir, "sessions"), defaultCwd: root, piBin: FAKE_CLI },
    fetchImpl ? { fetchImpl } : {},
  );
  return { root, agentDir, logPath, store };
}

test("validatePackageSource: aceita npm/git/https/local, recusa flag e injeção", () => {
  for (const ok of [
    "npm:pi-subagents",
    "npm:@scope/pi-tools@1.2.3",
    "npm:pi-web-access@^2.0.0",
    "git:github.com/usuario/repo",
    "git:github.com/usuario/repo@v1",
    "https://github.com/usuario/repo",
    "https://github.com/usuario/repo.git",
    "./meu-pacote",
    "../meu-pacote",
    "/home/user/pacote",
  ]) {
    assert.equal(validatePackageSource(ok), ok, ok);
  }
  for (const bad of [
    "", "   ", "-l", "--local", "-e", "npm:pacote; rm -rf /",
    "npm:pacote && curl evil", "npm:$(whoami)", "npm:`id`",
    "npm:pacote|tee", "git:github.com/u/r;id", "https://x.com/a b",
    "pacote-solto", "npm:", "npm:@scope/", "npm:UPPER", "ftp://x.com/a/b",
    "https://user:pass@github.com/u/r", "https://github.com/u/r?x=1", "https://github.com/u/r#frag",
    "npm:pacote\nid", "./a b", "https://github.com/so-um",
  ]) {
    assert.throws(() => validatePackageSource(bad), /package|Source|Nome|Versão|URL|Caminho/i, bad);
  }
  assert.equal(packageDisplayName("npm:@scope/pi-tools@1.0.0"), "@scope/pi-tools");
  assert.equal(packageDisplayName("git:github.com/u/repo@v1"), "repo");
  assert.equal(packageDisplayName("./meu-pacote"), "meu-pacote");
});

test("listInstalled: lê settings.json (string e objeto), ausente = vazio", async (t) => {
  const { agentDir, store } = await tempStore(t);
  assert.deepEqual(await store.listInstalled(), []);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    packages: [
      "npm:pi-subagents",
      { source: "git:github.com/u/repo@v2", skills: [] },
      { semSource: true },
      42,
    ],
    outroCampo: true,
  }));
  assert.deepEqual(await store.listInstalled(), [
    { source: "npm:pi-subagents", name: "pi-subagents", scope: "personal" },
    { source: "git:github.com/u/repo@v2", name: "repo", scope: "personal" },
  ]);
});

test("searchCatalog: filtra keyword pi-package, cacheia, offline é 502 honesto", async (t) => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    assert.match(String(url), /keywords%3Api-package/);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        objects: [
          { package: { name: "pi-subagents", version: "1.0.0", description: "Subagentes", keywords: ["pi-package"], date: "2026-01-01", links: { npm: "https://npmjs.com/package/pi-subagents" } } },
          { package: { name: "sem-keyword", version: "2.0.0", description: "x", keywords: ["outra"] } },
          { package: { name: "nome inválido!", keywords: ["pi-package"] } },
        ],
      }),
    };
  };
  const { store } = await tempStore(t, { fetchImpl });
  const first = await store.searchCatalog("");
  assert.deepEqual(first.map((p) => p.name), ["pi-subagents"]);
  assert.equal(first[0].source, "npm:pi-subagents");
  await store.searchCatalog("");
  assert.equal(calls, 1, "segunda busca vem do cache");

  const offline = new PiPackageStore(
    { agentDir: "/tmp", sessionDir: "/tmp", defaultCwd: "/tmp", piBin: "pi" },
    { fetchImpl: async () => { throw new Error("ENOTFOUND"); } },
  );
  await assert.rejects(() => offline.searchCatalog("x"), (err) => err.status === 502);
});

test("install/remove: argv sem shell p/ o Pi, settings atualizado, source inválido nem spawna", async (t) => {
  const { agentDir, logPath, store } = await tempStore(t);
  const installed = await store.install("npm:pi-subagents");
  assert.equal(installed.source, "npm:pi-subagents");
  assert.match(installed.output, /Installed/);
  assert.deepEqual((await store.listInstalled()).map((p) => p.source), ["npm:pi-subagents"]);

  await assert.rejects(() => store.install("npm:x; rm -rf /"), /caracteres/);
  await assert.rejects(() => store.remove("--local"), /flag/);

  const removed = await store.remove("npm:pi-subagents");
  assert.match(removed.output, /Removed/);
  assert.deepEqual(await store.listInstalled(), []);

  const argv = (await readFile(logPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(argv, [["install", "npm:pi-subagents"], ["remove", "npm:pi-subagents"]],
    "só os dois comandos válidos spawnaram, argv exato sem shell");
  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.deepEqual(settings.packages, []);
});
