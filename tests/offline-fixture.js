const check = (condition, message) => { if (!condition) throw new Error(message); };
const sender = "test@example.invalid";
const messageId = "12345678-1234-1234-1234-123456789abc";
const ns = "http://www.hotmail.msn.com/ws/2004/09/oim/rsi";
let metadata = "<MD><M><T>11</T><I>" + messageId + "</I><E>" + sender +
  "</E><RT>2026-12-05T00:00:00Z</RT></M></MD>";
let body = "From: Test &lt;test@example.invalid&gt;\r\nContent-Type: text/plain; charset=UTF-8\r\n" +
  "Content-Transfer-Encoding: base64\r\n\r\naMOpbGxv";
const calls = [];
let failDelete = false;
MsnpSoap.post = async function(url, action, request) {
  check(url.href === "https://example.invalid/rsi/rsi.asmx", "wrong endpoint");
  check(request.includes("<t>one+two</t><p>three=</p>"), "ticket encoding changed");
  const name = action.slice(ns.length + 1);
  calls.push(name);
  let reply;
  switch (name) {
    case "GetMetadata":
      reply = "<GetMetadataResponse>" + MsnpSoap.escape(metadata) + "</GetMetadataResponse>";
      break;
    case "GetMessage":
      check(request.includes(messageId), "missing message ID");
      reply = "<GetMessageResult>" + body + "</GetMessageResult>";
      break;
    case "DeleteMessages":
      if (failDelete) throw new Error("Temporary deletion failure.");
      reply = "<DeleteMessagesResponse/>";
      break;
    default:
      throw new Error("Unexpected SOAP action");
  }
  return new DOMParser().parseFromString("<Body>" + reply + "</Body>", "application/xml");
};

async function run() {
  let accept = false;
  const shown = [];
  const store = () => MsnpOffline.receipts("account1", "https://example.invalid");
  const options = {url: "https://example.invalid", ticket: "t=one+two&p=three=", emit(name, data) {
    check(name === "message", "unexpected event");
    shown.push(data);
    return accept;
  }};
  let client = new MsnpOffline({...options, receiptStore:store()});
  await client.refresh();
  check(calls.join() === "GetMetadata,GetMessage", "deleted before delivery confirmation");
  check(shown.length === 1 && shown[0].text === "héllo" && shown[0].time === 1796428800 &&
    shown[0].sender === sender && shown[0].offline && shown[0].remoteId === messageId, "bad delivered message");
  accept = true;
  failDelete = true;
  await client.refresh();
  check(calls.at(-1) === "DeleteMessages" && shown.length === 2, "no acknowledgement");
  client.close();
  check(store().has(messageId), "missing saved delivery receipt");
  check(!MsnpOffline.receipts("account2", "https://example.invalid").has(messageId), "cross-account receipt");
  check(!MsnpOffline.receipts("account1", "https://other.invalid").has(messageId), "cross-service receipt");
  client = new MsnpOffline({...options, receiptStore:store()});
  failDelete = false;
  await client.refresh();
  check(shown.length === 2 && calls.slice(-2).join() === "GetMetadata,DeleteMessages",
        "delete retry duplicated the message");
  body = body.replace("test@example.invalid", "other@example.invalid");
  await client.refresh();
  check(shown.length === 2 && calls.at(-1) === "GetMessage", "sender mismatch delivered");
  client.close();
}
