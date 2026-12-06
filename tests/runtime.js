const [op, ...args] = arguments;
const done = args.pop();
const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const main = Services.wm.getMostRecentWindow("mail:3pane");
const delay = ms => new Promise(resolve => main.setTimeout(resolve, ms));
const id = "prpl-msnp18";
const synthetic = "account@example.invalid";

async function wizard() {
  const w = main.openDialog("chrome://messenger/content/chat/imAccountWizard.xhtml", "_blank", "chrome,dialog=no");
  try {
    for (let i = 0; i < 100 && !w.document.querySelector("#protolist richlistitem"); i++) await delay(50);
    const d = w.document, list = d.getElementById("protolist"), form = d.getElementById("wizard");
    const items = list.querySelectorAll('richlistitem[value="prpl-msnp18"]');
    if (items.length !== 1) throw new Error("Native protocol entry missing or duplicated");
    list.selectedItem = items[0];
    form.advance();
    const name = d.getElementById("name");
    name.value = synthetic;
    name.dispatchEvent(new w.Event("input", { bubbles: true }));
    form.advance();
    if (form.currentPage.id !== "accountpassword") throw new Error("Password page missing");
    form.advance();
    const preset = d.getElementById(id + "-preset");
    preset.value = "escargot";
    preset.dispatchEvent(new w.Event("command", { bubbles: true }));
    if (d.getElementById(id + "-host").value !== "ds.escargot.nina.chat") throw new Error("Preset did not populate server");
    preset.value = "custom";
    preset.dispatchEvent(new w.Event("command", { bubbles: true }));
    if (d.getElementById(id + "-host").value !== "") throw new Error("Custom did not clear server");
    d.getElementById(id + "-host").value = "messenger.example.invalid";
    d.getElementById(id + "-authUrl").value = "https://login.example.invalid/RST.srf";
    d.getElementById(id + "-rosterUrl").value = "https://contacts.example.invalid/abservice/abservice.asmx";
    form.advance();
    d.getElementById("connectNow").checked = false;
    form.advance();
    return restore();
  } finally { if (!w.closed) w.close(); }
}

function restore() {
  IMServices.core.init();
  const a = IMServices.accounts.getAccounts().find(account => account.name === synthetic);
  if (!a?.prplAccount || a.autoLogin || a.prplAccount.wrappedJSObject.getString("host") !== "messenger.example.invalid") {
    throw new Error("Native saved account or endpoint override missing");
  }
  return { savedAccount: true, nativeProvider: a.protocol.id, automaticSignIn: a.autoLogin };
}

async function run() {
  if (op === "install") {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(args[0]);
    const install = await AddonManager.getInstallForFile(file);
    await install.install();
    IMServices.core.init();
    if (!IMServices.core.getProtocolById(id)) {
      // Installation happens before this disposable profile receives any live credentials.
      const errors = Services.console.getMessageArray().map(m => m.message).filter(s =>
        /msnp|experiment\.js|protocol\.js|roster\.js|offline\.js|TypeError|ReferenceError/.test(s));
      throw new Error("Provider registration failed: " + errors.slice(-8).join("\n"));
    }
    return { installed: true, build: Services.appinfo.appBuildID };
  }
  if (op === "open-chat") {
    const account = IMServices.accounts.getAccounts().find(a => a.name === synthetic);
    const adapter = account.prplAccount.wrappedJSObject;
    adapter.reportConnecting();
    adapter.reportConnected();
    let sent;
    adapter.session = { chats: { sendText(key, text, options) { sent = {key, text, options}; }, leave() {} }, disconnect() {} };
    try {
      const key = "peer@example.invalid";
      const doc = main.document;
      doc.getElementById("tabmail").openTab("chat", {});
      adapter.updateContact({ email: key, listMask: 1, status: "NLN" });
      const contact = adapter.buddies.get(key).buddy.contact;
      if (!contact.canSendMessage) throw new Error("Contact cannot open a conversation");
      let row;
      for (let i = 0; i < 80 && !row; i++) {
        row = Array.from(doc.querySelectorAll('[is="chat-contact-richlistitem"]')).find(el => el.contact?.id === contact.id);
        if (!row) await delay(50);
      }
      if (!row) throw new Error("Native contact row missing");
      row.dispatchEvent(new main.MouseEvent("click", { bubbles: true, detail: 2 }));
      await delay(100);
      const view = doc.getElementById("contactlistbox").selectedItem?.convView;
      if (!view?.editor || view.hidden) throw new Error("Native conversation editor did not open");
      adapter.updateContact({email: key, status: "FLN"});
      if (!contact.canSendMessage) throw new Error("Offline messaging was disabled");
      view.sendMsg("Hello from Thunderbird");
      await delay(50);
      if (sent?.key !== key || !sent.options.offline || sent.text !== "Hello from Thunderbird")
        throw new Error("Native composer did not dispatch to the offline contact");
      return { nativeContactChat: true, composerDispatch: true };
    } finally { adapter.disconnect(); }
  }
  if (op === "restore") return restore();
  if (op === "wizard") return wizard();
  if (op !== "live") throw new Error("Unknown test operation");

  const a = IMServices.accounts.createAccount(args[0], id);
  a.autoLogin = false;
  a.setBool("receiveOffline", false);
  // Supply a one-time password directly to the same adapter method used by connect().
  // This avoids writing a live credential to the disposable login manager.
  const adapter = a.prplAccount.wrappedJSObject;
  try {
    adapter.startSession(args[1]);
    for (let i = 0; i < 360 && a.connecting; i++) await delay(250);
    const message = String(a.connectionErrorMessage || "");
    const safeError = /HTTP \d{3}|MSNP server returned error \d{3}|[A-Z]{3} response timed out|MSNP connection timed out|MSNP connection reset|invalid SOAP reply|invalid sign-in challenge|did not issue the required sign-in tickets/.exec(message)?.[0];
    const result = { connected: a.connected, reason: a.connectionErrorReason,
      diagnostic: safeError || null };
    if (a.connected || a.connecting) a.disconnect();
    return result;
  } finally { if (a.connected || a.connecting) a.disconnect(); }
}
run().then(done, err => done({failure: op === "live" ? "Live test failed in the account flow" : String(err)}));

