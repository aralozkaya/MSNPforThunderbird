"use strict";

globalThis.MsnpSoap = (() => {
  const envelope = "http://schemas.xmlsoap.org/soap/envelope/";
  const envelope12 = "http://www.w3.org/2003/05/soap-envelope";
  const escape = value => String(value).replace(/[&<>"']/g, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]);
  const all = (node, tag) => Array.from(node.getElementsByTagNameNS("*", tag));
  const first = (node, tag) => node.getElementsByTagNameNS("*", tag)[0];
  const text = (node, tag) => first(node, tag)?.textContent.trim() ?? "";
  const child = (node, tag, namespace = node?.namespaceURI) => Array.from(node?.children ?? []).find(element =>
    element.localName === tag && (element.namespaceURI === namespace || !element.namespaceURI));

  function endpoint(value, defaultPath) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error("Enter a valid HTTPS service URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new Error("Enter a valid HTTPS service URL.");
    }
    if (url.pathname === "/") {
      url.pathname = defaultPath;
    }
    return url;
  }

  async function post(url, action, body, signal, checkReply) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) {
      abort();
    }
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 30000);
    let response;
    const httpError = () => Object.assign(new Error(`The Messenger service returned HTTP ${response.status}.`), {
      status: response.status, code: "SOAP_HTTP",
    });
    try {
      response = await fetch(url.href, {
        method: "POST", headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: action },
        credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
        body, signal: controller.signal,
      });
      if (!checkReply && !response.ok && !/xml/i.test(response.headers.get("content-type") || "")) throw httpError();
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let length = 0;
      let xml = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        length += value.byteLength;
        if (length > 16 * 1024 * 1024) {
          await reader.cancel();
          throw new Error();
        }
        xml += decoder.decode(value, { stream: true });
      }
      xml += decoder.decode();
      if (/<!DOCTYPE/i.test(xml)) {
        throw new Error();
      }
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      const root = doc.documentElement;
      if (![envelope, envelope12].includes(root.namespaceURI) || root.localName !== "Envelope") {
        throw response.ok ? new Error() : httpError();
      }
      const soapBody = Array.from(root.children).find(element =>
        element.localName === "Body" && element.namespaceURI === root.namespaceURI);
      // CrossTalk can return the Passport fault directly under Envelope.
      const fault = child(soapBody, "Fault") || child(root, "Fault");
      checkReply?.(root, fault, response.ok ? null : soapBody);
      if (!response.ok) throw httpError();
      if (!soapBody || fault || (!checkReply && first(soapBody, "Fault"))) {
        throw new Error();
      }
      return soapBody;
    } catch (error) {
      if (error.code === "SOAP_HTTP" || error.code === "auth") {
        abort();
        throw error;
      }
      if (controller.signal.aborted) {
        throw new Error(signal?.aborted ? "Request cancelled." : "The Messenger service timed out.");
      }
      abort();
      if (response && !response.ok) throw httpError();
      throw new Error("The Messenger service could not be reached or returned an invalid SOAP reply.");
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
  return { all, first, text, child, escape, post, endpoint, envelope };
})();

