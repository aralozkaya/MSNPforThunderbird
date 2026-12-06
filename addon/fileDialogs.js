"use strict";

globalThis.MsnpFileDialogs = (() => {
  const { IOUtils, PathUtils } = Cu.getGlobalForObject(Services);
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

  async function offer(conv) {
    if (conv.isChat) throw new Error("Choose a direct conversation to send a file.");
    const chats = conv._account.session.chats;
    const selected = await pick(picker.modeOpen, "Send a file to " + conv.name);
    if (!selected) return;
    const file = selected.file;
    const {size} = await IOUtils.stat(file.path);
    await chats.offerFile(conv.name, {
      name: file.leafName, size,
      read: (offset, count) => IOUtils.read(file.path, {offset, maxBytes: count}),
    });
  }

  async function accept(conv, id) {
    const event = conv.offers?.get(id);
    if (!event) throw new Error("Choose a pending file invitation in this conversation.");
    const chats = conv._account.session.chats;
    const safeName = event.name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").replace(/^\.+|[. ]+$/g, "");
    const selected = await pick(picker.modeSave, "Save file from " + event.sender, safeName || "download");
    if (!selected) return;
    const destination = selected.file.path;
    const staging = await IOUtils.createUniqueFile(PathUtils.parent(destination), ".msnp-transfer", 0o600);
    const sink = {
      write: bytes => IOUtils.write(staging, bytes, {mode: "append"}),
      finish: () => IOUtils.move(staging, destination, {noOverwrite: !selected.replace}),
      abort: () => IOUtils.remove(staging, {ignoreAbsent: true}),
    };
    try { await chats.acceptFile(id, sink); }
    catch (error) { await sink.abort(); throw error; }
  }

  function handle(conv, type, event) {
    conv.offers ??= new Map();
    const id = String(event.id);
    if (type === "fileOffer") {
      conv.offers.set(id, event);
      conv.writeMessage(event.sender, event.sender + " offered " + event.name + " (" + event.size +
        " bytes). Use /acceptfile " + id + " to save it or /cancelfile " + id + " to decline.", {system: true});
    } else if (event.status !== "transferring") {
      if (event.status !== "offered") conv.offers.delete(id);
      conv.writeMessage("", event.name + ": " + event.status + " (" + id + ")", {system: true});
    }
  }
  return { offer, accept, handle };
})();
