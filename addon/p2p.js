"use strict";

globalThis.MsnpP2P = (() => {
  const GUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
  const FILE_APP = "5D3E02AB-6190-11D3-BBBB-00C04F795683";
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const view = data => new DataView(data.buffer, data.byteOffset, data.byteLength);
  const unbrace = text => String(text ?? "").replace(/^\{|\}$/g, "");
  const pad = length => (length + 3) & ~3;

  function validFile(name, size) {
    return typeof name === "string" && !!name.trim() && name.length <= 259 &&
      !/[\x00-\x1f<>:"/\\|?*]/u.test(name) && !/[. ]$/.test(name) &&
      Number.isSafeInteger(size) && size >= 0;
  }

  function context(name, size) {
    if (!validFile(name, size)) throw new Error("Invalid filename or size.");
    const bytes = new Uint8Array(638);
    const d = view(bytes);
    d.setUint32(0, 638, true);
    d.setUint32(4, 3, true);
    d.setBigUint64(8, BigInt(size), true);
    d.setUint32(16, 1, true);
    for (let i = 0; i < name.length; i++) d.setUint16(20 + i * 2, name.charCodeAt(i), true);
    d.setUint32(570, 0xffffffff, true);
    return btoa(String.fromCharCode(...bytes));
  }

  function readContext(value) {
    if (!value || value.length > 90000) return null;
    let bytes;
    try { bytes = Uint8Array.from(atob(value), ch => ch.charCodeAt(0)); } catch { return null; }
    if (bytes.length < 574) return null;
    const d = view(bytes);
    const length = d.getUint32(0, true);
    if (![2, 3].includes(d.getUint32(4, true)) || length < 574 || length > bytes.length) return null;
    const size = Number(d.getBigUint64(8, true));
    let name = "";
    for (let i = 0; i < 260; i++) {
      const c = d.getUint16(20 + 2 * i, true);
      if (c === 0) break;
      name += String.fromCharCode(c);
    }
    return validFile(name, size) ? {name, size} : null;
  }

  function fields(lines) {
    const result = new Map();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) result.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
    return result;
  }

  function packSLP({first, to, from, branch, id, type, body, sequence}) {
    const content = body + "\r\n\r\n\0";
    return encoder.encode([first, `To: <msnmsgr:${to}>`, `From: <msnmsgr:${from}>`,
      `Via: MSNSLP/1.0/TLP ;branch={${branch}}`, `CSeq: ${sequence}`, `Call-ID: {${id}}`,
      "Max-Forwards: 0", `Content-Type: application/x-msnmsgr-${type}body`,
      `Content-Length: ${encoder.encode(content).length}`, "", content].join("\r\n"));
  }

  function readSLP(payload) {
    const raw = decoder.decode(payload);
    const cut = raw.indexOf("\r\n\r\n");
    if (cut < 0) return null;
    const [first, ...lines] = raw.slice(0, cut).split("\r\n");
    const headers = fields(lines);
    const id = unbrace(headers.get("call-id")).toUpperCase();
    const branch = /branch=\{([^}]+)\}/i.exec(headers.get("via") || "")?.[1];
    const type = /^application\/x-msnmsgr-(.+)body$/i.exec(headers.get("content-type") || "")?.[1];
    if (!GUID.test(id) || !GUID.test(branch || "") || !type) return null;
    const body = fields(raw.slice(cut + 4).replace(/\0+$/, "").split("\r\n"));
    return {first, headers, id, branch, type: type.toLowerCase(), body, session: Number(body.get("sessionid"))};
  }

  function pack1({session = 0, id, offset = 0, total = 0, flags = 0, ack = 0, ackSub = 0, ackSize = 0,
                  body = new Uint8Array(), app = 0}) {
    const bytes = new Uint8Array(52 + body.length);
    const d = view(bytes);
    d.setUint32(0, session, true);
    d.setUint32(4, id, true);
    d.setBigUint64(8, BigInt(offset), true);
    d.setBigUint64(16, BigInt(total), true);
    d.setUint32(24, body.length, true);
    d.setUint32(28, flags, true);
    d.setUint32(32, ack, true);
    d.setUint32(36, ackSub, true);
    d.setBigUint64(40, BigInt(ackSize), true);
    bytes.set(body, 48);
    d.setUint32(bytes.length - 4, app);
    return bytes;
  }

  function read1(bytes) {
    if (bytes.length < 52) return null;
    const d = view(bytes);
    if (52 + d.getUint32(24, true) !== bytes.length) return null;
    const offset = Number(d.getBigUint64(8, true));
    const total = Number(d.getBigUint64(16, true));
    if (!Number.isSafeInteger(total) || offset > total) return null;
    return {id: d.getUint32(4, true), session: d.getUint32(0, true), offset, total,
      flags: d.getUint32(28, true), ack: d.getUint32(32, true), ackSub: d.getUint32(36, true),
      ackSize: Number(d.getBigUint64(40, true)), body: bytes.subarray(48, bytes.length - 4)};
  }

  function pack2({session = 0, id, op = 0, ack, peerInfo = false, flags = 0, number = 0,
                  remaining = 0, body = new Uint8Array()}) {
    const top = pad(8 + (peerInfo ? 14 : 0) + (ack === undefined ? 0 : 6));
    const header = body.length ? (remaining ? 20 : 8) : 0;
    const size = header + body.length;
    const bytes = new Uint8Array(top + size + 4);
    const d = view(bytes);
    bytes[0] = top;
    bytes[1] = op;
    d.setUint16(2, size);
    d.setUint32(4, id);
    let pos = 8;
    if (peerInfo) {
      bytes.set([1, 12, 0, 2, 0, 0, 0, 14, 0, 0, 15, 1, 0, 0], pos);
      pos += 14;
    }
    if (ack !== undefined) {
      bytes.set([2, 4], pos);
      d.setUint32(pos + 2, ack);
    }
    if (size) {
      bytes[top] = header;
      bytes[top + 1] = flags;
      d.setUint16(top + 2, number);
      d.setUint32(top + 4, session);
      if (remaining) {
        bytes.set([1, 8], top + 8);
        d.setBigUint64(top + 10, BigInt(remaining));
      }
      bytes.set(body, top + header);
    }
    return bytes;
  }

  function tlvs(bytes, begin, end) {
    const result = new Map();
    for (let i = begin; i < end && bytes[i];) {
      const type = bytes[i++], len = bytes[i++];
      if (i > end || i + len > end) return null;
      result.set(type, bytes.subarray(i, i + len));
      i += len;
    }
    return result;
  }

  function read2(bytes) {
    if (bytes.length < 12) return null;
    const d = view(bytes);
    const top = bytes[0], size = d.getUint16(2);
    if (top < 8 || top % 4 || top + size + 4 !== bytes.length) return null;
    const main = tlvs(bytes, 8, top);
    if (!main) return null;
    const ack = main.get(2), nak = main.get(3);
    const header = size ? bytes[top] : 0;
    if (size && (header < 8 || header % 4 || header > size)) return null;
    const ext = size ? tlvs(bytes, top + 8, top + header) : new Map();
    if (!ext) return null;
    const tail = ext.get(1);
    const remaining = tail?.length === 8 ? Number(view(tail).getBigUint64(0)) : 0;
    if (!Number.isSafeInteger(remaining)) return null;
    return {id: d.getUint32(4), size, op: bytes[1], ack: ack?.length === 4 ? view(ack).getUint32(0) : null,
      nak: nak?.length === 4 ? view(nak).getUint32(0) : null, session: size ? d.getUint32(top + 4) : 0,
      flags: size ? bytes[top + 1] : 0, number: size ? d.getUint16(top + 2) : 0,
      remaining, body: bytes.subarray(top + header, top + size)};
  }

  return {GUID, FILE_APP, unbrace, context, readContext, packSLP, readSLP, pack1, read1, pack2, read2};
})();
