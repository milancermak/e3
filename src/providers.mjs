import { readKeychainSecret } from "./config.mjs";

/**
 * Provider registry covering 3 wire formats across 6+ providers:
 *   - OpenAI Chat Completions: openai, openrouter, deepseek, zai, zai-coding, zai-cn
 *   - Anthropic Messages API:  anthropic
 *   - Gemini generateContent:  gemini
 */
export const PROVIDERS = {
	openai: {
		wire: "openai",
		baseUrl: "https://api.openai.com/v1",
		apiKeyEnvs: ["OPENAI_API_KEY"],
		defaultModel: "gpt-5.4",
	},
	anthropic: {
		wire: "anthropic",
		baseUrl: "https://api.anthropic.com",
		apiKeyEnvs: ["ANTHROPIC_API_KEY"],
		defaultModel: "claude-sonnet-4-6",
		anthropicVersion: "2023-06-01",
	},
	gemini: {
		wire: "gemini",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		apiKeyEnvs: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
		defaultModel: "gemini-4-hydrogen",
	},
	openrouter: {
		wire: "openai",
		baseUrl: "https://openrouter.ai/api/v1",
		apiKeyEnvs: ["OPENROUTER_API_KEY"],
		defaultModel: "google/gemini-2.5-flash",
		extraHeaders: {
			"HTTP-Referer": "https://github.com/e3-exact",
			"X-Title": "e3 Exact Explorer",
		},
	},
	deepseek: {
		wire: "openai",
		baseUrl: "https://api.deepseek.com/v1",
		apiKeyEnvs: ["DEEPSEEK_API_KEY"],
		defaultModel: "deepseek-flash",
	},
	zai: {
		wire: "openai",
		baseUrl: "https://api.z.ai/api/paas/v4",
		apiKeyEnvs: ["ZAI_API_KEY", "ZHIPU_API_KEY"],
		defaultModel: "glm-5.3",
	},
	"zai-coding": {
		wire: "openai",
		baseUrl: "https://api.z.ai/api/coding/paas/v4",
		apiKeyEnvs: ["ZAI_API_KEY", "ZHIPU_API_KEY"],
		defaultModel: "glm-5.3",
	},
	"zai-cn": {
		wire: "openai",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		apiKeyEnvs: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
		defaultModel: "glm-5.3",
	},
};

export function parseModelSpec(spec) {
	if (typeof spec === "object" && spec !== null) {
		if (spec.provider && PROVIDERS[spec.provider]) {
			const preset = PROVIDERS[spec.provider];
			return {
				provider: spec.provider,
				wire: spec.wire ?? preset.wire,
				model: spec.model ?? preset.defaultModel,
				baseUrl: (spec.baseUrl ?? preset.baseUrl).replace(/\/+$/, ""),
				apiKeyEnv: spec.apiKeyEnv ?? null,
				apiKeyEnvs: spec.apiKeyEnv ? [spec.apiKeyEnv] : preset.apiKeyEnvs,
				extraHeaders: { ...(preset.extraHeaders ?? {}), ...(spec.headers ?? {}) },
				anthropicVersion: spec.anthropicVersion ?? preset.anthropicVersion,
				maxTokens: spec.maxTokens ?? 4096,
			};
		}
		if (typeof spec.model === "string") {
			const parsed = parseModelSpec(spec.model);
			return {
				...parsed,
				...(spec.baseUrl ? { baseUrl: spec.baseUrl.replace(/\/+$/, "") } : {}),
				...(spec.apiKeyEnv ? { apiKeyEnv: spec.apiKeyEnv, apiKeyEnvs: [spec.apiKeyEnv] } : {}),
				...(spec.headers ? { extraHeaders: { ...parsed.extraHeaders, ...spec.headers } } : {}),
				...(spec.maxTokens ? { maxTokens: spec.maxTokens } : {}),
			};
		}
	}

	const raw = String(spec ?? "").trim();
	const colon = raw.indexOf(":");
	if (colon > 0) {
		const provider = raw.slice(0, colon).toLowerCase();
		const model = raw.slice(colon + 1).trim();
		const preset = PROVIDERS[provider];
		if (!preset) {
			throw new Error(
				`Unknown provider "${provider}". Supported: ${Object.keys(PROVIDERS).join(", ")}`,
			);
		}
		return {
			provider,
			wire: preset.wire,
			model: model || preset.defaultModel,
			baseUrl: preset.baseUrl.replace(/\/+$/, ""),
			apiKeyEnv: null,
			apiKeyEnvs: preset.apiKeyEnvs,
			extraHeaders: { ...(preset.extraHeaders ?? {}) },
			anthropicVersion: preset.anthropicVersion,
			maxTokens: 4096,
		};
	}

	const inferred = inferProviderFromModel(raw);
	return parseModelSpec(`${inferred}:${raw || PROVIDERS[inferred].defaultModel}`);
}

