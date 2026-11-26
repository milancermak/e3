import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CONFIG_CANDIDATES = ["e3.config.mjs", "e3.config.js", "e3.config.json"];

export const DEFAULT_CONFIG = {
	planner: {
		model: "gemini:gemini-4-neon",
	},
	explorer: {
		model: "gemini:gemini-4-hydrogen",
	},
	hosts: ["web"],
	budgets: {
		maxCharters: 4,
		maxActionsPerCharter: 25,
		charterTimeoutMs: 180_000,
		maxTokensPerRun: 400_000,
	},
	promote: true,
	outDir: ".e3/runs",
};

function readJsonSafe(path) {
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

export function discoverExactApp(cwd) {
	const searchDirs = [cwd, join(cwd, "client"), join(cwd, "app")];
	let appDir = null;
	let exactPinPath = null;
	let exactPin = null;

	for (const dir of searchDirs) {
		if (!existsSync(dir)) continue;
		const contractPath = join(dir, "app.contract");
		const pinPath = join(dir, "exact.pin.json");
		if (!appDir && (existsSync(contractPath) || existsSync(pinPath))) {
			appDir = dir;
		}
		if (!exactPinPath && existsSync(pinPath)) {
			exactPinPath = pinPath;
			exactPin = readJsonSafe(pinPath);
		}
	}

	const testContracts = [];
	const scanDirs = new Set([cwd, ...(appDir ? [appDir] : [])]);
	for (const dir of scanDirs) {
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".test.contract")) {
				testContracts.push(join(dir, entry.name));
			}
		}
	}

	return {
		appDir: appDir ?? cwd,
		exactPinPath,
		exactPin,
		testContracts: testContracts.sort(),
	};
}

export function resolveExactDir(explicitDir, cwd) {
	const candidates = [
		explicitDir,
		process.env.EXACT_DIR,
		resolve(cwd, "../exact"),
		resolve(homedir(), "projects/exact"),
		resolve(homedir(), ".gemini/antigravity/brain/937a3b01-0ed4-454a-b347-df4e6e95d8c5/scratch/exact"),
	].filter(Boolean);

	for (const candidate of candidates) {
		const abs = resolve(cwd, candidate);
		if (existsSync(join(abs, "scripts", "agent-session.mjs"))) {
			return abs;
		}
	}
	return explicitDir ? resolve(cwd, explicitDir) : null;
}

async function loadConfigFile(filePath) {
	if (filePath.endsWith(".json")) {
		return JSON.parse(readFileSync(filePath, "utf8"));
	}
	const mod = await import(`${pathToFileURL(filePath).href}?t=${Date.now()}`);
	const exported = mod.default ?? mod.config ?? mod;
	return typeof exported === "function" ? await exported() : exported;
}

export function loadGlobalUserConfig() {
	const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	const path = join(xdg, "e3", "config.json");
	return readJsonSafe(path) ?? {};
}

export function readKeychainSecret(service, account) {
	if (process.platform !== "darwin" || !service || !account) return null;
	try {
		const out = execFileSync(
			"security",
			["find-generic-password", "-s", String(service), "-a", String(account), "-w"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 },
		).trim();
		return out || null;
	} catch {
		return null;
	}
}

export function getGitDiffSummary(cwd, sinceRef) {
	if (!sinceRef) return null;
	try {
		const stat = execFileSync("git", ["diff", "--stat", sinceRef], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5000,
		}).trim();
		const diff = execFileSync("git", ["diff", "--unified=2", sinceRef], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5000,
			maxBuffer: 2 * 1024 * 1024,
		});
		const MAX_DIFF_CHARS = 12_000;
		const truncated = diff.length > MAX_DIFF_CHARS;
		return {
			sinceRef,
			stat,
			diff: truncated ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated]` : diff,
			truncated,
		};
	} catch (err) {
		return {
			sinceRef,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function mergeShallow(base, over) {
	if (!over || typeof over !== "object") return { ...base };
	return { ...base, ...over };
}

export async function loadProjectConfig(cwd = process.cwd(), overrides = {}) {
	const absCwd = resolve(cwd);
	const discovery = discoverExactApp(absCwd);
	const globalCfg = loadGlobalUserConfig();

	let configPath = null;
	let projectCfg = {};
	for (const name of CONFIG_CANDIDATES) {
		const candidate = join(absCwd, name);
		if (existsSync(candidate)) {
			configPath = candidate;
			projectCfg = await loadConfigFile(candidate);
			break;
		}
	}

	const appDir = resolve(absCwd, overrides.appDir ?? projectCfg.appDir ?? discovery.appDir);
	const exactDir = resolveExactDir(
		overrides.exactDir ?? projectCfg.exactDir ?? globalCfg.exactDir,
		absCwd,
	);

	const planner = mergeShallow(
		mergeShallow(DEFAULT_CONFIG.planner, globalCfg.planner),
		mergeShallow(projectCfg.planner, overrides.planner),
	);
	const explorer = mergeShallow(
		mergeShallow(DEFAULT_CONFIG.explorer, globalCfg.explorer),
		mergeShallow(projectCfg.explorer, overrides.explorer),
	);
	const budgets = mergeShallow(
		mergeShallow(DEFAULT_CONFIG.budgets, globalCfg.budgets),
		mergeShallow(projectCfg.budgets, overrides.budgets),
	);

	const hostOptions = mergeShallow(
		mergeShallow({}, globalCfg.hostOptions),
		mergeShallow(projectCfg.hostOptions, overrides.hostOptions),
	);

	const hosts = overrides.hosts ?? projectCfg.hosts ?? globalCfg.hosts ?? DEFAULT_CONFIG.hosts;
	const outDir = resolve(absCwd, overrides.outDir ?? projectCfg.outDir ?? DEFAULT_CONFIG.outDir);

	return {
		cwd: absCwd,
		configPath,
		appDir,
		exactDir,
		testContracts: projectCfg.testContracts
			? projectCfg.testContracts.map((p) => resolve(absCwd, p))
			: discovery.testContracts,
		planner,
		explorer,
		hosts: Array.isArray(hosts) ? hosts : String(hosts).split(",").map((s) => s.trim()).filter(Boolean),
		hostOptions,
		budgets,
		promote: overrides.promote ?? projectCfg.promote ?? DEFAULT_CONFIG.promote,
		outDir,
		secrets: mergeShallow(globalCfg.secrets, projectCfg.secrets),
		keychainService: projectCfg.keychainService ?? globalCfg.keychainService ?? null,
		setup: projectCfg.setup ?? null,
		teardown: projectCfg.teardown ?? null,
		faults: projectCfg.faults ?? {},
		appContext: projectCfg.appContext ?? null,
	};
}
