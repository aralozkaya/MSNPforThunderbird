"use strict";

globalThis.MsnpOffline = (() => {
  const ns = "http://www.hotmail.msn.com/ws/2004/09/oim/rsi";
  const { all, first, text, escape, envelope, post, endpoint } = globalThis.MsnpSoap;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function decodeBody(headers, body) {
    const type = headers.get("content-type") || "";
    if (type.split(";")[0].trim().toLowerCase() !== "text/plain") throw new Error("Unsupported offline message.");
    const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(type)?.[1] || "utf-8";
    switch ((headers.get("content-transfer-encoding") || "8bit").toLowerCase()) {
      case "base64":
        return new TextDecoder(charset).decode(Uint8Array.from(atob(body.replace(/\s+/g, "")), ch => ch.charCodeAt(0)));
      case "quoted-printable": {
        const decoded = body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        return new TextDecoder(charset).decode(Uint8Array.from(decoded, ch => ch.charCodeAt(0)));
      }
      case "7bit":
      case "8bit":
        return body;
      default:
        throw new Error("Unsupported offline message encoding.");
    }
  }

  return class MsnpOffline {
    static receipts(accountId, serviceUrl) {
      if (!/^account[0-9]+$/.test(accountId)) throw new Error("Invalid Thunderbird account identity.");
      const url = endpoint(serviceUrl, "/rsi/rsi.asmx");
      const key = "messenger.account." + accountId + ".msnpOfflineReceipts." + encodeURIComponent(url.href);
      const read = () => new Set(JSON.parse(Services.prefs.getStringPref(key, "[]")));
      function write(items) {
        if (items.size) Services.prefs.setStringPref(key, JSON.stringify([...items]));
        else Services.prefs.clearUserPref(key);
        Services.prefs.savePrefFile(null);
      }
      return {
        has(id) { return read().has(id.toLowerCase()); },
        add(id) { const items = read(); items.add(id.toLowerCase()); write(items); },
        delete(id) { const items = read(); items.delete(id.toLowerCase()); write(items); },
      };
    }

    constructor({url, ticket, signal, emit, receiptStore}) {
      this.url = endpoint(url, "/rsi/rsi.asmx");
      this.signal = signal;
      this.emit = emit;
      const fields = new Map(ticket.split("&").map(field => {
        const index = field.indexOf("=");
        return [field.slice(0, index), field.slice(index + 1)];
      }));
      this.cookie = fields.get("t") ? `<PassportCookie xmlns="${ns}"><t>${escape(fields.get("t"))}</t><p>${escape(fields.get("p") || "")}</p></PassportCookie>` : null;
      this.delivered = receiptStore || new Set();
      this.closed = false;
    }

    close() {
      this.closed = true;
      clearTimeout(this.retryTimer);
    }

    async request(action, id) {
      let argument = "";
      if (id) {
        if (!uuid.test(id)) throw new Error("Invalid offline message ID.");
        const tag = "<messageId>" + id + "</messageId>";
        argument = action === "GetMessage" ? tag + "<alsoMarkAsRead>false</alsoMarkAsRead>" : "<messageIds>" + tag + "</messageIds>";
      }
      const body = `<s:Envelope xmlns:s="${envelope}"><s:Header>${this.cookie}</s:Header><s:Body><${action} xmlns="${ns}">${argument}</${action}></s:Body></s:Envelope>`;
      return post(this.url, ns + "/" + action, body, this.signal);
    }

    refresh() {
      if (this.closed || !this.cookie) return;
      this.requested = true;
      clearTimeout(this.retryTimer);
      if (this.running) return this.running;
      this.running = this.drain().catch(() => {
        if (!this.closed) this.retryTimer = setTimeout(() => this.refresh(), 60000);
      }).finally(() => { this.running = null; });
      return this.running;
    }

    async drain() {
      while (this.requested && !this.closed) {
        this.requested = false;
        const reply = await this.request("GetMetadata");
        let metadata = first(reply, "MD");
        if (!metadata) {
          const embedded = text(reply, "GetMetadataResponse");
          if (!embedded || /<!DOCTYPE/i.test(embedded)) throw new Error("Invalid offline message metadata.");
          const root = new DOMParser().parseFromString(embedded, "application/xml").documentElement;
          if (root.localName !== "MD") throw new Error("Invalid offline message metadata.");
          metadata = root;
        }
        let failed = false;
        for (const item of all(metadata, "M")) {
          if (this.closed) return;
          if (text(item, "T") !== "11") continue;
          const id = text(item, "I");
          const sender = text(item, "E").toLowerCase();
          if (!uuid.test(id) || !/^[^@;\s]+@[^@;\s]+$/u.test(sender)) continue;
          try {
            await this.deliverMessage(id, sender, text(item, "RT"));
          } catch {
            failed = true;
          }
        }
        if (failed) throw new Error("Could not retrieve all offline messages.");
      }
    }

    async deliverMessage(id, sender, sentAt) {
      if (!this.delivered.has(id)) {
        const reply = await this.request("GetMessage", id);
        const raw = first(reply, "GetMessageResult")?.textContent;
        if (typeof raw !== "string") throw new Error("Invalid offline message.");
        const separator = /\r?\n\r?\n/.exec(raw);
        if (!separator) throw new Error("Invalid offline message.");
        const headers = new Map();
        for (const line of raw.slice(0, separator.index).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
          const colon = line.indexOf(":");
          if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
        }
        const from = headers.get("from");
        if (from && (/<([^<>]+)>/.exec(from)?.[1] || from).toLowerCase() !== sender) {
          throw new Error("Invalid offline message sender.");
        }
        const decoded = decodeBody(headers, raw.slice(separator.index + separator[0].length));
        const stamp = Date.parse(sentAt) || Date.parse(headers.get("date"));
        if (this.closed) return;
        const delivered = await this.emit("message", {
          conversation: sender, sender, text: decoded, offline: true, remoteId: id,
          time: Number.isFinite(stamp) ? Math.floor(stamp / 1000) : undefined,
        });
        if (delivered !== true) throw new Error("Offline message delivery was not confirmed.");
        this.delivered.add(id);
      }
      if (this.closed) return;
      const result = await this.request("DeleteMessages", id);
      if (!first(result, "DeleteMessagesResponse")) throw new Error("Offline message acknowledgement failed.");
      this.delivered.delete(id);
    }
  };
})();
