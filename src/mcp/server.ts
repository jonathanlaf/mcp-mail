import { McpServer } from "@modelcontextprotocol/server";
import type { Env } from "../config/env.ts";
import { withImap } from "../imap/transport.ts";
import { registerMailboxTools } from "./tools/mailboxes.ts";
import { registerManagementTools } from "./tools/manage.ts";
import { registerMarkEmail, registerReadMessageTools } from "./tools/messages.ts";
import { createToolRegistrar } from "./tools/register.ts";
import { registerSendingTools } from "./tools/send.ts";

export const MAIL_SERVER_INFO = { name: "mcp-mail", version: "1.0.0" };

export function createMailServer(env: Env): McpServer {
  const server = new McpServer(MAIL_SERVER_INFO);
  const register = createToolRegistrar(server, (operation) => withImap(env, operation));
  registerReadMessageTools(register);
  registerMailboxTools(register);
  registerMarkEmail(register);
  registerManagementTools(register);
  registerSendingTools(register, env);
  return server;
}
