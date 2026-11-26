const MAX_TEXT_OUTPUT_CHARS = 18_000;

function truncateJson(value) {
	const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (raw.length <= MAX_TEXT_OUTPUT_CHARS) return raw;
	return `${raw.slice(0, MAX_TEXT_OUTPUT_CHARS)}\n... [truncated ${raw.length - MAX_TEXT_OUTPUT_CHARS} chars]`;
}

function summarizeTree(reply) {
	const nodes = Array.isArray(reply?.nodes) ? reply.nodes : [];
	if (nodes.length === 0) return reply;
	const compact = nodes.slice(0, 220).map((n) => {
		const row = { id: n.id, type: n.type };
		if (n.props?.testId) row.testId = n.props.testId;
		if (n.props?.label) row.label = n.props.label;
		if (n.props?.text) row.text = String(n.props.text).slice(0, 120);
		if (n.props?.value !== undefined) row.value = String(n.props.value).slice(0, 80);
		if (n.props?.disabled) row.disabled = true;
		if (n.inactive) row.inactive = true;
		if (n.unshown) row.unshown = true;
		return row;
	});
	return {
		totalNodes: nodes.length,
		shownNodes: compact.length,
		nodes: compact,
	};
}

function readPath(obj, dotPath) {
	if (!dotPath) return obj;
	let cur = obj;
	for (const segment of String(dotPath).split(".")) {
		if (cur == null || typeof cur !== "object") return undefined;
		cur = cur[segment];
	}
	return cur;
}

/**
 * Shared Exact toolset used identically by both `e3 explore` and `e3 mcp`.
 */