function inferProviderFromModel(model) {
	const m = model.toLowerCase();
	if (m.startsWith("claude")) return "anthropic";
	if (m.startsWith("gemini")) return "gemini";
	if (m.startsWith("deepseek")) return "deepseek";
	if (m.startsWith("glm")) return "zai";
	if (m.includes("/")) return "openrouter";
	return "openai";
}

export function resolveApiKey(modelSpec, { env = process.env, keychainService = null } = {}) {
	for (const envName of modelSpec.apiKeyEnvs ?? []) {
		const val = env[envName];
		if (typeof val === "string" && val.trim().length > 0) {
			return { key: val.trim(), source: `env:${envName}` };
		}
	}
	if (keychainService) {
		const kc = readKeychainSecret(keychainService, modelSpec.provider);
		if (kc) return { key: kc, source: `keychain:${keychainService}/${modelSpec.provider}` };
	}
	return null;
}

export function detectConfiguredProviders(env = process.env) {
	return Object.entries(PROVIDERS).map(([name, p]) => {
		const foundEnv = p.apiKeyEnvs.find((k) => Boolean(env[k]?.trim()));
		return {
			provider: name,
			wire: p.wire,
			baseUrl: p.baseUrl,
			defaultModel: p.defaultModel,
			configured: Boolean(foundEnv),
			envVar: foundEnv ?? p.apiKeyEnvs[0],
		};
	});
}

function parseJsonSafe(raw) {
	if (typeof raw !== "string") return raw ?? {};
	try {
		return JSON.parse(raw);
	} catch {
		return { _raw: raw };
	}
}

/**
 * Strip unsupported JSON Schema keywords for Gemini `parameters`.
 */
function sanitizeGeminiSchema(schema) {
	if (!schema || typeof schema !== "object") return { type: "OBJECT", properties: {} };
	const out = {};
	if (schema.type) {
		const t = Array.isArray(schema.type) ? schema.type.find((x) => x !== "null") ?? "string" : schema.type;
		out.type = String(t).toUpperCase();
	}
	if (schema.description) out.description = String(schema.description);
	if (Array.isArray(schema.enum)) out.enum = schema.enum.map(String);
	if (schema.properties && typeof schema.properties === "object") {
		out.properties = {};
		for (const [k, v] of Object.entries(schema.properties)) {
			out.properties[k] = sanitizeGeminiSchema(v);
		}
	}
	if (Array.isArray(schema.required) && schema.required.length > 0) {
		out.required = schema.required;
	}
	if (schema.items) {
		out.items = sanitizeGeminiSchema(schema.items);
	}
	return out;
}

/**
 * Normalized message format used across all 3 wire adapters:
 *   - { role: "user", text?, images?: [{ mimeType, data }] }
 *   - { role: "assistant", text?, toolCalls?: [{ id, name, args }], _providerMeta?: { ... } }
 *   - { role: "tool", toolCallId, name, text, images?: [{ mimeType, data }] }
 */
function buildOpenAiPayload(spec, { system, messages, tools, maxTokens }) {
	const outMessages = [];
	if (system) {
		outMessages.push({ role: "system", content: system });
	}
	for (const msg of messages) {
		if (msg.role === "user") {
			if (msg.images?.length) {
				const parts = [];
				if (msg.text) parts.push({ type: "text", text: msg.text });
				for (const img of msg.images) {
					parts.push({
						type: "image_url",
						image_url: { url: `data:${img.mimeType};base64,${img.data}` },
					});
				}
				outMessages.push({ role: "user", content: parts });
			} else {
				outMessages.push({ role: "user", content: msg.text ?? "" });
			}
		} else if (msg.role === "assistant") {
			const entry = {
				role: "assistant",
				content: msg.text ?? null,
			};
			if (msg._providerMeta?.reasoningContent) {
				entry.reasoning_content = msg._providerMeta.reasoningContent;
			}
			if (msg.toolCalls?.length) {
				entry.tool_calls = msg.toolCalls.map((tc) => ({
					id: tc.id,
					type: "function",
					function: {
						name: tc.name,
						arguments: JSON.stringify(tc.args ?? {}),
					},
				}));
			}
			outMessages.push(entry);
		} else if (msg.role === "tool") {
			outMessages.push({
				role: "tool",
				tool_call_id: msg.toolCallId,
				content: msg.text ?? "",
			});
			// OpenAI-compatible Chat Completions endpoints reject image_url blocks inside role="tool";
			// attach screenshots cleanly as an immediate user multimodal turn.
			if (msg.images?.length) {
				outMessages.push({
					role: "user",
					content: [
						{ type: "text", text: `[Image captured by tool ${msg.name}]` },
						...msg.images.map((img) => ({
							type: "image_url",
							image_url: { url: `data:${img.mimeType};base64,${img.data}` },
						})),
					],
				});
			}
		}
	}

	const payload = {
		model: spec.model,
		messages: outMessages,
		max_tokens: maxTokens ?? spec.maxTokens ?? 4096,
	};
	if (tools?.length) {
		payload.tools = tools.map((t) => ({
			type: "function",
			function: {
				name: t.name,
				description: t.description,
				parameters: t.inputSchema,
			},
		}));
	}
	return payload;
}

