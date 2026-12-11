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
    this._account.session?.circles?.closeConversation(this.name);
    this._account.session?.chats?.leave(this.name);
    GenericConvIMPrototype.close.call(this);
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
      return this._account?.session?.circles?.get(this.name)?.name || this.roomTitle || "Messenger group chat";
    },
    setMembers(members) {
      const names = new Set(members);
      names.add(this._account.name);
      for (const nick of this._participants.keys()) {
        if (!names.has(nick)) this.removeParticipant(nick);
      }
      const added = [];
      for (const nick of names) {
        if (this._participants.has(nick)) continue;
        const member = Object.create(GenericConvChatBuddyPrototype);
        member.name = nick;
        this._participants.set(nick, member);
        added.push(member);
      }
      if (added.length) this.notifyObservers(new nsSimpleEnumerator(added), "chat-buddy-add");
      this.roomTitle = [...names].filter(nick => nick !== this._account.name).join(", ");
      this.notifyObservers(null, "update-conv-title");
    },
  };

  function get(account, key, isGroup = false) {
    let conv = account.conversations.get(key);
    if (conv) return conv;
    conv = Object.create(isGroup ? group : direct);
    if (isGroup) conv._init(account, key, account.name);
    else {
      conv.buddy = account.buddies.get(key) || null;
      conv._init(account, key);
    }
    account.conversations.set(key, conv);
    return conv;
  }

  function handle(account, type, data) {
    if (!data?.conversation || (type === "wink" && !msnpWinkPage)) return;
    const key = data.conversation;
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
