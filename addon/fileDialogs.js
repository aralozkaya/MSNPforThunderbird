"use strict";

globalThis.MsnpFileDialogs = (() => {
  const picker = Ci.nsIFilePicker;
  async function pick(mode, title, suggested = "") {
    const win = Services.wm.getMostRecentWindow("mail:3pane");
    if (!win) throw new Error("Open Thunderbird to choose a file.");
    const dialog = Cc["@mozilla.org/filepicker;1"].createInstance(picker);
    dialog.init(win.browsingContext, title, mode);
    dialog.defaultString = suggested;
    dialog.appendFilters(picker.filterAll);
    const result = await new Promise(resolve => dialog.open(resolve));
    if (result === picker.returnCancel) return null;
    return { file: dialog.file, replace: result === picker.returnReplace };
  }

  async function offer(conv, isCurrent = () => true) {
    if (conv.isChat) throw new Error("Choose a direct conversation to send a file.");
    const chats = conv._account.session.chats;
    const selected = await pick(picker.modeOpen, "Send a file to " + conv.name);
    if (!selected || !isCurrent()) return;
    const file = selected.file;
    const {size} = await IOUtils.stat(file.path);
    if (!isCurrent()) return;
    if (!size) throw new Error("Messenger cannot confirm delivery of an empty file.");
    await chats.offerFile(conv.name, {
      name: file.leafName, size,
      read: (offset, count) => IOUtils.read(file.path, {offset, maxBytes: count}),
    });
  }

  function commitFile(staging, {file, replace}) {
    const source = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    source.initWithPath(staging);
    if (replace && file.exists() && (!file.isFile() || file.isSymlink())) {
      throw new Error("The selected destination is no longer a regular file.");
    }
    if (!replace) file.create(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
    try {
      // renameTo uses the exact leaf name and rejects an existing directory.
      source.renameTo(null, file.leafName);
    } catch (error) {
      if (!replace && file.isFile() && !file.isSymlink() && !file.fileSize) {
        try { file.remove(false); } catch {}
      }
      throw error;
    }
  }

  async function accept(conv, id, offerToken, isCurrent = () => true) {
    const event = conv.offers?.get(id);
    if (event?.status !== "offered" || event.offerToken !== offerToken) {
      throw new Error("The selected Messenger file invitation is no longer pending.");
    }
    const chats = conv._account.session.chats;
    const safeName = event.name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").replace(/^\.+|[. ]+$/g, "");
    const selected = await pick(picker.modeSave, "Save file from " + event.sender, safeName || "download");
    if (!selected || !isCurrent()) return;
    const current = conv.offers?.get(id);
    if (current?.status !== "offered" || current.offerToken !== offerToken) {
      throw new Error("The Messenger file invitation changed while the save dialog was open.");
    }
    const destination = selected.file.path;
    const staging = await IOUtils.createUniqueFile(PathUtils.parent(destination), ".msnp-transfer", 0o600);
    const sink = {
      write: bytes => IOUtils.write(staging, bytes, {mode: "append"}),
      finish: () => commitFile(staging, selected),
      abort: () => IOUtils.remove(staging, {ignoreAbsent: true}),
    };
    if (!isCurrent()) { await sink.abort(); return; }
    await chats.acceptFile(id, sink, offerToken);
  }

  function handle(conv, type, event) {
    conv.offers ??= new Map();
    const id = String(event.id);
    const current = conv.offers.get(id);
    if (type !== "fileOffer" && current && current.offerToken !== event.offerToken) return;
    if (type === "fileOffer") {
      conv.offers.set(id, event);
      conv.writeMessage(event.sender, event.sender + " offered " + event.name + " (" + event.size +
        " bytes). Open Received items to accept or decline.", {system: true});
    } else if (["offered", "transferring", "finalizing"].includes(event.status)) {
      conv.offers.set(id, event);
    } else if (current) {
      conv.offers.delete(id);
      conv.writeMessage("", event.name + ": " + event.status, {system: true});
    }
    MsnpChatControls.refresh();
  }
  async function chooseBytes(title, limit) {
    const selection = await pick(picker.modeOpen, title);
    if (!selection) return null;
    const path = selection.file.path;
    const {size} = await IOUtils.stat(path);
    if (size > limit) throw new Error("The selected file exceeds this Messenger media limit.");
    const bytes = await IOUtils.read(path, {maxBytes: limit + 1});
    if (!bytes.length || bytes.length > limit) throw new Error("Invalid Messenger media file.");
    return bytes;
  }

  const media = {
    emoticon: {suffix: "gif", limit: 256 * 1024, title: "custom emoticon", send: "sendEmoticon"},
    wink: {suffix: "cab", limit: 2 * 1024 * 1024, title: "wink", send: "sendWink"},
    voiceClip: {suffix: "wav", limit: 65536, title: "voice clip", send: "sendVoiceClip"},
  };

  async function sendMedia(conv, type, shortcut) {
    if (conv.isChat) throw new Error("Choose a direct conversation to send Messenger media.");
    if (type === "emoticon" && !shortcut) throw new Error("Enter a shortcut for the custom emoticon.");
    const spec = media[type];
    const bytes = await chooseBytes("Choose a " + spec.title, spec.limit);
    if (!bytes) return;
    const chats = conv._account.session.chats;
    if (type === "emoticon") await chats.sendEmoticon(conv.name, shortcut, bytes);
    else await chats[spec.send](conv.name, bytes);
    conv.writeMessage("", "Sent a " + spec.title + ".", {system: true});
  }

  function receiveMedia(conv, type, event) {
    const items = conv.mediaOffers ??= new Map();
    if (items.size >= 32) items.delete(items.keys().next().value);
    const id = (conv.lastMediaId || 0) + 1;
    conv.lastMediaId = id;
    items.set(id, {type, event});
    conv.writeMessage(event.sender, event.sender + " shared " + media[type].title +
      ". Open Received items for options.", {system: true});
    MsnpChatControls.refresh();
  }

  async function fetchMedia(conv, rawId) {
    const id = Number(rawId);
    const item = conv.mediaOffers?.get(id);
    if (!item) throw new Error("No such media item in this conversation.");
    const {type, event} = item;
    const spec = media[type];
    const payload = await conv._account.session.chats.requestObject(event.sender, event.descriptor);
    if (!ArrayBuffer.isView(payload) || !payload.length || payload.length > spec.limit) throw new Error("Invalid Messenger media.");
    return { id, type, spec, payload };
  }

  async function playWink(conv, id) {
    if (!msnpWinkPage) throw new Error("Install the MSNP build with Ruffle to play winks.");
    if (conv.mediaOffers?.get(Number(id))?.type !== "wink") throw new Error("Choose a received wink to play.");
    const {payload} = await fetchMedia(conv, id);
    previewWink(payload);
  }

  function previewWink(payload) {
    if (!msnpWinkPage) throw new Error("Install the MSNP build with Ruffle to preview winks.");
    const win = Services.wm.getMostRecentWindow("mail:3pane");
    if (!win) throw new Error("Open Thunderbird to play this wink.");
    win.document.getElementById("tabmail").openTab("contentTab", {
      url: msnpWinkPage + "#" + storeMsnpWink(payload),
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
  }

  async function viewMedia(conv, id) {
    if (conv.mediaOffers?.get(Number(id))?.type !== "emoticon") {
      throw new Error("Choose a custom emoticon to preview.");
    }
    const {payload} = await fetchMedia(conv, id);
    const image = MsnpProfile.raster(payload);
    const win = Services.wm.getMostRecentWindow("mail:3pane");
    if (!win) throw new Error("Open Thunderbird to preview this image.");
    win.document.getElementById("tabmail").openTab("contentTab", {
      url: image.dataURI,
      triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({}),
    });
  }

  async function enableEmoticon(conv, id) {
    const item = conv.mediaOffers?.get(Number(id));
    if (conv.isChat || item?.type !== "emoticon" || !item.event.shortcut) {
      throw new Error("Choose a custom emoticon in this direct conversation.");
    }
    const {payload} = await fetchMedia(conv, id);
    const image = MsnpProfile.raster(payload);
    const win = Services.wm.getMostRecentWindow("mail:3pane");
    const view = Array.from(win?.document.querySelectorAll("chat-conversation") || [])
      .find(candidate => candidate.conv?.target?.id === conv.id);
    if (!view?.convBrowser?.addTextModifier) throw new Error("Open the conversation to enable this emoticon.");
    const shortcut = item.event.shortcut;
    if (!view.convBrowser.msnpEmoticons) {
      const entries = new Map();
      view.convBrowser.msnpEmoticons = entries;
      view.convBrowser.addTextModifier(node => {
        if (node.parentElement?.closest("a") || Services.prefs.getStringPref("messenger.options.emoticonsTheme", "default") === "none") return 0;
        const text = node.data;
        const match = /\S+/g;
        let inserted = 0, offset = 0, token;
        while (inserted < 32 && (token = match.exec(text))) {
          const uri = entries.get(token[0]);
          if (!uri) continue;
          const word = node.splitText(token.index - offset);
          node = word.splitText(token[0].length);
          offset = match.lastIndex;
          const icon = word.ownerDocument.createElement("img");
          icon.src = uri;
          icon.alt = token[0];
          icon.title = token[0];
          icon.width = 24;
          icon.height = 24;
          word.replaceWith(icon);
          inserted += 2;
        }
        return inserted;
      });
    }
    const entries = view.convBrowser.msnpEmoticons;
    if (entries.size >= 16) entries.delete(entries.keys().next().value);
    entries.set(shortcut, image.dataURI);
  }

  async function saveMedia(conv, rawId) {
    const {id, type, spec, payload} = await fetchMedia(conv, rawId);
    const suffix = type === "emoticon" && payload[0] === 0x89 ? "png" : spec.suffix;
    const selection = await pick(picker.modeSave, "Save Messenger " + spec.title, "messenger-" + id + "." + suffix);
    if (!selection) return;
    if (selection.replace) {
      const staging = await IOUtils.createUniqueFile(selection.file.parent.path, ".msnp-media", 0o600);
      try {
        await IOUtils.write(staging, payload);
        commitFile(staging, selection);
      } finally {
        await IOUtils.remove(staging, {ignoreAbsent: true});
      }
    } else {
      await IOUtils.write(selection.file.path, payload, {mode:"create"});
    }
    conv.mediaOffers.delete(id);
    MsnpChatControls.refresh();
  }

  return { offer, accept, handle, chooseBytes, sendMedia, receiveMedia, saveMedia, viewMedia, enableEmoticon, playWink, previewWink };
})();
