const [op, ...args] = arguments;
const done = args.pop();
const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const main = Services.wm.getMostRecentWindow("mail:3pane");
const delay = ms => new Promise(resolve => main.setTimeout(resolve, ms));
const id = "prpl-msnp18";
const synthetic = "account@example.invalid";
const syntheticPassword = "wizard fixture password";

async function wizard() {
  const w = main.openDialog("chrome://messenger/content/chat/imAccountWizard.xhtml", "_blank", "chrome,dialog=no");
  try {
    for (let i = 0; i < 100 && !w.document.querySelector("#protolist richlistitem"); i++) await delay(50);
    const d = w.document, list = d.getElementById("protolist"), form = d.getElementById("wizard");
    const items = list.querySelectorAll('richlistitem[value="prpl-msnp18"]');
    if (items.length !== 1) throw new Error("Native protocol entry missing or duplicated");
    const icon = new w.Image();
    icon.src = items[0].querySelector(".protoIcon").getAttribute("src");
    await icon.decode();
    if (!icon.src.endsWith("/protocol-icons/icon.png") || icon.naturalWidth !== 16)
      throw new Error("Messenger wizard icon missing");
    list.selectedItem = items[0];
    form.advance();
    const name = d.getElementById("name");
    name.value = synthetic;
    name.dispatchEvent(new w.Event("input", { bubbles: true }));
    form.advance();
    if (form.currentPage.id !== "accountpassword") throw new Error("Password page missing");
    d.getElementById("password").value = syntheticPassword;
    form.advance();
    await delay(0);
    if (!d.getElementById("msnp-alias-hint") || d.getElementById("alias").value)
      throw new Error("The wizard did not explain the optional alias");
    const preset = d.getElementById(id + "-preset");
    preset.value = "escargot";
    preset.dispatchEvent(new w.Event("command", { bubbles: true }));
    if (d.getElementById(id + "-host").value !== "ds.escargot.nina.chat") throw new Error("Preset did not populate server");
    preset.value = "custom";
    preset.dispatchEvent(new w.Event("command", { bubbles: true }));
    if (d.getElementById(id + "-host").value !== "") throw new Error("Custom did not clear server");
    d.getElementById(id + "-host").value = "127.0.0.1";
    d.getElementById(id + "-port").value = args[0];
    d.getElementById(id + "-authUrl").value = "https://login.example.invalid/RST.srf";
    d.getElementById(id + "-rosterUrl").value = "https://contacts.example.invalid/abservice/abservice.asmx";
    form.advance();
    d.getElementById("connectNow").checked = true;
    form.advance();
    const account = IMServices.accounts.getAccounts().find(a => a.name === synthetic);
    try {
      if (!account.autoLogin || account.prplAccount.wrappedJSObject.session?.options.password !== syntheticPassword)
        throw new Error("Connect now did not reuse the wizard password");
    } finally {
      account.disconnect();
      account.autoLogin = false;
      account.save();
    }
    return restore();
  } finally { if (!w.closed) w.close(); }
}