function parseOpenAiResponse(json) {
	const choice = json?.choices?.[0];
	const message = choice?.message ?? {};
	const toolCalls = (message.tool_calls ?? []).map((tc, idx) => ({
		id: tc.id || `call_${idx + 1}`,
		name: tc.function?.name,
		args: parseJsonSafe(tc.function?.arguments ?? "{}"),
	}));
	const usage = {
		inputTokens: json?.usage?.prompt_tokens ?? 0,
		outputTokens: json?.usage?.completion_tokens ?? 0,
	};
	return {
		text: typeof message.content === "string" ? message.content : "",
		toolCalls,
		stopReason: choice?.finish_reason ?? "stop",
		usage,
		_providerMeta: message.reasoning_content
			? { reasoningContent: message.reasoning_content }
			: undefined,
	};
}

function buildAnthropicPayload(spec, { system, messages, tools, maxTokens }) {
	const outMessages = [];
	const pushUserBlock = (blocks) => {
		const prev = outMessages[outMessages.length - 1];
		if (prev && prev.role === "user" && Array.isArray(prev.content)) {
			prev.content.push(...blocks);
		} else {
			outMessages.push({ role: "user", content: blocks });
		}
	};

	for (const msg of messages) {
		if (msg.role === "user") {
			const blocks = [];
			if (msg.images?.length) {
				for (const img of msg.images) {
					blocks.push({
						type: "image",
						source: { type: "base64", media_type: img.mimeType, data: img.data },
					});
				}
			}
			if (msg.text) blocks.push({ type: "text", text: msg.text });
			pushUserBlock(blocks.length ? blocks : [{ type: "text", text: "" }]);
		} else if (msg.role === "assistant") {
			const blocks = [];
			if (msg.text) blocks.push({ type: "text", text: msg.text });
			for (const tc of msg.toolCalls ?? []) {
				blocks.push({
					type: "tool_use",
					id: tc.id,
					name: tc.name,
					input: tc.args ?? {},
				});
			}
			outMessages.push({ role: "assistant", content: blocks });
		} else if (msg.role === "tool") {
			const content = [{ type: "text", text: msg.text ?? "" }];
			for (const img of msg.images ?? []) {
				content.push({
					type: "image",
					source: { type: "base64", media_type: img.mimeType, data: img.data },
				});
			}
			pushUserBlock([
				{
					type: "tool_result",
					tool_use_id: msg.toolCallId,
					content,
				},
			]);
		}
	}

	const payload = {
		model: spec.model,
		max_tokens: maxTokens ?? spec.maxTokens ?? 4096,
		messages: outMessages,
	};
	if (system) payload.system = system;
	if (tools?.length) {
		payload.tools = tools.map((t) => ({
			name: t.name,
			description: t.description,
			input_schema: t.inputSchema,
		}));
	}
	return payload;
}

function parseAnthropicResponse(json) {
	const blocks = Array.isArray(json?.content) ? json.content : [];
	const textParts = [];
	const toolCalls = [];
	for (const b of blocks) {
		if (b.type === "text" && typeof b.text === "string") {
			textParts.push(b.text);
		} else if (b.type === "tool_use") {
			toolCalls.push({
				id: b.id,
				name: b.name,
				args: b.input ?? {},
			});
		}
	}
	return {
		text: textParts.join("\n"),
		toolCalls,
		stopReason: json?.stop_reason ?? "end_turn",
		usage: {
			inputTokens: json?.usage?.input_tokens ?? 0,
			outputTokens: json?.usage?.output_tokens ?? 0,
		},
	};
}

