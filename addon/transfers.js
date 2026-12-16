"use strict";

globalThis.MsnpTransfers = (() => {
  const P = globalThis.MsnpP2P;
  const CHUNK = 1050;
  const random = () => crypto.getRandomValues(new Uint32Array(1))[0];
  const guid = () => crypto.randomUUID().toUpperCase();
  const sessionType = "sessionreq";
  const closeType = "sessionclose";

  // One peer bridge owns the packet numbering and reassembly state shared by all its calls.
  class Bridge {
    constructor(manager, board, local, remote, version) {
      Object.assign(this, {manager, board, local, remote, version});
      this.sequence = random();
      this.number = 0;
      this.syn = false;
      this.fragments = new Map();
      this.queue = Promise.resolve();
      this.queued = 0;
    }

    sendPacket(bytes) {
      return this.board.sendP2P(this.remote, bytes);
    }

    packet2(packet) {
      const id = this.sequence;
      const first = !this.syn && !!packet.body?.length;
      if (first) this.syn = true;
      const data = P.pack2({...packet, id, op: (packet.op || 0) | (first ? 3 : 0), peerInfo: first || packet.peerInfo});
      this.sequence = (id + new DataView(data.buffer).getUint16(2)) >>> 0;
      return data;
    }

    async sendControl(first, call, type, fields, response = false) {
      const body = P.packSLP({
        first, to: this.remote, from: this.local, id: call.id, branch: response ? call.branch : call.branch || guid(),
        sequence: response ? 1 : 0, type, body: fields,
      });
      const identifier = random(), ack = random(), number = ++this.number & 0xffff;
      for (let offset = 0; offset < body.length; offset += CHUNK) {
        const part = body.subarray(offset, offset + CHUNK);
        const data = this.version === 2 ? this.packet2({number, flags: !offset ? 1 : 0,
          remaining: body.length - offset - part.length, body: part})
          : P.pack1({id: identifier, offset, total: body.length, ack, body: part});
        await this.sendPacket(data);
      }
    }

    reply(call, status, type = sessionType, fields = "SessionID: " + call.session) {
      return this.sendControl("MSNSLP/1.0 " + status, call, type, fields, true);
    }

    bye(call) {
      return this.sendControl("BYE MSNMSGR:" + this.remote + " MSNSLP/1.0", call, closeType, "SessionID: " + call.session);
    }

    ack(packet) {
      if (this.version === 2) {
        const sync = !!(packet.op & 1) && !!packet.size;
        return this.sendPacket(this.packet2({op: sync ? 3 : 0, peerInfo: sync, ack: (packet.id + packet.size) >>> 0}));
      }
      return this.sendPacket(P.pack1({session: packet.session, id: random(), total: packet.total, flags: 2,
        ack: packet.id, ackSub: packet.ack, ackSize: packet.total}));
    }

    receive(bytes) {
      if (this.closed) return;
      if (this.queued >= 128) {
        this.close();
        return;
      }
      this.queued++;
      this.queue = this.queue.then(() => this.closed ? undefined : this.process(bytes))
        .catch(() => this.close()).finally(() => { this.queued--; });
    }

    async process(bytes) {
      const v2 = this.version === 2;
      const packet = v2 ? P.read2(bytes) : P.read1(bytes);
      if (!packet) return;
      if (v2 && packet.nak !== null) {
        this.close();
        return;
      }
      if (v2 && (packet.op & 3) === 3) this.syn = true;
      const confirmation = v2 ? packet.ack : packet.flags === 2 ? packet.ack : null;
      if (confirmation !== null) {
        const done = [...this.manager.calls.values()].find(call => call.bridge === this &&
          call.outgoing && call.finalAck === confirmation && call.transferred === call.size);
        if (done && (v2 || packet.ackSize === done.size)) {
          await this.manager.end(done, "complete");
          await this.bye(done);
        }
      }
      if (!packet.body.length) {
        if (v2 && (packet.op & 2)) await this.ack(packet);
        return;
      }
      if (packet.session) {
        if (await this.manager.objectData(this, packet)) return;
        const call = [...this.manager.calls.values()].find(call => call.bridge === this && call.session === packet.session);
        if (!call || call.outgoing || call.status !== "transferring" ||
            (v2 ? (packet.flags & ~1) !== 6 : !(packet.flags & 0x10))) return;
        const offset = v2 && !(packet.flags & 1) ? call.transferred : v2 ? 0 : packet.offset;
        const total = v2 ? offset + packet.body.length + packet.remaining : packet.total;
        if (total !== call.size || offset !== call.transferred || offset + packet.body.length > total ||
            (call.packetKey !== undefined && call.packetKey !== (v2 ? packet.number : packet.id))) {
            await this.manager.endWithSignal(call, "failed", () => this.bye(call));
          return;
        }
        call.packetKey = v2 ? packet.number : packet.id;
        try {
          await call.sink.write(packet.body);
          if (!this.manager.active(call)) return;
          call.transferred += packet.body.length;
          this.manager.progress(call);
          const complete = call.transferred === total;
          if (complete) {
            if (!await this.manager.commit(call)) return;
          }
          if (v2 ? (packet.op & 2) : complete) await this.ack(packet);
          if (complete) await this.bye(call);
        } catch {
          if (this.manager.active(call)) await this.manager.endWithSignal(call, "failed", () => this.bye(call));
          else if (call.status === "failed") await this.bye(call);
        }
        return;
      }

      if (v2 ? (packet.flags & ~1) !== 0 : packet.flags !== 0) return;
      if (v2 && (packet.op & 2)) await this.ack(packet);
      const key = v2 ? packet.number : packet.id;
      const now = Date.now();
      for (const [id, part] of this.fragments) {
        if (part.expires <= now) this.fragments.delete(id);
      }
      let assembly = this.fragments.get(key);
      const start = v2 ? !!(packet.flags & 1) : packet.offset === 0;
      if (start) {
        const total = v2 ? packet.body.length + packet.remaining : packet.total;
        if (!total || total > 64 * 1024) return;
        if (total === packet.body.length) {
          this.fragments.delete(key);
          if (!v2) await this.ack(packet);
          const slp = P.readSLP(packet.body);
          if (slp) await this.manager.control(this, slp);
          return;
        }
        if (!assembly && this.fragments.size >= 8) return;
        assembly = {body: new Uint8Array(total), offset: 0, first: packet, expires: now + 30000};
        this.fragments.set(key, assembly);
      }
      if (!assembly) return;
      const offset = v2 ? assembly.body.length - packet.remaining - packet.body.length : packet.offset;
      if (offset !== assembly.offset || offset + packet.body.length > assembly.body.length) {
        this.fragments.delete(key);
        return;
      }
      assembly.body.set(packet.body, offset);
      assembly.offset += packet.body.length;
      if (assembly.offset !== assembly.body.length) return;
      this.fragments.delete(key);
      if (!v2) await this.ack(assembly.first);
      const slp = P.readSLP(assembly.body);
      if (slp) await this.manager.control(this, slp);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.fragments.clear();
      this.manager.bridges.delete(this);
      for (const call of this.manager.objects.values()) {
        if (call.bridge === this) this.manager.endObject(call, new Error("Messenger object connection closed."));
      }
      for (const call of this.manager.calls.values()) {
        if (call.bridge === this) this.manager.end(call, "failed").catch(() => {});
      }
    }
  }

  return class MsnpTransfers {
    constructor(chats) {
      this.chats = chats;
      this.bridges = new Set();
      this.calls = new Map();
      this.objects = new Map();
      this.store = globalThis.MsnpMedia ? new MsnpMedia.ObjectStore(chats.username) : null;
    }

    active(call) { return this.calls.get(call.id) === call; }

    bridge(board, remote, version) {
      const existing = [...this.bridges].find(b => b.board === board && b.remote === remote && b.version === version);
      if (existing) return existing;
      if (this.bridges.size >= 32) {
        const busy = new Set([...this.calls.values(), ...this.objects.values()].map(call => call.bridge));
        const idle = [...this.bridges].find(b => !busy.has(b) && !b.queued &&
          ![...b.fragments.values()].some(part => part.expires > Date.now()));
        if (!idle) throw new Error("Too many Messenger file transfer connections.");
        idle.close();
      }
      const local = this.chats.username + (version === 2 ? ";{" + P.unbrace(this.chats.endpointId).toLowerCase() + "}" : "");
      const bridge = new Bridge(this, board, local, remote, version);
      this.bridges.add(bridge);
      return bridge;
    }

    receive(board, sender, headers, bytes) {
      const sibling = sender === this.chats.username;
      if (!sibling && (board.key?.startsWith("sb:") || !board.members.has(sender))) return;
      const from = (headers.get("p2p-src") || sender).toLowerCase();
      const to = (headers.get("p2p-dest") || "").toLowerCase();
      const [user, device] = from.split(";");
      const [destination, localDevice] = to.split(";");
      if (user !== sender || destination !== this.chats.username) return;
      if (localDevice && P.unbrace(localDevice) !== P.unbrace(this.chats.endpointId).toLowerCase()) return;
      if (device && !P.GUID.test(P.unbrace(device))) return;
      if (sibling && (!localDevice || !device || P.unbrace(device) === P.unbrace(localDevice))) return;
      const version = device ? 2 : 1;
      const remote = version === 2 ? from : user;
      this.bridge(board, remote, version).receive(bytes);
    }

    describe(call) {
      const {id, name, size, outgoing, status, transferred, offerToken} = call;
      const sender = call.bridge.remote.split(";")[0];
      return {id, name, size, outgoing, status, transferred, offerToken, sender, conversation: sender};
    }

    publish(call) { this.chats.emit("fileState", this.describe(call)); }

    register(call) {
      if (this.calls.size >= 8 || this.calls.has(call.id) ||
          [...this.calls.values()].some(other => other.bridge === call.bridge && other.session === call.session)) return false;
      this.calls.set(call.id, call);
      call.status = "offered";
      call.transferred = 0;
      this.progress(call, true);
      return true;
    }

    progress(call, force = false) {
      clearTimeout(call.timer);
      call.timer = setTimeout(() => {
        this.endWithSignal(call, "failed", () => call.bridge.bye(call)).catch(() => {});
      }, call.status === "offered" ? 600000 : 120000);
      if (force || !call.lastUpdate || Date.now() - call.lastUpdate > 250) {
        call.lastUpdate = Date.now();
        this.publish(call);
      }
    }

    async end(call, status) {
      if (call.finalization) return call.finalization;
      return this.retire(call, status);
    }

    async endWithSignal(call, status, send) {
      if (call.finalization) return call.finalization;
      if (!this.active(call)) return;
      const results = await Promise.allSettled([this.retire(call, status), Promise.resolve().then(send)]);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    }

    commit(call) {
      if (!this.active(call)) return false;
      clearTimeout(call.timer);
      call.status = "finalizing";
      call.finalization ??= Promise.resolve().then(async () => {
        try { await call.sink.finish(); }
        catch (error) {
          await this.retire(call, "failed");
          throw error;
        }
        await this.retire(call, "complete");
        return true;
      });
      this.publish(call);
      return call.finalization;
    }

    async retire(call, status) {
      if (!this.active(call)) return;
      this.calls.delete(call.id);
      clearTimeout(call.timer);
      call.status = status;
      try {
        if (call.sink && status !== "complete") await call.sink.abort();
        await call.source?.close?.();
      } finally {
        this.publish(call);
      }
    }

    async offer(board, source) {
      if (board.key.startsWith("sb:") || !board.members.has(board.peer)) throw new Error("Choose a direct conversation for file transfer.");
      const {name, size} = source;
      if (!size) throw new Error("Messenger cannot confirm delivery of an empty file.");
      const context = P.context(name, size);
      const address = board.devices.get(board.peer);
      const bridge = this.bridge(board, address || board.peer, address ? 2 : 1);
      let session;
      do { session = random(); } while (!session || [...this.calls.values()].some(c => c.session === session));
      const call = {bridge, session, id: guid(), branch: guid(), name, size, source, outgoing: true, offerToken: Symbol()};
      if (!this.register(call)) throw new Error("Too many open file invitations.");
      try {
        await bridge.sendControl("INVITE MSNMSGR:" + bridge.remote + " MSNSLP/1.0", call, sessionType,
          `EUF-GUID: {${P.FILE_APP}}\r\nSessionID: ${session}\r\nAppID: 2\r\nRequestFlags: 16\r\nContext: ${context}`);
        return call.id;
      } catch (error) {
        await this.end(call, "failed");
        throw error;
      }
    }

    async control(bridge, slp) {
      const {first, type, id, body, session} = slp;
      const recipient = /^<msnmsgr:([^>]+)>$/i.exec(slp.headers.get("to") || "")?.[1]?.toLowerCase();
      const sender = /^<msnmsgr:([^>]+)>$/i.exec(slp.headers.get("from") || "")?.[1]?.toLowerCase();
      if (recipient !== bridge.local || sender !== bridge.remote) return;
      if (await this.objectControl(bridge, slp)) return;
      if (bridge.remote.split(";")[0] === this.chats.username) return;
      const call = this.calls.get(id);
      if (call && call.bridge !== bridge) return;
      if (first.startsWith("INVITE ") && type === sessionType) {
        if (call || !Number.isInteger(session) || session <= 0 || session > 0xffffffff) return;
        const file = P.unbrace(body.get("euf-guid")).toUpperCase() === P.FILE_APP &&
          body.get("appid") === "2" && P.readContext(body.get("context"));
        const incoming = {bridge, session, id, branch: slp.branch, ...file, outgoing: false, offerToken: Symbol()};
        if (!file?.size || !this.register(incoming)) {
          await bridge.reply(slp, "603 Decline");
          return;
        }
        this.chats.emit("fileOffer", this.describe(incoming));
        return;
      }
      if (!call) return;
      if (first.startsWith("INVITE ") && type === "transreq") {
        const nonce = body.has("hashed-nonce") ? "Hashed-Nonce" : "Nonce";
        await bridge.reply(slp, "200 OK", "transresp", "Bridge: TCPv1\r\nListening: false\r\n" +
          nonce + ": {00000000-0000-0000-0000-000000000000}");
      } else if (first.startsWith("BYE ")) {
        if (session !== call.session) return;
        const unconfirmed = call.outgoing && call.status === "transferring" && call.transferred === call.size;
        await this.end(call, unconfirmed ? "delivery unconfirmed" : "cancelled");
      } else if (type === sessionType && first.startsWith("MSNSLP/1.0 ") && session === call.session) {
        if (first.startsWith("MSNSLP/1.0 200 ") && call.outgoing && call.status === "offered") {
          call.status = "transferring";
          this.progress(call, true);
          this.sendFile(call).catch(async () => {
            if (!this.active(call)) return;
            await this.endWithSignal(call, "failed", () => bridge.bye(call)).catch(() => {});
          });
        } else if (!first.startsWith("MSNSLP/1.0 200 ")) {
          await this.end(call, first.startsWith("MSNSLP/1.0 603 ") ? "declined" : "failed");
        }
      }
    }

    async sendFile(call) {
      const bridge = call.bridge;
      const id = random(), ack = random(), number = ++bridge.number & 0xffff;
      while (call.transferred < call.size) {
        const offset = call.transferred;
        const count = Math.min(CHUNK, call.size - offset);
        const part = await call.source.read(offset, count);
        if (!this.active(call)) return;
        if (!(part instanceof Uint8Array) && !ArrayBuffer.isView(part)) throw new Error("The selected file is unreadable.");
        if (part.byteLength !== count) throw new Error("The file size changed during transfer.");
        const body = new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
        const remaining = call.size - offset - count;
        const bytes = bridge.version === 2 ? bridge.packet2({session: call.session, op: remaining ? 0 : 2,
          flags: offset ? 6 : 7, number, remaining, body}) : P.pack1({session: call.session,
          id, offset, total: call.size, flags: 0x01000030, ack, body, app: 2});
        if (!remaining) call.finalAck = bridge.version === 2 ? bridge.sequence : id;
        call.transferred += count;
        this.progress(call);
        await bridge.sendPacket(bytes);
        if (!this.active(call)) return;
      }
    }

    objectSession(bridge, peer) {
      let session;
      do { session = random(); } while (!session || [...this.calls.values(), ...this.objects.values()].some(c => c.session === session));
      return {bridge, session, peer, id: guid(), branch: guid()};
    }

    trackObject(call) {
      this.objects.set(call.id, call);
      call.timer = setTimeout(() => this.endObject(call, new Error("Messenger object transfer timed out.")), 60000);
    }

    endObject(call, error, bytes) {
      if (!this.objects.delete(call.id)) return;
      clearTimeout(call.timer);
      if (error) call.reject?.(error);
      else call.resolve?.(bytes);
    }

    requestObject(board, meta, device) {
      if (meta.creator !== board.peer) return Promise.reject(new Error("Messenger object creator does not match its sender."));
      const remote = device ? board.peer + ";{" + device + "}" : board.devices.get(board.peer);
      const pending = [...this.objects.values()].find(c => c.bridge.board === board && c.bridge.remote === (remote || board.peer) && c.resolve &&
        c.meta.sha === meta.sha && c.meta.type === meta.type && c.meta.size === meta.size);
      if (pending) return pending.promise;
      if (this.objects.size >= 8) return Promise.reject(new Error("Too many active Messenger objects."));
      const bridge = this.bridge(board, remote || board.peer, remote ? 2 : 1);
      const call = this.objectSession(bridge, board.peer);
      call.meta = meta;
      call.received = 0;
      call.promise = new Promise((resolve, reject) => Object.assign(call, {resolve, reject}));
      this.trackObject(call);
      const context = MsnpMedia.base64(new TextEncoder().encode(meta.xml + "\0"));
      const body = `EUF-GUID: {${MsnpMedia.objectGUID}}\r\nSessionID: ${call.session}\r\nAppID: ${meta.app}\r\nRequestFlags: 18\r\nContext: ${context}`;
      bridge.sendControl("INVITE MSNMSGR:" + bridge.remote + " MSNSLP/1.0", call, sessionType, body).catch(e => this.endObject(call, e));
      return call.promise;
    }

    async objectData(bridge, packet) {
      const call = [...this.objects.values()].find(c => c.bridge === bridge && c.session === packet.session);
      if (!call) return false;
      if (!call.resolve) return true;
      const v2 = bridge.version === 2;
      const object = v2 ? (packet.flags & ~1) === 4 : (packet.flags & 0x20) === 0x20 && !(packet.flags & 0x10);
      if (!object) {
        if (v2 ? packet.op & 2 : packet.body.length === 4) await bridge.ack(packet);
        return true;
      }
      const offset = v2 ? call.meta.size - packet.body.length - packet.remaining : packet.offset;
      const total = v2 ? call.meta.size : packet.total;
      const packetKey = v2 ? packet.number : packet.id;
      if (offset !== call.received || total !== call.meta.size || offset + packet.body.length > total ||
          (call.packetKey !== undefined && call.packetKey !== packetKey)) {
        this.endObject(call, new Error("Invalid Messenger object data."));
        await bridge.bye(call);
        return true;
      }
      if (!call.buffer) call.buffer = new Uint8Array(total);
      call.packetKey = packetKey;
      call.buffer.set(packet.body, offset);
      call.received += packet.body.length;
      if (v2 ? packet.op & 2 : call.received === total) await bridge.ack(packet);
      if (call.received === total) {
        try {
          if (await MsnpMedia.hash(call.buffer) !== call.meta.sha) throw new Error("Messenger object checksum failed.");
          MsnpMedia.inspect(call.meta.type, call.buffer);
          this.endObject(call, null, call.buffer);
        } catch (error) {
          this.endObject(call, error);
        }
        await bridge.bye(call);
      }
      return true;
    }

    async objectControl(bridge, slp) {
      if (!this.store) return false;
      const {first, id, type, body, session} = slp;
      const request = first.startsWith("INVITE ") && type === sessionType &&
        P.unbrace(body.get("euf-guid")).toUpperCase() === MsnpMedia.objectGUID;
      const call = this.objects.get(id);
      if (call?.bridge !== bridge && call) return true;
      if (request) {
        if (call) return true;
        const peer = bridge.remote.split(";")[0];
        let meta, bytes;
        try {
          const raw = Uint8Array.from(atob(body.get("context")), c => c.charCodeAt(0));
          meta = MsnpMedia.descriptor(new TextDecoder().decode(raw).replace(/\0+$/, ""));
          if (peer !== this.chats.username || meta.type === 3) bytes = this.store.lookup(meta, peer);
        } catch {}
        const app = Number(body.get("appid"));
        if (!bytes || (app !== meta.app && !(meta.type === 8 && [1,12].includes(app))) || this.objects.size >= 8 ||
            !Number.isInteger(session) || session < 1 || session > 0xffffffff ||
            [...this.objects.values(), ...this.calls.values()].some(c => c.bridge === bridge && c.session === session)) {
          await bridge.reply(slp, "603 Decline");
          return true;
        }
        const upload = {id, session, bridge, branch:slp.branch, peer, meta};
        this.trackObject(upload);
        await bridge.reply(slp, "200 OK");
        this.sendObject(upload, bytes, app).catch(error => this.endObject(upload, error));
      } else if (call) {
        if (type === "transreq" && first.startsWith("INVITE ")) {
          const nonce = body.has("hashed-nonce") ? "Hashed-Nonce" : "Nonce";
          await bridge.reply(slp, "200 OK", "transresp", "Bridge: TCPv1\r\nListening: false\r\n" + nonce + ": {00000000-0000-0000-0000-000000000000}");
        } else if (first.startsWith("BYE ") || /^MSNSLP\/1\.0 [3-6]/.test(first)) {
          this.endObject(call, new Error("The peer ended the Messenger object transfer."));
        }
      } else return false;
      return true;
    }

    async sendObject(call, bytes, app) {
      const bridge = call.bridge, session = call.session, v2 = bridge.version === 2;
      const preparation = new Uint8Array(4);
      await bridge.sendPacket(v2 ? bridge.packet2({session, flags:1, body:preparation}) :
        P.pack1({session, id:random(), ack:random(), total:4, body:preparation}));
      const id = random(), ack = random(), number = ++bridge.number & 0xffff;
      for (let offset = 0; offset < bytes.length && this.objects.has(call.id); offset += CHUNK) {
        const body = bytes.subarray(offset, offset + CHUNK), remaining = bytes.length - offset - body.length;
        await bridge.sendPacket(v2 ? bridge.packet2({session, flags:offset ? 4 : 5, number, remaining, body}) :
          P.pack1({session, id, ack, total:bytes.length, offset, flags:0x20, body, app}));
      }
    }

    async accept(id, sink, offerToken) {
      const call = this.calls.get(id);
      if (!call || call.outgoing || call.status !== "offered" || call.offerToken !== offerToken) {
        await sink.abort();
        throw new Error("The Messenger file invitation has ended.");
      }
      call.sink = sink;
      call.status = "transferring";
      this.progress(call, true);
      try {
        await call.bridge.reply(call, "200 OK");
      } catch (error) {
        if (this.active(call)) await this.endWithSignal(call, "failed", () => call.bridge.bye(call));
        else if (call.status === "failed") await call.bridge.bye(call).catch(() => {});
        throw error;
      }
    }

    async cancel(id, offerToken) {
      const call = this.calls.get(id);
      if (!call || call.offerToken !== offerToken) return;
      const decline = !call.outgoing && call.status === "offered";
      await this.endWithSignal(call, decline ? "declined" : "cancelled",
        () => decline ? call.bridge.reply(call, "603 Decline") : call.bridge.bye(call));
    }

    boardClosed(board) {
      for (const bridge of this.bridges) if (bridge.board === board) bridge.close();
    }
  };
})();
