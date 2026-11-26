import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createModelClient, detectConfiguredProviders, parseModelSpec } from "../src/providers.mjs";

async function startCaptureServer(handler) {
	const requests = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			requests.push({ method: req.method, url: req.url, headers: req.headers, body });
			const reply = handler(requests[requests.length - 1]);
			res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
			res.end(JSON.stringify(reply.body));
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address();
	return {
		baseUrl: `http://127.0.0.1:${port}`,
		requests,
		close: () => new Promise((r) => server.close(r)),
	};
}

test("parseModelSpec handles all 6+ providers and inference", () => {
	assert.equal(parseModelSpec("openai:gpt-5.4").wire, "openai");
	assert.equal(parseModelSpec("anthropic:claude-sonnet-4-6").wire, "anthropic");
	assert.equal(parseModelSpec("gemini:gemini-4-hydrogen").wire, "gemini");
	assert.equal(parseModelSpec("openrouter:anthropic/claude-sonnet-4.6").wire, "openai");
	assert.equal(parseModelSpec("deepseek:deepseek-flash").wire, "openai");
	assert.equal(parseModelSpec("zai:glm-5.3").baseUrl, "https://api.z.ai/api/paas/v4");
	assert.equal(parseModelSpec("zai-coding:glm-5.3").baseUrl, "https://api.z.ai/api/coding/paas/v4");
	assert.equal(parseModelSpec("zai-cn:glm-5.3").baseUrl, "https://open.bigmodel.cn/api/paas/v4");
	assert.equal(parseModelSpec("claude-sonnet-4-6").provider, "anthropic");
	assert.equal(parseModelSpec("glm-5.3").provider, "zai");
});

test("OpenAI-compatible providers (openai, openrouter, deepseek, zai) send correct wire format + multimodal tool image", async () => {
	const srv = await startCaptureServer((req) => {
		assert.equal(req.url, "/chat/completions");
		return {
			body: {
				choices: [
					{
						finish_reason: "tool_calls",
						message: {
							content: null,
							reasoning_content: "checking layout",
							tool_calls: [
								{
									id: "tc_1",
									type: "function",
									function: { name: "exact_tap", arguments: '{"target":"settings-btn"}' },
								},
							],
						},
					},
				],
				usage: { prompt_tokens: 120, completion_tokens: 30 },
			},
		};
	});

	try {
		for (const provider of ["openai", "openrouter", "deepseek", "zai"]) {
			const client = createModelClient(
				{ provider, model: "test-model", baseUrl: srv.baseUrl },
				{ apiKey: `key-${provider}` },
			);
			const res = await client.complete({
				system: "sys",
				messages: [
					{ role: "user", text: "open settings" },
					{
						role: "assistant",
						text: "",
						toolCalls: [{ id: "tc_0", name: "exact_screenshot", args: {} }],
						_providerMeta: { reasoningContent: "prior thought" },
					},
					{
						role: "tool",
						toolCallId: "tc_0",
						name: "exact_screenshot",
						text: '{"screenshot":"a.png"}',
						images: [{ mimeType: "image/png", data: "AAAA" }],
					},
				],
				tools: [
					{
						name: "exact_tap",
						description: "tap target",
						inputSchema: { type: "object", properties: { target: { type: "string" } } },
					},
				],
			});

			assert.equal(res.toolCalls.length, 1);
			assert.equal(res.toolCalls[0].name, "exact_tap");
			assert.deepEqual(res.toolCalls[0].args, { target: "settings-btn" });
			assert.equal(res._providerMeta?.reasoningContent, "checking layout");
			assert.equal(res.usage.inputTokens, 120);

			const lastReq = srv.requests[srv.requests.length - 1];
			assert.equal(lastReq.headers.authorization, `Bearer key-${provider}`);
			if (provider === "openrouter") {
				assert.ok(lastReq.headers["x-title"]);
			}
			// Verify tool screenshot was attached as a follow-up user image_url message
			const lastMsg = lastReq.body.messages[lastReq.body.messages.length - 1];
			assert.equal(lastMsg.role, "user");
			assert.equal(lastMsg.content[1].type, "image_url");
			assert.equal(lastMsg.content[1].image_url.url, "data:image/png;base64,AAAA");
			// Verify DeepSeek reasoning_content preserved on prior assistant turn
			const prevAssistant = lastReq.body.messages.find((m) => m.role === "assistant");
			assert.equal(prevAssistant.reasoning_content, "prior thought");
		}
	} finally {
		await srv.close();
	}
});

