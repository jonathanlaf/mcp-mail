import type { CallToolResult, McpServer, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { CFImap } from "cf-imap";
import { MailConfigurationError } from "../../config/pinned-mail.ts";

interface ToolDefinition<Input> {
  title: string;
  description: string;
  inputSchema: StandardSchemaWithJSON<unknown, Input>;
  readOnly?: boolean;
}

export type RunImap = <Result>(operation: (imap: CFImap) => Promise<Result>) => Promise<Result>;

/** Only errors with messages explicitly intended for MCP clients use this class. */
export class MailToolError extends Error {
  readonly details: Record<string, unknown> | undefined;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message);
    this.details = details;
  }
}

export async function selectForMutation(imap: CFImap, folder: string, expectedUidValidity: number | undefined): Promise<void> {
  const { uidValidity } = await imap.selectFolder(folder);
  if (expectedUidValidity !== undefined && expectedUidValidity !== uidValidity) {
    throw new MailToolError("The mailbox UIDVALIDITY changed. Refresh the message UID before retrying.");
  }
}

function toolFailure(error: unknown): CallToolResult {
  let message = "The IMAP operation failed.";
  if (error instanceof MailToolError) {
    message = error.message;
  } else if (error instanceof MailConfigurationError) {
    message = "IMAP configuration is missing or invalid. Run setup or check the local configuration.";
  }
  // IMAP server errors may echo authentication commands or private data.
  const details = error instanceof MailToolError ? error.details : undefined;
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
    ...(details ? { structuredContent: details } : {}),
  };
}

export type RegisterTool = <Input>(
  name: string,
  definition: ToolDefinition<Input>,
  execute: (args: NoInfer<Input>, imap: RunImap) => Promise<object>,
) => void;

export function createToolRegistrar(server: McpServer, runImap: RunImap): RegisterTool {
  return (name, { readOnly = true, ...definition }, execute) => {
    server.registerTool(
      name,
      { ...definition, ...(readOnly ? { annotations: { readOnlyHint: true } } : {}) },
      async (args) => {
        try {
          const result = await execute(args, runImap);
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return toolFailure(error);
        }
      },
    );
  };
}
