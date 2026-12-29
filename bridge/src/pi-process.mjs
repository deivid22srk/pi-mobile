// pi-process.mjs — um processo `pi --mode rpc` filho: framing JSONL estrito
// só-LF, correlação de comandos por id, roteamento de eventos/extension-ui.
// Zero dependências (só node:*). Nunca usar readline: ele quebra em U+2028/29,
// que são válidos dentro de strings JSON (PI-PROTOCOL.md §2.2).
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";

import { truncate } from "./util.mjs";

const LF = 0x0a;
const CR = 0x0d;
const STDERR_RING_LINES = 50;
const PROTOCOL_ERROR_LINE_MAX = 500;

function deadError(command) {
  const err = new Error("Pi process is not running");
  err.code = "PI_DEAD";
  if (command !== undefined) err.command = command;
  return err;
}

/**
 * Eventos emitidos:
 * - "event" (record): qualquer registro stdout que não é response conhecida
 *   nem extension_ui_request (inclui bash_execution_update, que tem id mas é
 *   evento — o roteamento é por type, nunca por presença de id).
 * - "extension-ui" (record): extension_ui_request.
 * - "protocol-error" ({line}): linha stdout que não é JSON válido (truncada).
 * - "exit" ({code, signal, error?}): uma única vez.
 */
export class PiProcess extends EventEmitter {
  constructor({ bin, args = [], cwd, env = {}, onStderr } = {}) {
    super();
    if (!bin) throw new Error("PiProcess requires {bin}");
    this.bin = bin;
    this.args = [...args];
    this.cwd = cwd;
    this.env = { ...env };
    this.onStderr = typeof onStderr === "function" ? onStderr : null;

    this._child = null;
    this._exited = false;
    this.exitInfo = null;
    this._pending = new Map(); // id -> {resolve, reject, timer, command}
    this._counter = 0;
    this._stdoutChunks = [];
    this._stdoutBytes = 0;
    this._stderrChunks = [];
    this._stderrBytes = 0;
    this._stderrRing = [];
    this._writeQueue = [];
    this._writeBlocked = false;
    this._shutdownPromise = null;
    this._exitWaiters = [];
  }

  get alive() {
    return this._child !== null && !this._exited;
  }

  get pid() {
    return this._child?.pid ?? null;
  }

  /** Últimas ~50 linhas de stderr (array de strings, mais antiga primeiro). */
  stderrTail() {
    return [...this._stderrRing];
  }

  start() {
    if (this._child) return this;
    const env = { ...process.env, ...this.env };
    // Nunca vazar a senha/token da ponte para o processo do Pi (e suas tools).
    delete env.PI_BRIDGE_PASSWORD;
    const child = spawn(this.bin, this.args, {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this._child = child;

    child.stdout.on("data", (chunk) => this._onStdout(chunk));
    child.stdout.on("end", () => this._flushStdoutTail());
    child.stderr.on("data", (chunk) => this._onStderr(chunk));
    child.stderr.on("end", () => this._flushStderrTail());
    // EPIPE etc. no stdin: a morte do processo é tratada via exit/error.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      // Falha de spawn (ex.: binário inexistente): 'exit' pode não vir.
      if (child.pid === undefined) {
        this._finalizeExit({ code: null, signal: null, error });
      } else {
        this._spawnError = error;
      }
    });
    // 'close' (não 'exit'): espera stdio drenar, sem perder o tail de stdout.
    child.on("close", (code, signal) => {
      this._finalizeExit({ code, signal, ...(this._spawnError ? { error: this._spawnError } : {}) });
    });
    return this;
  }

