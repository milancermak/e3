import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverExactApp, loadProjectConfig } from "../src/config.mjs";
import { promoteCharterToContract } from "../src/promoter.mjs";

test("discoverExactApp finds client/app.contract, exact.pin.json, and *.test.contract", () => {
	const tmp = mkdtempSync(join(tmpdir(), "e3-cfg-test-"));
	try {
		mkdirSync(join(tmp, "client"), { recursive: true });
		writeFileSync(join(tmp, "client", "app.contract"), "app Test {}\n");
		writeFileSync(join(tmp, "client", "exact.pin.json"), JSON.stringify({ commit: "abc123" }));
		writeFileSync(join(tmp, "client", "app.test.contract"), 'test "boot"\n  clock data\n');

		const found = discoverExactApp(tmp);
		assert.equal(found.appDir, join(tmp, "client"));
		assert.equal(found.exactPin.commit, "abc123");
		assert.deepEqual(found.testContracts, [join(tmp, "client", "app.test.contract")]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("loadProjectConfig merges e3.config.mjs and CLI overrides cleanly", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "e3-cfg-merge-"));
	try {
		writeFileSync(
			join(tmp, "e3.config.mjs"),
			`export default {
  appDir: "./client",
  hosts: ["macos", "web"],
  planner: { model: "anthropic:claude-sonnet-4-6" },
  budgets: { maxCharters: 6 },
};\n`,
		);
		const cfg = await loadProjectConfig(tmp, { hosts: "web,linux", budgets: { maxActionsPerCharter: 15 } });
		assert.deepEqual(cfg.hosts, ["web", "linux"]);
		assert.equal(cfg.planner.model, "anthropic:claude-sonnet-4-6");
		assert.equal(cfg.budgets.maxCharters, 6);
		assert.equal(cfg.budgets.maxActionsPerCharter, 15);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("promoteCharterToContract redacts secret inputs and collapses duplicate settles", () => {
	const out = promoteCharterToContract({
		title: "API key entry",
		host: "web",
		steps: [
			{ op: "tap", target: "settings-btn" },
			{ op: "clock", spec: "settle" },
			{ op: "clock", spec: "settle" },
			{ op: "type_secret", target: "api-key-input", secretName: "testKey" },
		],
		assertions: [{ kind: "tree_has", target: "settings-list" }],
	});
	assert.ok(out.includes("# skipped secret input"));
	assert.ok(!out.includes("sk-"));
	assert.equal(out.match(/clock settle/g)?.length, 1);
	assert.ok(out.includes('expect tree has "settings-list"'));
});
