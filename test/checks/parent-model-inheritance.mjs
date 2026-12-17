#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareSubagentSession } from "../../src/orchestrate/run.ts";
import { buildPiArgv } from "../../src/runners/headless-model.ts";
import { writePreferences } from "../../src/preferences.ts";

const preferencesPath = process.env.PI_SUBAGENT_PREFERENCES_PATH;
const preferencesBefore = await readFile(preferencesPath).catch(() => undefined);
const tempRoot = await mkdtemp(join(tmpdir(), "pi-subagent-parent-model-"));

function valueAfter(argv, flag) {
	const index = argv.indexOf(flag);
	return index < 0 ? undefined : argv[index + 1];
}

async function prepare(cwd, runId, input) {
	return await prepareSubagentSession({
		input: { agent: "worker", task: "inspect", session: { keep: false }, ...input },
		cwd,
		backend: "headless",
		runId,
	});
}

function childArgv(prepared) {
	const config = prepared.sessionLaunch.config;
	return buildPiArgv({
		agent: prepared.requestedAgent,
		task: "inspect",
		sessionLaunch: prepared.sessionLaunch,
		model: config.model,
		thinking: config.thinking,
	});
}

try {
	const cwd = join(tempRoot, "repo");
	await mkdir(join(cwd, ".git"), { recursive: true });
	await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
	await writeFile(
		join(cwd, ".pi", "agents", "front.md"),
		`---
name: front
description: frontmatter precedence check
model: agent/front-model
thinking: medium
---
Front body.
`,
	);
	await writeFile(
		join(cwd, ".pi", "agents", "model-only.md"),
		`---
name: model-only
description: agent model without thinking
model: agent/cheap-model
---
Model-only body.
`,
	);
	await writeFile(
		join(cwd, ".pi", "agents", "thinking-only.md"),
		`---
name: thinking-only
description: agent thinking without model
thinking: low
---
Thinking-only body.
`,
	);

	// A fresh run with no call or agent selection inherits the parent values,
	// and they reach the child argv.
	{
		const prepared = await prepare(cwd, "run_inherit", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
		});
		const { config } = prepared.sessionLaunch;
		assert.equal(config.model, "provider/parent-a");
		assert.equal(config.modelSelector, "provider/parent-a");
		assert.equal(config.thinking, "high");
		const argv = childArgv(prepared);
		assert.equal(valueAfter(argv, "--model"), "provider/parent-a");
		assert.equal(valueAfter(argv, "--thinking"), "high");
	}

	// An explicit call argument wins over the parent.
	{
		const prepared = await prepare(cwd, "run_explicit", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
			model: "provider/explicit",
			thinking: "low",
		});
		const { config } = prepared.sessionLaunch;
		assert.equal(config.model, "provider/explicit");
		assert.equal(config.thinking, "low");
		const argv = childArgv(prepared);
		assert.equal(valueAfter(argv, "--model"), "provider/explicit");
		assert.equal(valueAfter(argv, "--thinking"), "low");
	}

	// Agent frontmatter wins over the parent, and an explicit call still wins
	// over the agent.
	{
		const prepared = await prepare(cwd, "run_agent", {
			agent: "front",
			parentModel: "provider/parent-a",
			parentThinking: "high",
		});
		const { config } = prepared.sessionLaunch;
		assert.equal(config.model, "agent/front-model");
		assert.equal(config.thinking, "medium");

		const explicit = await prepare(cwd, "run_agent_explicit", {
			agent: "front",
			parentModel: "provider/parent-a",
			parentThinking: "high",
			model: "provider/explicit",
			thinking: "max",
		});
		assert.equal(explicit.sessionLaunch.config.model, "provider/explicit");
		assert.equal(explicit.sessionLaunch.config.thinking, "max");
	}

	// The parent thinking level travels only with the parent model: a model
	// selected by the call or the agent keeps its own default or suffix.
	{
		const explicitModel = await prepare(cwd, "run_model_only", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
			model: "provider/explicit",
		});
		assert.equal(explicitModel.sessionLaunch.config.model, "provider/explicit");
		assert.equal(explicitModel.sessionLaunch.config.thinking, undefined);
		assert.equal(childArgv(explicitModel).includes("--thinking"), false);

		const suffixed = await prepare(cwd, "run_model_suffix", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
			model: "provider/explicit:low",
		});
		assert.equal(valueAfter(childArgv(suffixed), "--model"), "provider/explicit:low");
		assert.equal(childArgv(suffixed).includes("--thinking"), false, "a :low suffix is not overridden by the parent level");

		const agentModel = await prepare(cwd, "run_agent_model_only", {
			agent: "model-only",
			parentModel: "provider/parent-a",
			parentThinking: "high",
		});
		assert.equal(agentModel.sessionLaunch.config.model, "agent/cheap-model");
		assert.equal(agentModel.sessionLaunch.config.thinking, undefined);

		const agentThinking = await prepare(cwd, "run_agent_thinking_only", {
			agent: "thinking-only",
			parentModel: "provider/parent-a",
			parentThinking: "high",
		});
		assert.equal(agentThinking.sessionLaunch.config.model, "provider/parent-a");
		assert.equal(agentThinking.sessionLaunch.config.thinking, "low");

		const explicitThinking = await prepare(cwd, "run_thinking_only", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
			thinking: "minimal",
		});
		assert.equal(explicitThinking.sessionLaunch.config.model, "provider/parent-a");
		assert.equal(explicitThinking.sessionLaunch.config.thinking, "minimal");
	}

	// The opt-out ignores the parent but keeps call/agent selection working.
	{
		writePreferences({ inheritParentModel: false });
		const prepared = await prepare(cwd, "run_opt_out", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
		});
		const { config } = prepared.sessionLaunch;
		assert.equal(config.model, undefined);
		assert.equal(config.thinking, undefined);
		assert.equal(childArgv(prepared).includes("--model"), false);
		assert.equal(childArgv(prepared).includes("--thinking"), false);

		const explicit = await prepare(cwd, "run_opt_out_explicit", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
			model: "provider/explicit",
			thinking: "low",
		});
		assert.equal(explicit.sessionLaunch.config.model, "provider/explicit");
		assert.equal(explicit.sessionLaunch.config.thinking, "low");
	}

	// An unknown preference value is ignored, leaving the default inheritance.
	{
		await writeFile(preferencesPath, JSON.stringify({ inheritParentModel: "no" }));
		const prepared = await prepare(cwd, "run_bad_pref", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
		});
		assert.equal(prepared.sessionLaunch.config.model, "provider/parent-a");
		assert.equal(prepared.sessionLaunch.config.thinking, "high");
	}

	// Resume keeps the model recorded in the session because it restores the
	// source run's session config instead of building a fresh one. The full
	// path is covered by check:session-continuity; this guards the boundary.
	{
		const prepared = await prepare(cwd, "run_resume_boundary", {
			parentModel: "provider/parent-a",
			parentThinking: "high",
			session: { mode: "resume", runId: "run_missing_source" },
		}).catch((error) => error);
		assert.match(
			String(prepared?.message ?? prepared),
			/run_missing_source/u,
			"resume still resolves its source run instead of using parent values",
		);
	}

	console.log(
		JSON.stringify(
			{ name: "check-parent-model-inheritance", status: "completed" },
			null,
			2,
		),
	);
} finally {
	if (preferencesBefore === undefined) await rm(preferencesPath, { force: true });
	else await writeFile(preferencesPath, preferencesBefore);
	await rm(tempRoot, { recursive: true, force: true });
}
