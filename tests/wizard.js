async function createProbeAccount() {
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
  const protocolId = "prpl-msnp18probe";
  const username = "probe@example.invalid";
  const main = Services.wm.getMostRecentWindow("mail:3pane");
  const dialog = main.openDialog("chrome://messenger/content/chat/imAccountWizard.xhtml",
    "_blank", "chrome,dialog=no");
  try {
    const delay = () => new Promise(resolve => main.setTimeout(resolve, 40));
    const deadline = Date.now() + 8000;
    while (!dialog.document.querySelector("#protolist richlistitem") && Date.now() < deadline) {
      await delay();
    }
    const doc = dialog.document;
    const wizard = doc.getElementById("wizard");
    const list = doc.getElementById("protolist");
    const matches = list?.querySelectorAll(`richlistitem[value="${protocolId}"]`);
    if (matches?.length !== 1) {
      throw new Error("Expected one MSNP entry in the chat account wizard");
    }
    list.selectedItem = matches[0];
    function advance(from, to) {
      if (wizard.currentPage?.id !== from || !wizard.canAdvance) {
        throw new Error("Cannot advance from " + from);
      }
      wizard.advance();
      if (to && wizard.currentPage?.id !== to) {
        throw new Error("Expected wizard page " + to);
      }
    }
    advance("accountprotocol", "accountusername");
    const name = doc.getElementById("name");
    name.value = username;
    name.dispatchEvent(new dialog.Event("input", { bubbles: true }));
    advance("accountusername", "accountadvanced");
    doc.getElementById("alias").value = "Lifecycle test";
    advance("accountadvanced", "accountsummary");
    doc.getElementById("connectNow").checked = true;
    advance("accountsummary");
    const account = IMServices.accounts.getAccounts().find(candidate =>
      candidate.name === username && candidate.protocol.id === protocolId);
    if (!account || account.alias !== "Lifecycle test") {
      throw new Error("Chat wizard did not save the expected account and alias");
    }
    return account.id;
  } finally {
    if (!dialog.closed) {
      dialog.close();
    }
  }
}
