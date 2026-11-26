import { createInterface } from "node:readline";
import { openExactBridge } from "./exact-bridge.mjs";
import { createToolRegistry } from "./tools.mjs";

const PROTOCOL_VERSION = "2025-11-25";

function writeJsonLine(stream, payload) {
	stream.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Thin zero-dependency MCP stdio server wrapping the exact same Exact tools
 * used by `e3 explore`. Supports opening/switching hosts live or auto-opening
 * on the first tool call.
 */
export async function runMcpServer(config, options = {}) {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const host = options.host ?? config.hosts[0] ?? "web";
	const artifactsDir = options.artifactsDir ?? config.outDir;
	const openBridgeFn = options.openBridge ?? openExactBridge;

	let bridge = null;
	let setupState = null;
	let registry = null;
	const findings = [];

	async function ensureSession(requestedHost) {
		if (bridge && (!requestedHost || bridge.host === requestedHost)) {
			return registry;
		}
		if (bridge) {
			await bridge.close().catch(() => {});
			bridge = null;
		}
		const targetHost = requestedHost ?? host;
		if (!setupState && typeof config.setup === "function") {
			setupState = await config.setup({ host: targetHost, config });
		}
		const sessionEnv = {
			...(config.hostOptions?.[targetHost]?.env ?? {}),
			...(setupState?.env ?? {}),
		};
		const url = setupState?.url ?? config.hostOptions?.[targetHost]?.url;
		bridge = await openBridgeFn({
			host: targetHost,
			appDir: config.appDir,
			exactDir: config.exactDir,
			hostOptions: config.hostOptions?.[targetHost] ?? {},
			env: sessionEnv,
			url,
			artifactsDir,
		});
		registry = createToolRegistry({
			bridge,
			secrets: config.secrets ?? {},
			faults: config.faults ?? {},
			setupState,
			findings,
			includeExplorerControls: false,
		});
		return registry;
	}

	const sessionTools = [
		{
			name: "e3_session_open",
			description:
				"Open (or switch to) an Exact app session on a target host ('web', 'macos', 'linux', 'ios', 'android').",
			inputSchema: {
				type: "object",
				properties: {
					host: {
						type: "string",
						enum: ["web", "macos", "linux", "ios", "android"],
						description: "Target Exact host platform.",
					},
				},
			},
		},
		{
			name: "e3_session_close",
			description: "Close the active Exact session and clean up any setup hooks.",
			inputSchema: { type: "object", properties: {} },
		},
	];

	function listTools() {
		const dummyRegistry =
			registry ??
			createToolRegistry({
				bridge: { host },
				secrets: config.secrets ?? {},
				faults: config.faults ?? {},
				findings,
				includeExplorerControls: false,
			});
		return [...sessionTools, ...dummyRegistry.definitions];
	}

	async function handleRequest(msg) {
		const { id, method, params } = msg;
		if (method === "initialize") {
			return {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: "e3", version: "0.1.0" },
				},
			};
		}
		if (method === "notifications/initialized" || method === "notifications/cancelled") {
			return null;
		}
		if (method === "ping") {
			return { jsonrpc: "2.0", id, result: {} };
		}
		if (method === "tools/list") {
			return { jsonrpc: "2.0", id, result: { tools: listTools() } };
		}
		if (method === "tools/call") {
			const name = params?.name;
			const args = params?.arguments ?? {};
			try {
				if (name === "e3_session_open") {
					await ensureSession(args.host ?? host);
					return {
						jsonrpc: "2.0",
						id,
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify({ status: "opened", host: bridge.host, appDir: config.appDir }),
								},
							],
						},
					};
				}
				if (name === "e3_session_close") {
					if (bridge) {
						await bridge.close().catch(() => {});
						bridge = null;
						registry = null;
					}
					if (setupState && typeof config.teardown === "function") {
						await config.teardown(setupState).catch(() => {});
						setupState = null;
					}
					return {
						jsonrpc: "2.0",
						id,
						result: { content: [{ type: "text", text: JSON.stringify({ status: "closed" }) }] },
					};
				}

				const reg = await ensureSession();
				const out = await reg.execute(name, args);
				const content = [{ type: "text", text: out.text ?? "" }];
				for (const img of out.images ?? []) {
					content.push({
						type: "image",
						data: img.data,
						mimeType: img.mimeType,
					});
				}
				return {
					jsonrpc: "2.0",
					id,
					result: { content, ...(out.isError ? { isError: true } : {}) },
				};
			} catch (err) {
				return {
					jsonrpc: "2.0",
					id,
					result: {
						isError: true,
						content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
					},
				};
			}
		}

		if (id === undefined) return null;
		return {
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not found: ${method}` },
		};
	}

	const rl = createInterface({ input, crlfDelay: Infinity });
	for await (const rawLine of rl) {
		const line = rawLine.trim();
		if (!line) continue;
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			writeJsonLine(output, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
			continue;
		}
		const reply = await handleRequest(msg);
		if (reply) writeJsonLine(output, reply);
	}

	if (bridge) await bridge.close().catch(() => {});
	if (setupState && typeof config.teardown === "function") {
		await config.teardown(setupState).catch(() => {});
	}
}
