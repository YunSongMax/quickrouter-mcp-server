#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

const server = createServer({ apiKey: process.env.QUICKROUTER_API_KEY });
server.connect(new StdioServerTransport()).catch(() => {
  process.stderr.write("Could not start the QuickRouter MCP stdio server.\n");
  process.exitCode = 1;
});
