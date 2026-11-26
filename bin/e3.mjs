#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discoverExactApp, loadProjectConfig } from "../src/config.mjs";
import { openExactBridge } from "../src/exact-bridge.mjs";
import { runExploration } from "../src/explore.mjs";
import { runMcpServer } from "../src/mcp.mjs";
import { detectConfiguredProviders, parseModelSpec } from "../src/providers.mjs";

function parseArgs(argv) {
	const flags = {};
	const positional = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq !== -1) {
				flags[arg.slice(2, eq)] = arg.slice(eq + 1);
			} else {
				const key = arg.slice(2);
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith("--")) {
					flags[key] = next;
					i += 1;
				} else {
					flags[key] = true;
				}
			}
		} else {
			positional.push(arg);
		}
	}
	return { flags, positional };
}

function printHelp() {
	console.log(`e3 — Exact Exploratory E2E & MCP Framework

Usage:
  e3 explore [goal] [options]    Run Planner → Bounded Charter → Explorer loop
  e3 mcp [--host <host>]         Run stdio MCP server wrapping Exact session tools
  e3 smoke [--host <host>]       Verify Exact bridge + setup/teardown with zero LLM calls
  e3 doctor                      Check Exact checkout, discovered contracts, providers, and SSH hosts
  e3 init                        Create a starter e3.config.mjs in the current directory

Options:
  --host <list>                  Comma-separated hosts (e.g. web,macos,linux)
  --changed-since <git-ref>      Scope exploration to git diff since <ref>
  --planner <provider:model>     Override planner model (e.g. gemini:gemini-4-neon, anthropic:claude-sonnet-4-6)
  --explorer <provider:model>    Override explorer model (e.g. gemini:gemini-4-hydrogen, deepseek:deepseek-flash, zai:glm-5.3)
  --max-charters <n>             Max bounded charters per host
  --max-actions <n>              Max tool calls per charter
  --app-dir <dir>                Override Exact app directory
  --exact-dir <dir>              Override Exact checkout directory
  --no-promote                   Do not emit promoted.test.contract
  --json                         Print full JSON report to stdout
`);
}

function buildOverrides(flags) {
	const overrides = {};
	if (flags.host) overrides.hosts = String(flags.host);
	if (flags["app-dir"]) overrides.appDir = String(flags["app-dir"]);
	if (flags["exact-dir"]) overrides.exactDir = String(flags["exact-dir"]);
	if (flags.planner) overrides.planner = { model: String(flags.planner) };
	if (flags.explorer) overrides.explorer = { model: String(flags.explorer) };
	if (flags["no-promote"]) overrides.promote = false;
	const budgets = {};
	if (flags["max-charters"]) budgets.maxCharters = Number(flags["max-charters"]);
	if (flags["max-actions"]) budgets.maxActionsPerCharter = Number(flags["max-actions"]);
	if (Object.keys(budgets).length > 0) overrides.budgets = budgets;
	return overrides;
}

function checkSshHost(sshTarget) {
	try {
		const out = execFileSync(
			"ssh",
			["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", sshTarget, "uname -sm"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 6000 },
		).trim();
		return { reachable: true, info: out };
	} catch (err) {
		return { reachable: false, error: err instanceof Error ? err.message : String(err) };
	}
}