async function restore() {
  IMServices.core.init();
  const a = IMServices.accounts.getAccounts().find(account => account.name === synthetic);
  if (!a?.prplAccount || a.autoLogin !== (op === "restore") || a.prplAccount.wrappedJSObject.getString("host") !== "127.0.0.1") {
    throw new Error("Native saved account or endpoint override missing");
  }
  const adapter = a.prplAccount.wrappedJSObject;
  if (adapter.prefs.getStringPref("credentialOrigin", "") !== "https://login.example.invalid" || a.password !== syntheticPassword)
    throw new Error("Wizard password or its sign-in origin was not saved");
  if (op === "restore") {
    for (let i = 0; i < 100 && !adapter.session; i++) await delay(50);
    if (adapter.session?.options.password !== syntheticPassword) throw new Error("Startup sign-in did not reuse the saved password");
    a.disconnect();
  }
  return { savedAccount: true, nativeProvider: a.protocol.id, savedPassword: true, automaticSignIn: a.autoLogin };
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
    let sent, nudged, cancelled;
    adapter.session = { chats: { sendText(key, text, options) { sent = {key, text, options}; }, leave() {}, sendNudge(key) { nudged = key; }, cancelFile(key, id) { cancelled = {key, id}; } }, disconnect() {} };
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
      const rowControls = view.querySelector(".msnp-chat-controls");
      if (!rowControls || rowControls.hidden || !rowControls.querySelector('[data-msnp-action="sendfile"]'))
        throw new Error("The Messenger composer controls did not appear");
      if (adapter.protocol.commands?.length) throw new Error("Messenger retained redundant slash commands");
      function perform(key) {
        const item = rowControls.querySelector('[data-msnp-action="' + key + '"]');
        if (!item) throw new Error("Missing chat action " + key);
        item.doCommand();
      }
      function prepareReceived() {
        const menu = rowControls.querySelector('[data-msnp-action="received"] menupopup');
        menu.dispatchEvent(new main.Event("popupshowing"));
      }
      perform("emoticons");
      await delay(100);
      const emoticons = rowControls.querySelector('[aria-label="Messenger emoticons"]');
      const choices = [...emoticons.querySelectorAll("button[data-shortcut]")];
      const heart = choices.find(choice => choice.dataset.shortcut === "(L)");
      if (emoticons.state !== "open" || choices.length !== 76 || !heart ||
          choices.some(choice => ["(ci)", "(yn)", "(xx)"].includes(choice.dataset.shortcut))) {
        throw new Error("The Messenger emoticon picker listed unexpected entries");
      }
      function checkPickerLayout() {
        const grid = choices[0].parentElement;
        const bounds = grid.getBoundingClientRect();
        const rectangles = choices.map(choice => choice.getBoundingClientRect());
        const columns = rectangles.filter(rect => rect.top === rectangles[0].top).length;
        if (!rectangles[0].width || grid.scrollWidth > grid.clientWidth + 1 ||
            rectangles.some(rect => rect.left < bounds.left || rect.right > bounds.right) ||
            rectangles.some((rect, i) => rectangles.slice(i + 1).some(other =>
              rect.left < other.right && rect.right > other.left &&
              rect.top < other.bottom && rect.bottom > other.top))) {
          throw new Error("Emoticon picker tiles overlap or overflow (" +
            columns + " columns, " + rectangles[0].width + " px tile, " +
            grid.clientWidth + " px content, " + grid.scrollWidth + " px scroll width)");
        }
        return columns;
      }
      const normalColumns = checkPickerLayout();
      emoticons.hidePopup();
      await delay(100);
      rowControls.style.maxWidth = "180px";
      perform("emoticons");
      await delay(100);
      const narrowColumns = checkPickerLayout();
      if (narrowColumns < 2 || narrowColumns >= normalColumns) {
        throw new Error("Picker did not reduce its column count in a narrow composer");
      }
      choices[0].dispatchEvent(new main.KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true}));
      if (main.document.activeElement !== choices[narrowColumns]) {
        throw new Error("Keyboard navigation did not follow the resized picker columns");
      }
      rowControls.style.removeProperty("max-width");
      const box = view.inputBox;
      box.value = "Hello world!";
      box.setSelectionRange(6, 11);
      heart.click();
      await delay(100);
      if (box.value !== "Hello (L)!" || sent.text !== "Hello from Thunderbird") {
        throw new Error("The picker did not insert the original Messenger shortcut without sending");
      }
      box.value = "";
      box.dispatchEvent(new main.Event("input", {bubbles:true}));
      perform("nudge");
      await delay(50);
      if (nudged !== key) throw new Error("The Nudge button did not reach the protocol");
      const direct = adapter.conversations.get(key);
      direct.offers = new Map([["fixture-offer", {name:"fixture.txt",status:"offered",outgoing:false}]]);
      prepareReceived();
      if (!rowControls.querySelector('[data-msnp-action="acceptfile"]')) throw new Error("No Accept action for pending file");
      perform("cancelfile");
      await delay(50);
      if (cancelled?.key !== key || cancelled?.id !== "fixture-offer")
        throw new Error("Decline did not route to the pending file");
      const previewData = Uint8Array.from(main.atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1kAAAAASUVORK5CYII="
      ), ch => ch.charCodeAt(0));
      adapter.session.chats.requestObject = async () => previewData;
      adapter.conversations.get(key).mediaOffers = new Map([[1, {type:"emoticon", event:{sender:key, shortcut:"[orb]", descriptor:"synthetic"}}]]);
      prepareReceived();
      perform("viewmedia");
      let preview;
      const tabs = doc.getElementById("tabmail");
      for (let i = 0; i < 40 && !preview; i++) {
        preview = Array.from(tabs.tabInfo).find(tab => tab.browser?.currentURI?.spec.startsWith("data:image/png;"));
        if (!preview) await delay(50);
      }
      if (!preview) throw new Error("Native emoticon preview did not open");
      tabs.closeTab(preview);
      const us = IMServices.core.globalUserStatus;
      const originalStatus = us.statusType;
      const originalText = us.statusText;
      let wirePresence;
      adapter.session.setPresence = (status, text) => { wirePresence = {status, text}; };
      const bridge = {observe: (subject, topic) => adapter.observe(subject, topic)};
      us.addObserver(bridge);
      try {
        us.setStatus(Ci.imIStatusInfo.STATUS_AVAILABLE, "Status text survives");
        const popup = doc.getElementById("setStatusTypeMenupopup");
        for (const [name, flag, wire] of [
          ["away", Ci.imIStatusInfo.STATUS_AWAY, "AWY"],
          ["idle", Ci.imIStatusInfo.STATUS_IDLE, "IDL"],
          ["invisible", Ci.imIStatusInfo.STATUS_INVISIBLE, "HDN"],
        ]) {
          const item = popup.querySelector("#msnp18-status-" + name);
          if (!item) throw new Error("Native Chat status option missing: " + name);
          item.doCommand();
          await delay(50);
          if (us.statusType !== flag || wirePresence?.status !== wire ||
              wirePresence?.text !== "Status text survives" ||
              doc.getElementById("statusTypeIcon").getAttribute("status") !== name) {
            throw new Error("Native status option did not update the service and adapter: " + name);
          }
        }
      } finally {
        us.removeObserver(bridge);
        us.setStatus(originalStatus, originalText);
      }
      perform("inlineemoticon");
      for (let i = 0; i < 40 && !view.convBrowser.msnpEmoticons; i++) await delay(50);
      const rendered = view.convBrowser.prepareMessageContent({displayMessage:"Test [orb] works"});
      if (!rendered.includes("data:image/png;") || !rendered.includes('alt="[orb]"'))
        throw new Error("Scoped chat modifier did not render the emoticon");

      const hasWinkPlayer = Boolean(rowControls.querySelector('[data-msnp-action="wink"]'));
      if ((args[0] || args[1]) && !hasWinkPlayer) throw new Error("The full build did not expose the wink picker");
      if (args[2] && hasWinkPlayer) throw new Error("The lightweight build exposed the wink picker");
      if (args[1]) {
        let sentWink;
        adapter.session.chats.sendWink = (peer, bytes, descriptor) => {
          sentWink = {peer, signature: String.fromCharCode(...bytes.slice(0,4)), name:descriptor.name, stamp:descriptor.stamp};
        };
        perform("wink");
        await delay(200);
        const picker = rowControls.querySelector("panel[aria-label='Send a wink']");
        const selector = picker.querySelector("menulist");
        if (picker.state !== "open" || selector.itemCount !== 15 || !selector.selectedItem)
          throw new Error("Default wink popup did not list and select the available catalog");
        for (let index = 0; index < selector.itemCount; index++) {
          selector.selectedIndex = index;
          perform("preview-default-wink");
          let wink;
          for (let i = 0; i < 100; i++) {
            wink = tabs.tabInfo.find(tab => tab.browser?.currentURI?.spec.includes("/wink.html"));
            if (wink?.title === "Messenger wink playing" || wink?.title === "Messenger wink unavailable") break;
            await delay(85);
          }
          if (wink?.title !== "Messenger wink playing" || sentWink) {
            const errors = Services.console.getMessageArray().map(entry => entry.message)
              .filter(message => /wink playback|msnp18-client.*chatControls/.test(message));
            throw new Error(`Local preview failed for ${selector.selectedItem?.label} (${wink?.title || "tab missing"}) ${errors.at(-1) || ""}`);
          }
          tabs.closeTab(wink);
          for (let i = 0; i < 30 && picker.state === "hiding"; i++) await delay(50);
          if (picker.state === "closed") perform("wink");
          for (let i = 0; i < 30 && picker.state !== "open"; i++) await delay(50);
          if (picker.state !== "open") throw new Error("The default wink picker did not reopen after preview.");
        }
        selector.selectedIndex = 1;
        perform("send-default-wink");
        await delay(50);
        if (sentWink?.peer !== key || sentWink.signature !== "MSCF" ||
            sentWink.name !== "Bow" || !sentWink.stamp) throw new Error("Send did not dispatch the selected signed default wink");
      }
      if (args[0]) {
        adapter.session.chats.requestObject = async () =>
          Uint8Array.from(main.atob(args[0]), char => char.charCodeAt(0));
        adapter.conversations.get(key).mediaOffers.set(2, {type:"wink", event:{sender:key, descriptor:"synthetic"}});
        prepareReceived();
        perform("playwink");
        let wink;
        for (let i = 0; i < 120; i++) {
          wink = tabs.tabInfo.find(tab => tab.browser?.currentURI?.spec.includes("/wink.html"));
          if (wink?.title === "Messenger wink playing") break;
          if (wink?.title === "Messenger wink unavailable") {
            const lines = Services.console.getMessageArray().map(entry => entry.message)
              .filter(message => /wink playback|archive|ruffle|wasm/.test(message));
            throw new Error("Wink player failed: " + lines.slice(-5).join("\n"));
          }
          await delay(100);
        }
        if (wink?.title !== "Messenger wink playing") throw new Error("Wink player did not load the fixture");
        tabs.closeTab(wink);
        adapter.session.chats.requestObject = async () => new main.Uint8Array(36);
        prepareReceived();
        perform("playwink");
        let rejected;
        for (let i = 0; i < 40; i++) {
          rejected = tabs.tabInfo.find(tab => tab.title === "Messenger wink unavailable");
          if (rejected) break;
          await delay(50);
        }
        if (!rejected) throw new Error("Wink player did not reject the invalid archive");
        tabs.closeTab(rejected);
      }
      const accounts = main.openDialog("chrome://messenger/content/chat/imAccounts.xhtml",
        "_blank", "chrome,dialog=no");
      try {
        for (let i = 0; i < 60 && !accounts.document.getElementById("msnp18-status-invisible"); i++) await delay(50);
        for (const name of ["away", "idle", "invisible"]) {
          if (!accounts.document.getElementById("msnp18-status-" + name)) {
            throw new Error("Chat Accounts status option missing: " + name);
          }
        }
      } finally { if (!accounts.closed) accounts.close(); }
      const sourceIcon = Services.dirsvc.get("ProfD", Ci.nsIFile);
      sourceIcon.append("fixture-profile-picture.png");
      await IOUtils.write(sourceIcon.path, previewData);
      const profileChanges = [];
      const nameChanges = [];
      adapter.session.setPicture = async bytes => profileChanges.push(bytes);
      adapter.session.setDisplayName = async name => nameChanges.push(name);
      try {
        IMServices.core.globalUserStatus.displayName = "General chat name";
        account.alias = "Messenger name";
        account.alias = "";
        if (nameChanges.slice(-3).join("|") !== "General chat name|Messenger name|General chat name")
          throw new Error("The account alias did not follow the general chat name when cleared: " + nameChanges);
        IMServices.core.globalUserStatus.setUserIcon(sourceIcon);
        await adapter.profileWrites;
        if (!profileChanges[0]?.length) throw new Error("Native profile picture was not queued");
        IMServices.core.globalUserStatus.setUserIcon(null);
        await adapter.profileWrites;
        if (profileChanges[1] !== null) throw new Error("Native profile picture removal was not queued");
      } finally { await IOUtils.remove(sourceIcon.path, {ignoreAbsent:true}); }
      return { nativeContactChat: true, composerDispatch: true, emoticonPreview: true, inlineEmoticon: true, messengerButtons: true, emoticonPicker: true, winkPicker: Boolean(args[1]), additionalStatuses: true, nativeProfilePicture: true, winkPlayback: Boolean(args[0]) };
    } finally { adapter.disconnect(); }
  }
  if (op === "group-chat") {
    const account = IMServices.accounts.getAccounts().find(a => a.name === synthetic);
    const adapter = account.prplAccount.wrappedJSObject;
    const circle = "00000000-0000-0000-0009-123456789012@example.invalid";
    const groupKey = "circle:" + circle;
    const peer = "group-member@example.invalid";
    const other = "offline-member@example.invalid";
    let opened, added, submitted, invited;
    adapter.reportConnecting();
    adapter.reportConnected();
    adapter.session = {
      circles: {
        has: address => address === circle,
        refreshMembers: key => { opened = key; },
        sendText: (key, text) => { submitted = {key, text}; },
        invite: async (key, email) => { invited = {key, email}; return true; },
      },
      chats: {leave() {}},
      addContact: async email => {
        added = email;
        adapter.updateContact({email, listMask: 3, networkId: 1});
      },
      disconnect() {},
    };
    try {
      const doc = main.document;
      const list = doc.getElementById("contactlistbox");
      const nicklist = doc.getElementById("nicklist");
      const menu = doc.getElementById("participantListContextMenu");
      const roles = new Map([[synthetic, "owner"], [peer, "administrator"], [other, "member"]]);
      adapter.updateContact({email: circle, networkId: 9, listMask: 3, name: "Study room", status: "FLN",
        participants: [synthetic, peer, other], memberRoles: roles, canInvite: true});
      const contact = adapter.buddies.get(circle).buddy.contact;
      const row = Array.from(doc.querySelectorAll('[is="chat-contact-richlistitem"]')).find(el => el.contact?.id === contact.id);
      if (!row || row.contact.displayName !== "Study room (Group)" || row.contact.online) {
        throw new Error("Circle contact row lacks a group label or shows stale availability.");
      }
      row.dispatchEvent(new main.MouseEvent("click", {bubbles:true, detail:2}));
      await delay(100);
      const group = adapter.conversations.get(groupKey);
      const ui = IMServices.conversations.getUIConversation(group);
      const view = list.selectedItem?.convView;
      if (!group.isChat || view?.hidden || opened !== groupKey || ui.title !== "Study room (Group)" ||
          !group.topic.startsWith("Offline") || nicklist.itemCount !== 3) {
        throw new Error("Opening an offline Circle did not populate Thunderbird's native group view.");
      }
      const action = key => view.querySelector('[data-msnp-action="' + key + '"]');
      const participant = (email = peer) => [...nicklist.children].find(item => item.chatBuddy?.name === email);
      const roleLabel = email => participant(email)?.querySelector(".msnp-member-role")?.value;
      const invite = action("invite-member");
      if (roleLabel(synthetic) !== "You · Owner" || !participant(synthetic).chatBuddy.founder ||
          roleLabel(peer) !== "Administrator" || !participant(peer).chatBuddy.admin || roleLabel(other) !== "Member" || invite?.hidden) {
        throw new Error("The native participant list did not display Circle roles or the signed-in member.");
      }
      roles.set(synthetic, "member");
      adapter.updateContact({email: circle, memberRoles: roles, canInvite: false});
      if (!invite.hidden || roleLabel(synthetic) !== "You · Member" || participant(synthetic).chatBuddy.founder) {
        throw new Error("Revoked Circle privileges remained visible.");
      }
      roles.set(synthetic, "administrator");
      adapter.updateContact({email: circle, memberRoles: roles, canInvite: true});
      async function waitForPopup(popup, state) {
        if (!popup) throw new Error("Expected a Circle popup.");
        for (let i = 0; i < 30 && popup.state !== state; i++) await delay(50);
        if (popup.state !== state) throw new Error(`Expected Circle popup to be ${state}, saw ${popup.state}.`);
      }
      const address = "invitee@example.invalid";
      invite.doCommand();
      const invitation = view.querySelector('[aria-label="Invite group member"]');
      await waitForPopup(invitation, "open");
      invitation.querySelector("input").value = address;
      action("send-invitation").doCommand();
      await waitForPopup(invitation, "closed");
      if (invited?.key !== groupKey || invited.email !== address) {
        throw new Error("The invitation form did not dispatch the Circle invitation.");
      }
      if (!view.inputBox.disabled || !action("nudge")?.hidden ||
          ["sendfile", "wink", "voiceclip", "emoticon", "invite"].some(action)) {
        throw new Error("Circle showed a direct-only or unavailable action.");
      }
      adapter.updateContact({email: circle, status: "NLN", canNudge: true, participants: [synthetic, peer]});
      if (view.inputBox.disabled || !contact.online || group.topic !== "Online" || action("nudge").hidden || nicklist.itemCount !== 2) {
        throw new Error("Circle status, nudge, or participant list failed to update.");
      }
      view.inputBox.value = "Unsent draft";
      adapter.updateContact({email: circle, status: "FLN", canNudge: false});
      if (!view.inputBox.disabled || view.inputBox.value !== "Unsent draft") throw new Error("Going offline discarded the draft.");
      adapter.updateContact({email: circle, status: "NLN", canNudge: true});
      view.inputBox.value = "";
      view.sendMsg("Hello group");
      await delay(50);
      if (submitted?.key !== groupKey || submitted.text !== "Hello group") throw new Error("Group send used the wrong channel.");

      async function showMemberMenu() {
        await waitForPopup(menu, "closed");
        const item = participant();
        const bounds = item.getBoundingClientRect();
        main.synthesizeMouseEvent("contextmenu", bounds.left + bounds.width / 2, bounds.top + bounds.height / 2,
          {button: 2, clickCount: 1, inputSource: main.MouseEvent.MOZ_SOURCE_MOUSE});
        await waitForPopup(menu, "open");
      }
      const add = menu.querySelector('[data-msnp-action="member-add"]');
      const dm = menu.querySelector('[data-msnp-action="member-message"]');
      await showMemberMenu();
      if (add.hidden || dm.hidden) throw new Error("The native participant menu lacks Messenger actions.");
      dm.doCommand();
      menu.hidePopup();
      const direct = adapter.conversations.get(peer);
      if (!direct || direct.isChat || adapter.buddies.has(peer) || list.selectedItem?.conv?.target?.wrappedJSObject !== direct) {
        throw new Error("The Messenger participant menu did not focus a private conversation.");
      }
      direct.close();
      main.chatHandler.focusConversation(ui);
      await showMemberMenu();
      add.doCommand();
      menu.hidePopup();
      await delay(50);
      if (added !== peer || !adapter.buddies.has(peer)) throw new Error("Adding a Circle member did not create a Messenger contact.");
      await showMemberMenu();
      if (!add.hidden || dm.hidden) throw new Error("The participant menu offered to add an existing contact.");
      menu.hidePopup();
      await waitForPopup(menu, "closed");
      participant().dispatchEvent(new main.MouseEvent("click", {bubbles:true, detail:2}));
      if (list.selectedItem?.conv?.target?.name !== peer || list.selectedItem.conv.isChat) {
        throw new Error("Thunderbird's native participant double-click did not focus a private conversation.");
      }
      adapter.updateContact({email: circle, listMask: 0, removed: true});
      if (!group.left || adapter.buddies.has(circle)) throw new Error("A removed Circle stayed active.");
      group.close();
      return {nativeGroup: true, availability: true, participants: true, roles: true, invite: true, addContact: true, privateMessage: true};
    } finally { adapter.disconnect(); }
  }
  if (op === "account-settings") {
    const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
    const server = Array.from(MailServices.accounts.accounts, a => a.incomingServer)
      .find(s => s?.type === "im" && s.wrappedJSObject.imAccount.name === synthetic);
    if (!server) throw new Error("Native Messenger account server missing");
    const tabs = main.document.getElementById("tabmail");
    await main.MsgAccountManager(null, server);
    const tab = tabs.currentTabInfo;
    try {
      let page;
      for (let i = 0; i < 100; i++) {
        page = tab.browser.contentDocument?.getElementById("contentFrame")?.contentDocument;
        if (page?.getElementById("msnp-identity-settings")) break;
        await delay(50);
      }
      if (!page?.getElementById("msnp-alias-hint") || !page.getElementById("server.syncPicture"))
        throw new Error("Missing native Messenger settings and alias help in " + page?.documentURI);
      const none = page.getElementById("msnp-profile-none");
      const defaults = page.getElementById("msnp-profile-default");
      const override = page.getElementById("msnp-profile-override");
      if (!none || !defaults || !override) throw new Error("Missing native picture choices");
      const adapter = server.wrappedJSObject.imAccount.prplAccount.wrappedJSObject;
      none.click();
      await delay(0);
      if (adapter.prefs.getStringPref("overridePicture", "missing") !== "") throw new Error("No picture was not saved");
      if (!page.querySelector("#msnp-identity-settings [role=status]").textContent.includes("no profile picture"))
        throw new Error("The picture setting status did not reflect the change");
      defaults.click();
      await delay(0);
      if (adapter.prefs.prefHasUserValue("overridePicture")) throw new Error("Default picture was not restored");
      return {nativeAccountSettings: true, pictureChoices: true};
    } finally { tabs.closeTab(tab); }
  }
  if (op === "restore") return restore();
  if (op === "enable-autologin") {
    const account = IMServices.accounts.getAccounts().find(a => a.name === synthetic);
    account.autoLogin = true;
    account.save();
    return {automaticSignIn: true};
  }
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
    if (a.connected && args[2] && args[3]) {
      const peer = args[2].toLowerCase();
      const session = adapter.session;
      const png = Uint8Array.from(main.atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1kAAAAASUVORK5CYII="
      ), ch => ch.charCodeAt(0));
      const store = session.chats.transfers.store;
      const original = store.lookup.bind(store);
      result.emoticonRequested = false;
      store.lookup = (meta, requester) => {
        const asset = original(meta, requester);
        if (asset && meta.type === 2 && requester === peer) result.emoticonRequested = true;
        return asset;
      };
      await session.chats.sendEmoticon(peer, "[tb-test]", png);
      result.sent = true;
      const descriptor = adapter.contacts.get(peer)?.avatarDescriptor;
      if (descriptor) {
        try { await adapter.downloadAvatar(peer); result.avatarReceived = true; }
        catch { result.avatarReceived = false; }
      }
      const deadline = Date.now() + 30000;
      while (!result.emoticonRequested && Date.now() < deadline && a.connected) await delay(250);
      return result;
    }
    if (a.connected && args[2]) {
      const peer = args[2].toLowerCase();
      const session = adapter.session;
      const needle = "MSNP18 ACK";
      const original = session.chats.emit;
      let reply = false;
      session.chats.emit = (type, data) => {
        if (type === "fileState" && data.outgoing && data.status === "complete") result.fileAccepted = true;
        if (type === "message" && data.sender === peer && data.text.trim() === needle) reply = true;
        return original(type, data);
      };
      result.sent = false;
      result.nudge = false;
      result.fileOffered = false;
      result.fileAccepted = false;
      try {
        await session.chats.sendText(peer, "Thunderbird interoperability test. Please reply with MSNP18 ACK.");
        result.sent = true;
      } catch (err) {
        result.sendFailure = /MSNP server returned error \d{3}|timed out|did not join|switchboard[^.]*|invalid[^.]*/i.exec(err.message)?.[0] || "Unexpected send failure";
      }
      if (result.sent) {
        try { await session.chats.sendNudge(peer); result.nudge = true; } catch {}
        const bytes = new main.TextEncoder().encode("Thunderbird MSNP18 interoperability test.\n");
        try {
          await session.chats.offerFile(peer, {
            name:"msnp18-interop.txt", size:bytes.length, read:(offset,count)=>bytes.subarray(offset,offset+count),
          });
          result.fileOffered = true;
          const deadline = Date.now() + 90000;
          while (Date.now() < deadline && a.connected) {
            if (reply && result.fileAccepted) break;
            await delay(250);
          }
        } catch {}
      }
      result.reply = reply;
    }
    if (a.connected || a.connecting) a.disconnect();
    return result;
  } finally { if (a.connected || a.connecting) a.disconnect(); }
}
run().then(done, err => done({failure: op === "live" ? "Live test failed in the account flow" : String(err)}));
