"use strict";

globalThis.MsnpCircles = (() => {
  const utf8 = new TextEncoder();
  const decoder = new TextDecoder();

  function readEnvelope(bytes) {
    let offset = 0;
    const headers = new Map();
    for (let part = 0; part < 3; part++) {
      let end = offset;
      while (end + 3 < bytes.length && !(bytes[end] === 13 && bytes[end + 1] === 10 &&
          bytes[end + 2] === 13 && bytes[end + 3] === 10)) end++;
      if (end + 3 >= bytes.length || end - offset > 8192) return null;
      for (const line of decoder.decode(bytes.subarray(offset, end)).split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
      }
      offset = end + 4;
    }
    if (headers.get("routing") !== "1.0" || headers.get("reliability") !== "1.0") return null;
    return { headers, body: bytes.subarray(offset) };
  }

  function groupKey(value) {
    return String(value).replace(/^circle:/, "").toLowerCase();
  }

  return class MsnpCircles {
    constructor(session) {
      this.session = session;
      this.groups = new Map();
      this.subscribed = new Set();
      this.open = new Set();
    }

    replace(records, ticket) {
      this.ticket = ticket;
      this.groups = new Map(records.filter(c => c.state === "Accepted").map(c => {
        const key = groupKey(c.email);
        return [key, { ...c, participants: this.groups.get(key)?.participants || [] }];
      }));
      for (const key of this.subscribed) if (!this.groups.has(key)) this.subscribed.delete(key);
    }

    has(key) { return this.groups.has(groupKey(key)); }
    get(key) { return this.groups.get(groupKey(key)); }
    closeConversation(key) { if (key.startsWith("circle:")) this.open.delete(groupKey(key)); }

    async subscribe() {
      while (this.ticket && this.ticket !== this.authenticatedTicket) {
        const submitted = this.ticket;
        const ticket = btoa(Array.from(utf8.encode(submitted), b => String.fromCharCode(b)).join(""));
        const reply = await this.session.ns.request("USR", ["SHA", "A", ticket]);
        if (reply.args[1] !== "OK") throw new Error("Messenger rejected the Circle ticket.");
        this.authenticatedTicket = submitted;
      }
      if (!this.ticket) return;
      const groups = [...this.groups.values()].filter(c => !this.subscribed.has(groupKey(c.email)));
      for (let i = 0; i < groups.length; i += 100) {
        const batch = groups.slice(i, i + 100);
        await this.session.publish("ADL", batch.map(c => ({ ...c, listMask: c.blocked ? 5 : 3 })), true);
        for (const circle of batch) this.subscribed.add(groupKey(circle.email));
      }
    }

    emit(kind, key, data) {
      return this.session.options.onChat?.(kind, { conversation: "circle:" + key, ...data });
    }

    receive(frame) {
      if (!frame.payload) return;
      const envelope = readEnvelope(frame.payload);
      if (!envelope) return;
      const { headers, body } = envelope;
      const from = headers.get("from") || "", to = headers.get("to") || "";
      const address = [from, to].find(value => value.startsWith("9:"));
      if (!address) return;
      const key = groupKey(address.slice(2).split(";")[0]);
      const circle = this.get(key);
      if (!circle || circle.blocked) return;
      if (frame.command !== "SDG") {
        if (!body.length || headers.get("content-type") !== "application/circles+xml") return;
        const doc = new DOMParser().parseFromString(decoder.decode(body), "text/xml");
        const roster = doc.querySelector("circle roster");
        if (roster) {
          circle.participants = [...roster.getElementsByTagName("id")].map(node => node.textContent.trim())
            .filter(id => id.startsWith("1:")).map(id => id.slice(2).split(";")[0].toLowerCase());
          if (this.open.has(key)) this.emit("participants", key, {participants: circle.participants});
        }
        return;
      }
      const sender = from.startsWith("1:") && from.slice(2).split(";")[0].toLowerCase();
      if (!sender || sender === this.session.username.toLowerCase()) return;
      const type = headers.get("message-type");
      if (!["Text", "Control", "Nudge"].includes(type)) return;
      // Text/control frames fit in a single WLM 2009 SDG segment. A trailing NUL
      // is included in the declared content length by some Messenger builds.
      const declared = Number(headers.get("content-length") || 0);
      if (declared > body.length + 1) return;
      if (!this.open.has(key)) {
        this.open.add(key);
        this.emit("group", key, {participants: circle.participants});
      }
      if (type === "Text") this.emit("message", key, {sender, text: decoder.decode(body).replace(/\0$/, "")});
      if (type === "Control" && headers.get("message-subtype") === "Typing") this.emit("typing", key, {sender});
      if (type === "Nudge") this.emit("nudge", key, {sender});
    }

    send(key, type, text) {
      key = groupKey(key);
      if (!this.subscribed.has(key) || this.get(key)?.blocked) throw new Error("This Circle is unavailable.");
      const length = utf8.encode(text).length;
      if (length > 1200) throw new Error("A Circle message can contain up to 1,200 UTF-8 bytes.");
      this.open.add(key);
      const from = this.session.username;
      const typeHeaders = type === "Control" ? ["Content-Type: text/x-msmsgscontrol", "Message-Subtype: Typing",
        "TypingUser: " + from] : ["Content-Type: text/plain; charset=UTF-8"];
      const payload = ["Routing: 1.0", "To: 9:" + key + ";path=IM", "From: 1:" + from + ";epid={" + this.session.device + "}", "",
        "Reliability: 1.0", "Stream: 0", "Segment: 0", "", "Messaging: 1.0", "Content-Length: " + length,
        ...typeHeaders, "Content-Transfer-Encoding: 7bit", "Message-Type: " + type, "MIME-Version: 1.0", "", text].join("\r\n");
      this.session.ns.dispatch("SDG", [], payload, error => {
        if (!this.session.signal.aborted) this.emit("chatError", key, {message: error.message});
      });
    }

    sendText(key, text) { return this.send(key, "Text", text); }
    sendTyping(key) { return this.send(key, "Control", "\r\n"); }
    sendNudge(key) { return this.send(key, "Nudge", "ID: 1\r\n\r\n"); }
  };
})();