async function cmdDoctor(flags) {
	const config = await loadProjectConfig(process.cwd(), buildOverrides(flags));
	const providers = detectConfiguredProviders();
	const sshHosts = {};
	for (const [hostName, opts] of Object.entries(config.hostOptions ?? {})) {
		if (opts?.ssh) {
			sshHosts[hostName] = { ssh: opts.ssh, ...checkSshHost(opts.ssh) };
		}
	}
	const plannerSpec = parseModelSpec(config.planner);
	const explorerSpec = parseModelSpec(config.explorer);

	const result = {
		cwd: config.cwd,
		configPath: config.configPath,
		appDir: config.appDir,
		exactDir: config.exactDir,
		exactReady: Boolean(config.exactDir && existsSync(join(config.exactDir, "scripts", "agent-session.mjs"))),
		testContracts: config.testContracts,
		hosts: config.hosts,
		models: {
			planner: `${plannerSpec.provider}:${plannerSpec.model}`,
			explorer: `${explorerSpec.provider}:${explorerSpec.model}`,
		},
		providers,
		sshHosts,
	};

	if (flags.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	console.log(`e3 doctor`);
	console.log(`  config:        ${result.configPath ?? "(auto-discovered)"}`);
	console.log(`  appDir:        ${result.appDir}`);
	console.log(`  exactDir:      ${result.exactDir ?? "(NOT FOUND — set EXACT_DIR)"} ${result.exactReady ? "✓" : "✗"}`);
	console.log(`  testContracts: ${result.testContracts.length ? result.testContracts.join(", ") : "(none)"}`);
	console.log(`  hosts:         ${result.hosts.join(", ")}`);
	console.log(`  planner:       ${result.models.planner}`);
	console.log(`  explorer:      ${result.models.explorer}`);
	console.log(`  providers:`);
	for (const p of providers) {
		console.log(`    ${p.configured ? "✓" : "·"} ${p.provider.padEnd(11)} (${p.wire.padEnd(9)}) ${p.envVar}  default=${p.defaultModel}`);
	}
	if (Object.keys(sshHosts).length > 0) {
		console.log(`  remote hosts:`);
		for (const [h, info] of Object.entries(sshHosts)) {
			console.log(`    ${info.reachable ? "✓" : "✗"} ${h} via ssh ${info.ssh} (${info.reachable ? info.info : info.error})`);
		}
	}
}

async function cmdInit() {
	const cwd = process.cwd();
	const target = join(cwd, "e3.config.mjs");
	if (existsSync(target)) {
		throw new Error(`e3.config.mjs already exists at ${target}`);
	}
	const disc = discoverExactApp(cwd);
	const relAppDir = disc.appDir === cwd ? "." : `./${disc.appDir.slice(cwd.length + 1)}`;
	const template = `export default {
  appDir: ${JSON.stringify(relAppDir)},
  hosts: ["web"],
  planner: { model: "gemini:gemini-4-neon" },
  explorer: { model: "gemini:gemini-4-hydrogen" },
  budgets: {
    maxCharters: 4,
    maxActionsPerCharter: 25,
    charterTimeoutMs: 180_000,
  },
  // Optional remote Linux host over SSH:
  // hostOptions: {
  //   linux: {
  //     ssh: "briq",
  //     remoteExactDir: "~/projects/exact",
  //     remoteAppDir: "~/projects/my-app/client",
  //   },
  // },
};
`;
	writeFileSync(target, template, "utf8");
	console.log(`Created ${target}`);
}

async function cmdSmoke(flags) {
	const config = await loadProjectConfig(process.cwd(), buildOverrides(flags));
	const runId = `smoke-${Date.now().toString(36)}`;
	const runDir = join(config.outDir, runId);
	mkdirSync(runDir, { recursive: true });
	const results = [];

	for (const host of config.hosts) {
		let setupState = null;
		let bridge = null;
		try {
			if (typeof config.setup === "function") {
				setupState = await config.setup({ host, config, runId, runDir });
			}
			bridge = await openExactBridge({
				host,
				appDir: config.appDir,
				exactDir: config.exactDir,
				hostOptions: config.hostOptions?.[host] ?? {},
				env: { ...(config.hostOptions?.[host]?.env ?? {}), ...(setupState?.env ?? {}) },
				url: setupState?.url ?? config.hostOptions?.[host]?.url,
				artifactsDir: runDir,
				storage: `e3-${runId}`,
			});
			const tree = await bridge.tree();
			const state = await bridge.state();
			const shot = await bridge.screenshot({ label: "smoke-initial" });
			const check = await bridge.check("both").catch((e) => ({ error: e.message }));
			const logs = await bridge.logs({ all: true });
			results.push({
				host: bridge.host,
				remote: bridge.remote,
				nodeCount: tree?.nodes?.length ?? 0,
				stateKeys: Object.keys(state?.state ?? state ?? {}),
				screenshot: shot.path,
				checkSummary: check?.text ?? check?.note ?? check?.error ?? "ok",
				crashCount: logs?.crash?.length ?? 0,
			});
		} finally {
			if (bridge) await bridge.close().catch(() => {});
			if (setupState && typeof config.teardown === "function") {
				await config.teardown(setupState).catch(() => {});
			}
		}
	}

	console.log(JSON.stringify({ status: "ok", runDir, results }, null, 2));
}

async function cmdExplore(flags, positional) {
	const config = await loadProjectConfig(process.cwd(), buildOverrides(flags));
	const goal = positional.join(" ").trim() || undefined;
	const report = await runExploration(config, {
		goal,
		changedSince: flags["changed-since"] ? String(flags["changed-since"]) : undefined,
	});
	if (flags.json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(
			`\n[e3] Finished run ${report.runId}: ${report.summary.charters} charter(s), ` +
				`${report.summary.issues} issue(s), ${report.summary.warnings} warning(s).`,
		);
		console.log(`[e3] Report: ${join(report.runDir, "report.md")}`);
		if (report.promotedContractPath) {
			console.log(`[e3] Promoted contract: ${report.promotedContractPath}`);
		}
	}
	if (report.summary.issues > 0) {
		process.exitCode = 1;
	}
}

async function cmdMcp(flags) {
	const config = await loadProjectConfig(process.cwd(), buildOverrides(flags));
	await runMcpServer(config, { host: flags.host ? String(flags.host) : undefined });
}

async function main() {
	const [, , cmd, ...rest] = process.argv;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		printHelp();
		return;
	}
	const { flags, positional } = parseArgs(rest);
	switch (cmd) {
		case "explore":
			await cmdExplore(flags, positional);
			break;
		case "mcp":
			await cmdMcp(flags);
			break;
		case "smoke":
			await cmdSmoke(flags);
			break;
		case "doctor":
			await cmdDoctor(flags);
			break;
		case "init":
			await cmdInit();
			break;
		default:
			throw new Error(`Unknown command "${cmd}". Run "e3 --help" for usage.`);
	}
}

main().catch((err) => {
	console.error(`[e3] ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
