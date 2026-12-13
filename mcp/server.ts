import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { isMain, type CompanyFile } from "../scripts/model.js";
import { loadCorpus } from "../scripts/validate.js";
import { callTool, definitions } from "./tools.js";

export function createServer(companies: CompanyFile[]) {
  const server = new Server({ name: "open-interview-db", version: "3.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: definitions }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    try {
      const data = callTool(companies, params.name, params.arguments);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
  return server;
}

if (isMain(import.meta)) {
  try {
    const server = createServer(loadCorpus().companies);
    await server.connect(new StdioServerTransport());
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