test("Anthropic adapter sends x-api-key, anthropic-version, and multimodal tool_result", async () => {
	const srv = await startCaptureServer((req) => {
		assert.equal(req.url, "/v1/messages");
		assert.equal(req.headers["x-api-key"], "sk-ant-test");
		assert.equal(req.headers["anthropic-version"], "2023-06-01");
		return {
			body: {
				stop_reason: "tool_use",
				content: [
					{ type: "text", text: "Tapping close" },
					{ type: "tool_use", id: "toolu_1", name: "exact_tap", input: { target: "settings-close" } },
				],
				usage: { input_tokens: 200, output_tokens: 45 },
			},
		};
	});

	try {
		const client = createModelClient(
			{ provider: "anthropic", model: "claude-sonnet-4-6", baseUrl: srv.baseUrl },
			{ apiKey: "sk-ant-test" },
		);
		const res = await client.complete({
			system: "explorer sys",
			messages: [
				{ role: "user", text: "inspect" },
				{ role: "assistant", toolCalls: [{ id: "toolu_0", name: "exact_screenshot", args: {} }] },
				{
					role: "tool",
					toolCallId: "toolu_0",
					name: "exact_screenshot",
					text: "ok",
					images: [{ mimeType: "image/png", data: "BBBB" }],
				},
			],
			tools: [
				{
					name: "exact_tap",
					description: "tap",
					inputSchema: { type: "object", properties: { target: { type: "string" } } },
				},
			],
		});

		assert.equal(res.text, "Tapping close");
		assert.equal(res.toolCalls[0].id, "toolu_1");
		const sent = srv.requests[0].body;
		assert.equal(sent.system, "explorer sys");
		assert.equal(sent.tools[0].input_schema.type, "object");
		const toolResultBlock = sent.messages[2].content[0];
		assert.equal(toolResultBlock.type, "tool_result");
		assert.equal(toolResultBlock.content[1].type, "image");
		assert.equal(toolResultBlock.content[1].source.data, "BBBB");
	} finally {
		await srv.close();
	}
});

test("Gemini adapter uses x-goog-api-key header (never URL) and echoes thoughtSignature", async () => {
	const srv = await startCaptureServer((req) => {
		assert.ok(req.url.startsWith("/models/gemini-4-hydrogen:generateContent"));
		assert.ok(!req.url.includes("key="), "API key must never appear in query string");
		assert.equal(req.headers["x-goog-api-key"], "gm-test-key");
		return {
			body: {
				candidates: [
					{
						finishReason: "STOP",
						content: {
							role: "model",
							parts: [
								{
									functionCall: { name: "exact_clock", args: { spec: "settle" } },
									thoughtSignature: "SIG_OPAQUE_123",
								},
							],
						},
					},
				],
				usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 25 },
			},
		};
	});

	try {
		const client = createModelClient(
			{ provider: "gemini", model: "gemini-4-hydrogen", baseUrl: srv.baseUrl },
			{ apiKey: "gm-test-key" },
		);
		const first = await client.complete({
			system: "sys",
			messages: [{ role: "user", text: "go" }],
			tools: [
				{
					name: "exact_clock",
					description: "clock",
					inputSchema: { type: "object", properties: { spec: { type: "string" } } },
				},
			],
		});

		assert.equal(first.toolCalls[0].name, "exact_clock");
		assert.equal(first._providerMeta.geminiParts[0].thoughtSignature, "SIG_OPAQUE_123");

		// Second turn must echo thoughtSignature back in contents
		await client.complete({
			system: "sys",
			messages: [
				{ role: "user", text: "go" },
				{
					role: "assistant",
					text: first.text,
					toolCalls: first.toolCalls,
					_providerMeta: first._providerMeta,
				},
				{
					role: "tool",
					toolCallId: first.toolCalls[0].id,
					name: "exact_clock",
					text: '{"settled":true}',
					images: [{ mimeType: "image/png", data: "CCCC" }],
				},
			],
		});

		const secondReq = srv.requests[1].body;
		assert.equal(secondReq.contents[1].parts[0].thoughtSignature, "SIG_OPAQUE_123");
		assert.equal(secondReq.contents[2].parts[0].functionResponse.name, "exact_clock");
		assert.equal(secondReq.contents[2].parts[1].inlineData.data, "CCCC");
	} finally {
		await srv.close();
	}
});

test("detectConfiguredProviders reports presence without leaking values", () => {
	const detected = detectConfiguredProviders({ GEMINI_API_KEY: "secret-val", ZAI_API_KEY: "z-secret" });
	const gem = detected.find((d) => d.provider === "gemini");
	const zai = detected.find((d) => d.provider === "zai");
	const oai = detected.find((d) => d.provider === "openai");
	assert.equal(gem.configured, true);
	assert.equal(zai.configured, true);
	assert.equal(oai.configured, false);
	assert.ok(!JSON.stringify(detected).includes("secret-val"));
});
