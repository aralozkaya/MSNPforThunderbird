"use strict";

globalThis.MsnpAccount = (() => {
  const { GenericAccountPrototype, GenericAccountBuddyPrototype } =
    ChromeUtils.importESModule("resource:///modules/jsProtoHelper.sys.mjs");
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
  const status = Ci.imIStatusInfo;
  const statuses = {
    NLN: status.STATUS_AVAILABLE, BSY: status.STATUS_UNAVAILABLE, PHN: status.STATUS_UNAVAILABLE,
    AWY: status.STATUS_AWAY, BRB: status.STATUS_AWAY, LUN: status.STATUS_AWAY,
    IDL: status.STATUS_IDLE, FLN: status.STATUS_OFFLINE, HDN: status.STATUS_INVISIBLE,
  };
  function presence(info) {
    return Object.keys(statuses).find(key => statuses[key] === info.statusType) || "NLN";
  }

  const buddyPrototype = {
    __proto__: GenericAccountBuddyPrototype,
    get canSendMessage() { return this._account.connected; },
    createConversation() { return this._account.createConversation(this.userName); },
    remove() { this._account.editContact("remove", this.userName); },
  };

  const accountPrototype = {
    __proto__: GenericAccountPrototype,
    get normalizedName() {
      // Thunderbird also uses this key for saved passwords and chat history.
      return this.name.toLowerCase() + "." + this.imAccount.id;
    },
    connect() { this.startSession(this.imAccount.password); },
    startSession(password) {
      if (this.session || this.connecting || this.connected) return;
      this.reportConnecting();
      if (!this.provider.active) {
        this.finish(Ci.prplIAccount.ERROR_OTHER_ERROR, "Restart Thunderbird to load the enabled Messenger add-on.");
        return;
      }
      let endpoints;
      try { endpoints = MsnpSettings.read(this); }
      catch (err) { this.finish(Ci.prplIAccount.ERROR_INVALID_SETTINGS, err.message); return; }
      if (!this.prefs.prefHasUserValue("deviceId")) {
        this.prefs.setStringPref("deviceId", Services.uuid.generateUUID().toString());
      }
      const info = this.imAccount.statusInfo;
      const session = new MsnpSession({
        username: this.name, password, endpoints,
        deviceId: this.prefs.getStringPref("deviceId"), displayName: info.displayName || "",
        receiptStore: endpoints.rsiUrl ? MsnpOffline.receipts(this.imAccount.id, endpoints.rsiUrl) : null,
        fetchOffline: this.getBool("receiveOffline"),
        initialStatus: presence(info), initialText: info.statusText || "",
        onState: stage => { if (this.session === session && this.connecting) this.reportConnecting(stage); },
        onRoster: contacts => {
          if (this.session !== session) return;
          const forward = new Set(contacts.map(contact => this.normalize(contact.email)));
          for (const email of this.buddies.keys()) {
            if (!forward.has(email)) this.updateContact({ email, removed: true, listMask: 0 });
          }
        },
        onContact: contact => { if (this.session === session) this.updateContact(contact); },
        onChat: (type, data) => { return this.session === session && MsnpConversations.handle(this, type, data); },
        onError: err => { if (this.session === session) this.failed(err); },
      });
      this.session = session;
      session.connect().then(() => {
        if (this.session === session) this.reportConnected();
      }, err => { if (this.session === session) this.failed(err); });
    },
    failed(error) {
      const auth = error?.code === "auth" || error?.code === "authentication";
      this.finish(auth ? Ci.prplIAccount.ERROR_AUTHENTICATION_FAILED : Ci.prplIAccount.ERROR_NETWORK_ERROR,
        error?.message || "Messenger connection failed.");
    },
    disconnect() { this.finish(Ci.prplIAccount.NO_ERROR, ""); },
    finish(reason, message) {
      const session = this.session;
      this.session = null;
      this.reportDisconnecting(reason, message);
      try { session?.disconnect(); }
      finally {
        for (const buddy of this.buddies.values()) buddy.setStatus(status.STATUS_OFFLINE, "");
        for (const conv of this.conversations.values()) {
          if (conv.isChat) conv.left = true;
        }
        this.requests.clear();
        this.reportDisconnected();
      }
    },
    observe(subject, topic) {
      if (topic === "user-display-name-changed" && this.session && subject.displayName) {
        this.session.setDisplayName(subject.displayName).catch(err => this.WARN(err.message));
      }
      if (topic === "status-changed" && this.session) {
        const session = this.session;
        Promise.resolve(session.setPresence(presence(subject), subject.statusText || "")).catch(err => {
          if (this.session === session) this.failed(err);
        });
      }
    },
    createConversation(name) {
      const key = this.normalize(name);
      const isCircle = this.session?.circles?.has(key) || this.contacts.get(key)?.networkId === 9;
      return MsnpConversations.get(this, isCircle ? "circle:" + key : key, isCircle);
    },
    makeBuddy(existing, tag, email) {
      const buddy = Object.create(buddyPrototype);
      buddy._init(this, existing, tag, email);
      this.buddies.set(this.normalize(buddy.userName), buddy);
      return buddy;
    },
    loadBuddy(existing, tag) { return this.makeBuddy(existing, tag); },
    addBuddy(tag, email) { this.editContact("add", email); },
    async editContact(action, email) {
      try {
        if (!this.connected) throw new Error("Connect to Messenger to change contacts.");
        if (action === "add") await this.session.addContact(email, email);
        else await this.session.removeContact(email);
      } catch (err) {
        this.createConversation(email).writeMessage("", err.message, { system: true, error: true });
      }
    },
    updateContact(update) {
      const key = this.normalize(update.email);
      const contact = { ...this.contacts.get(key), ...update };
      this.contacts.set(key, contact);
      let buddy = this.buddies.get(key);
      if ((contact.listMask & 16) && !this.requests.has(key)) {
        this.requests.add(key);
        const respond = accept => this.session?.respondToContactRequest(key, accept)?.catch(error =>
          this.createConversation(key).writeMessage("", error.message, { system: true, error: true }));
        this.addBuddyRequest(key, () => respond(true), () => respond(false));
      } else if (!(contact.listMask & 16)) {
        this.requests.delete(key);
      }
      if (update.removed || !(contact.listMask & 1)) {
        if (buddy && Number.isInteger(contact.listMask)) {
          GenericAccountBuddyPrototype.remove.call(buddy);
          this.buddies.delete(key);
        }
        return;
      }
      const tag = contact.groups?.[0] ? IMServices.tags.createTag(contact.groups[0]) : IMServices.tags.defaultTag;
      if (buddy && buddy.tag.id !== tag.id) buddy.tag = tag;
      if (!buddy) {
        buddy = this.makeBuddy(null, tag, key);
        IMServices.contacts.accountBuddyAdded(buddy);
      }
      buddy.serverAlias = contact.name || key;
      buddy.setStatus(statuses[contact.status] ?? status.STATUS_OFFLINE, contact.text || "");
    },
    unInit() {
      if (this.session) this.disconnect();
      this.provider.accounts.delete(this);
      for (const conv of this.conversations.values()) clearTimeout(conv.typingExpiry);
      this.conversations.clear();
      this.contacts.clear();
      this.buddies.clear();
    },
    remove() { this.unInit(); },
  };
  return function create(provider, protocol, imAccount) {
    const account = Object.create(accountPrototype);
    account._init(protocol, imAccount);
    Object.assign(account, { provider, session: null, buddies: new Map(), contacts: new Map(), requests: new Set(), conversations: new Map() });
    provider.accounts.add(account);
    return account;
  };
})();

