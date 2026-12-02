import assert from "node:assert/strict";

type Response = string | Uint8Array;
type Respond = (line: string, send: (...responses: Response[]) => void) => void;

export const writes: string[] = [];
export const connections: { hostname: string; port: number; secureTransport: string }[] = [];

let imap: Respond;
let smtp: Respond;
let capabilities = "";

export function resetSockets(imapHandler: Respond, smtpHandler: Respond, imapCapabilities = "IMAP4rev1 MOVE UIDPLUS") {
  writes.length = 0;
  connections.length = 0;
  imap = imapHandler;
  smtp = smtpHandler;
  capabilities = imapCapabilities;
}

export function connect({ hostname, port }: { hostname: string; port: number }, { secureTransport }: { secureTransport: string }) {
  assert.ok(hostname === "imap.example.com" || hostname === "smtp.example.com", "Unexpected mail endpoint");
  connections.push({ hostname, port, secureTransport });
  const isImap = hostname === "imap.example.com";
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const send = (...responses: Response[]) => {
    for (const response of responses) controller.enqueue(typeof response === "string" ? encoder.encode(response) : response);
  };
  const readable = new ReadableStream<Uint8Array>({ start(stream) { controller = stream; } });
  const writable = new WritableStream<Uint8Array>({ write(bytes) {
    const line = new TextDecoder().decode(bytes);
    writes.push(line);
    (isImap ? imap : smtp)(line, send);
  } });
  send(isImap ? `* OK [CAPABILITY ${capabilities}] local test\r\n` : "220 local SMTP test\r\n");
  return { readable, writable, opened: Promise.resolve({}), closed: Promise.resolve(), async close() {} };
}
