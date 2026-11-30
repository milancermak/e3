# e3 — Exact Exploratory E2E & MCP Framework

[![CI](https://github.com/milancermak/e3/actions/workflows/ci.yml/badge.svg)](https://github.com/milancermak/e3/actions/workflows/ci.yml)

Zero-dependency, pure-ESM agent-driven exploratory QA and MCP framework built directly on [Exact](https://github.com/expo/exact)'s cross-platform `open()` session (`web`, `macos`, `linux`, `ios`, `android`).

## Why `e3`?

- **Matches Exact's stack:** Zero npm dependencies, pure ESM `.mjs` running natively on Node 26 or Bun 1.4.2, importing Exact's `scripts/agent-session.mjs` and `scripts/agent-check.mjs` directly.
- **Two-tier Planner → Bounded Charter loop:** Plans focused user journeys from a goal or `git diff` (`--changed-since`), runs bounded multimodal charters with out-of-band `report_finding` deduplication, and promotes verified journeys into zero-LLM `.test.contract` regressions.
- **One shared toolset for CLI & MCP:** `e3 explore` and `e3 mcp` share the exact same Exact tools (`tree`, `layout`, `state`, `screenshot`, `check`, `logs`, `perf`, `tap`, `type`, `type_secret`, `clock`, `reload`, `prefer`, `resize`, `fault`).
- **6 providers out of the box (3 wire formats):** `openai`, `anthropic`, `gemini`, `openrouter`, `deepseek`, and `zai` (`zai-coding` / `zai-cn`). API keys are read strictly from environment variables or macOS Keychain — never committed to repos.
- **Native Linux over SSH from day one:** Configure `hostOptions.linux.ssh` (e.g. `briq`) to drive a remote Linux Exact host alongside local `macos` and `web` in one command.

## Quick start

```sh
# Check discovered Exact app, providers, and SSH hosts
node ~/projects/e3/bin/e3.mjs doctor

# Zero-LLM smoke check (verifies Exact bridge, screenshot, state, check, logs)
node ~/projects/e3/bin/e3.mjs smoke --host web

# Run exploratory QA with a goal or git diff
GEMINI_API_KEY=... node ~/projects/e3/bin/e3.mjs explore "verify settings and dark themes" --host web,macos
GEMINI_API_KEY=... node ~/projects/e3/bin/e3.mjs explore --changed-since main --host web

# Start MCP stdio server for coding agents
node ~/projects/e3/bin/e3.mjs mcp --host web
```

## Supported providers

Specify models as `<provider>:<model>` in `e3.config.mjs`, `~/.config/e3/config.json`, or `--planner` / `--explorer`:

| Provider | Wire format | Env var(s) | Example model |
|---|---|---|---|
| `openai` | OpenAI Chat Completions | `OPENAI_API_KEY` | `openai:gpt-5.4` |
| `anthropic` | Anthropic Messages API | `ANTHROPIC_API_KEY` | `anthropic:claude-sonnet-4-6` |
| `gemini` | Gemini `generateContent` (`x-goog-api-key`) | `GEMINI_API_KEY`, `GOOGLE_API_KEY` | `gemini:gemini-4-hydrogen` |
| `openrouter` | OpenAI-compatible | `OPENROUTER_API_KEY` | `openrouter:google/gemini-2.5-flash` |
| `deepseek` | OpenAI-compatible | `DEEPSEEK_API_KEY` | `deepseek:deepseek-flash` |
| `zai` / `zai-coding` / `zai-cn` | OpenAI-compatible | `ZAI_API_KEY`, `ZHIPU_API_KEY` | `zai:glm-5.3` |

## Testing

```sh
npm test
```