function buildGeminiPayload(spec, { system, messages, tools, maxTokens }) {
	const contents = [];
	const pushContent = (role, parts) => {
		const prev = contents[contents.length - 1];
		if (prev && prev.role === role) {
			prev.parts.push(...parts);
		} else {
			contents.push({ role, parts });
		}
	};

	for (const msg of messages) {
		if (msg.role === "user") {
			const parts = [];
			if (msg.text) parts.push({ text: msg.text });
			for (const img of msg.images ?? []) {
				parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
			}
			pushContent("user", parts.length ? parts : [{ text: "" }]);
		} else if (msg.role === "assistant") {
			// Echo exact Gemini model parts (including opaque thoughtSignature) when available.
			if (Array.isArray(msg._providerMeta?.geminiParts) && msg._providerMeta.geminiParts.length > 0) {
				contents.push({ role: "model", parts: msg._providerMeta.geminiParts });
			} else {
				const parts = [];
				if (msg.text) parts.push({ text: msg.text });
				for (const tc of msg.toolCalls ?? []) {
					parts.push({ functionCall: { name: tc.name, args: tc.args ?? {} } });
				}
				contents.push({ role: "model", parts });
			}
		} else if (msg.role === "tool") {
			const parts = [
				{
					functionResponse: {
						name: msg.name,
						response: { result: msg.text ?? "" },
					},
				},
			];
			for (const img of msg.images ?? []) {
				parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
			}
			pushContent("user", parts);
		}
	}

	const payload = {
		contents,
		generationConfig: {
			maxOutputTokens: maxTokens ?? spec.maxTokens ?? 4096,
		},
	};
	if (system) {
		payload.systemInstruction = { parts: [{ text: system }] };
	}
	if (tools?.length) {
		payload.tools = [
			{
				functionDeclarations: tools.map((t) => ({
					name: t.name,
					description: t.description,
					parameters: sanitizeGeminiSchema(t.inputSchema),
				})),
			},
		];
	}
	return payload;
}

function parseGeminiResponse(json) {
	const candidate = json?.candidates?.[0];
	const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
	const textParts = [];
	const toolCalls = [];
	let idx = 0;
	for (const p of parts) {
		if (typeof p.text === "string" && !p.thought) {
			textParts.push(p.text);
		}
		if (p.functionCall) {
			idx += 1;
			toolCalls.push({
				id: `gemini_call_${idx}`,
				name: p.functionCall.name,
				args: p.functionCall.args ?? {},
			});
		}
	}
	return {
		text: textParts.join("\n"),
		toolCalls,
		stopReason: candidate?.finishReason ?? "STOP",
		usage: {
			inputTokens: json?.usageMetadata?.promptTokenCount ?? 0,
			outputTokens: json?.usageMetadata?.candidatesTokenCount ?? 0,
		},
		_providerMeta: { geminiParts: parts },
	};
}

export function createModelClient(modelSpecInput, options = {}) {
	const spec = parseModelSpec(modelSpecInput);
	const fetchFn = options.fetch ?? globalThis.fetch;

	return {
		spec,
		async complete({ system, messages, tools, maxTokens, signal }) {
			const resolved = options.apiKey
				? { key: options.apiKey, source: "option" }
				: resolveApiKey(spec, {
						env: options.env ?? process.env,
						keychainService: options.keychainService ?? null,
					});
			if (!resolved) {
				throw new Error(
					`No API key found for provider "${spec.provider}". Set ${spec.apiKeyEnvs.join(" or ")} in your environment.`,
				);
			}

			let url;
			let headers;
			let body;

			if (spec.wire === "openai") {
				url = `${spec.baseUrl}/chat/completions`;
				headers = {
					"content-type": "application/json",
					authorization: `Bearer ${resolved.key}`,
					...spec.extraHeaders,
				};
				body = buildOpenAiPayload(spec, { system, messages, tools, maxTokens });
			} else if (spec.wire === "anthropic") {
				url = `${spec.baseUrl}/v1/messages`;
				headers = {
					"content-type": "application/json",
					"x-api-key": resolved.key,
					"anthropic-version": spec.anthropicVersion ?? "2023-06-01",
					...spec.extraHeaders,
				};
				body = buildAnthropicPayload(spec, { system, messages, tools, maxTokens });
			} else if (spec.wire === "gemini") {
				url = `${spec.baseUrl}/models/${encodeURIComponent(spec.model)}:generateContent`;
				headers = {
					"content-type": "application/json",
					"x-goog-api-key": resolved.key,
					...spec.extraHeaders,
				};
				body = buildGeminiPayload(spec, { system, messages, tools, maxTokens });
			} else {
				throw new Error(`Unsupported wire format: ${spec.wire}`);
			}

			const res = await fetchFn(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal,
			});

			const rawText = await res.text();
			let json;
			try {
				json = rawText ? JSON.parse(rawText) : {};
			} catch {
				json = { raw: rawText };
			}

			if (!res.ok || json?.error) {
				const errMsg =
					json?.error?.message ??
					(typeof json?.error === "string" ? json.error : null) ??
					rawText.slice(0, 400);
				throw new Error(
					`LLM error (${spec.provider}/${spec.model}, HTTP ${res.status}): ${errMsg}`,
				);
			}

			if (spec.wire === "openai") return parseOpenAiResponse(json);
			if (spec.wire === "anthropic") return parseAnthropicResponse(json);
			return parseGeminiResponse(json);
		},
	};
}
