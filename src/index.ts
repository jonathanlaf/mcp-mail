import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Env } from "./config/env.ts";
import { isBearerToken } from "./config/security.ts";
import { createMailServer, MAIL_SERVER_INFO } from "./mcp/server.ts";

export type { Env } from "./config/env.ts";

const encoder = new TextEncoder();
const HSTS = "max-age=31536000";
const MCP_ENDPOINT = "/mcp";
// Covers five MiB of decoded attachments (base64 on the wire), plus message
// bodies, including JSON escaping. Unauthenticated requests never reach this parser.
const MAX_MCP_REQUEST_BYTES = 12 * 1024 * 1024;

function timingSafeEqual(a: string, b: string): boolean {
  return a.length === b.length && crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
}

async function serveMcp(request: Request, env: Env): Promise<Response> {
  const expected = env.MCP_AUTH_TOKEN;
  if (!isBearerToken(expected)) {
    return new Response("MCP service is not configured.", { status: 503 });
  }

  const header = request.headers.get("Authorization") ?? "";
  const token = /^Bearer +(\S+)$/i.exec(header)?.[1];
  if (!isBearerToken(token) || !timingSafeEqual(token, expected)) {
    const key = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.MCP_AUTH_FAILURES.limit({ key });
    if (!success) {
      return new Response("Too many authentication attempts.", { status: 429, headers: { "Retry-After": "60" } });
    }
    return new Response("Unauthorized: valid Bearer token required.", {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="mcp"' },
    });
  }

  // The SDK doesn't need the raw credential after the Worker has authorized the request.
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  const handler = createMcpHandler(() => createMailServer(env), { maxRequestBodySize: MAX_MCP_REQUEST_BYTES });
  return handler.fetch(new Request(request, { headers }));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") {
      // Don't process credentials or challenge clients on an unencrypted connection.
      return new Response("HTTPS is required.", { status: 400, headers: { "Cache-Control": "no-store" } });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return Response.json({
        ...MAIL_SERVER_INFO,
        status: "ok",
        mcpEndpoint: MCP_ENDPOINT,
        transport: "Streamable HTTP",
      }, { headers: { "Strict-Transport-Security": HSTS } });
    }

    if (url.pathname !== MCP_ENDPOINT) {
      return new Response("Not found.", { status: 404, headers: { "Strict-Transport-Security": HSTS } });
    }

    let response: Response;
    try {
      response = await serveMcp(request, env);
    } catch {
      response = new Response("MCP service is unavailable.", { status: 503 });
    }

    // Preserve the SDK's streaming body and headers while prohibiting storage.
    const secured = new Response(response.body, response);
    secured.headers.set("Cache-Control", "private, no-store, no-transform");
    secured.headers.set("Strict-Transport-Security", HSTS);
    return secured;
  },
} satisfies ExportedHandler<Env>;
