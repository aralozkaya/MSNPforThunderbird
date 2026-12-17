"use strict";

globalThis.MsnpAccount = (() => {
  const { GenericAccountPrototype, GenericAccountBuddyPrototype } =
    ChromeUtils.importESModule("resource:///modules/jsProtoHelper.sys.mjs");
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
  const status = Ci.imIStatusInfo;
  const avatarInterval = 10 * 60 * 1000;
  const rejectedPassword = "The Messenger service rejected your sign-in. Check your email address and password.";
  const statuses = {
    NLN: status.STATUS_AVAILABLE, BSY: status.STATUS_UNAVAILABLE, PHN: status.STATUS_UNAVAILABLE,
    AWY: status.STATUS_AWAY, BRB: status.STATUS_AWAY, LUN: status.STATUS_AWAY,
    IDL: status.STATUS_IDLE, FLN: status.STATUS_OFFLINE, HDN: status.STATUS_INVISIBLE,
  };
  function presence(info) {
    return Object.keys(statuses).find(key => statuses[key] === info.statusType) || "NLN";
  }

  function confirmSavedPassword(username, origin) {
    const prompt = Services.prompt;
    const flags = prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING +
      prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_IS_STRING +
      prompt.BUTTON_POS_2 * prompt.BUTTON_TITLE_CANCEL + prompt.BUTTON_POS_1_DEFAULT;
    return prompt.confirmEx(null, "Use saved Messenger password?",
      "Allow Thunderbird to send the password saved for " + username + " to " + origin + "?",
      flags, "Use Saved Password", "Enter a Password", null, null, {});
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
    connect() { this.startSession(undefined, true); },
    startSession(password, nativeLogin = false) {
      if (this.session || this.connecting || this.connected) return;
      const retryingAuth = this.imAccount.connectionErrorReason === Ci.prplIAccount.ERROR_AUTHENTICATION_FAILED;
      this.reportConnecting();
      if (!this.provider.active) {
        this.finish(Ci.prplIAccount.ERROR_OTHER_ERROR, "Restart Thunderbird to load the enabled Messenger add-on.");
        return;
      }
      let endpoints;
      try { endpoints = MsnpSettings.read(this); }
      catch (err) { this.finish(Ci.prplIAccount.ERROR_INVALID_SETTINGS, err.message); return; }
      const authOrigin = new URL(endpoints.authUrl).origin;
      let cached = nativeLogin && this.reconnectPassword?.origin === authOrigin ? this.reconnectPassword : null;
      if (cached) {
        password = cached.value;
      } else if (nativeLogin && this.prefs.getStringPref("credentialOrigin", "") === authOrigin) {
        password = this.imAccount.password;
      } else if (nativeLogin && !this.prefs.prefHasUserValue("credentialOrigin")) {
        const legacyPassword = this.imAccount.password;
        if (legacyPassword) {
          const choice = confirmSavedPassword(this.name, authOrigin);
          if (!this.provider.active || !this.connecting) return;
          if (choice !== 0 && choice !== 1) {
            this.finish(Ci.prplIAccount.ERROR_INVALID_SETTINGS, "Confirm the sign-in service to use the saved Messenger password.");
            return;
          }
          if (choice === 0) password = this.imAccount.password;
          this.prefs.setStringPref("credentialOrigin", password ? authOrigin : "");
          this.imAccount.save();
        }
      }
      if (nativeLogin && !password) {
        const entry = { value: "" };
        const remember = { value: false };
        const message = "Enter the Messenger password for " + this.name + " at " + authOrigin + ".";
        if (!Services.prompt.promptPassword(null, "Messenger sign-in", retryingAuth ? rejectedPassword + "\n\n" + message : message,
          entry, "Save password", remember) || !entry.value) {
          this.finish(retryingAuth ? Ci.prplIAccount.ERROR_AUTHENTICATION_FAILED : Ci.prplIAccount.ERROR_INVALID_SETTINGS,
            retryingAuth ? rejectedPassword : "Enter a password for the configured sign-in service.");
          return;
        }
        password = entry.value;
        cached = this.reconnectPassword = {origin: authOrigin, value: password, save: remember.value};
      }
      if (!this.provider.active || !this.connecting) return;
      if (!this.prefs.prefHasUserValue("deviceId")) {
        this.prefs.setStringPref("deviceId", Services.uuid.generateUUID().toString());
      }
      const info = this.imAccount.statusInfo;
      let authenticated = false;
      const session = new MsnpSession({
        username: this.name, password, endpoints,
        deviceId: this.prefs.getStringPref("deviceId"), displayName: this.effectiveDisplayName(),
        receiptStore: endpoints.rsiUrl ? MsnpOffline.receipts(this.imAccount.id, endpoints.rsiUrl) : null,
        fetchOffline: this.getBool("receiveOffline"),
        initialStatus: presence(info), initialText: info.statusText || "",
        onState: stage => { if (this.session === session && this.connecting) this.reportConnecting(stage); },
        onAuthenticated: () => {
          authenticated = true;
          if (this.session === session && cached?.save) {
            cached.save = false;
            this.rememberForOrigin(cached);
          }
        },
        onRoster: contacts => {
          if (this.session !== session) return;
          const forward = new Set(contacts.map(contact => this.normalize(contact.email)));
          for (const email of this.buddies.keys()) {
            if (!forward.has(email)) this.updateContact({ email, removed: true, listMask: 0 });
          }
          for (const conv of this.conversations.values()) {
            if (conv.name.startsWith("circle:") && !conv.left) session.circles.refreshMembers(conv.name);
          }
        },
        onContact: contact => { if (this.session === session) this.updateContact(contact); },
        onPictureAnnouncement: () => {
          if (this.session !== session || !this.getBool("syncPicture")) return;
          if (this.pictureEdit && session.ownAnnouncement !== this.pictureEdit.announcement) this.pictureEdit = null;
          this.invalidatePictureSync();
          this.refreshOwnPicture();
        },
        onChat: (type, data) => { return this.session === session && MsnpConversations.handle(this, type, data); },
        onError: err => { if (this.session === session) this.failed(err); },
      });
      this.session = session;
      const statusObserver = {observe: (subject, topic) => {
        if (topic === "status-changed" && this.session === session && subject.statusType !== status.STATUS_OFFLINE) {
          this.observe(subject, topic);
        }
      }};
      info.addObserver?.(statusObserver);
      this.stopPendingStatus = () => info.removeObserver?.(statusObserver);
      session.connect().then(() => {
        if (this.session === session) {
          this.stopPendingStatus();
          this.stopPendingStatus = null;
          this.reportConnected();
          this.refreshDisplayName();
          MsnpChatControls.refresh();
          this.refreshContactPictures();
          this.avatarTimer = setInterval(() => {
            this.refreshContactPictures();
            if (this.getBool("syncPicture")) this.refreshOwnPicture();
          }, avatarInterval);
          this.refreshOwnPicture();
        }
      }, error => {
        if (this.session !== session) return;
        const rejected = !authenticated && error?.code === "auth";
        if (rejected && nativeLogin) {
          this.reconnectPassword = null;
          const pendingSave = cached && this.pendingPasswordSave === cached;
          if (pendingSave) this.pendingPasswordSave = null;
          if (pendingSave || (this.prefs.getStringPref("credentialOrigin", "") === authOrigin &&
              this.imAccount.password === password)) {
            this.prefs.setStringPref("credentialOrigin", "");
            this.imAccount.save();
          }
        }
        this.failed(error, rejected);
        if (rejected && nativeLogin && !Services.io?.offline && info.statusType > status.STATUS_OFFLINE &&
            this.provider.active && this.provider.accounts.has(this)) this.connect();
      });
    },
    effectiveDisplayName() {
      return this.imAccount.alias?.trim() || IMServices.core.globalUserStatus.displayName?.trim() || this.name;
    },
    refreshDisplayName() {
      if (!this.connected || !this.session) return;
      this.session.setDisplayName(this.effectiveDisplayName()).catch(err => this.WARN(err.message));
    },
    queueGlobalPicture() {
      if (!this.prefs.prefHasUserValue("overridePicture")) this.pictureSelectionChanged();
    },
    async selectPicture(bytes) {
      if (bytes && MsnpProfile.cleared(bytes)) throw new Error("This image is reserved for clearing a roaming picture.");
      if (bytes) bytes = MsnpProfile.raster(bytes, true).bytes;
      if (this.connected && this.session?.profileOptions && this.getBool("syncPicture")) {
        if (bytes !== null) MsnpProfileSync.savePicture(this.prefs, bytes);
        this.pictureEdit = {bytes, announcement: this.session.ownAnnouncement};
      } else {
        this.pictureEdit = null;
        MsnpProfileSync.savePicture(this.prefs, bytes);
      }
      this.pictureSelectionChanged();
      await this.profileWrites;
    },
    invalidatePictureSync() {
      this.pictureRevision++;
      this.siblingDownload?.abort();
    },
    pictureSelectionChanged() {
      this.prefs.setBoolPref("pictureChosen", true);
      this.deferredPictureConflict = null;
      this.invalidatePictureSync();
      this.refreshOwnPicture(true);
    },
    setBool(name) {
      if (name !== "syncPicture") return;
      this.pictureEdit = null;
      this.invalidatePictureSync();
      this.deferredPictureConflict = null;
      this.refreshOwnPicture(true);
    },
    refreshOwnPicture(showError = false) {
      const session = this.session;
      if (!this.connected || !session) return;
      const revision = this.pictureRevision;
      this.profileWrites = this.profileWrites
        .then(() => {
          if (session === this.session && revision === this.pictureRevision) {
            return MsnpProfileSync.sync(this, session, revision);
          }
        })
        .catch(error => {
          if (session !== this.session || revision !== this.pictureRevision) return;
          this.pictureEdit = null;
          this.WARN("Could not synchronize the Messenger profile picture: " + error.message);
          const win = Services.wm.getMostRecentWindow("mail:3pane");
          if (showError && win) Services.prompt.alert(win, "Messenger display picture", error.message);
        });
    },
    async rememberForOrigin(credential) {
      const {origin, value: password} = credential;
      this.pendingPasswordSave = credential;
      const realm = "im://" + this.protocol.id;
      const key = this.normalizedName;
      this.prefs.setStringPref("credentialOrigin", "");
      this.imAccount.save();
      try {
        this.imAccount.password = password;
        for (let attempt = 0; attempt < 20 && this.pendingPasswordSave === credential; attempt++) {
          const logins = await Services.logins.searchLoginsAsync({origin: realm, httpRealm: realm});
          if (this.pendingPasswordSave !== credential) return;
          if (logins.some(login => login.username === key && login.password === password)) {
            this.prefs.setStringPref("credentialOrigin", origin);
            this.imAccount.save();
            if (this.reconnectPassword === credential) this.reconnectPassword = null;
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } catch {
        // Leave the password unbound if Thunderbird's Login Manager cannot confirm the write.
      } finally {
        if (this.pendingPasswordSave === credential) this.pendingPasswordSave = null;
      }
    },
    failed(error, rejected = false) {
      this.finish(rejected || error?.code === 911 ? Ci.prplIAccount.ERROR_AUTHENTICATION_FAILED : error?.code === "remote-signout"
        ? Ci.prplIAccount.ERROR_OTHER_ERROR : Ci.prplIAccount.ERROR_NETWORK_ERROR,
        rejected ? rejectedPassword : error?.message || "Messenger connection failed.");
    },
    disconnect() { this.finish(Ci.prplIAccount.NO_ERROR, ""); },
    finish(reason, message) {
      const session = this.session;
      this.session = null;
      this.invalidatePictureSync();
      this.pictureEdit = null;
      this.stopPendingStatus?.();
      this.stopPendingStatus = null;
      clearInterval(this.avatarTimer);
      this.avatarQueue.clear();
      this.avatarDownloads.clear();
      this.reportDisconnecting(reason, message);
      try { session?.disconnect(); }
      finally {
        for (const buddy of this.buddies.values()) buddy.setStatus(status.STATUS_OFFLINE, "");
        for (const conv of this.conversations.values()) {
          conv.offers?.clear();
          if (conv.isChat) conv.left = true;
        }
        this.requests.clear();
        this.reportDisconnected();
        MsnpChatControls.refresh();
      }
    },
    observe(subject, topic) {
      if (topic === "status-changed" && this.session) {
        const session = this.session;
        Promise.resolve(session.setPresence(presence(subject), subject.statusText || "")).catch(err => {
          if (this.session === session) this.failed(err);
        });
      }
    },
    createConversation(name) {
      const key = this.normalize(name);
      if (!key) throw new Error("Choose another Messenger user.");
      const isCircle = this.session?.circles?.has(key) || this.contacts.get(key)?.networkId === 9;
      return MsnpConversations.get(this, isCircle ? "circle:" + key : key, isCircle);
    },
    refreshContactPictures() {
      for (const [email, contact] of this.contacts) this.queueContactPicture(email, contact);
    },
    queueContactPicture(email, contact) {
      if (!this.connected || !this.session || !this.buddies.has(email) || !contact.avatarDescriptor ||
          (contact.listMask & 4) || !statuses[contact.status] || contact.status === "FLN") return;
      this.avatarQueue.add(email);
      if (this.avatarWorker === this.session) return;
      const session = this.session;
      this.avatarWorker = session;
      this.drainPictures(session);
    },
    async drainPictures(session) {
      try {
        while (session === this.session && this.avatarQueue.size) {
          const email = this.avatarQueue.values().next().value;
          this.avatarQueue.delete(email);
          const contact = this.contacts.get(email);
          if (!contact?.avatarDescriptor || contact.status === "FLN" || (contact.listMask & 4)) continue;
          try { await this.downloadAvatar(email, true); } catch {}
          if (this.avatarQueue.size && session === this.session) {
            await new Promise(resolve => setTimeout(resolve, 350));
          }
        }
      } finally {
        if (this.avatarWorker === session) this.avatarWorker = null;
      }
    },
    async downloadAvatar(email, background = false) {
      const session = this.session;
      const buddy = this.buddies.get(email);
      const descriptor = this.contacts.get(email)?.avatarDescriptor;
      if (!session) throw new Error("Connect to Messenger to download a contact photo.");
      if (!buddy || !descriptor) throw new Error("This contact did not publish a display picture.");
      if (MsnpMedia.descriptor(descriptor).type !== 3) throw new Error("Expected a Messenger display picture.");
      const previous = this.avatarDownloads.get(email);
      if (previous?.descriptor === descriptor && previous.buddy === buddy) return previous.task;
      const task = (async () => {
        const bytes = await session.chats.requestObject(email, descriptor, {background});
        if (session !== this.session || descriptor !== this.contacts.get(email)?.avatarDescriptor ||
            buddy !== this.buddies.get(email)) return;
        if (MsnpProfile.cleared(bytes)) {
          buddy.buddyIconFilename = "";
          this.contacts.get(email).avatarDescriptor = null;
        } else {
          buddy.buddyIconFilename = MsnpProfile.raster(bytes, true).dataURI;
        }
      })();
      this.avatarDownloads.set(email, {descriptor, buddy, task});
      try { await task; }
      finally {
        if (this.avatarDownloads.get(email)?.task === task) this.avatarDownloads.delete(email);
      }
    },
    makeBuddy(existing, tag, email) {
      const buddy = Object.create(buddyPrototype);
      buddy._init(this, existing, tag, email);
      this.buddies.set(this.normalize(buddy.userName), buddy);
      return buddy;
    },
    loadBuddy(existing, tag) { return this.makeBuddy(existing, tag); },
    addBuddy(tag, email) { this.editContact("add", email, tag); },
    async editContact(action, email, tag) {
      try {
        if (!this.connected) throw new Error("Connect to Messenger to change contacts.");
        if (action === "add") {
          const session = this.session;
          await session.addContact(email, email);
          if (tag && tag.id !== IMServices.tags.defaultTag.id) {
            await session.changeContactGroup(email, "", tag.name);
          }
        } else await this.session.removeContact(email);
      } catch (err) {
        this.createConversation(email).writeMessage("", err.message, { system: true, error: true });
      }
    },
    updateContact(update) {
      const key = this.normalize(update.email);
      const previous = this.contacts.get(key);
      const contact = { ...previous, ...update };
      this.contacts.set(key, contact);
      if (contact.networkId === 9) {
        this.conversations.get("circle:" + key)?.syncCircle(contact);
        MsnpChatControls.refresh();
      }
      let buddy = this.buddies.get(key);
      const newBuddy = !buddy;
      if ((contact.listMask & 16) && !this.requests.has(key)) {
        this.requests.add(key);
        const session = this.session;
        const respond = async accept => {
          if (!session || session !== this.session || !(this.contacts.get(key)?.listMask & 16)) return;
          try { await session.respondToContactRequest(key, accept); }
          catch (error) {
            if (session !== this.session) return;
            this.requests.delete(key);
            const current = session.contacts.get(key);
            if (current?.listMask & 16) this.updateContact(current);
            this.createConversation(key).writeMessage("", error.message, { system: true, error: true });
          }
        };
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
      const group = contact.groups?.includes(buddy?.tag?.name) ? buddy.tag.name : contact.groups?.[0];
      const tag = group ? IMServices.tags.createTag(group) : IMServices.tags.defaultTag;
      if (buddy && buddy.tag.id !== tag.id) buddy.tag = tag;
      if (!buddy) {
        buddy = this.makeBuddy(null, tag, key);
        IMServices.contacts.accountBuddyAdded(buddy);
      }
      if (update.avatarDescriptor === null && buddy.buddyIconFilename) buddy.buddyIconFilename = "";
      buddy.serverAlias = (contact.name || key) + (contact.networkId === 9 ? " (Group)" : "");
      buddy.setStatus(statuses[contact.status] ?? status.STATUS_OFFLINE, contact.text || "");
      if (newBuddy || previous?.avatarDescriptor !== contact.avatarDescriptor || previous?.status === "FLN") {
        this.queueContactPicture(key, contact);
      }
    },
    unInit() {
      if (this.session) this.disconnect();
      this.reconnectPassword = null;
      this.pendingPasswordSave = null;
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
    Object.assign(account, { provider, session: null, profileWrites: Promise.resolve(), pictureRevision: 0, buddies: new Map(), contacts: new Map(), requests: new Set(), avatarQueue: new Set(), avatarDownloads: new Map(), conversations: new Map() });
    provider.accounts.add(account);
    return account;
  };
})();
