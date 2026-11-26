import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runExploration } from "../src/explore.mjs";

function createFakeBridge(host) {
	const recordedSteps = [];
	let state = { themeScheme: "light", darkTheme: "github", settingsOpen: false };
	return {
		host,
		remote: host === "linux" ? "briq" : null,
		recordedSteps,
		clearRecordedSteps() {
			recordedSteps.length = 0;
		},
		async tree() {
			return {
				nodes: [
					{ id: 1, type: "view", props: { testId: "app" } },
					{ id: 2, type: "button", props: { testId: "settings-btn", label: "Settings" } },
					...(state.settingsOpen
						? [{ id: 3, type: "button", props: { testId: "theme-dracula", label: "Dracula" } }]
						: []),
				],
			};
		},
		async layout() {
			return { viewport: { w: 1280, h: 800 } };
		},
		async state() {
			return { state: { ...state } };
		},
		async logs() {
			return { lines: [], host: [], crash: [] };
		},
		async perf() {
			return { sites: [] };
		},
		async check(scheme) {
			return { scheme, text: "0 findings" };
		},
		async screenshot({ label }) {
			return { path: `/tmp/${host}-${label}.png`, pngBase64: "iVBORw0KGgo=", mimeType: "image/png" };
		},
		async tap(target) {
			recordedSteps.push({ op: "tap", target });
			if (target === "settings-btn") state.settingsOpen = true;
			if (target === "theme-dracula") {
				state.darkTheme = "dracula";
				state.themeScheme = "dark";
			}
			return { tapped: true, target };
		},
		async type(target, text, { key, secretName } = {}) {
			if (secretName) recordedSteps.push({ op: "type_secret", target, secretName });
			else if (key) recordedSteps.push({ op: "type", target, key });
			else recordedSteps.push({ op: "type", target, text });
			return { typed: true };
		},
		async clock(spec) {
			recordedSteps.push({ op: "clock", spec });
			return { settled: true, clock: 100 };
		},
		async prefer(facts) {
			recordedSteps.push({ op: "prefer", facts });
			return { applied: facts };
		},
		async resize(width, height) {
			recordedSteps.push({ op: "resize", width, height });
			return { resized: [width, height] };
		},
		async reload() {
			recordedSteps.push({ op: "reload" });
			state.settingsOpen = false;
			return { reloaded: true };
		},
		async close() {},
	};
}

test("runExploration runs Planner → Explorer, deduplicates findings, compares parity, and promotes .test.contract", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "e3-explore-test-"));
	try {
		const plannerTurnsByHost = new Map();
		const plannerClient = {
			spec: { provider: "mock", model: "planner-1" },
			async complete({ messages }) {
				const hostMatch = /Target host: (\w+)/.exec(messages[0].text);
				const host = hostMatch?.[1] ?? "web";
				const count = plannerTurnsByHost.get(host) ?? 0;
				plannerTurnsByHost.set(host, count + 1);
				if (count === 0) {
					return {
						text: "",
						toolCalls: [
							{
								id: `plan_${host}_1`,
								name: "issue_charter",
								args: {
									title: "Verify dark theme persists across reload",
									goal: "Open settings, pick Dracula, reload, verify state.",
									maxActions: 12,
								},
							},
						],
						usage: { inputTokens: 100, outputTokens: 20 },
					};
				}
				return {
					text: "",
					toolCalls: [{ id: `plan_${host}_2`, name: "finish_exploration", args: { reason: "covered" } }],
					usage: { inputTokens: 80, outputTokens: 15 },
				};
			},
		};

		const explorerStepByHost = new Map();
		const explorerClient = {
			spec: { provider: "mock", model: "explorer-1" },
			async complete({ messages }) {
				const hostMatch = /Host platform: (\w+)/.exec(messages[0].text);
				const host = hostMatch?.[1] ?? "web";
				const step = explorerStepByHost.get(host) ?? 0;
				explorerStepByHost.set(host, step + 1);

				if (step === 0) {
					return {
						toolCalls: [
							{ id: "e1", name: "exact_tap", args: { target: "settings-btn" } },
							{ id: "e2", name: "exact_clock", args: { spec: "settle" } },
							{ id: "e3", name: "exact_tap", args: { target: "theme-dracula" } },
							{ id: "e4", name: "exact_clock", args: { spec: "settle" } },
						],
						usage: { inputTokens: 90, outputTokens: 30 },
					};
				}
				if (step === 1) {
					const calls = [
						{ id: "e5", name: "exact_reload", args: {} },
						{ id: "e6", name: "exact_state", args: { path: "darkTheme" } },
						{ id: "e7", name: "exact_fault", args: { name: "pingFault" } },
					];
					// Inject a linux-only defect + duplicate call to verify dedup and parity detection
					if (host === "linux") {
						calls.push(
							{
								id: "e8",
								name: "report_finding",
								args: {
									title: "Settings button clipped on narrow Linux window",
									kind: "issue",
									severity: 3,
									screen: "settings",
									evidence: "layout box clipped by 8px",
								},
							},
							{
								id: "e9",
								name: "report_finding",
								args: {
									title: "Settings button clipped on narrow Linux window",
									kind: "issue",
									severity: 3,
									screen: "settings",
									evidence: "duplicate",
								},
							},
						);
					}
					return { toolCalls: calls, usage: { inputTokens: 110, outputTokens: 40 } };
				}
				return {
					toolCalls: [
						{
							id: "e10",
							name: "complete_step",
							args: {
								status: "completed",
								summary: "Dracula persisted across reload.",
								verifiedAssertions: [
									{ kind: "tree_has", target: "app" },
									{ kind: "state_eq", path: "darkTheme", equals: "dracula" },
								],
							},
						},
					],
					usage: { inputTokens: 70, outputTokens: 25 },
				};
			},
		};

		let faultInvoked = 0;
		const report = await runExploration(
			{
				cwd: tmp,
				appDir: tmp,
				exactDir: tmp,
				testContracts: [],
				hosts: ["web", "linux"],
				hostOptions: {},
				budgets: { maxCharters: 3, maxActionsPerCharter: 20, charterTimeoutMs: 30_000, maxTokensPerRun: 100_000 },
				promote: true,
				outDir: join(tmp, ".e3/runs"),
				secrets: {},
				faults: {
					pingFault: async () => {
						faultInvoked += 1;
						return { ok: true };
					},
				},
			},
			{
				runId: "test-run-1",
				goal: "Check dark theme persistence",
				plannerClient,
				explorerClient,
				openBridge: async ({ host }) => createFakeBridge(host),
				log: () => {},
			},
		);

		assert.equal(report.summary.charters, 2);
		assert.equal(report.summary.issues, 1, "duplicate finding on linux must be deduplicated");
		assert.equal(faultInvoked, 2);
		assert.ok(report.parity?.notes?.length === 1);
		assert.ok(report.parity.notes[0].includes("observed on [linux] but not [web]"));
		assert.ok(existsSync(join(report.runDir, "report.json")));
		assert.ok(existsSync(join(report.runDir, "report.md")));
		assert.ok(report.promotedContractPath && existsSync(report.promotedContractPath));

		const promoted = readFileSync(report.promotedContractPath, "utf8");
		assert.ok(promoted.includes('tap "settings-btn"'));
		assert.ok(promoted.includes('tap "theme-dracula"'));
		assert.ok(promoted.includes("reload"));
		assert.ok(promoted.includes('expect state darkTheme == "dracula"'));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
