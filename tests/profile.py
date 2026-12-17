"""Verify roaming profile SOAP and display-picture decoding in a disposable Thunderbird profile."""
from pathlib import Path
import sys
import tempfile

from lifecycle import launch
from soap import SETUP


TEST = r"""
(async () => {
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1kAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  const gif = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAAKAAAALAAAAAABAAEAAAIBTCwAAAAAAQABAAACAUQAOw=="), c => c.charCodeAt(0));
  for (const picture of [gif, png]) {
    const image = MsnpProfile.raster(picture);
    check(image.width === 1 && image.height === 1 && image.dataURI.startsWith("data:image/png;base64,"), "Raster mismatch");
  }
  check(MsnpProfile.raster(gif, true).dataURI === "data:image/gif;base64," + MsnpMedia.base64(gif), "Lost GIF frames");
  const decoded = Cc["@mozilla.org/image/tools;1"].getService(Ci.imgITools).decodeImageFromArrayBuffer(gif.buffer, "image/gif");
  check(decoded.animated, "Expected a multi-frame GIF fixture");
  check(await MsnpProfile.matches(gif, MsnpProfile.raster(gif).bytes), "Flattened GIF mismatch");
  const oversized = png.slice();
  new DataView(oversized.buffer).setUint32(16, 65535);
  for (const bad of [new Uint8Array(1024 * 1024 + 1), new TextEncoder().encode("<svg/>"), oversized]) {
    let rejected = false;
    try { MsnpProfile.raster(bad); } catch { rejected = true; }
    check(rejected, "Accepted invalid picture");
  }
  const ns = "http://www.msn.com/webservices/storage/2008";
  const opts = {url:"https://storage.invalid",ticket:"test&storage"};
  const actions = [];
  let pictureUrl = "https://storage.invalid/tile";
  let downloads = 0, stored = png, retain = false, attached = true;
  const writes = [];
  let replaceDuringDelete = false;
  const content = action => {
    if (action === "CreateDocument") return "<CreateDocumentResult>1!9</CreateDocumentResult>";
    if (action !== "GetProfile") return "";
    return '<GetProfileResult><ResourceID>1!1</ResourceID><ExpressionProfile><ResourceID>1!2</ResourceID>'
      + '<DisplayName>Test &amp; One</DisplayName><PersonalStatus>Online</PersonalStatus>'
      + (attached ? '<Photo><ResourceID>1!9</ResourceID><DocumentStreams><DocumentStream><DocumentStreamType>UserTileStatic</DocumentStreamType>'
      + '<PreAuthURL>'+pictureUrl+'</PreAuthURL></DocumentStream></DocumentStreams></Photo>' : '') + '</ExpressionProfile></GetProfileResult>';
  };
  globalThis.fetch = async (url, options) => {
    check(options.credentials === "omit" && options.redirect === "error", "Unsafe transport");
    let value;
    if (options.method === "POST") {
      check(url === "https://storage.invalid/storageservice/SchematizedStore.asmx", "Unexpected SOAP endpoint");
      const parsed = new DOMParser().parseFromString(options.body, "application/xml");
      check(parsed.getElementsByTagNameNS("*","TicketToken")[0].textContent === "test&storage", "Lost storage ticket");
      const action = parsed.getElementsByTagNameNS("*","Body")[0].firstElementChild.localName;
      check(options.headers.SOAPAction === '"' + ns + '/' + action + '"', "Wrong storage action");
      actions.push(action);
      if (["UpdateDocument", "CreateDocument"].includes(action)) {
        const field = name => parsed.getElementsByTagNameNS("*",name)[0].textContent;
        const bytes = Uint8Array.from(atob(field("Data")), c => c.charCodeAt(0));
        const mime = field("MimeType");
        check(bytes.length === Number(field("DataSize")), "Incorrect storage size");
        writes.push(mime);
        if (mime === "image/png" || !retain) stored = bytes;
        attached = true;
      }
      if (action === "DeleteRelationships" && !retain) attached = false;
      if (action === "DeleteRelationships" && replaceDuringDelete) stored = gif;
      value = new TextEncoder().encode('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><' + action
        + 'Response xmlns="'+ns+'">'+content(action)+'</'+action+'Response></s:Body></s:Envelope>');
    } else {
      check(url === "https://storage.invalid/tile" && !options.headers, "Unexpected image request");
      downloads++;
      value = stored;
    }
    let sent = false;
    return {ok:true,headers:{get:()=>String(value.length)},body:{getReader:()=>({async read() {
      if (sent) return { done: true };
      sent=true;
      return {done:false,value};
    }})}};
  };
  const p = await MsnpProfile.read(opts);
  check(p.profileId === "1!1" && p.photoId === "1!9" && p.displayName === "Test & One" && p.personalStatus === "Online", "Profile mismatch");
  const tile = await MsnpProfile.readAvatar({...opts,avatarUrl:p.avatarUrl});
  check(downloads === 1 && tile.width === 1, "Missing static tile");
  for (const bad of ["http://storage.invalid/tile","https://unrelated.invalid/pic","https://x@storage.invalid/tile","data:image/svg+xml,bad"]) {
    pictureUrl = bad;
    check((await MsnpProfile.read(opts)).avatarUrl === null, "Untrusted profile tile URL");
    check(await MsnpProfile.readAvatar({...opts,avatarUrl:bad}) === null && downloads === 1, "Fetched untrusted tile");
  }
  await MsnpProfile.update({...opts,...p,displayName:"Test <Alias>",personalStatus:""});
  pictureUrl = "https://storage.invalid/tile";
  async function change(bytes) {
    const before = await MsnpProfile.snapshot(opts);
    return MsnpProfile.setAvatar({...opts, ...before, previous: before.bytes, bytes});
  }
  check(MsnpMedia.base64(await change(gif)) === MsnpMedia.base64(gif), "Original GIF upload mismatch");
  retain = true;
  const beforeDelete = writes.length;
  let retained = false;
  try { await change(null); } catch (error) { retained = error.message.includes("retained"); }
  check(retained && writes.length === beforeDelete && actions.includes("DeleteRelationships"), "Unconditional clear overwrite");
  stored = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAAARElEQVR4nO3BMREAMAgEsDeIjm4M4P+uHpiTpLbzJgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwN0HTP8CCMbfZuAAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  check(MsnpProfile.cleared(stored), "Unrecognized Msngr clear marker");
  const storedPng = await change(gif);
  check(writes.slice(-2).join() === "image/gif,image/png" && await MsnpProfile.matches(gif, storedPng), "PNG fallback mismatch");
  replaceDuringDelete = true;
  const writeCount = writes.length;
  let conflict = false;
  try { await change(null); } catch { conflict = true; }
  check(conflict && writes.length === writeCount && stored === gif, "Clear overwrote a concurrent edit");
  replaceDuringDelete = false;
  retain = false;
  await change(null);
  check(!attached, "Deletion failed");
  await change(gif);
  check(actions.includes("CreateDocument"), "Missing new photo");
  pictureUrl = "";
  check((await MsnpProfile.read(opts)).avatarUnavailable, "Incomplete photo treated as removal");
})()
"""

if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve()
    addon = Path(__file__).resolve().parents[1] / "addon"
    scripts = [(addon / name).read_text(encoding="utf-8") for name in ("auth.js", "media.js", "profile.js")]
    with tempfile.TemporaryDirectory() as tmp, launch(binary, Path(tmp)) as client:
        value = client.send("WebDriver:ExecuteAsyncScript", {
            "script": SETUP.replace("{ Cc, Ci }", "{ Cc, Ci, Services }"), "args": [scripts, TEST], "sandbox": "system", "newSandbox": True,
        })["value"]
        if value != "passed":
            raise AssertionError(value)
    print("Roaming profiles, image bounds, and storage SOAP checks passed.")