  /**
   * Envia um comando RPC e resolve com o `data` da response de mesmo id.
   * success:false -> reject Error com .piError (string) e .command.
   * Timeout -> reject code "PI_TIMEOUT" (resposta tardia é ignorada).
   * Processo morto -> reject code "PI_DEAD".
   */
  command(type, fields = {}, { timeoutMs = 30000 } = {}) {
    if (!this.alive) return Promise.reject(deadError(type));
    this._counter += 1;
    const id = `cmd_${this._counter}_${randomBytes(6).toString("hex")}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) {
          const err = new Error(`Pi command timed out after ${timeoutMs}ms: ${type}`);
          err.code = "PI_TIMEOUT";
          err.command = type;
          reject(err);
        }
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(id, { resolve, reject, timer, command: type });
      // id/type depois dos fields: fields nunca sobrescrevem a correlação.
      const queued = this._writeLine(`${JSON.stringify({ ...fields, id, type })}\n`);
      if (!queued) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(deadError(type));
      }
    });
  }

  /** Escrita crua sem id (extension_ui_response). Retorna false se morto. */
  send(record) {
    if (!this.alive) return false;
    return this._writeLine(`${JSON.stringify(record)}\n`);
  }

  /**
   * Encerramento ordenado e idempotente: fecha stdin (o Pi espera o trabalho
   * pendente), espera graceMs, SIGTERM, espera graceMs, SIGKILL.
   */
  shutdown({ graceMs = 3000 } = {}) {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shutdownPromise = (async () => {
      if (!this._child || this._exited) return this.exitInfo;
      try {
        this._child.stdin.end();
      } catch {
        // stdin já fechado
      }
      if (await this._waitExit(graceMs)) return this.exitInfo;
      this._signal("SIGTERM");
      if (await this._waitExit(graceMs)) return this.exitInfo;
      this._signal("SIGKILL");
      await this._waitExit(1000);
      return this.exitInfo;
    })();
    return this._shutdownPromise;
  }

  // -- internos -------------------------------------------------------------

  _signal(signal) {
    try {
      this._child?.kill(signal);
    } catch {
      // já morto
    }
  }

  _waitExit(ms) {
    if (this._exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const idx = this._exitWaiters.indexOf(waiter);
        if (idx !== -1) this._exitWaiters.splice(idx, 1);
        resolve(false);
      }, ms);
      this._exitWaiters.push(waiter);
    });
  }

  _finalizeExit(info) {
    if (this._exited) return;
    this._exited = true;
    this.exitInfo = info;
    this._flushStdoutTail();
    this._flushStderrTail();
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(deadError(pending.command));
    }
    this._pending.clear();
    this._writeQueue.length = 0;
    const waiters = this._exitWaiters.splice(0);
    for (const waiter of waiters) waiter();
    this.emit("exit", info);
  }

  /** Fila de escrita com backpressure básico (write()==false -> espera drain). */
  _writeLine(line) {
    if (!this.alive || !this._child.stdin.writable) return false;
    this._writeQueue.push(line);
    this._pumpWrites();
    return true;
  }

  _pumpWrites() {
    if (this._writeBlocked || !this._child) return;
    const stdin = this._child.stdin;
    while (this._writeQueue.length > 0) {
      const line = this._writeQueue.shift();
      let accepted;
      try {
        accepted = stdin.write(line);
      } catch {
        this._writeQueue.length = 0;
        return;
      }
      if (!accepted) {
        this._writeBlocked = true;
        stdin.once("drain", () => {
          this._writeBlocked = false;
          this._pumpWrites();
        });
        return;
      }
    }
  }

  // Acumula chunks sem Buffer.concat por chunk (linha grande em vários
  // chunks viraria cópia quadrática); concat só quando um LF aparece.
  _pushChunk(kind, chunk, maxBytes) {
    const chunks = this[`_${kind}Chunks`];
    chunks.push(chunk);
    this[`_${kind}Bytes`] += chunk.length;
    if (!chunk.includes(LF)) {
      // Linha sem LF acima do teto: descarta em vez de crescer sem fim.
      if (this[`_${kind}Bytes`] > maxBytes) {
        chunks.length = 0;
        this[`_${kind}Bytes`] = 0;
      }
      return null;
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, this[`_${kind}Bytes`]);
    chunks.length = 0;
    this[`_${kind}Bytes`] = 0;
    return buf;
  }

  _onStdout(chunk) {
    const buf = this._pushChunk("stdout", chunk, 32 * 1024 * 1024);
    if (!buf) return;
    let start = 0;
    let idx;
    while ((idx = buf.indexOf(LF, start)) !== -1) {
      this._handleStdoutLine(buf.subarray(start, idx));
      start = idx + 1;
    }
    if (start < buf.length) {
      const rest = buf.subarray(start);
      this._stdoutChunks.push(rest);
      this._stdoutBytes = rest.length;
    }
  }

  _flushStdoutTail() {
    if (this._stdoutBytes === 0) return;
    const tail = this._stdoutChunks.length === 1
      ? this._stdoutChunks[0]
      : Buffer.concat(this._stdoutChunks, this._stdoutBytes);
    this._stdoutChunks = [];
    this._stdoutBytes = 0;
    this._handleStdoutLine(tail);
  }

  _handleStdoutLine(lineBytes) {
    let bytes = lineBytes;
    if (bytes.length > 0 && bytes[bytes.length - 1] === CR) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const line = bytes.toString("utf8");
    if (line.trim().length === 0) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      this.emit("protocol-error", { line: truncate(line, PROTOCOL_ERROR_LINE_MAX) });
      return;
    }
    if (record === null || typeof record !== "object") {
      this.emit("protocol-error", { line: truncate(line, PROTOCOL_ERROR_LINE_MAX) });
      return;
    }
    this._route(record);
  }

  _route(record) {
    if (record.type === "response") {
      const pending =
        record.id !== undefined && record.id !== null
          ? this._pending.get(record.id)
          : undefined;
      if (pending) {
        this._pending.delete(record.id);
        clearTimeout(pending.timer);
        if (record.success === false) {
          const message =
            typeof record.error === "string" && record.error
              ? record.error
              : `Pi command failed: ${pending.command}`;
          const err = new Error(message);
          err.code = "PI_COMMAND_ERROR";
          err.piError = typeof record.error === "string" ? record.error : message;
          err.command = typeof record.command === "string" ? record.command : pending.command;
          pending.reject(err);
        } else {
          pending.resolve(record.data);
        }
        return;
      }
      // Response com id desconhecido (ex.: tardia após timeout): ignorada.
      // Sem id (ex.: erro de parse do Pi): vira evento para diagnóstico.
      if (record.id === undefined || record.id === null) {
        this.emit("event", record);
      }
      return;
    }
    if (record.type === "extension_ui_request") {
      this.emit("extension-ui", record);
      return;
    }
    this.emit("event", record);
  }

  _onStderr(chunk) {
    const buf = this._pushChunk("stderr", chunk, 1024 * 1024);
    if (!buf) return;
    let start = 0;
    let idx;
    while ((idx = buf.indexOf(LF, start)) !== -1) {
      this._handleStderrLine(buf.subarray(start, idx));
      start = idx + 1;
    }
    if (start < buf.length) {
      const rest = buf.subarray(start);
      this._stderrChunks.push(rest);
      this._stderrBytes = rest.length;
    }
  }

  _flushStderrTail() {
    if (this._stderrBytes === 0) return;
    const tail = this._stderrChunks.length === 1
      ? this._stderrChunks[0]
      : Buffer.concat(this._stderrChunks, this._stderrBytes);
    this._stderrChunks = [];
    this._stderrBytes = 0;
    this._handleStderrLine(tail);
  }

  _handleStderrLine(lineBytes) {
    let bytes = lineBytes;
    if (bytes.length > 0 && bytes[bytes.length - 1] === CR) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const line = bytes.toString("utf8");
    this._stderrRing.push(line);
    if (this._stderrRing.length > STDERR_RING_LINES) this._stderrRing.shift();
    if (this.onStderr) {
      try {
        this.onStderr(line);
      } catch {
        // callback de log nunca derruba o protocolo
      }
    }
  }
}
