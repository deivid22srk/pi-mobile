#!/usr/bin/env node
// Pi falso p/ testes de packages: `install|remove <source>` mexe no
// settings.json do PI_CODING_AGENT_DIR e registra argv (JSON por linha) em
// FAKE_PI_CLI_LOG. `--mode rpc` responde o mínimo p/ o catálogo da ponte
// não travar (modelos/comandos vazios).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_PI_CLI_LOG) {
  appendFileSync(process.env.FAKE_PI_CLI_LOG, `${JSON.stringify(args)}\n`);
}

if (args.includes("--mode")) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let cmd;
      try { cmd = JSON.parse(line); } catch { continue; }
      const data = cmd.type === "get_available_models" ? { models: [] }
        : cmd.type === "get_commands" ? { commands: [] }
        : {};
      process.stdout.write(`${JSON.stringify({ type: "response", command: cmd.type, id: cmd.id, success: true, data })}\n`);
    }
  });
} else if (args[0] === "install" || args[0] === "remove") {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  mkdirSync(agentDir, { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  let settings = {};
  try { settings = JSON.parse(readFileSync(settingsPath, "utf8")); } catch { /* novo */ }
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  const source = args[1];
  if (args[0] === "install") {
    if (!packages.includes(source)) packages.push(source);
    console.log(`Installed ${source}`);
  } else {
    settings.packages = packages.filter((p) => p !== source);
    console.log(`Removed ${source}`);
    writeFileSync(settingsPath, JSON.stringify(settings));
    process.exit(0);
  }
  settings.packages = packages;
  writeFileSync(settingsPath, JSON.stringify(settings));
} else if (args[0] === "list") {
  console.log("User packages:");
} else {
  console.error(`unknown command ${args[0] ?? ""}`);
  process.exit(1);
}
