import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REMOTE_WORKER_SRC_PATH = join(__dirname, "remote-worker.mjs");

function resolveBunBin(explicit) {
	const candidates = [
		explicit,
		process.env.EXACT_BUN,
		process.env.BUN_BIN,
		join(homedir(), ".bun-1.4.2", "bin", "bun"),
		join(homedir(), ".bun", "bin", "bun"),
		"/opt/homebrew/bin/bun",
		"/usr/local/bin/bun",
		"/usr/bin/bun",
	].filter(Boolean);
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	return "bun";
}

function createStepRecorder() {
	const steps = [];
	return {
		steps,
		record(step) {
			steps.push({ ...step, ts: Date.now() });
		},
		clear() {
			steps.length = 0;
		},
	};
}

async function openLocalBridge({ host, appDir, exactDir, hostOptions = {}, env, url, artifactsDir, storage }) {
	if (!exactDir) {
		throw new Error(
			"Could not locate Exact checkout. Set EXACT_DIR or exactDir in e3.config.mjs.",
		);
	}
	const sessionMod = await import(pathToFileURL(join(exactDir, "scripts", "agent-session.mjs")).href);
	const checkMod = await import(pathToFileURL(join(exactDir, "scripts", "agent-check.mjs")).href);
	const openFn = sessionMod.open;
	const checkOpFn = checkMod.checkOp;

	const openOpts = {
		host,
		app: appDir,
		url: url ?? hostOptions.url,
		webDist: hostOptions.webDist ? resolve(appDir, hostOptions.webDist) : undefined,
		size: hostOptions.size,
		storage: storage ?? `e3-${Date.now().toString(36)}`,
		env: { ...(hostOptions.env ?? {}), ...(env ?? {}) },
		browser: hostOptions.browser,
		scale: hostOptions.scale ?? 1,
	};

	let session = await openFn(openOpts);
	await session.clock("data").catch(() => {});

	const recorder = createStepRecorder();
	let shotSeq = 0;
	const shotsDir = join(artifactsDir, "screenshots", host);
	mkdirSync(shotsDir, { recursive: true });

	return {
		host: session.host,
		remote: null,
		recordedSteps: recorder.steps,
		clearRecordedSteps: () => recorder.clear(),
		async tree(target, options) {
			return session.tree(target, options);
		},
		async layout(target) {
			return session.layout(target);
		},
		async state(target) {
			return session.state(target);
		},
		async logs({ all = false } = {}) {
			return session.logs({ all });
		},
		async perf(target, frames) {
			return session.perf(target, frames);
		},
		async check(scheme = "current") {
			if (!["web", "ios", "host-ios"].includes(session.host)) {
				return {
					supported: false,
					note: `Exact's automated \`check\` op is supported on web/ios (not ${session.host}); use exact_screenshot + exact_layout instead.`,
				};
			}
			return checkOpFn(session, [scheme]);
		},
		async screenshot({ label = "screen", window = false } = {}) {
			shotSeq += 1;
			const safeLabel = String(label).replace(/[^a-z0-9._-]+/gi, "-").slice(0, 40) || "screen";
			const outPath = join(shotsDir, `${String(shotSeq).padStart(3, "0")}-${safeLabel}.png`);
			const meta = await session.screenshot(outPath, window);
			const filePath = meta.screenshot ?? outPath;
			const pngBase64 = readFileSync(filePath).toString("base64");
			return { path: filePath, meta, pngBase64, mimeType: "image/png" };
		},
		async tap(target, opts = {}) {
			const res = await session.tap(target, opts);
			recorder.record({ op: "tap", target, ...opts });
			return res;
		},
		async type(target, text, { key, secretName } = {}) {
			let res;
			if (key) {
				res = target ? await session.type(target, { key }) : await session.type({ key });
				recorder.record({ op: "type", target, key });
			} else {
				res = await session.type(target, text ?? "");
				if (secretName) {
					recorder.record({ op: "type_secret", target, secretName });
				} else {
					recorder.record({ op: "type", target, text: text ?? "" });
				}
			}
			return res;
		},
		async clock(spec = "settle") {
			const res = await session.clock(spec);
			recorder.record({ op: "clock", spec });
			return res;
		},
		async prefer(facts) {
			const res = await session.prefer(facts);
			recorder.record({ op: "prefer", facts });
			return res;
		},
		async resize(width, height) {
			const res = await session.resize(width, height);
			recorder.record({ op: "resize", width, height });
			return res;
		},
		async reload() {
			await session.close();
			session = await openFn(openOpts);
			await session.clock("data").catch(() => {});
			recorder.record({ op: "reload" });
			return { reloaded: true, host: session.host };
		},
		async close() {
			await session.close().catch(() => {});
		},
	};
}

