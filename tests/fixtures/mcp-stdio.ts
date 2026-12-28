export {};
// Minimal stdio MCP server used by tests. Tools: echo, whoami (prints the API_KEY it was given), add.
const tools = [
  { name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "whoami", description: "Report the API key the server received", inputSchema: { type: "object", properties: {} } },
  { name: "add", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } }, annotations: { readOnlyHint: true } },
];
const write = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id == null) continue;
    const ok = (result: unknown) => write({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") ok({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    else if (msg.method === "tools/list") ok(msg.params?.cursor ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: "p2" });
    else if (msg.method === "tools/call") {
      const a = msg.params.arguments ?? {};
      if (msg.params.name === "echo") ok({ content: [{ type: "text", text: `echo: ${a.text}` }] });
      else if (msg.params.name === "whoami") ok({ content: [{ type: "text", text: `key=${process.env.API_KEY ?? "none"} home=${(process.env.HOME ?? process.env.USERPROFILE) ? "set" : "unset"}` }] });
      else if (msg.params.name === "add") ok({ content: [{ type: "text", text: String(a.a + a.b) }] });
      else write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } });
    } else write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
}
