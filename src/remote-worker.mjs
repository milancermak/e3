/**
 * Minimal NDJSON stdio worker invoked over SSH (e.g. `ssh briq node --input-type=module`)
 * so `e3` can drive a remote Exact host (such as native Linux on `briq`) with the exact
 * same tool interface as local macOS/Web sessions.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

function resolveUserPath(p) {
	if (!p) return undefined;
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return resolve(p);
}

let session = null;
let openFn = null;
let checkOpFn = null;
let openOpts = null;
let shotDir = null;
let shotSeq = 0;

function reply(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(req) {
	const { id, cmd, params = {} } = req;
	try {
		if (cmd === "ping") {
			return reply({ id, ok: true, result: { pong: true, platform: process.platform } });
		}
		if (cmd === "open") {
			const exactDir = resolveUserPath(params.exactDir);
			const sessionMod = await import(pathToFileURL(join(exactDir, "scripts", "agent-session.mjs")).href);
			const checkMod = await import(pathToFileURL(join(exactDir, "scripts", "agent-check.mjs")).href);
			openFn = sessionMod.open;
			checkOpFn = checkMod.checkOp;
			shotDir = mkdtempSync(join(tmpdir(), "e3-remote-"));
			const appDir = resolveUserPath(params.appDir);
			if (appDir) process.env.EXACT_APP_DIR = appDir;
			openOpts = {
				host: params.host,
				app: appDir,
				url: params.url,
				webDist: params.webDist ? resolveUserPath(params.webDist) : undefined,
				size: params.size,
				storage: params.storage,
				env: params.env,
				browser: params.browser,
			};
			session = await openFn(openOpts);
			await session.clock("data").catch(() => {});
			return reply({ id, ok: true, result: { host: session.host, boot: session.boot } });
		}
		if (!session) {
			throw new Error("Remote Exact session is not open");
		}
		if (cmd === "tree") {
			return reply({ id, ok: true, result: await session.tree(params.target, params.options) });
		}
		if (cmd === "layout") {
			return reply({ id, ok: true, result: await session.layout(params.target) });
		}
		if (cmd === "state") {
			return reply({ id, ok: true, result: await session.state(params.target) });
		}
		if (cmd === "logs") {
			return reply({ id, ok: true, result: await session.logs({ all: Boolean(params.all) }) });
		}
		if (cmd === "perf") {
			return reply({ id, ok: true, result: await session.perf(params.target, params.frames) });
		}
		if (cmd === "check") {
			const scheme = params.scheme ?? "current";
			const res = await checkOpFn(session, [scheme]);
			return reply({ id, ok: true, result: res });
		}
		if (cmd === "screenshot") {
			shotSeq += 1;
			const outPath = join(shotDir, `shot-${shotSeq}.png`);
			const meta = await session.screenshot(outPath, Boolean(params.window));
			const pngBase64 = readFileSync(meta.screenshot ?? outPath).toString("base64");
			return reply({ id, ok: true, result: { meta, pngBase64 } });
		}
		if (cmd === "tap") {
			return reply({ id, ok: true, result: await session.tap(params.target, params.opts ?? {}) });
		}
		if (cmd === "type") {
			if (params.key) {
				const r = params.target
					? await session.type(params.target, { key: params.key })
					: await session.type({ key: params.key });
				return reply({ id, ok: true, result: r });
			}
			return reply({ id, ok: true, result: await session.type(params.target, params.text ?? "") });
		}
		if (cmd === "clock") {
			return reply({ id, ok: true, result: await session.clock(params.spec ?? "settle") });
		}
		if (cmd === "prefer") {
			return reply({ id, ok: true, result: await session.prefer(params.facts ?? {}) });
		}
		if (cmd === "resize") {
			return reply({ id, ok: true, result: await session.resize(params.width, params.height) });
		}
		if (cmd === "reload") {
			await session.close();
			session = await openFn(openOpts);
			await session.clock("data").catch(() => {});
			return reply({ id, ok: true, result: { reloaded: true, host: session.host } });
		}
		if (cmd === "close") {
			await session.close().catch(() => {});
			session = null;
			if (shotDir) rmSync(shotDir, { recursive: true, force: true });
			return reply({ id, ok: true, result: { closed: true } });
		}
		throw new Error(`Unknown worker command: ${cmd}`);
	} catch (err) {
		return reply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
	}
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const raw of rl) {
	const line = raw.trim();
	if (!line) continue;
	let req;
	try {
		req = JSON.parse(line);
	} catch {
		continue;
	}
	await handle(req);
}
if (session) await session.close().catch(() => {});
if (shotDir) rmSync(shotDir, { recursive: true, force: true });