async function openWorkerBridge({
	child,
	label,
	host,
	remote,
	openParams,
	artifactsDir,
}) {
	let stderrBuf = "";
	child.stderr.on("data", (chunk) => {
		stderrBuf += chunk.toString("utf8");
	});

	let reqId = 0;
	const pending = new Map();
	const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let msg;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			return;
		}
		const entry = pending.get(msg.id);
		if (!entry) return;
		pending.delete(msg.id);
		if (msg.ok) entry.resolve(msg.result);
		else entry.reject(new Error(msg.error || "Exact worker error"));
	});

	child.once("exit", (code) => {
		for (const [, entry] of pending) {
			entry.reject(new Error(`Exact worker (${label}) exited (${code}): ${stderrBuf.trim()}`));
		}
		pending.clear();
	});

	function rpc(cmd, params = {}, timeoutMs = 45_000) {
		return new Promise((resolvePromise, reject) => {
			reqId += 1;
			const id = reqId;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`Exact worker (${label}) timed out on "${cmd}"`));
			}, timeoutMs);
			pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolvePromise(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			child.stdin.write(`${JSON.stringify({ id, cmd, params })}\n`);
		});
	}

	const opened = await rpc("open", openParams);
	const recorder = createStepRecorder();
	let shotSeq = 0;
	const shotsDir = join(artifactsDir, "screenshots", remote ? `${host}-${remote}` : host);
	mkdirSync(shotsDir, { recursive: true });

	return {
		host: opened.host ?? host,
		remote,
		recordedSteps: recorder.steps,
		clearRecordedSteps: () => recorder.clear(),
		tree: (target, options) => rpc("tree", { target, options }),
		layout: (target) => rpc("layout", { target }),
		state: (target) => rpc("state", { target }),
		logs: ({ all = false } = {}) => rpc("logs", { all }),
		perf: (target, frames) => rpc("perf", { target, frames }),
		async check(scheme = "current") {
			if (!["web", "ios", "host-ios"].includes(host)) {
				return {
					supported: false,
					note: `Exact's automated \`check\` op is supported on web/ios (not ${host}); use exact_screenshot + exact_layout instead.`,
				};
			}
			return rpc("check", { scheme });
		},
		async screenshot({ label: shotLabel = "screen", window = false } = {}) {
			shotSeq += 1;
			const safeLabel = String(shotLabel).replace(/[^a-z0-9._-]+/gi, "-").slice(0, 40) || "screen";
			const outPath = join(shotsDir, `${String(shotSeq).padStart(3, "0")}-${safeLabel}.png`);
			const { meta, pngBase64 } = await rpc("screenshot", { window });
			writeFileSync(outPath, Buffer.from(pngBase64, "base64"));
			return { path: outPath, meta, pngBase64, mimeType: "image/png" };
		},
		async tap(target, opts = {}) {
			const res = await rpc("tap", { target, opts });
			recorder.record({ op: "tap", target, ...opts });
			return res;
		},
		async type(target, text, { key, secretName } = {}) {
			const res = await rpc("type", { target, text, key });
			if (key) recorder.record({ op: "type", target, key });
			else if (secretName) recorder.record({ op: "type_secret", target, secretName });
			else recorder.record({ op: "type", target, text: text ?? "" });
			return res;
		},
		async clock(spec = "settle") {
			const res = await rpc("clock", { spec });
			recorder.record({ op: "clock", spec });
			return res;
		},
		async prefer(facts) {
			const res = await rpc("prefer", { facts });
			recorder.record({ op: "prefer", facts });
			return res;
		},
		async resize(width, height) {
			const res = await rpc("resize", { width, height });
			recorder.record({ op: "resize", width, height });
			return res;
		},
		async reload() {
			const res = await rpc("reload");
			recorder.record({ op: "reload" });
			return res;
		},
		async close() {
			await rpc("close").catch(() => {});
			child.stdin.end();
			child.kill("SIGTERM");
		},
	};
}

