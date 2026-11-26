import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getGitDiffSummary } from "./config.mjs";
import { openExactBridge } from "./exact-bridge.mjs";
import { buildPromotedContractFile } from "./promoter.mjs";
import { createModelClient } from "./providers.mjs";
import { createToolRegistry } from "./tools.mjs";

const PLANNER_SYSTEM = `You are a QA test planner for an Exact application.
Your job is to break an exploratory testing goal into small, bounded, high-signal user-flow charters — one charter at a time.

Rules:
- Focus on concrete user journeys, edge cases, state persistence across reload, theme/layout integrity, and recovery.
- Avoid duplicating charters already completed unless re-checking a finding on another screen.
- Never invent missing product features; test what exists in the app.
- Always respond by calling either \`issue_charter\` or \`finish_exploration\`.`;

const EXPLORER_SYSTEM = `You are an exploratory QA engineer driving a live Exact application via tools.

Strict defect discipline:
1. REPORT DEFECTS, NOT WISHES. Log broken flows, dead controls, wrong state/data, crashes, console errors, clipped/overlapping UI, or contrast violations via \`report_finding\`. Do NOT report missing features or personal design preferences.
2. Start by inspecting \`exact_tree\` (and \`exact_screenshot\` or \`exact_check\` when relevant) so you ground every action in real testIds/labels.
3. After mutating actions (\`exact_tap\`, \`exact_type\`), call \`exact_clock({ spec: "settle" })\` before asserting state or inspecting the updated UI.
4. Preserve pre-existing test data when possible, and NEVER type literal credentials — use \`exact_type_secret\` when a secret handle exists.
5. Check \`reportedFindings\` provided in the prompt so you do not re-report duplicates on the same screen.
6. When the charter is covered (or blocked), call \`complete_step\` with a crisp summary and any verified deterministic assertions (\`tree_has\`, \`state_eq\`) so the journey can be promoted to a zero-LLM \`.test.contract\` regression test.`;

const PLANNER_TOOLS = [
	{
		name: "issue_charter",
		description: "Schedule the next bounded exploratory QA charter.",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string", description: "Short imperative charter title (under 70 chars)." },
				goal: { type: "string", description: "Exact user journey and checks the explorer should execute." },
				maxActions: { type: "number", description: "Action budget for this charter (5..40)." },
			},
			required: ["title", "goal"],
		},
	},
	{
		name: "finish_exploration",
		description: "Stop issuing charters when the overall testing goal is sufficiently covered.",
		inputSchema: {
			type: "object",
			properties: {
				reason: { type: "string", description: "Why exploration is complete." },
			},
			required: ["reason"],
		},
	},
];

function formatExistingTests(paths) {
	if (!paths?.length) return "None discovered.";
	const chunks = [];
	for (const p of paths.slice(0, 5)) {
		try {
			const content = readFileSync(p, "utf8").slice(0, 2500);
			chunks.push(`### ${p}\n${content}`);
		} catch {}
	}
	return chunks.join("\n\n") || "None readable.";
}

function buildMarkdownReport(report) {
	const lines = [
		`# e3 Exploratory QA Report`,
		``,
		`- **Run ID:** \`${report.runId}\``,
		`- **Goal:** ${report.goal}`,
		`- **Hosts:** ${report.hosts.join(", ")}`,
		`- **Planner:** \`${report.models.planner}\` · **Explorer:** \`${report.models.explorer}\``,
		`- **Findings:** ${report.summary.issues} issue(s), ${report.summary.warnings} warning(s)`,
		`- **Tokens:** ${report.usage.inputTokens} in / ${report.usage.outputTokens} out`,
		``,
	];

	if (report.findings.length > 0) {
		lines.push(`## Findings`, ``);
		for (const f of report.findings) {
			lines.push(
				`### [${f.id}] (${f.kind.toUpperCase()} · sev ${f.severity} · ${f.host}) ${f.title}`,
				`- **Screen:** ${f.screen}`,
				`- **Evidence:** ${f.evidence}`,
				...(f.reproSteps?.length ? [`- **Repro:** ${f.reproSteps.join(" → ")}`] : []),
				``,
			);
		}
	} else {
		lines.push(`## Findings`, ``, `No defects reported.`, ``);
	}

	lines.push(`## Charters`, ``);
	for (const c of report.charters) {
		lines.push(
			`- **[${c.host}] ${c.title}** — \`${c.status}\` (${c.actionsTaken} actions): ${c.summary}`,
		);
	}

	if (report.parity?.notes?.length) {
		lines.push(``, `## Cross-Platform Parity Notes`, ``);
		for (const note of report.parity.notes) lines.push(`- ${note}`);
	}

	if (report.promotedContractPath) {
		lines.push(``, `## Promoted Regression Contract`, ``, `Saved to \`${report.promotedContractPath}\`.`);
	}

	return `${lines.join("\n")}\n`;
}

