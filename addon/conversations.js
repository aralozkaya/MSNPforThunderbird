"use strict";

globalThis.MsnpConversations = (() => {
  const { GenericConvIMPrototype, GenericConvChatPrototype, GenericConvChatBuddyPrototype } =
    ChromeUtils.importESModule("resource:///modules/jsProtoHelper.sys.mjs");
  const { nsSimpleEnumerator } = ChromeUtils.importESModule("resource:///modules/imXPCOMUtils.sys.mjs");

  function channel(conv) {
    const session = conv._account.session;
    return conv.name.startsWith("circle:") ? session?.circles : session?.chats;
  }

  async function dispatchMessage(text, action = false, notification = false) {
    try {
      const chats = this._account.connected && channel(this);
      if (!chats) throw new Error("The Messenger account is disconnected.");
      const peer = this._account.contacts.get(this.name);
      await chats.sendText(this.name, action ? "/me " + text : text,
        { offline: !this.isChat && peer?.status === "FLN" });
      this.writeMessage(this._account.name, text, { outgoing: true, action, notification });
    } catch (error) {
      this.writeMessage("", error.message || "Message delivery failed.", { system: true, error: true });
    }
  }

  function applyMessengerEffects(text, format) {
    const effects = /(?:^|;)[ \t]*EF=([BIUS]{1,4})(?:;|$)/i.exec(format || "")?.[1].toUpperCase() || "";
    for (const [flag, tag] of [["B", "strong"], ["I", "em"], ["U", "u"], ["S", "strike"]]) {
      if (effects.includes(flag)) text = "<" + tag + ">" + text + "</" + tag + ">";
    }
    return text;
  }

  function prepareForDisplaying(message) {
    const converter = Cc["@mozilla.org/txttohtmlconv;1"].getService(Ci.mozITXTToHTMLConv);
    const escaped = converter.scanTXT(message.displayMessage, Ci.mozITXTToHTMLConv.kEntities);
    message.displayMessage = applyMessengerEffects(escaped, message.msnpFormat);
  }

  function close() {
    clearTimeout(this.typingExpiry);
    this._account.conversations.delete(this.name);
    if (!this.name.startsWith("circle:")) this._account.session?.chats?.leave(this.name);
    (this.isChat ? GenericConvChatPrototype : GenericConvIMPrototype).close.call(this);
  }

  const direct = {
    __proto__: GenericConvIMPrototype, dispatchMessage, close, prepareForDisplaying,
    supportTypingNotifications: true,
    setTypingState(state) {
      if (state === Ci.prplIConvIM.TYPING) {
        Promise.resolve(this._account.session?.chats?.sendTyping(this.name)).catch(() => {});
      }
    },
  };
  const group = {
    __proto__: GenericConvChatPrototype, dispatchMessage, close, prepareForDisplaying,
    get title() {
      const name = this.circle?.name || this.roomTitle;
      return name ? name + " (Group)" : "Messenger group chat";
    },
    get topic() {
      if (!this.name.startsWith("circle:")) return "";
      if (!(this.circle?.listMask & 1)) return "This Messenger group is unavailable.";
      if (this.left) return "Disconnected from Messenger.";
      if (this.circle.blocked) return "This Messenger group is blocked.";
      return this.circle.status === "NLN" ? "Online" : "Offline · No other group members are online";
    },
    syncCircle(contact) {
      const oldTitle = this.title, oldTopic = this.topic;
      this.circle = contact;
      this.left = !(contact?.listMask & 1);
      this.setMembers(this.left ? [] : contact.participants || [], contact?.memberRoles);
      if (this.title !== oldTitle) this.notifyObservers(null, "update-conv-title");
      if (this.topic !== oldTopic) this.notifyObservers(null, "chat-update-topic");
    },
    getNormalizedChatBuddyName(nick) {
      return nick === this.nick ? "" : nick;
    },
    setMembers(members, roles) {
      const names = new Set(members);
      if (!this.left) names.add(this.nick);
      for (const nick of this._participants.keys()) {
        if (!names.has(nick)) this.removeParticipant(nick);
      }
      const added = [];
      for (const nick of names) {
        const founder = roles?.get(nick) === "owner";
        const admin = roles?.get(nick) === "administrator";
        const existing = this._participants.get(nick);
        if (existing) {
          if (existing.founder !== founder || existing.admin !== admin) {
            Object.assign(existing, {founder, admin});
            this.notifyObservers(existing, "chat-buddy-update");
          }
          continue;
        }
        const member = Object.create(GenericConvChatBuddyPrototype);
        Object.assign(member, {name: nick, founder, admin});
        this._participants.set(nick, member);
        added.push(member);
      }
      if (added.length) this.notifyObservers(new nsSimpleEnumerator(added), "chat-buddy-add");
      if (!this.name.startsWith("sb:")) return;
      const title = [...names].filter(nick => nick !== this.nick).join(", ");
      if (title !== this.roomTitle) {
        this.roomTitle = title;
        this.notifyObservers(null, "update-conv-title");
      }
    },
  };

  function get(account, key, isGroup = false) {
    let conv = account.conversations.get(key);
    if (conv) return conv;
    conv = Object.create(isGroup ? group : direct);
    if (isGroup) conv._init(account, key, account.normalize(account.name));
    else {
      conv.buddy = account.buddies.get(key) || null;
      conv._init(account, key);
    }
    account.conversations.set(key, conv);
    if (key.startsWith("circle:")) {
      conv.syncCircle(account.contacts.get(key.slice("circle:".length)));
      account.session?.circles?.refreshMembers(key);
    }
    return conv;
  }

  function handle(account, type, data) {
    if (!data?.conversation || (type === "wink" && !msnpWinkPage)) return;
    const key = data.conversation;
    if (type === "typing" && key.startsWith("circle:")) return;
    if (type === "group-ended") {
      const closed = account.conversations.get(key);
      if (closed?.isChat) {
        closed.left = true;
        MsnpChatControls.refresh();
      }
      return;
    }
    const conv = get(account, key, key.startsWith("sb:") || key.startsWith("circle:") || type === "group");
    switch (type) {
      case "group":
      case "participants":
        if (conv.isChat) { conv.left = false; conv.setMembers(data.participants); MsnpChatControls.refresh(); }
        break;
      case "message": {
        const flags = { incoming: true, delayed: !!data.offline };
        if (data.format) flags.msnpFormat = data.format;
        if (data.remoteId) flags.remoteId = data.remoteId;
        if (Number.isFinite(data.time)) flags.time = data.time;
        if (!conv.isChat) conv.updateTyping(Ci.prplIConvIM.NOT_TYPING);
        conv.writeMessage(data.sender, data.text, flags);
        return true;
      }
      case "nudge":
        conv.writeMessage(data.sender, data.sender + " sent a nudge.", { system: true, notification: true });
        break;
      case "typing":
        if (!conv.isChat) {
          conv.updateTyping(Ci.prplIConvIM.TYPING);
          clearTimeout(conv.typingExpiry);
          conv.typingExpiry = setTimeout(() => conv.updateTyping(Ci.prplIConvIM.NOT_TYPING), 8000);
        }
        break;
      case "emoticon":
      case "wink":
      case "voiceClip":
        MsnpFileDialogs.receiveMedia(conv, type, data);
        break;
      case "fileOffer":
      case "fileState":
        MsnpFileDialogs.handle(conv, type, data);
        break;
      case "chatError":
        conv.writeMessage("", data.message, { system: true, error: true });
        break;
    }
  }
  return { get, handle, channel };
})();
