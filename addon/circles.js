"use strict";

globalThis.MsnpCircles = (() => {
  const utf8 = new TextEncoder();
  const decoder = new TextDecoder();
  const onlineStatuses = new Set(["NLN", "BSY", "IDL", "BRB", "AWY", "PHN", "LUN"]);
  const passport = /^[^@\s<>;]+@[^@\s<>;]+$/;
  const incompatibleClients = 0x01 | 0x02 | 0x80 | 0x200 | 0x400 | 0x800 | 0x20000;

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

  function supportsNudge({networkId = 1, capabilities = 0, extendedCapabilities = 0}) {
    const version = (capabilities >>> 28) || (extendedCapabilities & 0x20 ? 10 : 0);
    return networkId === 1 && !(capabilities & incompatibleClients) && !(extendedCapabilities & 1) &&
      !!(capabilities & 0x20) && version >= 4;
  }

  function canInvite(member) {
    return !!member?.accepted && (member.role === "owner" || member.role === "administrator");
  }

  return class MsnpCircles {
    constructor(session) {
      this.session = session;
      this.groups = new Map();
      this.subscribed = new Set();
      this.ownEmail = session.username.toLowerCase();
    }

    replace(records, ticket) {
      this.ticket = ticket;
      this.groups = new Map(records.filter(c => c.state === "Accepted").map(c => {
        const key = groupKey(c.email);
        const circle = this.groups.get(key) || { directory: new Map(), online: new Map() };
        return [key, Object.assign(circle, c)];
      }));
      for (const key of this.subscribed) if (!this.groups.has(key)) this.subscribed.delete(key);
    }

    has(key) { return this.groups.has(groupKey(key)); }
    get(key) { return this.groups.get(groupKey(key)); }

    recipients(circle) {
      if (!circle || circle.blocked) return [];
      return [...circle.online].filter(([email]) => email !== this.ownEmail).map(([, member]) => member);
    }

    publish(circle) {
      const {email, name, guid, networkId, blocked} = circle;
      const recipients = this.recipients(circle);
      const roles = new Map([...circle.directory.values()].filter(member => member.accepted)
        .map(member => [member.email, member.role]));
      const participants = [...new Set([this.ownEmail, ...roles.keys(), ...circle.online.keys()])];
      this.session.updateContact(email, {name, guid, networkId, blocked, removed: false, listMask: blocked ? 5 : 3,
        status: recipients.length ? "NLN" : "FLN", participants, memberRoles: roles,
        canInvite: canInvite(circle.directory.get(this.ownEmail)),
        canNudge: recipients.length > 0 && recipients.every(supportsNudge)});
    }

    async readMembers(circle) {
      const options = this.session.rosterOptions;
      if (!options || this.get(circle.email) !== circle || this.session.signal.aborted) {
        throw new Error("This Messenger group is unavailable.");
      }
      const members = await MsnpRoster.fetchCircleMembers({...options, guid: circle.guid}, true);
      if (this.get(circle.email) !== circle || this.session.signal.aborted) {
        throw new Error("This Messenger group is unavailable.");
      }
      circle.directory = new Map();
      for (const member of members) {
        if (!circle.directory.has(member.email)) circle.directory.set(member.email, member);
      }
      this.publish(circle);
    }

    refreshMembers(key) {
      const circle = this.get(key);
      if (!circle || !this.session.rosterOptions) return;
      circle.memberLookup ??= this.session.rosterWork(() => this.readMembers(circle)).catch(() => {
        // A failed Circle address-book lookup leaves the previous roster available.
      }).finally(() => { circle.memberLookup = null; });
      return circle.memberLookup;
    }

    invite(key, address) {
      return this.session.rosterWork(async () => {
        const circle = this.get(key);
        if (!circle || !this.session.connected) throw new Error("This Messenger group is unavailable.");
        const email = address.trim().toLowerCase();
        if (!passport.test(email) || email === this.ownEmail || this.has(email)) {
          throw new Error("Enter another user’s Messenger address.");
        }
        await this.readMembers(circle);
        if (!canInvite(circle.directory.get(this.ownEmail))) {
          throw new Error("Only group owners and administrators can invite members.");
        }
        const existing = circle.directory.get(email);
        if (existing?.accepted) throw new Error("This person is already a group member.");
        if (existing?.pending) return false;
        await MsnpRoster.inviteCircleMember({...this.session.rosterOptions, guid: circle.guid}, email, existing?.guid);
        return true;
      });
    }

    updatePresence(key, email, patch) {
      const circle = this.get(key);
      if (!circle || !passport.test(email)) return;
      if (onlineStatuses.has(patch.status)) circle.online.set(email, patch);
      else circle.online.delete(email);
      this.publish(circle);
    }

    updateEndpointCapabilities(key, email, payload) {
      const circle = this.get(key);
      const member = circle?.online.get(email);
      if (!member || !payload?.length) return;
      const doc = new DOMParser().parseFromString(decoder.decode(payload), "text/xml");
      const advertised = [...doc.querySelectorAll("EndpointData Capabilities")].map(node => node.textContent.trim())
        .filter(value => /^\d+(?::\d+)?$/.test(value)).map(value => value.split(":").map(Number))
        .filter(([base, extra = 0]) => base <= 0xffffffff && extra <= 0xffffffff);
      if (!advertised.length) return;
      const desktop = advertised.filter(([base, extra = 0]) => !(base & incompatibleClients) && !(extra & 1));
      const endpoints = desktop.length ? desktop : advertised;
      const version = Math.max(...endpoints.map(([base]) => base >>> 28));
      const base = endpoints.reduce((flags, [caps]) => flags | (caps & 0x0fffffff), 0);
      member.capabilities = base || version ? ((version || (member.capabilities >>> 28)) << 28) | base : 0;
      member.extendedCapabilities = endpoints.reduce((flags, [, caps = 0]) => flags | caps, 0);
      this.publish(circle);
    }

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
        if (frame.args[0] === "DEL") {
          const uri = headers.get("uri");
          const member = uri?.match(/^\/circle\/roster\(IM\)\/user\(1:([^)]+)\)$/)?.[1].toLowerCase();
          if (member) this.updatePresence(key, member, {status: "FLN"});
          if (uri === "/circle") {
            this.groups.delete(key);
            this.subscribed.delete(key);
            this.session.updateContact(key, {status: "FLN", listMask: 0, removed: true});
          }
          return;
        }
        if (!body.length || (headers.get("publication") !== "1.0" &&
            headers.get("content-type") !== "application/circles+xml")) return;
        const doc = new DOMParser().parseFromString(decoder.decode(body), "text/xml");
        if (doc.documentElement.localName !== "circle") return;
        const name = doc.querySelector("MFN")?.textContent.trim();
        if (name) circle.name = name;
        const roster = doc.querySelector("roster");
        if (roster) {
          const emails = [...roster.getElementsByTagName("id")].map(node => node.textContent.trim())
            .filter(id => id.startsWith("1:")).map(id => id.slice(2).split(";")[0].toLowerCase()).filter(email => passport.test(email));
          circle.online = new Map(emails.map(email => [email, circle.online.get(email) || {status: "NLN"}]));
        }
        this.publish(circle);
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
      if (type === "Text") this.emit("message", key, {sender, text: decoder.decode(body).replace(/\0$/, "")});
      if (type === "Control" && headers.get("message-subtype") === "Typing") this.emit("typing", key, {sender});
      if (type === "Nudge") this.emit("nudge", key, {sender});
    }

    send(key, type, text) {
      key = groupKey(key);
      const circle = this.get(key);
      if (!this.subscribed.has(key) || !circle || circle.blocked) throw new Error("This Messenger group is unavailable.");
      const recipients = this.recipients(circle);
      if (!recipients.length) throw new Error("Send a message when another group member is online.");
      if (type === "Nudge" && !recipients.every(supportsNudge)) {
        throw new Error("All online group members must support nudges.");
      }
      const length = utf8.encode(text).length;
      if (length > 1200) throw new Error("A Circle message can contain up to 1,200 UTF-8 bytes.");
      const from = this.session.username;
      const typeHeaders = type === "Control" ? ["Content-Type: text/x-msmsgscontrol", "Message-Subtype: Typing",
        "TypingUser: " + from] : ["Content-Type: text/plain; charset=UTF-8"];
      const payload = ["Routing: 1.0", "To: 9:" + key + ";path=IM", "From: 1:" + from + ";epid={" + this.session.device + "}", "",
        "Reliability: 1.0", "Stream: 0", "Segment: 0", "", "Messaging: 1.0", "Content-Length: " + length,
        ...typeHeaders, "Content-Transfer-Encoding: 7bit", "Message-Type: " + type, "MIME-Version: 1.0", "", text].join("\r\n");
      return this.session.ns.dispatch("SDG", [], payload, error => {
        if (!this.session.signal.aborted) this.emit("chatError", key, {message: error.message});
      });
    }

    sendText(key, text) { return this.send(key, "Text", text); }
    sendTyping(key) { return this.send(key, "Control", "\r\n"); }
    sendNudge(key) { return this.send(key, "Nudge", "ID: 1\r\n\r\n"); }
  };
})();