function compareHostParity(charters, findings) {
	const byHost = new Map();
	for (const c of charters) {
		if (!byHost.has(c.host)) byHost.set(c.host, []);
		byHost.get(c.host).push(c);
	}
	if (byHost.size < 2) return null;

	const hosts = [...byHost.keys()];
	const notes = [];
	const findingsByTitle = new Map();
	for (const f of findings) {
		const key = f.title.toLowerCase();
		if (!findingsByTitle.has(key)) findingsByTitle.set(key, { title: f.title, hosts: new Set() });
		findingsByTitle.get(key).hosts.add(f.host);
	}
	for (const entry of findingsByTitle.values()) {
		if (entry.hosts.size < hosts.length) {
			const present = [...entry.hosts].join(", ");
			const missing = hosts.filter((h) => !entry.hosts.has(h)).join(", ");
			notes.push(`Host-specific defect "${entry.title}": observed on [${present}] but not [${missing}].`);
		}
	}
	return { hosts, notes };
}

async function runSingleCharter({
	charter,
	host,
	bridge,
	explorerClient,
	config,
	setupState,
	findings,
	usage,
	log,
}) {
	bridge.clearRecordedSteps();
	const maxActions = Math.min(
		charter.maxActions ?? config.budgets.maxActionsPerCharter,
		config.budgets.maxActionsPerCharter,
	);
	let completedPayload = null;
	const registry = createToolRegistry({
		bridge,
		secrets: config.secrets ?? {},
		faults: config.faults ?? {},
		setupState,
		findings,
		includeExplorerControls: true,
		onStepComplete: (payload) => {
			completedPayload = payload;
		},
	});

	const existingFindingsSummary =
		findings.length > 0
			? findings.map((f) => `- [${f.id}] (${f.host}, ${f.screen}): ${f.title}`).join("\n")
			: "None yet.";

	const messages = [
		{
			role: "user",
			text: [
				`Host platform: ${host}`,
				`Charter: ${charter.title}`,
				`Goal: ${charter.goal}`,
				`Action budget: ${maxActions} tool calls`,
				config.appContext ? `App context:\n${config.appContext}` : null,
				`Already reported findings (do not duplicate on the same screen):\n${existingFindingsSummary}`,
				`Begin exploring now.`,
			]
				.filter(Boolean)
				.join("\n\n"),
		},
	];

	const deadline = Date.now() + (config.budgets.charterTimeoutMs ?? 180_000);
	let actionsTaken = 0;
	let repeatedErrorCount = 0;
	let lastErrorSig = null;

	while (!completedPayload && actionsTaken < maxActions && Date.now() < deadline) {
		if (usage.inputTokens + usage.outputTokens > (config.budgets.maxTokensPerRun ?? 400_000)) {
			completedPayload = { status: "partial", summary: "Stopped: run token budget reached." };
			break;
		}
		const res = await explorerClient.complete({
			system: EXPLORER_SYSTEM,
			messages,
			tools: registry.definitions,
		});
		usage.inputTokens += res.usage?.inputTokens ?? 0;
		usage.outputTokens += res.usage?.outputTokens ?? 0;

		messages.push({
			role: "assistant",
			text: res.text,
			toolCalls: res.toolCalls,
			_providerMeta: res._providerMeta,
		});

		if (!res.toolCalls || res.toolCalls.length === 0) {
			completedPayload = {
				status: "completed",
				summary: res.text?.trim() || "Explorer finished without additional tool calls.",
			};
			break;
		}

		for (const tc of res.toolCalls) {
			actionsTaken += 1;
			log(`  [${host}] #${actionsTaken} ${tc.name}(${JSON.stringify(tc.args ?? {}).slice(0, 100)})`);
			const result = await registry.execute(tc.name, tc.args ?? {});
			messages.push({
				role: "tool",
				toolCallId: tc.id,
				name: tc.name,
				text: result.text ?? "",
				images: result.images,
			});

			if (result.isError) {
				const sig = `${tc.name}:${(result.text ?? "").slice(0, 80)}`;
				repeatedErrorCount = sig === lastErrorSig ? repeatedErrorCount + 1 : 1;
				lastErrorSig = sig;
				if (repeatedErrorCount >= 3) {
					completedPayload = {
						status: "blocked",
						summary: `Stopped after 3 consecutive identical tool errors: ${result.text}`,
					};
					break;
				}
			} else {
				repeatedErrorCount = 0;
				lastErrorSig = null;
			}

			if (completedPayload || actionsTaken >= maxActions) break;
		}
	}

	if (!completedPayload) {
		completedPayload = {
			status: "partial",
			summary:
				Date.now() >= deadline
					? `Charter timed out after ${actionsTaken} actions.`
					: `Reached charter action budget (${maxActions} actions).`,
		};
	}

	return {
		host,
		title: charter.title,
		goal: charter.goal,
		status: completedPayload.status,
		summary: completedPayload.summary,
		actionsTaken,
		steps: [...bridge.recordedSteps],
		assertions: Array.isArray(completedPayload.verifiedAssertions)
			? completedPayload.verifiedAssertions
			: [],
	};
}

