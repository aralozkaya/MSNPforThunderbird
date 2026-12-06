"use strict";

(() => {
  const MAX_HEADER = 8192;
  const MAX_BODY = 16 * 1024 * 1024;
  const hasBody = new Set("ADL GCF MSG NFY NOT PUT RML SDG UBM UBN UBX UUM UUX IPG FQY".split(" "));
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  class FrameDecoder {
    constructor() {
      this.header = [];
      this.frame = null;
      this.used = 0;
    }

    feed(bytes, emit) {
      let offset = 0;
      while (offset < bytes.length) {
        if (this.frame) {
          const take = Math.min(this.frame.payload.length - this.used, bytes.length - offset);
          this.frame.payload.set(bytes.subarray(offset, offset + take), this.used);
          offset += take;
          this.used += take;
          if (this.used === this.frame.payload.length) {
            const frame = this.frame;
            this.frame = null;
            emit(frame);
          }
          continue;
        }
        const byte = bytes[offset++];
        if (byte !== 10) {
          if (this.header.length >= MAX_HEADER) throw new Error("MSNP command line exceeds its size limit.");
          this.header.push(byte);
          continue;
        }
        if (this.header.pop() !== 13) throw new Error("Malformed MSNP command line.");
        const [command, ...args] = decoder.decode(Uint8Array.from(this.header)).split(/ +/);
        this.header.length = 0;
        if (!/^[A-Z0-9]{3}$/.test(command)) throw new Error("Malformed MSNP command.");
        const frame = { command, args, payload: null };
        if (hasBody.has(command)) {
          const length = args.at(-1);
          if (!(["ADL", "RML", "FQY"].includes(command) && length === "OK")) {
            if (!/^\d+$/.test(length) || Number(length) > MAX_BODY) {
              throw new Error("Invalid MSNP payload length.");
            }
            frame.payload = new Uint8Array(Number(length));
          }
        }
        if (frame.payload?.length) {
          this.frame = frame;
          this.used = 0;
        } else {
          emit(frame);
        }
      }
    }
  }

  function binaryString(bytes) {
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
    }
    return parts.join("");
  }

  function encode(command, args, payload) {
    if (!/^[A-Z]{3}$/.test(command) || args.some(arg => !String(arg).length || /[\x00-\x20\x7f]/.test(arg))) {
      throw new Error("Invalid MSNP command argument.");
    }
    if (typeof payload === "string") payload = encoder.encode(payload);
    if (payload != null && (!ArrayBuffer.isView(payload) || payload.BYTES_PER_ELEMENT !== 1 || payload.byteLength > MAX_BODY)) {
      throw new Error("Invalid MSNP payload.");
    }
    const fields = [command, ...args];
    if (payload != null) fields.push(payload.length);
    const header = encoder.encode(fields.join(" ") + "\r\n");
    if (header.length > MAX_HEADER) throw new Error("MSNP command line exceeds its size limit.");
    return binaryString(header) + (payload ? binaryString(payload) : "");
  }

  function parseEndpoint(value, defaultPort) {
    const m = /^(?:\[([^\]]+)\]|([^:\s/]+))(?::(\d+))?$/.exec(value);
    if (!m || /[\s\x00-\x1f\x7f\\/@?#]/.test(m[1] || m[2])) throw new Error("Invalid MSNP server address.");
    const port = Number(m[3] || defaultPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid MSNP server port.");
    return { host: m[1] || m[2], port };
  }

  class Connection {
    constructor({ onFrame, onClose, signal }) {
      this.onFrame = onFrame;
      this.onClose = onClose;
      this.signal = signal;
      this.decoder = new FrameDecoder();
      this.pending = new Map();
      this.sequence = 0;
      this.abort = () => this.close(new Error("Connection cancelled."));
    }

    open(host, port, tls) {
      return new Promise((resolve, reject) => {
        this.rejectOpen = reject;
        if (this.signal?.aborted) return this.abort();
        this.signal?.addEventListener("abort", this.abort, { once: true });
        this.openTimer = setTimeout(() => this.close(new Error("MSNP connection timed out.")), 15000);
        const owner = this;
        const { Socket } = ChromeUtils.importESModule("resource:///modules/socket.sys.mjs");
        const socket = this.socket = {
          __proto__: Socket,
          connectTimeout: 15,
          onConnection() {
            clearTimeout(owner.openTimer);
            owner.rejectOpen = null;
            resolve(owner);
          },
          // Use the binary stream interface because MSNP MIME bodies can contain NUL bytes.
          onDataAvailable(request, stream, offset, count) {
            if (owner.closed) return;
            try {
              const input = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
              input.setInputStream(stream);
              const buffer = new ArrayBuffer(count);
              input.readArrayBuffer(count, buffer);
              owner.decoder.feed(new Uint8Array(buffer), frame => owner.receive(frame));
            } catch (error) {
              owner.close(error);
            }
          },
          onConnectionTimedOut() { owner.close(new Error("MSNP connection timed out.")); },
          onConnectionSecurityError() { owner.close(new Error("MSNP TLS connection failed.")); },
          onConnectionReset() { owner.close(new Error("MSNP connection reset.")); },
          onConnectionClosed() { owner.close(new Error("MSNP server closed the connection.")); },
        };
        try {
          socket.connect(host, port, tls ? ["ssl"] : []);
        } catch (error) {
          this.close(error);
        }
      });
    }

    send(command, args = [], payload = null) {
      if (this.closed || !this.socket?._outputStream) throw new Error("MSNP is disconnected.");
      const data = encode(command, args, payload);
      try {
        // Socket.sendData logs its argument and suppresses write errors. The stream
        // opened by Socket has an unbounded segment count and reports the bytes accepted.
        const written = this.socket._outputStream.write(data, data.length);
        if (written !== data.length) throw new Error("Incomplete MSNP socket write.");
      } catch (error) {
        this.close(error);
        throw error;
      }
    }

    dispatch(command, args = [], payload = null, onError) {
      const id = ++this.sequence;
      if (onError) {
        const timer = setTimeout(() => this.pending.delete(id), 30000);
        this.pending.set(id, { expected: [], reject: onError, timer });
      }
      this.send(command, [id, ...args], payload);
      return id;
    }

    request(command, args = [], payload = null, { timeout = 30000, expected = command } = {}) {
      return new Promise((resolve, reject) => {
        const id = ++this.sequence;
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(command + " response timed out."));
        }, timeout);
        this.pending.set(id, { resolve, reject, expected: [].concat(expected), timer });
        try {
          this.send(command, [id, ...args], payload);
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    }

    receive(frame) {
      const id = Number(frame.args[0]);
      const waiting = this.pending.get(id);
      const failure = /^\d{3}$/.test(frame.command);
      if (waiting && (waiting.expected.includes(frame.command) || failure)) {
        this.pending.delete(id);
        clearTimeout(waiting.timer);
        if (failure) {
          const error = new Error("MSNP server returned error " + frame.command + ".");
          error.code = Number(frame.command);
          waiting.reject(error);
        } else {
          waiting.resolve(frame);
        }
      } else if (!this.closed) {
        this.onFrame?.(frame);
      }
    }

    close(error = new Error("MSNP connection closed.")) {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.openTimer);
      this.signal?.removeEventListener("abort", this.abort);
      for (const waiting of this.pending.values()) {
        clearTimeout(waiting.timer);
        waiting.reject(error);
      }
      this.pending.clear();
      const reject = this.rejectOpen;
      this.rejectOpen = null;
      // Socket marks itself disconnected before its onConnectionClosed callback.
      if (this.socket && (!this.socket.disconnected || this.socket.transport)) {
        this.socket.disconnect();
      }
      if (reject) reject(error);
      else this.onClose?.(error);
    }
  }

  globalThis.MsnpTransport = {
    FrameDecoder, parseEndpoint,
    connect(options) {
      const { host, port, tls = false } = options;
      return new Connection(options).open(host, port, tls);
    },
  };
})();
