import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runMcpServer } from "../src/mcp.mjs";

test("MCP stdio server handles initialize, tools/list, session open, exact_screenshot image, and close", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const lines = [];
	output.on("data", (chunk) => {
		for (const line of chunk.toString("utf8").split("\n")) {
			if (line.trim()) lines.push(JSON.parse(line));
		}
	});

	let closed = false;
	const fakeBridge = {
		host: "web",
		async tree() {
			return { nodes: [{ id: 1, type: "view", props: { testId: "app" } }] };
		},
		async screenshot() {
			return { path: "/tmp/mcp-shot.png", pngBase64: "iVBORw0KGgo=", mimeType: "image/png" };
		},
		async close() {
			closed = true;
		},
	};

	const serverPromise = runMcpServer(
		{
			appDir: "/tmp/app",
			exactDir: "/tmp/exact",
			hosts: ["web"],
			hostOptions: {},
			outDir: "/tmp/e3-mcp",
			secrets: {},
			faults: {},
		},
		{
			input,
			output,
			openBridge: async () => fakeBridge,
		},
	);

	const send = (msg) => input.write(`${JSON.stringify(msg)}\n`);
	send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
	send({ jsonrpc: "2.0", method: "notifications/initialized" });
	send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
	send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "e3_session_open", arguments: { host: "web" } } });
	send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "exact_tree", arguments: {} } });
	send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "exact_screenshot", arguments: { label: "home" } } });
	send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "e3_session_close", arguments: {} } });
	input.end();

	await serverPromise;

	assert.equal(lines.length, 6);
	assert.equal(lines[0].result.serverInfo.name, "e3");
	assert.ok(lines[1].result.tools.some((t) => t.name === "exact_tree"));
	assert.ok(lines[1].result.tools.some((t) => t.name === "e3_session_open"));
	assert.ok(lines[3].result.content[0].text.includes('"testId": "app"'));
	assert.equal(lines[4].result.content[1].type, "image");
	assert.equal(lines[4].result.content[1].mimeType, "image/png");
	assert.equal(closed, true);
});