globalThis.MsnpAuth = (() => {
  const { all, text, child, escape, endpoint, post, envelope } = globalThis.MsnpSoap;
  const realm = "messengerclear.live.com";
  const passportFault = "http://schemas.microsoft.com/Passport/SoapServices/SOAPFault";
  const trust = "http://schemas.xmlsoap.org/ws/2004/04/trust";
  const rst = "http://schemas.xmlsoap.org/ws/2004/04/security/trust";
  const bytes = value => new TextEncoder().encode(value);

  function request(username, password, policy) {
    const services = [["http://Passport.NET/tb", null], [realm, policy],
      ["messenger.msn.com", "?id=507"], ["contacts.msn.com", "MBI"],
      ["messengersecure.live.com", "MBI_SSL"], ["storage.live.com", "MBI"], ["sup.live.com", "MBI"]];
    const requests = services.map(([domain, policyRef], i) => `
      <t:RequestSecurityToken Id="RST${i}"><t:RequestType>${rst}/Issue</t:RequestType>
        <p:AppliesTo><a:EndpointReference><a:Address>${domain}</a:Address></a:EndpointReference></p:AppliesTo>
        ${policyRef === null ? "" : `<s:PolicyReference URI="${escape(policyRef)}"/>`}
      </t:RequestSecurityToken>`).join("");
    return `<Envelope xmlns="${envelope}" xmlns:t="${trust}"
      xmlns:s="http://schemas.xmlsoap.org/ws/2003/06/secext" xmlns:p="http://schemas.xmlsoap.org/ws/2002/12/policy"
      xmlns:a="http://schemas.xmlsoap.org/ws/2004/03/addressing" xmlns:ps="http://schemas.microsoft.com/Passport/SoapServices/PPCRL">
      <Header><ps:AuthInfo Id="PPAuthInfo"><ps:HostingApp>{7108E71A-9926-4FCB-BCC9-9A9D3F32E423}</ps:HostingApp>
        <ps:BinaryVersion>4</ps:BinaryVersion><ps:UIVersion>1</ps:UIVersion><ps:Cookies/>
        <ps:RequestParams>AQAAAAIAAABsYwQAAAAxMDMz</ps:RequestParams></ps:AuthInfo>
        <s:Security><s:UsernameToken Id="user"><s:Username>${escape(username)}</s:Username>
        <s:Password>${escape(password.slice(0, 16))}</s:Password></s:UsernameToken></s:Security></Header>
      <Body><ps:RequestMultipleSecurityTokens Id="RSTS">${requests}</ps:RequestMultipleSecurityTokens></Body></Envelope>`;
  }

  // DES permutations and substitution boxes (FIPS 46-3), used only by the MBI challenge.
  const ip = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,
    57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
  const fp = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,
    36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
  const selectKey = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,
    63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
  const compress = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,
    41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
  const expand = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,
    16,17,18,19,20,21,20,21,22,23,24,25,24,25,26,27,28,29,28,29,30,31,32,1];
  const permuteRound = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
  const boxes = [
    "e4d12fb83a6c59070f74e2d1a6cb953841e8d62bfc973a50fc8249175b3ea06d",
    "f18e6b34972dc05a3d47f28ec01a69b50e7ba4d158c6932fd8a13f42b67c05e9",
    "a09e63f51dc7b428d709346a285ecbf1d6498f30b12c5ae71ad069874fe3b52c",
    "7de3069a1285bc4fd8b56f03472c1ae9a690cb7df13e52843f06a1d8945bc72e",
    "2c417ab6853fd0e9eb2c47d150fa3986421bad78f9c5630eb8c71e2d6f09a453",
    "c1af92680d34e75baf427c9561de0b389ef528c3704a1db6432c95fabe17608d",
    "4b2ef08d3c975a61d0b7491ae35c2f8614bdc37eaf6805926bd814a7950fe23c",
    "d2846fb1a93e50c71fd8a374c56b0e927b419ce206adf35821e74a8dfc90356b",
  ];
  const mask32 = 0xffffffffn;
  function permute(value, width, table) {
    let result = 0n;
    for (const position of table) {
      result = (result << 1n) | ((value >> BigInt(width - position)) & 1n);
    }
    return result;
  }
  function readBlock(data, offset) {
    let block = 0n;
    for (let i = 0; i < 8; i++) {
      block = (block << 8n) | BigInt(data[offset + i]);
    }
    return block;
  }
  function roundKeys(key) {
    const selected = permute(key, 64, selectKey);
    const mask = 0xfffffffn;
    let left = selected >> 28n;
    let right = selected & mask;
    const keys = [];
    for (const shift of [1n,1n,2n,2n,2n,2n,2n,2n,1n,2n,2n,2n,2n,2n,2n,1n]) {
      left = ((left << shift) | (left >> (28n - shift))) & mask;
      right = ((right << shift) | (right >> (28n - shift))) & mask;
      keys.push(permute((left << 28n) | right, 56, compress));
    }
    return keys;
  }
  function des(block, keys) {
    const initial = permute(block, 64, ip);
    let left = initial >> 32n;
    let right = initial & mask32;
    for (const key of keys) {
      const expanded = permute(right, 32, expand) ^ key;
      let substitution = 0n;
      for (let i = 0; i < 8; i++) {
        const chunk = Number((expanded >> BigInt(42 - 6 * i)) & 63n);
        const index = (chunk & 32) | ((chunk & 1) << 4) | ((chunk >> 1) & 15);
        substitution = (substitution << 4n) | BigInt(parseInt(boxes[i][index], 16));
      }
      [left, right] = [right, left ^ permute(substitution, 32, permuteRound)];
    }
    return permute((right << 32n) | left, 64, fp);
  }
  function tripleDes(key, iv, plaintext) {
    const keys = [0, 8, 16].map(offset => roundKeys(readBlock(key, offset)));
    keys[1].reverse();
    const padding = 8 - plaintext.length % 8;
    const result = new Uint8Array(plaintext.length + padding).fill(padding);
    result.set(plaintext);
    let chain = readBlock(iv, 0);
    for (let offset = 0; offset < result.length; offset += 8) {
      chain ^= readBlock(result, offset);
      for (const schedule of keys) {
        chain = des(chain, schedule);
      }
      for (let j = 0; j < 8; j++) {
        result[offset + j] = Number((chain >> BigInt(56 - j * 8)) & 255n);
      }
    }
    return result;
  }
  function concat(...parts) {
    const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }
  const importKey = raw => crypto.subtle.importKey("raw", raw,
    { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sign = async (key, data) => new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  async function derive(key, purpose) {
    const label = bytes("WS-SecureConversation" + purpose);
    const first = await sign(key, label);
    const second = await sign(key, concat(first, label));
    const third = await sign(key, first);
    const fourth = await sign(key, concat(third, label));
    return concat(second, fourth.subarray(0, 4));
  }
  async function proof(secret, nonce) {
    if (!nonce || nonce.length > 2048 || !secret || secret.length > 4096) {
      throw new Error("The Messenger service supplied an invalid sign-in challenge.");
    }
    const key = await importKey(Uint8Array.from(atob(secret), s => s.charCodeAt(0)));
    const message = bytes(nonce);
    const hashKey = await importKey(await derive(key, "SESSION KEY HASH"));
    const hash = await sign(hashKey, message);
    const iv = crypto.getRandomValues(new Uint8Array(8));
    const cipher = tripleDes(await derive(key, "SESSION KEY ENCRYPTION"), iv, message);
    const header = new Uint8Array(28);
    const view = new DataView(header.buffer);
    [28, 1, 0x6603, 0x8004, iv.length, hash.length, cipher.length]
      .forEach((value, i) => view.setUint32(4 * i, value, true));
    return btoa(String.fromCharCode(...concat(header, iv, hash, cipher)));
  }
  const credentialError = () => Object.assign(new Error("The Messenger service rejected the sign-in credentials."), { code: "auth" });
  const badCredentials = value => /^(?:0x)?80048821$/i.test(value.trim());

  function isCredentialFault(fault) {
    if (!fault) return false;
    const codes = [text(fault, "faultcode"), ...all(fault, "Subcode").map(subcode => text(subcode, "Value"))];
    return codes.some(code => /(?:^|:)FailedAuthentication$/.test(code)) ||
      Array.from(fault.getElementsByTagNameNS(passportFault, "value")).some(value => badCredentials(value.textContent));
  }

  function checkSignInReply(root, fault, failedBody) {
    const header = child(root, "Header");
    const status = header?.getElementsByTagNameNS(passportFault, "reqstatus")[0];
    if (isCredentialFault(fault) || (status && badCredentials(status.textContent)) ||
        (failedBody && all(failedBody, "Fault").some(isCredentialFault))) throw credentialError();
  }

  async function authenticate({ url, username, password, policy, nonce, signal }) {
    let body;
    try {
      body = await post(endpoint(url, "/RST.srf"), rst + "/RST/Issue", request(username, password, policy), signal,
        checkSignInReply);
    } catch (error) {
      if (error.status === 401) throw credentialError();
      throw error;
    }
    const tokens = Object.create(null);
    let secret;
    for (const response of all(body, "RequestSecurityTokenResponse")) {
      const domain = text(response, "Address");
      const ticket = text(response, "BinarySecurityToken");
      if (domain && ticket) {
        tokens[domain] = ticket;
        if (domain === realm) {
          secret = text(response, "BinarySecret");
        }
      }
    }
    if (!secret || !tokens[realm] || !tokens["contacts.msn.com"] || /\s/.test(tokens[realm])) {
      if (all(body, "Fault").some(isCredentialFault)) throw credentialError();
      throw new Error("The Messenger service did not issue the required sign-in tickets.");
    }
    return {
      ticket: tokens[realm], proof: await proof(secret, nonce), contactsTicket: tokens["contacts.msn.com"],
      offlineTicket: tokens["messenger.msn.com"] || null, tokens,
    };
  }
  return { authenticate, proof };
})();