export function createToolRegistry({
	bridge,
	secrets = {},
	faults = {},
	setupState = null,
	findings = [],
	onStepComplete = null,
	includeExplorerControls = true,
}) {
	const faultNames = Object.keys(faults ?? {});
	const secretNames = Object.keys(secrets ?? {});

	const tools = [
		{
			name: "exact_tree",
			description:
				"Inspect the live Exact UI tree (testIds, labels, text, disabled/inactive flags). Pass ax=true for the platform accessibility tree.",
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string", description: "Optional testId or view id to scope the tree." },
					shallow: { type: "boolean", description: "Return only the target node record." },
					ax: { type: "boolean", description: "Read the platform accessibility tree instead." },
				},
			},
			async run(args) {
				const raw = await bridge.tree(args.target, {
					shallow: Boolean(args.shallow),
					ax: Boolean(args.ax),
				});
				return { text: truncateJson(args.ax ? raw : summarizeTree(raw)) };
			},
		},
		{
			name: "exact_layout",
			description: "Inspect viewport boxes, clipping, and layout geometry for all nodes or one target.",
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string", description: "Optional testId or view id to inspect in detail." },
				},
			},
			async run(args) {
				const raw = await bridge.layout(args.target);
				return { text: truncateJson(raw) };
			},
		},
		{
			name: "exact_state",
			description:
				"Read the app's live internal Exact state (optionally narrowed by a dot-separated path, e.g. 'themeScheme').",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Optional dot-separated state key path." },
					target: { type: "string", description: "Optional target component/canvas." },
				},
			},
			async run(args) {
				const raw = await bridge.state(args.target);
				const narrowed = args.path
					? readPath(raw?.slots, args.path) ??
						readPath(raw?.state, args.path) ??
						readPath(raw, args.path)
					: raw;
				return { text: truncateJson(narrowed) };
			},
		},
		{
			name: "exact_screenshot",
			description: "Capture a PNG screenshot of the current screen so you can inspect it visually.",
			inputSchema: {
				type: "object",
				properties: {
					label: { type: "string", description: "Short descriptive filename label (e.g. 'settings-dark')." },
					window: { type: "boolean", description: "Include native window chrome when supported." },
				},
			},
			async run(args) {
				const shot = await bridge.screenshot({
					label: args.label ?? "screen",
					window: Boolean(args.window),
				});
				return {
					text: JSON.stringify({ screenshot: shot.path, host: bridge.host }),
					images: [{ mimeType: shot.mimeType, data: shot.pngBase64 }],
				};
			},
		},
		{
			name: "exact_check",
			description:
				"Run Exact's built-in visual/layout/contrast auditor (detects text clipping, overlaps, squeezed scrollers, WCAG contrast violations) in light, dark, or both schemes.",
			inputSchema: {
				type: "object",
				properties: {
					scheme: {
						type: "string",
						enum: ["current", "light", "dark", "both"],
						description: "Color scheme(s) to audit (default 'both').",
					},
				},
			},
			async run(args) {
				const res = await bridge.check(args.scheme ?? "both");
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_logs",
			description: "Read app runner logs, host stdout/stderr, and any recorded crashes.",
			inputSchema: {
				type: "object",
				properties: {
					all: { type: "boolean", description: "Read from the start instead of only new lines." },
				},
			},
			async run(args) {
				const res = await bridge.logs({ all: Boolean(args.all) });
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_perf",
			description: "Inspect Exact frame / site performance metrics.",
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string", description: "Optional target view id/testId." },
				},
			},
			async run(args) {
				const res = await bridge.perf(args.target);
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_tap",
			description: "Tap/click a UI element by testId, label, or visible text (supports hover, dblclick, wheel).",
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string", description: "testId, label, or visible text of the control." },
					hover: { type: "boolean", description: "Hover instead of clicking." },
					dblclick: { type: "boolean", description: "Double-click the target." },
					contextmenu: { type: "boolean", description: "Secondary/right click." },
					wheel: {
						type: "array",
						items: { type: "number" },
						description: "Optional [dx, dy] scroll wheel delta over target.",
					},
				},
				required: ["target"],
			},
			async run(args) {
				const opts = {};
				if (args.hover) opts.hover = true;
				if (args.dblclick) opts.dblclick = true;
				if (args.contextmenu) opts.contextmenu = true;
				if (Array.isArray(args.wheel) && args.wheel.length === 2) opts.wheel = args.wheel;
				const res = await bridge.tap(args.target, opts);
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_type",
			description: "Type text into a target input or send a keyboard key (e.g. 'Enter', 'Escape', 'Meta+k').",
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string", description: "testId/label of the input field (optional for global key)." },
					text: { type: "string", description: "Text to type." },
					key: { type: "string", description: "Key name or chord to press instead of literal text." },
				},
			},
			async run(args) {
				const res = await bridge.type(args.target, args.text, { key: args.key });
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_clock",
			description:
				"Advance or settle Exact's deterministic clock ('settle', 'data', or '+500' ms) so async updates and animations finish.",
			inputSchema: {
				type: "object",
				properties: {
					spec: {
						type: "string",
						description: "'settle' (default), 'data', or '+<ms>' (e.g. '+500').",
					},
				},
			},
			async run(args) {
				const res = await bridge.clock(args.spec ?? "settle");
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_reload",
			description: "Reload the app cleanly against its persisted storage to verify state survives restart.",
			inputSchema: { type: "object", properties: {} },
			async run() {
				const res = await bridge.reload();
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_prefer",
			description:
				"Toggle simulated device/media preferences (e.g. prefers-color-scheme: 'dark'|'light', prefers-reduced-motion: 'reduce', online: 'false').",
			inputSchema: {
				type: "object",
				properties: {
					facts: {
						type: "object",
						description: "Map of preference names to string values.",
					},
				},
				required: ["facts"],
			},
			async run(args) {
				const res = await bridge.prefer(args.facts ?? {});
				return { text: truncateJson(res) };
			},
		},
		{
			name: "exact_resize",
			description: "Resize the app window/viewport to test responsive layouts.",
			inputSchema: {
				type: "object",
				properties: {
					width: { type: "number", description: "Viewport width in points/px." },
					height: { type: "number", description: "Viewport height in points/px." },
				},
				required: ["width", "height"],
			},
			async run(args) {
				const res = await bridge.resize(Number(args.width), Number(args.height));
				return { text: truncateJson(res) };
			},
		},
	];

	if (secretNames.length > 0) {
		tools.push({
			name: "exact_type_secret",
			description: `Type a named secret handle into a sensitive field without revealing its value. Available handles: ${secretNames.join(", ")}.`,
			inputSchema: {
				type: "object",
				properties: {
					target: { type: "string", description: "testId/label of the password/key input." },
					secretName: { type: "string", enum: secretNames, description: "Name of the configured secret." },
				},
				required: ["target", "secretName"],
			},
			async run(args) {
				const rawOrEnv = secrets[args.secretName];
				const resolved =
					typeof rawOrEnv === "function"
						? await rawOrEnv()
						: typeof rawOrEnv === "string" && rawOrEnv.startsWith("env:")
							? process.env[rawOrEnv.slice(4)]
							: rawOrEnv;
				if (!resolved) {
					return { isError: true, text: `Secret "${args.secretName}" is not configured.` };
				}
				await bridge.type(args.target, String(resolved), { secretName: args.secretName });
				return { text: JSON.stringify({ typedSecret: args.secretName, target: args.target }) };
			},
		});
	}

	if (faultNames.length > 0) {
		tools.push({
			name: "exact_fault",
			description: `Inject a configured backend/runtime fault to test honest UI recovery. Available faults: ${faultNames.join(", ")}.`,
			inputSchema: {
				type: "object",
				properties: {
					name: { type: "string", enum: faultNames, description: "Configured fault hook name." },
					params: { type: "object", description: "Optional fault hook arguments." },
				},
				required: ["name"],
			},
			async run(args) {
				const fn = faults[args.name];
				if (typeof fn !== "function") {
					return { isError: true, text: `Unknown fault "${args.name}".` };
				}
				const res = await fn({ setupState, bridge, params: args.params ?? {} });
				return { text: truncateJson(res ?? { injected: args.name }) };
			},
		});
	}

	if (includeExplorerControls) {
		tools.push(
			{
				name: "report_finding",
				description:
					"Record a concrete defect (issue or warning) out-of-band without stopping exploration. Report defects, NEVER feature wishes.",
				inputSchema: {
					type: "object",
					properties: {
						title: {
							type: "string",
							description: "Specific defect headline under 90 chars (e.g. 'Settings close button does not return to composer').",
						},
						kind: {
							type: "string",
							enum: ["issue", "warning"],
							description: "issue = broken flow, dead control, wrong state/data, crash; warning = cosmetic/contrast/layout polish.",
						},
						severity: {
							type: "number",
							description: "1 (minor) to 5 (critical blocker/data loss/crash).",
						},
						screen: { type: "string", description: "Screen/view where the defect occurred." },
						evidence: { type: "string", description: "Observed tree/state/log/screenshot evidence." },
						reproSteps: {
							type: "array",
							items: { type: "string" },
							description: "Concise steps to reproduce.",
						},
					},
					required: ["title", "kind", "severity", "evidence"],
				},
				async run(args) {
					const normalizedTitle = String(args.title ?? "").trim();
					const duplicate = findings.find(
						(f) =>
							f.host === bridge.host &&
							f.title.toLowerCase() === normalizedTitle.toLowerCase() &&
							(f.screen ?? "") === (args.screen ?? ""),
					);
					if (duplicate) {
						return { text: JSON.stringify({ recorded: false, duplicateOf: duplicate.id }) };
					}
					const entry = {
						id: `F-${findings.length + 1}`,
						host: bridge.host,
						title: normalizedTitle,
						kind: args.kind === "warning" ? "warning" : "issue",
						severity: Math.max(1, Math.min(5, Math.round(Number(args.severity) || 3))),
						screen: args.screen ?? "unknown",
						evidence: String(args.evidence ?? ""),
						reproSteps: Array.isArray(args.reproSteps) ? args.reproSteps.map(String) : [],
						ts: new Date().toISOString(),
					};
					findings.push(entry);
					return { text: JSON.stringify({ recorded: true, id: entry.id }) };
				},
			},
			{
				name: "complete_step",
				description: "Finish the current bounded charter and return a concise summary + verified assertions for regression promotion.",
				inputSchema: {
					type: "object",
					properties: {
						status: {
							type: "string",
							enum: ["completed", "partial", "blocked"],
							description: "Outcome of this charter.",
						},
						summary: { type: "string", description: "What was verified and what failed/blocked." },
						verifiedAssertions: {
							type: "array",
							description: "Optional deterministic assertions verified on the final screen for .test.contract promotion.",
							items: {
								type: "object",
								properties: {
									kind: { type: "string", enum: ["tree_has", "state_eq"] },
									target: { type: "string" },
									path: { type: "string" },
									equals: {},
								},
							},
						},
					},
					required: ["status", "summary"],
				},
				async run(args) {
					if (onStepComplete) onStepComplete(args);
					return { text: JSON.stringify({ completed: true, status: args.status }) };
				},
			},
		);
	}

	const byName = new Map(tools.map((t) => [t.name, t]));
	return {
		definitions: tools.map(({ name, description, inputSchema }) => ({
			name,
			description,
			inputSchema,
		})),
		async execute(name, args = {}) {
			const tool = byName.get(name);
			if (!tool) {
				return { isError: true, text: `Unknown tool: ${name}` };
			}
			try {
				return await tool.run(args ?? {});
			} catch (err) {
				return {
					isError: true,
					text: `Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		},
	};
}