export async function runExploration(config, options = {}) {
	const runId = options.runId ?? new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = join(config.outDir, runId);
	mkdirSync(runDir, { recursive: true });

	const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
	const goal =
		options.goal?.trim() ||
		(options.changedSince
			? `Explore and verify every UI and user-flow impact of git changes since ${options.changedSince}.`
			: "Explore the application's primary user flows, theme/layout integrity, and state persistence across reload.");

	const diffSummary = options.changedSince
		? getGitDiffSummary(config.cwd, options.changedSince)
		: null;
	const existingTestsText = formatExistingTests(config.testContracts);

	const plannerClient =
		options.plannerClient ??
		createModelClient(config.planner, { keychainService: config.keychainService });
	const explorerClient =
		options.explorerClient ??
		createModelClient(config.explorer, { keychainService: config.keychainService });
	const openBridgeFn = options.openBridge ?? openExactBridge;

	const findings = [];
	const allCharters = [];
	const usage = { inputTokens: 0, outputTokens: 0 };

	for (const host of config.hosts) {
		log(`[e3] Opening host "${host}" (appDir=${config.appDir})...`);
		let setupState = null;
		let bridge = null;
		try {
			if (typeof config.setup === "function") {
				setupState = await config.setup({ host, config, runId, runDir });
			}
			const sessionEnv = {
				...(config.hostOptions?.[host]?.env ?? {}),
				...(setupState?.env ?? {}),
			};
			const url = setupState?.url ?? config.hostOptions?.[host]?.url;
			bridge = await openBridgeFn({
				host,
				appDir: config.appDir,
				exactDir: config.exactDir,
				hostOptions: config.hostOptions?.[host] ?? {},
				env: sessionEnv,
				url,
				artifactsDir: runDir,
				storage: `e3-${runId}`,
			});

			const initialTree = await bridge.tree().catch((e) => ({ error: e.message }));
			const hostCharters = [];

			for (let idx = 0; idx < config.budgets.maxCharters; idx += 1) {
				const plannerPrompt = [
					`Target host: ${host}`,
					`Overall goal: ${goal}`,
					config.appContext ? `App context:\n${config.appContext}` : null,
					diffSummary
						? `Git diff since ${diffSummary.sinceRef}:\n${diffSummary.stat ?? ""}\n${diffSummary.diff ?? diffSummary.error ?? ""}`
						: null,
					`Existing deterministic .test.contract coverage:\n${existingTestsText}`,
					`Initial UI tree snapshot:\n${JSON.stringify(initialTree).slice(0, 6000)}`,
					hostCharters.length > 0
						? `Completed charters on ${host}:\n${hostCharters.map((c, i) => `${i + 1}. ${c.title} [${c.status}]: ${c.summary}`).join("\n")}`
						: `No charters run yet on ${host}.`,
					findings.length > 0
						? `Findings reported so far:\n${findings.map((f) => `- [${f.id}] (${f.host}): ${f.title}`).join("\n")}`
						: `No findings reported yet.`,
					`Charters remaining budget: ${config.budgets.maxCharters - idx}. Issue the next focused charter or finish exploration.`,
				]
					.filter(Boolean)
					.join("\n\n");

				const planRes = await plannerClient.complete({
					system: PLANNER_SYSTEM,
					messages: [{ role: "user", text: plannerPrompt }],
					tools: PLANNER_TOOLS,
				});
				usage.inputTokens += planRes.usage?.inputTokens ?? 0;
				usage.outputTokens += planRes.usage?.outputTokens ?? 0;

				const finishCall = planRes.toolCalls?.find((tc) => tc.name === "finish_exploration");
				if (finishCall) {
					log(`[e3] Planner finished on ${host}: ${finishCall.args?.reason ?? "covered"}`);
					break;
				}
				const issueCall = planRes.toolCalls?.find((tc) => tc.name === "issue_charter");
				const charter = issueCall
					? {
							title: issueCall.args?.title || `Charter ${idx + 1}`,
							goal: issueCall.args?.goal || goal,
							maxActions: issueCall.args?.maxActions,
						}
					: idx === 0
						? { title: "Primary exploratory pass", goal }
						: null;

				if (!charter) break;
				log(`[e3] Charter ${idx + 1}/${config.budgets.maxCharters} [${host}]: ${charter.title}`);
				const result = await runSingleCharter({
					charter,
					host,
					bridge,
					explorerClient,
					config,
					setupState,
					findings,
					usage,
					log,
				});
				hostCharters.push(result);
				allCharters.push(result);
			}
		} finally {
			if (bridge) await bridge.close().catch(() => {});
			if (setupState && typeof config.teardown === "function") {
				await config.teardown(setupState).catch(() => {});
			}
		}
	}

	let promotedContractPath = null;
	if (config.promote) {
		const promotedText = buildPromotedContractFile(allCharters);
		if (promotedText) {
			promotedContractPath = join(runDir, "promoted.test.contract");
			writeFileSync(promotedContractPath, promotedText, "utf8");
		}
	}

	const issues = findings.filter((f) => f.kind === "issue").length;
	const warnings = findings.filter((f) => f.kind === "warning").length;
	const parity = compareHostParity(allCharters, findings);

	const report = {
		runId,
		runDir,
		goal,
		changedSince: options.changedSince ?? null,
		hosts: config.hosts,
		models: {
			planner: `${plannerClient.spec.provider}:${plannerClient.spec.model}`,
			explorer: `${explorerClient.spec.provider}:${explorerClient.spec.model}`,
		},
		summary: {
			charters: allCharters.length,
			issues,
			warnings,
		},
		usage,
		findings,
		charters: allCharters,
		parity,
		promotedContractPath,
	};

	writeFileSync(join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
	writeFileSync(join(runDir, "report.md"), buildMarkdownReport(report), "utf8");

	return report;
}
