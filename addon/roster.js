"use strict";

globalThis.MsnpRoster = (() => {
  const { all, first, text, escape, endpoint, post, envelope } = globalThis.MsnpSoap;
  const service = "http://www.msn.com/webservices/AddressBook";
  const emptyId = "00000000-0000-0000-0000-000000000000";
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const roleBits = new Map([["Forward", 1], ["Allow", 2], ["Block", 4], ["Reverse", 8], ["Pending", 16]]);
  const circleRoles = new Map([["1", "owner"], ["2", "administrator"], ["3", "member"]]);

  async function call({ url, ticket, signal }, action, content, scenario = "Initial") {
    const addr = endpoint(url, "/abservice/abservice.asmx");
    if (["FindMembership", "AddMember", "DeleteMember"].includes(action)) {
      addr.pathname = addr.pathname.replace(/[^/]*$/, "SharingService.asmx");
    }
    const application = scenario === "Initial" ? "F6D2794D-501F-443A-ADBE-8F1490FF30FD" : "AAD9B99B-58E6-4F23-B975-D9EC1F9EC24A";
    const soap = `<s:Envelope xmlns:s="${envelope}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <s:Header><ABApplicationHeader xmlns="${service}"><ApplicationId>${application}</ApplicationId>
      <IsMigration>false</IsMigration><PartnerScenario>${scenario}</PartnerScenario></ABApplicationHeader>
      <ABAuthHeader xmlns="${service}"><ManagedGroupRequest>false</ManagedGroupRequest>
      <TicketToken>${escape(ticket)}</TicketToken></ABAuthHeader></s:Header>
      <s:Body><${action} xmlns="${service}">${content}</${action}></s:Body></s:Envelope>`;
    const body = await post(addr, service + "/" + action, soap, signal);
    const result = Array.from(body.children).find(child =>
      child.namespaceURI === service && child.localName === action + "Response");
    if (!result) {
      throw new Error("The address-book service returned an unexpected reply.");
    }
    return result;
  }

  function parse(book, membership, username) {
    const contacts = new Map();
    const groups = new Map();
    const circles = new Map();
    const own = username.trim().toLowerCase();
    function contact(address, networkId = 1) {
      const email = address.toLowerCase();
      if (email === own || !/^[^@\s<>]+@[^@\s<>]+$/.test(email)) {
        return null;
      }
      const key = networkId + ":" + email;
      if (!contacts.has(key)) {
        contacts.set(key, { email, name: email, guid: "", groups: [], networkId, listMask: 0, membershipIds: {} });
      }
      return contacts.get(key);
    }
    const result = first(book, "ABFindContactsPagedResult");
    const memberships = first(membership, "FindMembershipResult");
    if (!result || !memberships) {
      throw new Error("The Messenger service returned an incomplete contact list.");
    }
    for (const group of all(result, "Group")) {
      if (text(group, "fDeleted") !== "true" && text(group, "name")) {
        groups.set(text(group, "groupId").toLowerCase(), text(group, "name"));
      }
    }
    let ownerName, ownerCid;
    for (const item of all(result, "Contact")) {
      const info = first(item, "contactInfo");
      if (!info || text(item, "fDeleted") === "true") {
        continue;
      }
      const type = text(info, "contactType");
      if (type === "Me") {
        ownerName = text(info, "displayName");
        ownerCid = text(info, "CID");
        continue;
      }
      if (type === "Circle" || text(info, "isMessengerUser") === "false") {
        continue;
      }
      const record = contact(text(info, "passportName"));
      if (!record) {
        continue;
      }
      const nickname = all(info, "Annotation").find(item => text(item, "Name") === "AB.NickName");
      record.name = (nickname && text(nickname, "Value")) || text(info, "displayName") || record.email;
      record.guid = text(item, "contactId");
      record.listMask |= 1;
      const groupIds = first(info, "groupIds");
      if (groupIds) {
        record.groups = all(groupIds, "guid").map(id => groups.get(id.textContent.trim().toLowerCase())).filter(Boolean);
      }
    }
    for (const item of all(result, "CircleInverseInfo")) {
      const guid = text(item, "Id");
      const domain = text(item, "HostedDomain");
      if (uuid.test(guid) && /^[\w.-]+$/.test(domain) && text(item, "Deleted") !== "true") {
        circles.set(guid.toLowerCase(), { email: (guid + "@" + domain).toLowerCase(), guid, networkId: 9,
          name: text(item, "DisplayName") || text(item, "Name") || guid, state: text(item, "State"),
          role: text(item, "Role"), blocked: false });
      }
    }
    for (const group of all(memberships, "Service")) {
      const info = first(group, "Info");
      if (info && text(info, "Type") !== "Messenger") {
        continue;
      }
      for (const item of all(group, "Membership")) {
        const role = text(item, "MemberRole");
        if (!roleBits.has(role)) {
          continue;
        }
        for (const member of all(item, "Member")) {
          if (text(member, "Deleted") === "true") {
            continue;
          }
          if (text(member, "Type") === "Circle" && role === "Block") {
            const circle = circles.get(text(member, "CircleId").toLowerCase());
            if (circle) {
              circle.blocked = true;
            }
          }
          if (text(member, "Type") !== "Passport") {
            continue;
          }
          const record = contact(text(member, "PassportName"));
          if (record) {
            record.listMask |= roleBits.get(role);
            record.membershipIds[role] = text(member, "MembershipId");
            if (record.name === record.email) {
              record.name = text(member, "DisplayName") || record.email;
            }
          }
        }
      }
    }
    return { contacts: [...contacts.values()], circles: [...circles.values()], groups, ownerName, ownerCid,
      circleTicket: first(result, "CircleTicket")?.textContent || "" };
  }

  async function fetchSnapshot(options) {
    const [ab, sharing] = await Promise.all([
      call(options, "ABFindContactsPaged", "<abView>Full</abView><extendedContent>AB AllGroups CircleResult</extendedContent>"),
      call(options, "FindMembership", "<serviceFilter><Types><ServiceType>Messenger</ServiceType></Types></serviceFilter>"),
    ]);
    return parse(ab, sharing, options.username);
  }
  async function fetchCircleMembers(options, includeInactive = false) {
    if (!uuid.test(options.guid)) {
      throw new Error("Invalid Messenger circle ID.");
    }
    const book = await call(options, "ABFindContactsPaged", `<ABId>${options.guid}</ABId>
      <abView>Full</abView><extendedContent>AB AllGroups CircleResult</extendedContent>`);
    const result = first(book, "ABFindContactsPagedResult");
    if (!result) {
      throw new Error("The server returned an incomplete circle address book.");
    }
    const addressBook = first(result, "Ab");
    const returnedId = addressBook && text(addressBook, "abId");
    if (returnedId && returnedId.toLowerCase() !== options.guid.toLowerCase()) {
      throw new Error("The server returned a different Messenger address book.");
    }
    const members = [];
    for (const item of all(result, "Contact")) {
      const info = first(item, "contactInfo");
      if (!info || text(item, "fDeleted") === "true") {
        continue;
      }
      const type = text(info, "contactType");
      if (type !== "Live" && type !== "LivePending") continue;
      const relationship = all(info, "NetworkInfo").find(net => text(net, "RelationshipType") === "5");
      const state = relationship ? text(relationship, "RelationshipState") : "";
      const accepted = type === "Live" && state === "3";
      const pending = type === "LivePending" && state === "2";
      const email = text(info, "passportName").toLowerCase();
      if (!/^[^@\s<>;]+@[^@\s<>;]+$/.test(email) || !(accepted || pending || includeInactive)) {
        continue;
      }
      members.push({ email, name: text(info, "displayName") || email, accepted, pending,
        role: relationship && circleRoles.get(text(relationship, "RelationshipRole")), guid: text(item, "contactId") });
    }
    return members;
  }

  async function inviteCircleMember(options, email, contactGuid) {
    if (!uuid.test(options.guid)) throw new Error("Invalid Messenger circle ID.");
    const handle = `<abHandle><ABId>${options.guid}</ABId><Puid>0</Puid><Cid>0</Cid></abHandle>`;
    if (!uuid.test(contactGuid)) {
      const created = await call(options, "CreateContact", `${handle}<contactHandle><Email>${escape(email)}</Email>
        <Puid>0</Puid><Cid>0</Cid><CircleId>${emptyId}</CircleId></contactHandle>`, "CircleInvite");
      contactGuid = text(created, "contactId");
      if (text(created, "clientErrorData") || !uuid.test(contactGuid)) {
        throw new Error("The Messenger service could not prepare this group invitation.");
      }
    }
    const response = await call(options, "ManageWLConnection", `${handle}<contactId>${contactGuid}</contactId>
      <connection>true</connection><presence>false</presence><action>1</action><relationshipType>5</relationshipType>
      <relationshipRole>3</relationshipRole>`, "CircleInvite");
    if (text(response, "clientErrorData")) throw new Error("The Messenger service rejected this group invitation.");
  }
  async function add(options) {
    const { email, name = email, accept = false } = options;
    const response = await call(options, "ABContactAdd", `<abId>${emptyId}</abId><contacts><Contact><contactInfo>
      <passportName>${escape(email)}</passportName><isMessengerUser>true</isMessengerUser>
      <MessengerMemberInfo><DisplayName>${escape(name)}</DisplayName></MessengerMemberInfo></contactInfo></Contact></contacts>
      <options><EnableAllowListManagement>true</EnableAllowListManagement></options>`, accept ? "ContactMsgrAPI" : "ContactSave");
    const guid = text(response, "guid");
    if (!uuid.test(guid)) {
      throw new Error("The address-book service did not return a contact ID.");
    }
    return guid;
  }
  async function update(options) {
    const { guid, enabled } = options;
    if (!uuid.test(guid) || typeof enabled !== "boolean") {
      throw new Error("Invalid Messenger contact update.");
    }
    await call(options, "ABContactUpdate", `<abId>${emptyId}</abId><contacts><Contact>
      <contactId>${guid}</contactId><contactInfo><isMessengerUser>${enabled}</isMessengerUser></contactInfo>
      <propertiesChanged>IsMessengerUser</propertiesChanged></Contact></contacts>`, "BlockUnblock");
  }
  async function membership(options) {
    const { email, role, remove, membershipId } = options;
    if (!roleBits.has(role) || role === "Forward") {
      throw new Error("Unknown Messenger membership role.");
    }
    const identity = remove && membershipId ? `<MembershipId>${escape(membershipId)}</MembershipId>` :
      `<PassportName>${escape(email)}</PassportName>`;
    await call(options, remove ? "DeleteMember" : "AddMember", `<serviceHandle><Id>0</Id><Type>Messenger</Type><ForeignId/></serviceHandle>
      <memberships><Membership><MemberRole>${role}</MemberRole><Members><Member xsi:type="PassportMember">
      <Type>Passport</Type>${identity}<State>Accepted</State></Member></Members></Membership></memberships>`, "ContactMsgrAPI");
  }
  async function createGroup(options, name) {
    if (!name.trim()) throw new Error("Enter a name for the Messenger group.");
    const result = await call(options, "ABGroupAdd", `<abId>${emptyId}</abId>
      <groupAddOptions><fRenameOnMsgrConflict>false</fRenameOnMsgrConflict></groupAddOptions>
      <groupInfo><GroupInfo><annotations><Annotation><Name>MSN.IM.Display</Name><Value>1</Value></Annotation></annotations>
      <groupType>C8529CE2-6EAD-434d-881F-341E17DB3FF8</groupType><name>${escape(name)}</name>
      <IsFavorite>false</IsFavorite><fMessenger>false</fMessenger></GroupInfo></groupInfo>`, "GroupSave");
    const guid = text(result, "guid");
    if (!uuid.test(guid)) throw new Error("The address book returned an invalid group ID.");
    return guid.toLowerCase();
  }

  async function setGroupMember(options, groupGuid, contactGuid, addMember) {
    if (!uuid.test(groupGuid) || !uuid.test(contactGuid)) throw new Error("Invalid group or contact ID.");
    const group = `<groupFilter><groupIds><guid>${groupGuid}</guid></groupIds></groupFilter>`;
    const member = `<contacts><Contact><contactId>${contactGuid}</contactId></Contact></contacts>`;
    await call(options, addMember ? "ABGroupContactAdd" : "ABGroupContactDelete",
      `<abId>${emptyId}</abId>` + (addMember ? group + member : member + group), "GroupSave");
  }
  return { fetch: async options => (await fetchSnapshot(options)).contacts, fetchSnapshot, fetchCircleMembers, inviteCircleMember,
    add, update, membership, createGroup, setGroupMember };
})();
