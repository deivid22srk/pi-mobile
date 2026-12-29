// events.mjs — hub SSE da ponte. Frame: `data: {"id","type","created","data"}\n\n`.
// NUNCA inclui _tag (no envelope ele mata o stream do app — WIRE-CONTRACT).
// Zero dependências (só node:*).
import { isPlainObject, nowMs, randomId } from "./util.mjs";

const MAX_FRAME_BYTES = 8 * 1024 * 1024; // frame maior que isso é descartado (conta em .dropped)
const MAX_CLIENTS = 32; // teto de streams simultâneos (app usa >=2)
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024; // cliente lento além disso é derrubado

export class EventHub {
  constructor({ heartbeatMs = 15000 } = {}) {
    this.heartbeatMs = heartbeatMs;
    this.dropped = 0;
    this._clients = new Set();
    this._heartbeatTimer = null;
    this._closed = false;
  }

  get size() {
    return this._clients.size;
  }

  /**
   * Registra uma resposta HTTP como cliente SSE: headers, frame
   * server.connected IMEDIATO (watchdog do app: primeira linha em 4,5s) e
   * remoção automática no close. Retorna o res.
   */
  subscribe(res) {
    if (!this._closed && this._clients.size >= MAX_CLIENTS) {
      try {
        res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
        res.end(JSON.stringify({ _tag: "TooManyStreamsError", message: "Too many event streams" }));
      } catch { /* já encerrado */ }
      return res;
    }
    if (this._closed) {
      try {
        res.end();
      } catch {
        // já encerrado
      }
      return res;
    }
    // Frames SSE são pequenos e urgentes: sem Nagle segurando delta.
    res.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const client = { res };
    this._clients.add(client);
    const remove = () => this._removeClient(client);
    res.on?.("close", remove);
    res.on?.("error", remove);
    this._writeFrame(client, this._frame("server.connected", {}));
    this._ensureHeartbeat();
    return res;
  }

  /**
   * Envia um evento a todos os clientes. Retorna quantos receberam.
   * Frame > 8MiB não é enviado e incrementa .dropped.
   */
  emit(type, data) {
    if (this._closed) return 0;
    const frame = this._frame(type, data);
    if (frame === null) {
      this.dropped += 1;
      return 0;
    }
    let delivered = 0;
    for (const client of [...this._clients]) {
      if (this._writeFrame(client, frame)) delivered += 1;
    }
    return delivered;
  }

  /** Encerra todos os clientes e o heartbeat. Idempotente. */
  close() {
    if (this._closed) return;
    this._closed = true;
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const client of [...this._clients]) {
      try {
        client.res.end();
      } catch {
        // já encerrado
      }
    }
    this._clients.clear();
  }

  // -- internos -------------------------------------------------------------

  _frame(type, data) {
    let payload = data ?? {};
    if (isPlainObject(payload) && "_tag" in payload) {
      // _tag dentro de data também é proibido pelo contrato da ponte.
      const { _tag, ...rest } = payload;
      payload = rest;
    }
    const json = JSON.stringify({
      id: randomId("evt"),
      type,
      created: nowMs(),
      data: payload,
    });
    // Atalho: utf8 usa no máximo 4 bytes/char; frame pequeno dispensa a varredura.
    if (json.length * 4 > MAX_FRAME_BYTES && Buffer.byteLength(json, "utf8") > MAX_FRAME_BYTES) return null;
    return `data: ${json}\n\n`;
  }

  _writeFrame(client, frame) {
    if (frame === null) return false;
    try {
      if (client.res.writableEnded || client.res.destroyed) {
        this._removeClient(client);
        return false;
      }
      // Backpressure: cliente que não drena não acumula frames sem teto.
      if ((client.res.writableLength ?? 0) > MAX_BUFFERED_BYTES) {
        this._removeClient(client);
        try { client.res.destroy?.(); } catch { /* já encerrado */ }
        return false;
      }
      client.res.write(frame);
      return true;
    } catch {
      this._removeClient(client);
      return false;
    }
  }

  _removeClient(client) {
    if (!this._clients.delete(client)) return;
    if (this._clients.size === 0 && this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _ensureHeartbeat() {
    if (this._heartbeatTimer || !(this.heartbeatMs > 0)) return;
    this._heartbeatTimer = setInterval(() => {
      for (const client of [...this._clients]) {
        this._writeFrame(client, ": heartbeat\n\n");
      }
    }, this.heartbeatMs);
    this._heartbeatTimer.unref?.();
  }
}