/**
 * Drives a remote Exact host (e.g., native Linux on `briq`) over SSH by streaming
 * `remote-worker.mjs` to the remote Bun runtime.
 */
async function openSshBridge({ host, hostOptions, env, url, artifactsDir, storage }) {
	const sshTarget = hostOptions.ssh;
	const remoteRuntime = hostOptions.remoteRuntime ?? "bun";
	const remoteExactDir = hostOptions.remoteExactDir;
	const remoteAppDir = hostOptions.remoteAppDir;
	if (!remoteExactDir || !remoteAppDir) {
		throw new Error(
			`SSH host "${host}" on "${sshTarget}" requires hostOptions.${host}.remoteExactDir and remoteAppDir.`,
		);
	}

	const workerSource = readFileSync(REMOTE_WORKER_SRC_PATH, "utf8");
	const b64Worker = Buffer.from(workerSource, "utf8").toString("base64");
	const remoteCmd =
		`W=$(mktemp /tmp/e3-worker-XXXXXX.mjs) && trap 'rm -f "$W"' EXIT && ` +
		`printf '%s' '${b64Worker}' | base64 -d > "$W" && exec ${remoteRuntime} "$W"`;

	const child = spawn(
		"ssh",
		["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshTarget, remoteCmd],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);

	return openWorkerBridge({
		child,
		label: `ssh:${sshTarget}`,
		host,
		remote: sshTarget,
		artifactsDir,
		openParams: {
			host,
			exactDir: remoteExactDir,
			appDir: remoteAppDir,
			url: url ?? hostOptions.url,
			webDist: hostOptions.webDist,
			size: hostOptions.size,
			storage: storage ?? `e3-${Date.now().toString(36)}`,
			env: { ...(hostOptions.env ?? {}), ...(env ?? {}) },
			browser: hostOptions.browser,
		},
	});
}

async function openLocalBunWorkerBridge({ host, appDir, exactDir, hostOptions = {}, env, url, artifactsDir, storage }) {
	if (!exactDir) {
		throw new Error("Could not locate Exact checkout. Set EXACT_DIR or exactDir in e3.config.mjs.");
	}
	const bunBin = resolveBunBin(hostOptions.bunBin);
	const child = spawn(bunBin, [REMOTE_WORKER_SRC_PATH], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, EXACT_APP_DIR: appDir },
	});
	return openWorkerBridge({
		child,
		label: `bun:${host}`,
		host,
		remote: null,
		artifactsDir,
		openParams: {
			host,
			exactDir,
			appDir,
			url: url ?? hostOptions.url,
			webDist: hostOptions.webDist ? resolve(appDir, hostOptions.webDist) : undefined,
			size: hostOptions.size,
			storage: storage ?? `e3-${Date.now().toString(36)}`,
			env: { ...(hostOptions.env ?? {}), ...(env ?? {}) },
			browser: hostOptions.browser,
		},
	});
}

export async function openExactBridge(options) {
	if (options.hostOptions?.ssh) {
		return openSshBridge(options);
	}
	// Exact's agent-session transitively imports `bun:*` modules; use in-process import
	// when running under Bun, and transparently bridge via a local Bun worker under Node.
	if (typeof globalThis.Bun === "undefined") {
		return openLocalBunWorkerBridge(options);
	}
	return openLocalBridge(options);
}
