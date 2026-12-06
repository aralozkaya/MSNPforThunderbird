"use strict";

globalThis.MsnpSession = (() => {
  const encode = new TextEncoder();
  const decode = new TextDecoder();
  const product = "PROD0120PW!CCV9@";
  const statuses = new Set(["NLN", "BSY", "IDL", "BRB", "AWY", "PHN", "LUN", "HDN"]);

  function xml(text) {
    return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  }

  function challengeResponse(challenge) {
    const input = encode.encode(challenge + "C1BX{V4W}Q3*10SM");
    const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
    hash.initWithString("md5");
    hash.update(input, input.length);
    const bytes = Uint8Array.from(hash.finish(false), ch => ch.charCodeAt(0));
    const seed = new DataView(bytes.buffer);
    const raw = challenge + product;
    const padded = encode.encode(raw + "0".repeat(8 - raw.length % 8));
    const words = new DataView(padded.buffer);
    const mod = 0x7fffffffn;
    const word = (view, offset) => BigInt(view.getUint32(offset, true)) & mod;
    let high = 0n, low = 0n;
    for (let i = 0; i < words.byteLength; i += 8) {
      let tmp = (word(words, i) * 0x0e79a9c1n + high) % mod;
      tmp = (tmp * word(seed, 0) + word(seed, 4)) % mod;
      high = ((word(words, i + 4) + tmp) * word(seed, 8) + word(seed, 12)) % mod;
      low += high + tmp;
    }
    const key = new Uint8Array(8);
    const view = new DataView(key.buffer);
    view.setUint32(0, Number((high + word(seed, 4)) % mod), true);
    view.setUint32(4, Number((low + word(seed, 12)) % mod), true);
    return Array.from(bytes, (b, i) => (b ^ key[i % 8]).toString(16).padStart(2, "0")).join("");
  }

  function membershipXml(contacts, initial) {
    const domains = new Map();
    for (const contact of contacts) {
      const split = contact.email.lastIndexOf("@");
      const mask = contact.listMask & 7;
      if (split <= 0 || !mask) continue;
      const domain = contact.email.slice(split + 1);
      if (!domains.has(domain)) domains.set(domain, []);
      domains.get(domain).push('<c n="' + xml(contact.email.slice(0, split)) + '" l="' + mask +
        '" t="' + Number(contact.networkId || 1) + '"/>');
    }
    let body = initial ? '<ml l="1">' : "<ml>";
    for (const [domain, entries] of domains) body += '<d n="' + xml(domain) + '">' + entries.join("") + "</d>";
    return body + "</ml>";
  }

  function identity(raw) {
    return (raw || "").split(";")[0].replace(/^\d+:/, "").toLowerCase();
  }

  return class MsnpSession {
    constructor(options) {
      this.options = options;
      this.username = options.username.trim();
      this.device = options.deviceId.replace(/^\{|\}$/g, "").toLowerCase();
      this.devices = new Map([[this.device, "Thunderbird"]]);
      this.status = options.initialStatus || "NLN";
      this.text = options.initialText || "";
      this.abort = new AbortController();
      this.signal = this.abort.signal;
      this.contacts = new Map();
      this.circles = new MsnpCircles(this);
      this.rosterQueue = Promise.resolve();
      this.pendingChat = [];
    }

    async negotiate() {
      const endpoints = this.options.endpoints;
      let host = endpoints.host, port = endpoints.port;
      for (let redirects = 0; redirects <= 5; redirects++) {
        let socket;
        socket = await MsnpTransport.connect({
          host, port, tls: endpoints.tls, signal: this.signal,
          onFrame: frame => this.receive(frame),
          onClose: error => { if (this.ns === socket) this.fail(error); },
        });
        this.ns = socket;
        const version = await socket.request("VER", ["MSNP18", "CVR0"]);
        if (!version.args.slice(1).includes("MSNP18")) throw new Error("The server does not support MSNP18.");
        await socket.request("CVR", ["0x0409", "winnt", "6.1", "i386", "MSNMSGR", "14.0.8117.0416", "msmsgs", this.username]);
        const frame = await socket.request("USR", ["SSO", "I", this.username], null, { expected: ["USR", "XFR"] });
        const [, type, value, policy, nonce] = frame.args;
        if (frame.command === "XFR" && type === "NS") {
          ({ host, port } = MsnpTransport.parseEndpoint(value, port));
          this.ns = null;
          socket.close();
          continue;
        }
        if (frame.command !== "USR" || type !== "SSO" || value !== "S" || !policy || !nonce) {
          throw new Error("The server returned an invalid MSNP18 sign-in challenge.");
        }
        return { policy, nonce };
      }
      throw new Error("Too many notification-server redirects.");
    }

    async connect() {
      const { endpoints, password, onState } = this.options;
      try {
        onState?.("Negotiating MSNP18");
        const challenge = await this.negotiate();
        onState?.("Signing in");
        const tokens = await MsnpAuth.authenticate({ ...challenge, url: endpoints.authUrl,
          username: this.username, password, signal: this.signal });
        const reply = await this.ns.request("USR", ["SSO", "S", tokens.ticket, tokens.proof, this.device]);
        if (reply.args[1] !== "OK") throw new Error("Messenger sign-in was rejected.");
        this.rosterOptions = { url: endpoints.rosterUrl, username: this.username,
          ticket: tokens.contactsTicket, signal: this.signal };
        this.chats = new MsnpChats({ username: this.username, endpointId: this.device,
          signal: this.signal, tls: endpoints.tls, emit: this.options.onChat, fetchOffline: this.options.fetchOffline !== false,
          receiptStore: this.options.receiptStore,
          requestNS: (...args) => this.ns.request(...args), sendNS: (...args) => this.ns.dispatch(...args),
          receiptStore: this.options.receiptStore,
          rsiUrl: this.options.fetchOffline === false ? null : endpoints.rsiUrl,
          rsiTicket: tokens.offlineTicket || tokens.tokens?.["messenger.msn.com"] });
        for (const frame of this.pendingChat.splice(0)) this.chats.receive(frame);
        onState?.("Synchronizing contacts");
        await this.refreshContacts();
        const list = [...this.contacts.values()].filter(c => c.networkId !== 9);
        for (let i = 0; i < Math.max(1, list.length); i += 100) {
          await this.publish("ADL", list.slice(i, i + 100), true);
        }
        await this.ns.request("UUX", [], "<EndpointData><Capabilities>0:0</Capabilities></EndpointData>");
        await this.ns.request("UUX", [], "<Data><MachineGuid>" + xml(this.device) + "</MachineGuid></Data>");
        await this.ns.request("UUX", [], "<PrivateEndpointData><EpName>Thunderbird</EpName><Idle>false</Idle><ClientType>1</ClientType><State>" +
          xml(this.status) + "</State></PrivateEndpointData>");
        await this.publishPresence(this.status, this.text || null);
        await this.circles.subscribe();
        const displayName = this.options.displayName;
        if (displayName && displayName !== this.username && displayName !== this.ownerName) {
          await this.setDisplayName(displayName);
        }
        this.connected = true;
        this.schedulePing(60);
      } catch (error) {
        this.disconnect();
        throw this.failure || error;
      }
    }

    rosterWork(operation) {
      const result = this.rosterQueue.then(operation);
      this.rosterQueue = result.catch(() => {});
      return result;
    }

    refreshContacts() {
      return this.rosterWork(() => this.readRoster());
    }

    async readRoster() {
      const {contacts, circles, groups, circleTicket, ownerName} = await MsnpRoster.fetchSnapshot(this.rosterOptions);
      if (this.signal.aborted) throw new Error("Roster sync cancelled.");
      this.ownerName = ownerName;
      this.groups = groups || new Map();
      this.circles.replace(circles, circleTicket);
      const seen = new Set();
      const circleBuddies = [...this.circles.groups.values()].map(c => ({ ...c, listMask: c.blocked ? 5 : 3 }));
      for (const contact of [...contacts, ...circleBuddies]) {
        const email = identity(contact.email);
        seen.add(email);
        this.updateContact(email, contact);
      }
      for (const [email, contact] of this.contacts) {
        if (seen.has(email) || contact.listMask === undefined) continue;
        this.contacts.delete(email);
        this.options.onContact?.({ ...contact, listMask: 0, removed: true });
      }
      if (this.connected) await this.circles.subscribe();
      this.options.onRoster?.([...this.contacts.values()].filter(contact => contact.listMask & 1));
    }

    updateContact(email, patch) {
      if (!email || email === this.username.toLowerCase()) return;
      const contact = { status: "FLN", text: "", ...this.contacts.get(email), ...patch, email };
      this.contacts.set(email, contact);
      this.options.onContact?.(contact);
    }

    async publish(command, contacts, initial = false) {
      const response = await this.ns.request(command, [], membershipXml(contacts, initial));
      if (response.args[1] !== "OK") throw new Error("Messenger rejected the contact-list change.");
    }

    async publishPresence(status, text) {
      if (!statuses.has(status)) throw new Error("Unknown Messenger status.");
      if (text !== null) {
        await this.ns.request("UUX", [], "<Data><PSM>" + xml(text) + "</PSM><MachineGuid>" +
          xml(this.device) + "</MachineGuid></Data>");
      }
      await this.ns.request("CHG", [status, "2684354560:0", "0"]);
    }

    async setDisplayName(name) {
      const value = String(name).trim();
      if (!value || value === this.ownerName) return;
      await this.ns.request("PRP", ["MFN", encodeURIComponent(value)]);
      this.ownerName = value;
    }

    async setPresence(status, text = "") {
      const changedText = text !== this.text;
      this.status = status;
      this.text = text;
      if (this.connected) await this.publishPresence(status, changedText ? text : null);
    }

    receive(frame) {
      const { command, args, payload } = frame;
      if (this.signal.aborted) return;
      if (command === "CHL") {
        const response = challengeResponse(args.at(-1));
        this.ns.request("QRY", [product], response).catch(error => this.fail(error));
      } else if (command === "OUT") {
        this.fail(new Error(args[0] === "OTH" ? "Another session signed this account out." : "The notification server ended the session."));
      } else if (command === "QNG") {
        this.schedulePing(Number(args[0]) || 60);
      } else if (["SDG", "NFY", "PUT"].includes(command)) {
        this.circles.receive(frame);
      } else if (command === "ILN" || command === "NLN") {
        const offset = command === "ILN" ? 1 : 0;
        if (args[offset + 1]?.includes(";via=9:")) return;
        const email = identity(args[offset + 1]);
        const nameIndex = offset + (command === "ILN" && /^\d+$/.test(args[offset + 2]) ? 3 : 2);
        let name = args[nameIndex] || email;
        try { name = decodeURIComponent(name); } catch {}
        this.updateContact(email, { status: args[offset], name });
      } else if (command === "FLN") {
        this.updateContact(identity(args[0]), { status: "FLN" });
      } else if (command === "UBX" && payload) {
        const doc = new DOMParser().parseFromString(decode.decode(payload), "text/xml");
        if (identity(args[0]) === this.username.toLowerCase() && doc.documentElement.localName === "Data") {
          const devices = new Map([[this.device, "Thunderbird"]]);
          for (const node of doc.querySelectorAll("EndpointData[id], PrivateEndpointData[id]")) {
            const id = node.getAttribute("id").replace(/^\{|\}$/g, "").toLowerCase();
            if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) continue;
            devices.set(id, node.querySelector("EpName")?.textContent.trim() ||
              devices.get(id) || this.devices.get(id) || "Messenger device");
          }
          if (devices.size > 1 || doc.querySelector("[id]")) this.devices = devices;
        }
        const psm = doc.getElementsByTagName("PSM")[0];
        if (psm) this.updateContact(identity(args[0]), { text: psm.textContent });
      } else if ((command === "ADL" || command === "RML" || command === "NOT") && payload && this.rosterOptions) {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => this.refreshContacts().catch(() => {}), 600);
      } else if (["MSG", "UBM", "RNG"].includes(command)) {
        if (this.chats) this.chats.receive(frame);
        else if (this.pendingChat.length < 16) this.pendingChat.push(frame);
      }
    }

    schedulePing(seconds) {
      clearTimeout(this.pingTimer);
      this.pingTimer = setTimeout(() => {
        try {
          this.ns.send("PNG");
          this.pingTimer = setTimeout(() => this.fail(new Error("Messenger did not answer the keepalive.")), 30000);
        } catch (error) {
          this.fail(error);
        }
      }, Math.min(240, Math.max(5, seconds)) * 1000);
    }

    fail(error) {
      if (this.signal.aborted) return;
      const notify = this.connected;
      this.failure = error;
      this.disconnect();
      if (notify) this.options.onError?.(error);
    }

    disconnect() {
      if (this.signal.aborted) return;
      this.connected = false;
      clearTimeout(this.pingTimer);
      clearTimeout(this.refreshTimer);
      const ns = this.ns;
      this.ns = null;
      this.chats?.close();
      if (ns && !ns.closed) {
        try { ns.send("OUT"); } catch {}
      }
      this.abort.abort();
      ns?.close();
      this.pendingChat.length = 0;
      this.rosterOptions = null;
    }

    sendMessage(peer, text, options) { return this.chats.sendText(peer, text, options); }
    sendTyping(peer) { return this.chats.sendTyping(peer); }

    async changeContactGroup(email, oldName, newName) {
      if (!this.connected) throw new Error("Connect to Messenger to change groups.");
      return this.rosterWork(async () => {
        const contact = this.contacts.get(identity(email));
        if (!contact?.guid || contact.networkId === 9) throw new Error("This contact cannot be assigned to a Messenger group.");
        const idByName = name => [...this.groups].find(entry => entry[1] === name)?.[0];
        try {
          // Add first so a failed destination assignment preserves the original group.
          if (newName && !contact.groups.includes(newName)) {
            const group = idByName(newName) || await MsnpRoster.createGroup(this.rosterOptions, newName);
            await MsnpRoster.setGroupMember(this.rosterOptions, group, contact.guid, true);
          }
          const oldGroup = oldName && oldName !== newName && idByName(oldName);
          if (oldGroup && contact.groups.includes(oldName)) {
            await MsnpRoster.setGroupMember(this.rosterOptions, oldGroup, contact.guid, false);
          }
        } catch (error) {
          if (!this.signal.aborted) await this.readRoster().catch(() => {});
          throw error;
        }
        await this.readRoster();
      });
    }

    editContact(action, email, name = this.ownerName || this.username) {
      if (!this.connected) return Promise.reject(new Error("Connect to Messenger to change contacts."));
      return this.rosterWork(async () => {
        email = String(email).trim().toLowerCase();
        if (!/^[^@\s<>;]+@[^@\s<>;]+$/.test(email) || email === this.username.toLowerCase()) {
          throw new Error("Enter another user's Messenger address.");
        }
        if (action === "accept" || action === "deny") await this.readRoster();
        const contact = this.contacts.get(identity(email));
        const options = { ...this.rosterOptions, email };
        const role = async (roleName, remove = false) => {
          await MsnpRoster.membership({ ...options, role: roleName, remove, membershipId: contact?.membershipIds?.[roleName] });
        };
        const wire = (verb, listMask) => this.publish(verb, [{ email, listMask, networkId: contact?.networkId || 1 }]);
        try {
          if (contact?.networkId === 9) {
            if (action !== "block" && action !== "unblock") throw new Error("Use Circle settings to manage this group.");
            await wire("ADL", action === "block" ? 4 : 3);
          } else if (action === "add" || action === "accept") {
            if (action === "accept" && !(contact?.listMask & 16)) throw new Error("This contact request has already been resolved.");
            if (!(contact?.listMask & 1)) {
              const guid = contact?.guid || await MsnpRoster.add({ ...options, name, accept: action === "accept" });
              await MsnpRoster.update({ ...options, guid, enabled: true });
              if (!(contact?.listMask & 4)) await wire("ADL", 2);
              await wire("ADL", 1);
            }
          } else if (action === "remove") {
            if (contact?.guid) await MsnpRoster.update({ ...options, guid: contact.guid, enabled: false });
            await wire("RML", 1);
          } else if (action === "block" || action === "unblock") {
            const block = action === "block";
            const clear = block ? 2 : 4, add = block ? 4 : 2;
            if (contact?.listMask & clear) {
              await role(block ? "Allow" : "Block", true);
              await wire("RML", clear);
            }
            if (!(contact?.listMask & add)) {
              await role(block ? "Block" : "Allow");
              await wire("ADL", add);
            }
          } else if (action !== "deny") {
            throw new Error("Unknown contact operation.");
          }
          if (["accept", "deny"].includes(action) && contact?.listMask & 16) {
            if (!(contact.listMask & 8)) await role("Reverse");
            await role("Pending", true);
          }
        } catch (error) {
          if (!this.signal.aborted) await this.readRoster().catch(() => {});
          throw error;
        }
        await this.readRoster();
      });
    }
    addContact(email, name) { return this.editContact("add", email, name); }
    removeContact(email) { return this.editContact("remove", email); }
    setBlocked(email, blocked) { return this.editContact(blocked ? "block" : "unblock", email); }
    respondToContactRequest(email, accept) { return this.editContact(accept ? "accept" : "deny", email); }
  };
})();
