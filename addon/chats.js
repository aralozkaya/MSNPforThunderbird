"use strict";

(() => {
  const encode = text => new TextEncoder().encode(text);
  const decode = bytes => new TextDecoder().decode(bytes);
  const MAX_FRAME = 1664;
  const CHUNK_SIZE = 1202;
  const MAX_CHUNKS = 64;
  const TEXT_HEADERS = "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n" +
    "X-MMS-IM-Format: FN=Segoe%20UI; EF=; CO=0; CS=1; PF=0\r\n";

  function email(value) {
    const name = String(value ?? "").toLowerCase();
    if (!/^[^@;\s\x00-\x1f\x7f]+@[^@;\s\x00-\x1f\x7f]+$/u.test(name)) {
      throw new Error("Invalid Messenger address.");
    }
    return name;
  }

  function joinBytes(parts) {
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let position = 0;
    for (const part of parts) {
      result.set(part, position);
      position += part.length;
    }
    return result;
  }

  function parseMime(bytes) {
    if (!bytes) return null;
    let i = 0;
    for (; i + 3 < bytes.length; i++) {
      if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) break;
    }
    if (i + 3 >= bytes.length) return null;
    const headers = new Map();
    for (const line of decode(bytes.subarray(0, i)).replace(/\r\n[ \t]+/g, " ").split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
    return {headers, body: bytes.subarray(i + 4)};
  }

  function textFrames(text, uuid) {
    const body = encode(text);
    const header = encode(TEXT_HEADERS + "\r\n");
    if (body.length + header.length <= MAX_FRAME) return [joinBytes([header, body])];
    const total = Math.ceil(body.length / CHUNK_SIZE);
    if (total > MAX_CHUNKS) throw new Error("Message exceeds the switchboard size limit.");
    const messageId = "Message-ID: {" + uuid().toUpperCase().replace(/[{}]/g, "") + "}\r\n";
    return Array.from({length: total}, (_, index) => {
      const headers = index === 0 ? TEXT_HEADERS + messageId + "Chunks: " + total : messageId + "Chunk: " + index;
      return joinBytes([encode(headers + "\r\n\r\n"), body.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)]);
    });
  }

  class Switchboard {
    constructor(owner, peer) {
      this.owner = owner;
      this.key = peer;
      this.peer = peer;
      this.members = new Set();
      this.chunks = new Map();
      this.socket = null;
      this.closed = false;
      this.peerWaiter = null;
      this.lastTyping = 0;
    }

    async start(transfer, sessionId = null) {
      const [address, kind, token] = transfer;
      if (kind !== "CKI" || !token) throw new Error("Invalid switchboard invitation.");
      const owner = this.owner;
      this.socket = await owner.connectSocket({
        ...globalThis.MsnpTransport.parseEndpoint(address, 1863), tls: owner.tls, signal: owner.signal,
        onFrame: frame => this.receive(frame), onClose: () => this.close(),
      });
      if (this.closed || owner.closed) {
        this.socket.close();
        throw new Error("The switchboard has closed.");
      }
      const identity = owner.username + ";{" + owner.endpointId.replace(/[{}]/g, "") + "}";
      const auth = sessionId === null
        ? await this.socket.request("USR", [identity, token])
        : await this.socket.request("ANS", [identity, token, sessionId]);
      if (auth.args[1] !== "OK") throw new Error("Switchboard authentication failed.");
      if (sessionId === null) {
        await this.socket.request("CAL", [owner.username]);
        try {
          await this.socket.request("CAL", [this.peer]);
        } catch (error) {
          if (error.code === 217) error.recipientOffline = true;
          throw error;
        }
        if (!this.members.has(this.peer)) await this.waitForPeer();
      }
      return this;
    }

    waitForPeer() {
      if (this.closed) return Promise.reject(new Error("The switchboard has closed."));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.peerWaiter = null;
          reject(new Error("The recipient did not join the conversation."));
        }, 30000);
        this.peerWaiter = error => {
          clearTimeout(timer);
          this.peerWaiter = null;
          if (error) reject(error);
          else resolve();
        };
      });
    }

    member(raw, joining) {
      if (!raw) return;
      const [name, device] = raw.toLowerCase().split(";");
      if (name === this.owner.username || !name.includes("@")) return;
      if (!joining && device) return; // MSNP18 follows the last device's BYE with a user-level BYE.
      if (joining === this.members.has(name)) return;
      if (joining) this.members.add(name);
      else this.members.delete(name);
      if (name === this.peer && joining) this.peerWaiter?.();
      if (!this.key && joining) this.key = this.peer = name;
      if (this.members.size > 1 && !this.key.startsWith("sb:")) {
        const previous = this.key;
        this.key = "sb:" + this.owner.uuid();
        this.owner.emit("group", {conversation: this.key, previous, participants: [...this.members]});
      } else if (this.key?.startsWith("sb:")) {
        this.owner.emit("participants", {conversation: this.key, participants: [...this.members]});
      } else if (!joining && name === this.peer) {
        this.close();
      }
    }

    assemble(sender, payload) {
      const mime = parseMime(payload);
      if (!mime) return null;
      const {headers, body} = mime;
      const id = headers.get("message-id");
      if (!id || (!headers.has("chunks") && !headers.has("chunk"))) return mime;
      const key = sender + "\n" + id;
      if (headers.has("chunks")) {
        const total = Number(headers.get("chunks"));
        if (!Number.isInteger(total) || total < 1 || total > MAX_CHUNKS) return null;
        if (this.chunks.size >= 16) this.chunks.delete(this.chunks.keys().next().value);
        this.chunks.set(key, {total, parts: new Map([[0, body]]), headers});
      } else {
        const entry = this.chunks.get(key);
        const part = Number(headers.get("chunk"));
        if (!entry || !Number.isInteger(part) || part < 1 || part >= entry.total) return null;
        entry.parts.set(part, body);
      }
      const entry = this.chunks.get(key);
      if (entry.parts.size !== entry.total) return null;
      this.chunks.delete(key);
      return {headers: entry.headers, body: joinBytes(Array.from({length: entry.total}, (_, i) => entry.parts.get(i)))};
    }

    receive({command, args, payload}) {
      if (this.closed) return;
      if (command === "IRO") this.member(args[3], true);
      if (command === "JOI" || command === "BYE") this.member(args[0], command === "JOI");
      if (command === "OUT") this.close();
      if (command !== "MSG" || !args[0] || !payload || payload.length > MAX_FRAME) return;
      const raw = args[0].toLowerCase();
      const [sender, device] = raw.split(";");
      if (!sender.includes("@")) return;
      if (sender === this.owner.username && device?.replace(/[{}]/g, "") === this.owner.endpointId.toLowerCase().replace(/[{}]/g, "")) return;
      this.member(raw, true);
      const message = this.assemble(raw, payload);
      if (this.key && message) this.owner.deliver(this.key, sender, message, false);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.peerWaiter?.(new Error("The switchboard has closed."));
      this.chunks.clear();
      this.owner.boards.delete(this);
      this.socket?.close();
    }

    async send(payload) {
      if (this.closed) throw new Error("The switchboard has closed.");
      const reply = await this.socket.request("MSG", ["A"], payload, {expected: ["ACK", "NAK"]});
      if (reply.command !== "ACK") throw new Error("The switchboard rejected the message.");
    }
  }

  class MsnpChats {
    constructor({username, endpointId, signal, requestNS, sendNS, emit, rsiUrl, rsiTicket, receiptStore, fetchOffline = true, tls = false,
                 connectSocket = args => globalThis.MsnpTransport.connect(args),
                 uuid = () => crypto.randomUUID()}) {
      this.username = email(username);
      this.endpointId = endpointId;
      this.signal = signal;
      this.requestNS = requestNS;
      this.sendNS = sendNS;
      this.emit = emit;
      this.connectSocket = connectSocket;
      this.uuid = uuid;
      this.tls = tls;
      this.boards = new Set();
      this.outbox = new Map();
      this.closed = false;
      if (fetchOffline && rsiUrl && rsiTicket) this.offline = new globalThis.MsnpOffline({url: rsiUrl, ticket: rsiTicket, signal, emit, receiptStore});
    }

    find(key) {
      return [...this.boards].find(board => board.key === key && !board.closed);
    }

    async open(key, incoming = null) {
      const board = new Switchboard(this, key);
      this.boards.add(board);
      board.ready = this.connectBoard(board, incoming);
      return board.ready;
    }

    async connectBoard(board, incoming) {
      try {
        if (incoming) return await board.start(incoming.slice(1, 4), incoming[0]);
        const response = await this.requestNS("XFR", ["SB"]);
        if (response.args[1] !== "SB") throw new Error("Expected a switchboard transfer.");
        return await board.start(response.args.slice(2, 5));
      } catch (error) {
        board.close();
        throw error;
      }
    }

    async boardFor(key) {
      if (this.closed) throw new Error("The Messenger account is disconnected.");
      const existing = this.find(key);
      if (existing) return existing.ready;
      if (key.startsWith("sb:")) throw new Error("The group conversation has ended.");
      email(key);
      return this.open(key);
    }

    receive(frame) {
      if (this.closed) return;
      if (frame.command === "RNG" && frame.args.length >= 5) {
        const peer = frame.args[4].toLowerCase().split(";")[0];
        const key = peer === this.username ? "" : peer;
        if (frame.args[2] !== "CKI" || !peer.includes("@")) return;
        const ready = this.open(key, frame.args);
        ready.catch(() => {
          if (!this.closed && key) this.emit("chatError", {conversation: key, message: "Could not join the incoming conversation."});
        });
      }
      if (frame.command === "UBM") {
        const mime = parseMime(frame.payload);
        const sender = frame.args[0]?.toLowerCase();
        if (mime && sender?.includes("@")) this.deliver(sender, sender, mime, false);
      }
      if (frame.command === "MSG" && frame.args[0]?.toLowerCase() === "hotmail") {
        const mime = parseMime(frame.payload);
        if (/^text\/x-msmsgs(initialmdatanotification|oimnotification)\b/i.test(mime?.headers.get("content-type") || "")) {
          this.offline?.refresh();
        }
      }
    }

    deliver(conversation, sender, mime, offline) {
      const type = mime.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const data = {conversation, sender};
      if (type === "text/plain") {
        let text;
        const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(mime.headers.get("content-type"))?.[1] || "utf-8";
        try { text = new TextDecoder(charset).decode(mime.body); } catch { text = decode(mime.body); }
        this.emit("message", {...data, text, offline});
      } else if (type === "text/x-msmsgscontrol") {
        this.emit("typing", data);
      } else if (type === "text/x-msnmsgr-datacast" && /^ID:\s*1\s*$/im.test(decode(mime.body))) {
        this.emit("nudge", data);
      }
    }

    async sendText(conversation, text, {offline = false} = {}) {
      const key = conversation.toLowerCase();
      const previous = this.outbox.get(key);
      const send = () => this.deliverText(key, text, offline);
      const next = previous ? previous.then(send, send) : send();
      this.outbox.set(key, next);
      try {
        await next;
      } finally {
        if (this.outbox.get(key) === next) this.outbox.delete(key);
      }
    }

    async deliverText(key, text, offline) {
      if (this.closed) throw new Error("The Messenger account is disconnected.");
      if (!offline || key.startsWith("sb:")) {
        let board;
        try { board = await this.boardFor(key); }
        catch (error) { if (!error.recipientOffline) throw error; }
        if (board) {
          for (const frame of textFrames(text, this.uuid)) await board.send(frame);
          return;
        }
      }
      email(key);
      if (encode(text).length > 1200) throw new Error("Offline messages are limited to 1200 UTF-8 bytes.");
      const payload = encode(TEXT_HEADERS + "Dest-Agent: client\r\n\r\n" + text);
      await this.sendNS("UUM", [key, "1", "1"], payload, () => {
        this.emit("chatError", {conversation: key, message: "The server rejected the offline message."});
      });
    }

    async sendNudge(conversation) {
      const board = await this.boardFor(conversation.toLowerCase());
      await board.send(encode("MIME-Version: 1.0\r\nContent-Type: text/x-msnmsgr-datacast\r\n\r\nID: 1\r\n"));
    }

    async sendTyping(conversation) {
      const board = this.find(conversation.toLowerCase());
      if (!board?.socket || !board.members.size || Date.now() - board.lastTyping < 5000) return;
      board.lastTyping = Date.now();
      board.socket.dispatch("MSG", ["U"], encode("MIME-Version: 1.0\r\nContent-Type: text/x-msmsgscontrol\r\nTypingUser: " + this.username + "\r\n\r\n"));
    }

    async invite(conversation, participant) {
      const board = await this.boardFor(conversation.toLowerCase());
      await board.socket.request("CAL", [email(participant)]);
    }

    leave(conversation) {
      this.find(conversation.toLowerCase())?.close();
    }

    close() {
      this.closed = true;
      for (const board of this.boards) board.close();
      this.offline?.close();
    }
  }

  globalThis.MsnpChats = MsnpChats;
})();
