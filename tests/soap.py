"""Run synthetic Passport and address-book responses through Thunderbird's JS runtime."""

from pathlib import Path
import sys
import tempfile

from lifecycle import launch


SETUP = """
const [scripts, test, done] = arguments;
const scope = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
  wantXrays: false, wantGlobalProperties: ["fetch", "crypto", "DOMParser", "TextEncoder",
    "TextDecoder", "URL", "atob", "btoa", "AbortController"]
});
Object.assign(scope, { Cc, Ci }, ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"));
for (const source of scripts) {
  Cu.evalInSandbox(source, scope);
}
Cu.evalInSandbox(test, scope).then(() => done("passed"), e => done(e.message));
"""

TEST = r"""
(async () => {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const template = body => '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
    + body + '</s:Body></s:Envelope>';
  const ab = "http://www.msn.com/webservices/AddressBook";
  let mock;
  let calls = 0;
  let status = 200;
  globalThis.fetch = async (url, options) => {
    calls++;
    check(options.credentials === "omit" && options.redirect === "error", "Unsafe SOAP transport");
    const doc = new DOMParser().parseFromString(options.body, "application/xml");
    check(!doc.getElementsByTagName("parsererror").length, "Malformed SOAP request");
    const body = mock(url, options.headers.SOAPAction.split("/").pop(), doc);
    const value = new TextEncoder().encode(body);
    let sent = false;
    return {ok: status === 200, status, headers: new Headers({"content-type": "text/xml"}),
      body: {getReader: () => ({async read() {
      if (sent) return {done: true};
      sent = true;
      return {value, done: false};
    }})}};
  };
  const secret = "c3ludGhldGljIHRlc3Qgc2VjcmV0IG9ubHk=";
  const nonce = "fixed offline test nonce";
  const originalRandom = crypto.getRandomValues.bind(crypto);
  Object.defineProperty(crypto, "getRandomValues", { configurable: true, value: output => {
    if (output.length !== 8) return originalRandom(output);
    output.set([0,1,2,3,4,5,6,7]);
    return output;
  }});
  const text = (doc, tag) => doc.getElementsByTagNameNS("*", tag)[0]?.textContent ?? "";
  const result = (action, body = "") => template('<' + action + 'Response xmlns="' + ab + '">'
    + body + '</' + action + 'Response>');
  mock = (url, action, doc) => {
    check(url === "https://auth.invalid/RST.srf", "Unexpected RST URL");
    check(text(doc, "Username") === "x&y@example.invalid" && text(doc, "Password") === 'test<password>',
      "Credentials failed XML round trip");
    const response = (realm, token, key) => '<RequestSecurityTokenResponse><Address>' + realm +
      '</Address><BinarySecurityToken>' + token + '</BinarySecurityToken><BinarySecret>' + key
      + '</BinarySecret></RequestSecurityTokenResponse>';
    return template(response("messengerclear.live.com", "synthetic&amp;T", secret)
      + response("contacts.msn.com", "synthetic&amp;AB", "") + response("messenger.msn.com", "synthetic-OIM", ""));
  };
  const tokens = await MsnpAuth.authenticate({url: "https://auth.invalid", username: "x&y@example.invalid",
    password: 'test<password>', policy: 'MBI"SSL', nonce});
  check(tokens.ticket === "synthetic&T" && tokens.contactsTicket === "synthetic&AB"
    && tokens.offlineTicket === "synthetic-OIM", "Incorrect ticket extraction");
  const proof = Uint8Array.from(atob(tokens.proof), c => c.charCodeAt(0));
  const hex = b => Array.from(b, v => v.toString(16).padStart(2, "0")).join("");
  check(hex(proof.slice(36, 56)) === "a6ee52ac6d0d8dfd40d2415b89e3997438c4ccf7", "Incorrect challenge HMAC");
  check(new DataView(proof.buffer).getUint32(24, true) === 32, "Incorrect encrypted length");
  check(hex(proof.slice(56)) === "b3391d68bac532af6754f227797810b98e3fdb40a500cd7c92b7b242d2b62d98",
    "Incorrect 3DES challenge ciphertext");
  delete crypto.getRandomValues;
  const opts = {url: "https://roster.invalid", ticket: tokens.contactsTicket, username: "own@example.invalid"};
  const guid = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  const circleGuid = "00000000-0000-0000-0009-123456789abc";
  mock = (url, action, doc) => {
    check(text(doc, "TicketToken") === "synthetic&AB", "Ticket failed XML round trip");
    if (action === "FindMembership") {
      check(url.endsWith("/abservice/SharingService.asmx"), "Missing sharing path");
      return result(action, '<FindMembershipResult><Services><Service><Membership><MemberRole>Block</MemberRole>'
        + '<Member><Type>Passport</Type><PassportName>peer@example.invalid</PassportName><MembershipId>Block/x</MembershipId>'
        + '</Member><Member><Type>Circle</Type><CircleId>' + circleGuid + '</CircleId></Member></Membership>'
        + '<Info><Handle><Type>Messenger</Type></Handle></Info></Service></Services></FindMembershipResult>');
    }
    check(url.endsWith("/abservice/abservice.asmx"), "Missing address-book path");
    return result(action, '<ABFindContactsPagedResult><Groups><Group><groupId>x</groupId><name>Friends</name></Group></Groups>'
      + '<Contact><contactId>' + guid + '</contactId><contactInfo><passportName>Peer@example.invalid</passportName>'
      + '<displayName>Peer &amp; Friend</displayName><groupIds><guid>x</guid></groupIds></contactInfo></Contact>'
      + '<CircleResult><Circles><CircleInverseInfo><Content><Handle><Id>' + circleGuid + '</Id></Handle>'
      + '<Info><HostedDomain>live.com</HostedDomain><DisplayName>Study Group</DisplayName></Info></Content>'
      + '<PersonalInfo><MembershipInfo><CirclePersonalMembership><Role>Member</Role><State>Accepted</State>'
      + '</CirclePersonalMembership></MembershipInfo></PersonalInfo><Deleted>false</Deleted></CircleInverseInfo>'
      + '</Circles><CircleTicket> signed </CircleTicket></CircleResult></ABFindContactsPagedResult>');
  };
  const snapshot = await MsnpRoster.fetchSnapshot(opts);
  const [c] = snapshot.contacts;
  check(snapshot.contacts.length === 1 && c.name === "Peer & Friend" && c.listMask === 5
    && c.guid === guid && c.groups.join() === "Friends" && c.membershipIds.Block === "Block/x"
    && snapshot.circleTicket === " signed ", "Incorrect roster merge");
  const [circle] = snapshot.circles;
  check(circle.email === circleGuid + "@live.com" && circle.blocked && circle.role === "Member"
    && circle.state === "Accepted" && circle.networkId === 9, "Incorrect circle identity or membership");
  const circleOptions = {...opts, guid: circleGuid};
  let returnedBook = circleGuid.toUpperCase();
  mock = (url, action, doc) => {
    check(action === "ABFindContactsPaged" && text(doc, "ABId") === circleGuid, "Missing requested circle ID");
    function member(email, type, state, role) {
      const relationship = state ? '<NetworkInfoList><NetworkInfo><RelationshipType>5</RelationshipType><RelationshipState>'
        + state + '</RelationshipState><RelationshipRole>' + role + '</RelationshipRole></NetworkInfo></NetworkInfoList>' : '';
      return '<Contact><contactId>' + guid + '</contactId><contactInfo><contactType>' + type + '</contactType><passportName>'
        + email + '@example.invalid</passportName>' + relationship + '</contactInfo></Contact>';
    }
    return result(action, '<ABFindContactsPagedResult><Contacts>' + member("own", "Live", "3", "1")
      + member("admin", "Live", "3", "2") + member("peer", "Live", "3", "3") + member("left", "Live", "2", "3")
      + member("invited", "LivePending", "2", "3") + member("prepared", "LivePending", "", "")
      + '</Contacts><Ab><abId>' + returnedBook + '</abId></Ab></ABFindContactsPagedResult>');
  };
  const circleMembers = await MsnpRoster.fetchCircleMembers(circleOptions);
  check(circleMembers.length === 4 && circleMembers.filter(member => member.accepted).map(member => member.role).join() ===
    "owner,administrator,member" && circleMembers[3].pending, "Incorrect Circle members or roles");
  const circleRecords = await MsnpRoster.fetchCircleMembers(circleOptions, true);
  const prepared = circleRecords.find(member => member.email === "prepared@example.invalid");
  check(prepared?.guid === guid && !prepared.accepted && !prepared.pending, "Lost a staged invitation contact ID");
  returnedBook = "00000000-0000-0000-0000-000000000000";
  const wrongBook = await MsnpRoster.fetchCircleMembers(circleOptions).catch(error => error);
  check(wrongBook?.message?.includes("different Messenger address book"), "Accepted roles from a different address book");
  const actions = [];
  mock = (url, action, doc) => {
    actions.push(action);
    check(url.endsWith("/abservice/abservice.asmx") && text(doc, "PartnerScenario") === "CircleInvite" &&
      text(doc, "ABId") === circleGuid, "Invitation used the wrong address book or scenario");
    if (action === "CreateContact") {
      check(text(doc, "Email") === "new&guest@example.invalid", "Invitation address failed XML round trip");
      return result(action, "<CreateContactResult><contactId>" + prepared.guid + "</contactId></CreateContactResult>");
    }
    check(action === "ManageWLConnection" && text(doc, "contactId") === prepared.guid && text(doc, "action") === "1" &&
      text(doc, "relationshipType") === "5" && text(doc, "relationshipRole") === "3" &&
      text(doc, "connection") === "true" && text(doc, "presence") === "false", "Wrong invitation relationship");
    return result(action, "<ManageWLConnectionResult><clientErrorData/></ManageWLConnectionResult>");
  };
  await MsnpRoster.inviteCircleMember(circleOptions, "new&guest@example.invalid");
  await MsnpRoster.inviteCircleMember(circleOptions, prepared.email, prepared.guid);
  check(actions.join() === "CreateContact,ManageWLConnection,ManageWLConnection", "Prepared invitation was created twice");
  mock = (url, action) => result(action, "<ManageWLConnectionResult><clientErrorData>fixture rejection</clientErrorData></ManageWLConnectionResult>");
  const rejectedInvite = await MsnpRoster.inviteCircleMember(circleOptions, prepared.email, prepared.guid).catch(error => error);
  check(rejectedInvite?.message.includes("rejected") && !rejectedInvite.message.includes("fixture rejection"), "Accepted a rejected invitation");
  actions.length = 0;
  mock = (url, action, doc) => {
    actions.push(action);
    if (action === "ABContactAdd") return result(action, "<ABContactAddResult><guid>" + guid + "</guid></ABContactAddResult>");
    if (action === "DeleteMember") check(text(doc, "MembershipId") === "Pending/x", "Lost membership ID");
    return result(action);
  };
  const email = "peer@example.invalid";
  check(await MsnpRoster.add({...opts, email}) === guid, "Invalid contact ID");
  await MsnpRoster.update({...opts, guid, enabled: false});
  await MsnpRoster.membership({...opts, email, role: "Block", remove: false});
  await MsnpRoster.membership({...opts, email, role: "Pending", remove: true, membershipId: "Pending/x"});
  check(actions.join() === "ABContactAdd,ABContactUpdate,AddMember,DeleteMember", "Unexpected mutation operations");
  mock = (url, action) => result(action, '<' + action + 'Result><PartialResult><s:Fault>untrusted diagnostic</s:Fault>'
    + '</PartialResult></' + action + 'Result>');
  const rosterError = await MsnpRoster.fetchSnapshot(opts).catch(error => error);
  check(rosterError.message && !rosterError.message.includes("untrusted"), "Accepted a partial address book containing a fault");
  for (const bad of [template("<Fault>untrusted diagnostic</Fault>"), '<!DOCTYPE root>' + template("")]) {
    mock = () => bad;
    let rejected = false;
    try { await MsnpRoster.fetch(opts); } catch (error) {
      rejected = !error.message.includes("untrusted");
    }
    check(rejected, "Invalid or unsafe SOAP response accepted");
  }
  const previous = calls;
  await MsnpRoster.fetch({...opts, url: "http://roster.invalid"}).catch(() => {});
  check(calls === previous, "Sent a ticket over HTTP");
  const fault = '<s:Fault><faultcode>wsse:FailedAuthentication</faultcode>'
    + '<faultstring>untrusted diagnostic</faultstring></s:Fault>';
  const nestedFault = template('<RequestSecurityTokenResponse>' + fault + '</RequestSecurityTokenResponse>');
  const passport = 'http://schemas.microsoft.com/Passport/SoapServices/SOAPFault';
  const azul = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">'
    + '<s:Header><psf:pp xmlns:psf="' + passport + '"><psf:authstate>0x80048800</psf:authstate>'
    + '<psf:reqstatus>0x80048823</psf:reqstatus></psf:pp></s:Header>' + fault + '</s:Envelope>';
  const fault12 = '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body><s:Fault>'
    + '<s:Code><s:Value>s:Sender</s:Value><s:Subcode><s:Value>wsse:FailedAuthentication</s:Value>'
    + '</s:Subcode></s:Code></s:Fault></s:Body></s:Envelope>';
  const options = {url: "https://auth.invalid", username: "user", password: "fake", policy: "MBI", nonce};
  for (const [httpStatus, reply, code] of [
    [200, azul, "auth"], [500, template(fault), "auth"], [200, fault12, "auth"],
    [200, nestedFault, "auth"], [500, nestedFault, "auth"],
    [401, 'Unauthorized', "auth"], [403, 'Forbidden', "SOAP_HTTP"],
    [500, template('<s:Fault><faultcode>s:Server</faultcode><faultstring>untrusted diagnostic</faultstring></s:Fault>'), "SOAP_HTTP"],
  ]) {
    status = httpStatus;
    mock = () => reply;
    const error = await MsnpAuth.authenticate(options).catch(error => error);
    check(error?.code === code && !error.message.includes("untrusted"), "Wrong sign-in classification for HTTP " + status);
  }
})()
"""

if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve()
    addon = Path(__file__).resolve().parents[1] / "addon"
    scripts = [(addon / name).read_text(encoding="utf-8") for name in ("auth.js", "roster.js")]
    with tempfile.TemporaryDirectory() as tmp, launch(binary, Path(tmp)) as client:
        value = client.send("WebDriver:ExecuteAsyncScript", {
            "script": SETUP, "args": [scripts, TEST], "sandbox": "system", "newSandbox": True,
        })["value"]
        if value != "passed":
            raise RuntimeError(value)
    print("Synthetic MSNP18 sign-in, SOAP transport, and contact operations passed.")
