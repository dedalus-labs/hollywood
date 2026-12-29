import * as assert from "node:assert/strict";
import { onTestFinished, test, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { githubActionTrace, readOperationTraces } from "./operation-trace";

import {
	runGitHubAction,
	type GitHubCore,
	type GitHubExec,
	type GitHubExecOptions,
} from "./github";
import {
	action,
	integerInput,
	pathInput,
	stringInput,
	stringOutput,
	summaryCode,
	summaryText,
} from "./script";

const publishArtifact = action({
	name: "publish-artifact",
	description: "Publish an artifact without shelling through YAML.",
	inputs: {
		artifactPath: pathInput({ description: "Path to the artifact." }),
		retryCount: integerInput({ description: "Upload retry count." }),
		channel: stringInput({ description: "Release channel.", default: "dev" }),
	},
	outputs: {
		artifactUrl: stringOutput({ description: "Published artifact URL." }),
	},
	run: async ({ exec, input }) => {
		const result = await exec(
			"publish",
			[input.artifactPath, input.retryCount.toString(), input.channel],
			{
				cwd: "/work",
				env: { HOLLYWOOD_CHANNEL: input.channel },
			},
		);
		return { artifactUrl: result.stdout.trim() };
	},
});

type CapturedCommand = Readonly<{
	file: string;
	args?: string[];
	options?: GitHubExecOptions;
}>;

type CapturedCommandDraft = {
	file: string;
	args?: string[];
	options?: GitHubExecOptions;
};

const restoreEnv = (name: string, value: string | undefined): void => {
	if (value === undefined) {
		delete process.env[name];
		return;
	}
	process.env[name] = value;
};

const captureSummary = () => {
	let buffer = "";
	const writes: string[] = [];
	const summary = {
		addRaw: (text: string, addEOL = false) => {
			buffer += `${text}${addEOL ? "\n" : ""}`;
			return summary;
		},
		write: async () => {
			writes.push(buffer);
			buffer = "";
			return summary;
		},
	};
	return { summary, writes };
};

const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`);

const stubTraceEnvironment = (output: string): void => {
	for (const [name, value] of Object.entries({
		GITHUB_REPOSITORY: "acme/project", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2",
		HOLLYWOOD_TRACE_DIR: output, HOLLYWOOD_TRACE_JOB_ID: "42", HOLLYWOOD_TRACE_STEP_NAME: "Run tests",
	})) vi.stubEnv(name, value);
};

for (const [exitCode, brokenExport] of [[0, false], [7, false], [7, true]] as const) {
	test(`GitHub native recording: exit ${exitCode}, export failure ${brokenExport}`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "hollywood-github-trace-"));
		onTestFinished(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
		const output = brokenExport ? join(directory, "blocked") : directory;
		if (brokenExport) await writeFile(output, "occupied");
		stubTraceEnvironment(output);
		const failures: string[] = [];
		const result = await runGitHubAction(action({
			name: "Test action", description: "Native trace fixture", inputs: {}, outputs: {},
			run: async ({ exec }) => { await exec("node", ["--version"]); return {}; },
		}), {
			core: {
				getInput: () => "", group: async (_name, run) => run(), info: () => {}, warning: () => {},
				setOutput: () => {}, setFailed: (message) => { failures.push(message); },
			},
			exec: { getExecOutput: async () => ({ exitCode, stdout: "", stderr: "" }) },
			runner: { uidGid: "1001:1001" },
		});
		if (exitCode === 0) {
			assert.deepEqual(result, {});
			assert.deepEqual(failures, []);
		} else {
			assert.equal(result, undefined);
			assert.match(failures.join("\n"), /node --version exited 7/);
		}
		if (brokenExport) {
			assert.match(failures.join("\n"), /trace could not be exported/);
			assert.match(failures.join("\n"), /EEXIST/);
			return;
		}
		const [recording] = await readOperationTraces(directory);
		assert.ok(recording);
		assert.deepEqual(recording.identity, { repository: "acme/project", runId: 7, attempt: 2, jobId: 42, stepName: "Run tests" });
		assert.equal(recording.spans.length, 2);
		assert.equal(recording.root.attributes["hollywood.result"], exitCode === 0 ? "success" : "failure");
	});
}

for (const tracing of ["disabled", "exported", "blocked"] as const) {
	test(`an action's own aggregate error reports only its summary: tracing ${tracing}`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "hollywood-github-aggregate-"));
		onTestFinished(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
		const output = join(directory, "traces");
		if (tracing === "blocked") await writeFile(output, "occupied");
		if (tracing !== "disabled") stubTraceEnvironment(output);
		const failures: string[] = [];
		await runGitHubAction(action({
			name: "Fetch package", description: "Mirror fixture", inputs: {}, outputs: {},
			run: () => Promise.any([
				Promise.reject(new Error("first-mirror-marker")),
				Promise.reject(new Error("second-mirror-marker")),
			]),
		}), {
			core: {
				getInput: () => "", group: async (_name, run) => run(), info: () => {}, warning: () => {},
				setOutput: () => {}, setFailed: (message) => { failures.push(message); },
			},
			runner: { uidGid: "1001:1001" },
		});
		const report = failures.join("\n");
		assert.doesNotMatch(report, /mirror-marker/);
		if (tracing === "blocked")
			assert.match(report, /^Action failed and its trace could not be exported\.\nAll promises were rejected\nEEXIST.*$/);
		else assert.equal(report, "All promises were rejected");
	});
}

test("partial tracing metadata fails before action execution", () => {
	assert.throws(() => githubActionTrace({ HOLLYWOOD_TRACE_JOB_ID: "42" }), /HOLLYWOOD_TRACE_DIR/);
	assert.throws(() => githubActionTrace({ HOLLYWOOD_TRACE_DIR: "/tmp/trace" }), /GITHUB_REPOSITORY/);
});

test("runGitHubAction binds core inputs, execs commands, and sets outputs", async () => {
	const inputs = new Map([
		["artifact-path", "/tmp/artifact.tgz"],
		["retry-count", "3"],
	]);
	const previousEnv = process.env["HOLLYWOOD_AMBIENT_TOKEN"];
	const requestedInputs: string[] = [];
	const outputs = new Map<string, string>();
	const commands: CapturedCommand[] = [];

	try {
		process.env["HOLLYWOOD_AMBIENT_TOKEN"] = "runner-token";
		const result = await runGitHubAction(publishArtifact, {
			core: {
				getInput: (name) => {
					requestedInputs.push(name);
					return inputs.get(name) ?? "";
				},
				group: async (_name, run) => run(),
				info: () => {},
				setOutput: (name, value) => {
					outputs.set(name, value);
				},
				setFailed: (message) => {
					throw new Error(`unexpected failure: ${message}`);
				},
				warning: () => {},
			},
			exec: {
				getExecOutput: async (file, args, options) => {
					const command: CapturedCommandDraft = { file };
					if (args !== undefined) {
						command.args = args;
					}
					if (options !== undefined) {
						command.options = options;
					}
					commands.push(command);
					return { exitCode: 0, stdout: "s3://bucket/artifact.tgz\n", stderr: "" };
				},
			},
			fs: { readText: async () => "" },
			runner: { uidGid: "1001:1001" },
		});

		assert.deepEqual(requestedInputs, ["artifact-path", "retry-count", "channel"]);
		assert.equal(commands.length, 1);
		assert.deepEqual(commands[0]?.file, "publish");
		assert.deepEqual(commands[0]?.args, ["/tmp/artifact.tgz", "3", "dev"]);
		assert.equal(commands[0]?.options?.cwd, "/work");
		assert.equal(commands[0]?.options?.env?.["HOLLYWOOD_AMBIENT_TOKEN"], "runner-token");
		assert.equal(commands[0]?.options?.env?.["HOLLYWOOD_CHANNEL"], "dev");
		assert.deepEqual(result, { artifactUrl: "s3://bucket/artifact.tgz" });
		assert.deepEqual([...outputs], [["artifact-url", "s3://bucket/artifact.tgz"]]);
	} finally {
		restoreEnv("HOLLYWOOD_AMBIENT_TOKEN", previousEnv);
	}
});

test("runGitHubAction groups exec logs with command metadata and status", async () => {
	const events: string[] = [];

	await runGitHubAction(action({
		name: "readable-action",
		description: "Exercise readable command logs.",
		inputs: {},
		outputs: {
			status: stringOutput({ description: "Command status." }),
		},
		run: async ({ exec }) => {
			await exec("tool", ["hello world", "it's"], {
				cwd: "/repo",
				env: {
					ZETA: "hidden",
					ALPHA: "also-hidden",
				},
			});
			return { status: "ok" };
		},
	}), {
		core: {
			getInput: () => "",
			group: async (name, run) => {
				events.push(`group:${name}`);
				return run();
			},
			info: (message) => {
				events.push(`info:${message}`);
			},
			setOutput: (name, value) => {
				events.push(`output:${name}:${value}`);
			},
			setFailed: (message) => {
				throw new Error(`unexpected failure: ${message}`);
			},
			warning: () => {},
		},
		exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
		fs: { readText: async () => "" },
		logColor: "never",
		runner: { uidGid: "1001:1001" },
	});

	assert.equal(events[0], "group:tool 'hello world' 'it'\\''s'");
	assert.equal(events[1], "info:  cwd  /repo");
	assert.equal(events[2], "info:  env  ALPHA, ZETA");
	const status = events[3] ?? "";
	assert.ok(status.startsWith("info:  ok"));
	assert.match(status, /\s+\d+ms  tool 'hello world' 'it'\\''s'$/);
	assert.doesNotMatch(events.join("\n"), ansiPattern);
	assert.equal(events[4], "output:status:ok");
});

test("runGitHubAction applies explicit and conventional color policy", async () => {
	const probe = action({
		name: "color-probe",
		description: "Exercise command-log color policy.",
		inputs: {},
		outputs: {},
		run: async ({ exec }) => {
			await exec("tool", []);
			return {};
		},
	});
	const environmentNames = ["FORCE_COLOR", "GITHUB_ACTIONS", "NODE_DISABLE_COLORS", "NO_COLOR"] as const;
	const previous = new Map(environmentNames.map((name) => [name, process.env[name]]));
	const cases = [
		{ name: "explicit color", mode: "always", env: { NO_COLOR: "1" }, colored: true },
		{ name: "explicit plain text", mode: "never", env: { FORCE_COLOR: "1" }, colored: false },
		{ name: "GitHub rendering", mode: "auto", env: { GITHUB_ACTIONS: "true" }, colored: true },
		{ name: "NO_COLOR", mode: "auto", env: { GITHUB_ACTIONS: "true", NO_COLOR: "1" }, colored: false },
		{ name: "forced plain text", mode: "auto", env: { FORCE_COLOR: "0", GITHUB_ACTIONS: "true" }, colored: false },
	] as const;

	try {
		for (const testCase of cases) {
			for (const name of environmentNames) {
				delete process.env[name];
			}
			Object.assign(process.env, testCase.env);
			const events: string[] = [];
			await runGitHubAction(probe, {
				core: {
					getInput: () => "",
					group: async (_name, run) => run(),
					info: (message) => {
						events.push(message);
					},
					setFailed: (message) => {
						throw new Error(`unexpected failure: ${message}`);
					},
					setOutput: () => {},
					warning: () => {},
				},
				exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
				fs: { readText: async () => "" },
				logColor: testCase.mode,
				runner: { uidGid: "1001:1001" },
			});
			assert.equal(ansiPattern.test(events.join("\n")), testCase.colored, testCase.name);
		}
	} finally {
		for (const name of environmentNames) {
			restoreEnv(name, previous.get(name));
		}
	}
});

test("runGitHubAction streams failed command output once and reports a concise failure", async () => {
	const failingAction = action({
		name: "failing-action",
		description: "Exercise command failure reporting.",
		inputs: {},
		outputs: {},
		run: async ({ exec }) => {
			await exec("tool", ["test"]);
			return {};
		},
	});
	let failed = "";
	let streamed = "";
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
		streamed += chunk.toString();
		return true;
	});
	const core: GitHubCore = {
		getInput: () => "",
		group: async (_name, run) => run(),
		info: () => {},
		setOutput: () => {},
		setFailed: (message) => {
			failed = message;
		},
		warning: () => {},
	};
	const exec: GitHubExec = {
		getExecOutput: async (_file, _args, options) => {
			const output = Buffer.from("native reporter failure\n");
			options?.listeners?.stderr?.(output);
			return { exitCode: 1, stdout: "", stderr: output.toString() };
		},
	};

	try {
		const result = await runGitHubAction(failingAction, {
			core,
			exec,
			fs: { readText: async () => "" },
			runner: { uidGid: "1001:1001" },
		});
		assert.equal(result, undefined);
	} finally {
		stderr.mockRestore();
	}

	assert.equal(streamed, "native reporter failure\n");
	assert.match(failed, /exited 1$/);
	assert.doesNotMatch(failed, /native reporter failure/);
	assert.equal(`${streamed}${failed}`.match(/native reporter failure/g)?.length, 1);
});

test("runGitHubAction tells the GitHub exec toolkit when nonzero exits are expected", async () => {
	const exitProbe = action({
		name: "exit-probe",
		description: "Exercise expected nonzero exits.",
		inputs: {},
		outputs: {
			status: stringOutput({ description: "Exit status." }),
		},
		run: async ({ exec }) => {
			const result = await exec("probe", [], { exitPolicy: "any" });
			return { status: result.exitCode.toString() };
		},
	});
	const commands: CapturedCommand[] = [];
	const events: string[] = [];
	const outputs = new Map<string, string>();

	await runGitHubAction(exitProbe, {
		core: {
			getInput: () => "",
			group: async (name, run) => {
				events.push(`group:${name}`);
				return run();
			},
			info: (message) => {
				events.push(`info:${message}`);
			},
			setOutput: (name, value) => {
				outputs.set(name, value);
			},
			setFailed: (message) => {
				throw new Error(`unexpected failure: ${message}`);
			},
			warning: () => {},
		},
		exec: {
			getExecOutput: async (file, args, options) => {
				const command: CapturedCommandDraft = { file };
				if (args !== undefined) {
					command.args = args;
				}
				if (options !== undefined) {
					command.options = options;
				}
				commands.push(command);
				return { exitCode: 7, stdout: "", stderr: "miss" };
			},
		},
		fs: { readText: async () => "" },
		logColor: "never",
		runner: { uidGid: "1001:1001" },
	});

	assert.equal(commands.length, 1);
	assert.deepEqual(commands[0]?.file, "probe");
	assert.deepEqual(commands[0]?.args, []);
	assert.equal(commands[0]?.options?.ignoreReturnCode, true);
	assert.equal(commands[0]?.options?.silent, true);
	assert.equal(typeof commands[0]?.options?.listeners?.stderr, "function");
	assert.equal(typeof commands[0]?.options?.listeners?.stdout, "function");
	assert.equal(events[0], "group:probe");
	assert.ok((events[1] ?? "").startsWith("info:  exit"));
	assert.match(events[1] ?? "", /\s+\d+ms  probe \(exit 7\)$/);
	assert.deepEqual([...outputs], [["status", "7"]]);
});

test("runGitHubAction captures command output without streaming it", async () => {
	const captureProbe = action({
		name: "capture-probe",
		description: "Capture machine-readable output.",
		inputs: {},
		outputs: { value: stringOutput({ description: "Captured value." }) },
		run: async ({ exec }) => {
			const result = await exec("probe", [], { output: "capture" });
			return { value: result.stdout.trim() };
		},
	});
	const commands: CapturedCommand[] = [];
	const events: string[] = [];
	const outputs = new Map<string, string>();

	await runGitHubAction(captureProbe, {
		core: {
			getInput: () => "",
			group: async (name, run) => {
				events.push(`group:${name}`);
				return run();
			},
			info: (message) => events.push(`info:${message}`),
			setOutput: (name, value) => outputs.set(name, value),
			setFailed: (message) => assert.fail(message),
			warning: () => {},
		},
		exec: {
			getExecOutput: async (file, args, options) => {
				const command: CapturedCommandDraft = { file };
				if (args !== undefined) command.args = args;
				if (options !== undefined) command.options = options;
				commands.push(command);
				return { exitCode: 0, stdout: "machine-readable\n", stderr: "" };
			},
		},
		fs: { readText: async () => "" },
		logColor: "never",
		runner: { uidGid: "1001:1001" },
	});

	assert.equal(commands[0]?.options?.listeners?.stdout, undefined);
	assert.equal(commands[0]?.options?.listeners?.stderr, undefined);
	assert.equal(events[0], "group:probe");
	assert.match(events[1] ?? "", /output\s+capture/);
	assert.deepEqual([...outputs], [["value", "machine-readable"]]);
});

test("runGitHubAction keeps long command reports bounded and recognizable", async () => {
	const events: string[] = [];
	const { summary, writes } = captureSummary();
	const longKey = `linux-arm64-${"a".repeat(64)}`;
	const source = `artifact://cache/builds/dev/${longKey}/`;
	const destination = `artifact://releases/dev/${longKey}-package-${"b".repeat(64)}/runs/build-123/`;
	const args = [
		"sync",
		source,
		destination,
		"--exclude",
		"images/source.img.zst",
		"--region",
		"test-1",
		"--quiet",
	];

	await runGitHubAction(action({
		name: "publish-artifacts",
		description: "Exercise compact command logs.",
		inputs: {},
		outputs: {
			status: stringOutput({ description: "Command status." }),
		},
		run: async ({ exec }) => {
			await exec("artifact", args);
			return { status: "ok" };
		},
	}), {
		core: {
			getInput: () => "",
			group: async (name, run) => {
				events.push(`group:${name}`);
				return run();
			},
			info: (message) => {
				events.push(`info:${message}`);
			},
			setOutput: (name, value) => {
				events.push(`output:${name}:${value}`);
			},
			setFailed: (message) => {
				throw new Error(`unexpected failure: ${message}`);
			},
			summary,
			warning: (message) => {
				events.push(`warning:${message}`);
			},
		},
		exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
		fs: { readText: async () => "" },
		runner: { uidGid: "1001:1001" },
	});

	const group = events[0] ?? "";
	assert.match(group, /^group:artifact sync /);
	assert.ok(group.length < ["artifact", ...args].join(" ").length);
	assert.ok(!group.includes(source));
	assert.ok(!group.includes(destination));
	assert.match(group, /\.\.\. \+2 args$/);
	assert.match(events[1] ?? "", /\s+\d+ms  artifact sync /);
	assert.equal(events[2], "output:status:ok");
	assert.equal(writes.length, 1);
	assert.match(writes[0] ?? "", /<h3>Hollywood: publish-artifacts<\/h3>/);
	assert.match(writes[0] ?? "", /artifact sync/);
	assert.ok(!(writes[0] ?? "").includes(source));
	assert.ok(!(writes[0] ?? "").includes(destination));
});

test("runGitHubAction compacts multiline command arguments", async () => {
	const events: string[] = [];
	const { summary, writes } = captureSummary();
	const inlineScript = "console.log('first');\nconsole.log('second');";

	await runGitHubAction(action({
		name: "summary-script",
		description: "Exercise multiline script command logs.",
		inputs: {},
		outputs: {},
		run: async ({ exec }) => {
			await exec("node", ["-e", inlineScript]);
			return {};
		},
	}), {
		core: {
			getInput: () => "",
			group: async (name, run) => {
				events.push(`group:${name}`);
				return run();
			},
			info: (message) => {
				events.push(`info:${message}`);
			},
			setFailed: (message) => {
				throw new Error(`unexpected failure: ${message}`);
			},
			setOutput: () => {},
			summary,
			warning: () => {},
		},
		exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
		fs: { readText: async () => "" },
		runner: { uidGid: "1001:1001" },
	});

	assert.equal(events[0], "group:node -e <inline script>");
	assert.match(events[1] ?? "", /\s+\d+ms  node -e <inline script>$/);
	assert.equal(writes.length, 1);
	assert.match(writes[0] ?? "", /node -e &lt;inline script&gt;/);
	assert.ok(!(writes[0] ?? "").includes(inlineScript));
});

test("runGitHubAction composes typed and command summaries", async () => {
	const { summary, writes } = captureSummary();

	await runGitHubAction(action({
		name: "summary-action",
		description: "Exercise typed summaries.",
		inputs: {},
		outputs: {},
		run: async ({ exec, summary }) => {
			await summary.table("Integration test", [
				{ label: "Environment", value: summaryCode("preview|prod") },
				{ label: "Result", value: summaryText("PASS") },
			]);
			await exec("go", ["test", "./e2e"], { exitPolicy: "any" });
			return {};
		},
	}), {
		core: {
			getInput: () => "",
			group: async (_name, run) => run(),
			info: () => {},
			setFailed: (message) => {
				throw new Error(`unexpected failure: ${message}`);
			},
			setOutput: () => {},
			summary,
			warning: () => {},
		},
		exec: { getExecOutput: async () => ({ exitCode: 1, stdout: "", stderr: "" }) },
		fs: { readText: async () => "" },
		runner: { uidGid: "1001:1001" },
	});

	assert.equal(writes.length, 2);
	const document = writes.join("");
	assert.match(document, /<h2>Integration test<\/h2>/);
	assert.match(document, /<td>Environment<\/td><td><code>preview\|prod<\/code><\/td>/);
	assert.match(document, /<td>Result<\/td><td>PASS<\/td>/);
	assert.match(document, /<h3>Hollywood: summary-action<\/h3>/);
});

test("runGitHubAction reports when a requested step summary is unavailable", async () => {
	let failed = "";

	const result = await runGitHubAction(
		action({
			name: "summary-action",
			description: "Exercise unavailable step summaries.",
			inputs: {},
			outputs: {},
			run: async ({ summary }) => {
				await summary.table("Summary", []);
				return {};
			},
		}),
		{
			core: {
				getInput: () => "",
				group: async (_name, run) => run(),
				info: () => {},
				setFailed: (message) => {
					failed = message;
				},
				setOutput: () => {},
				warning: () => {},
			},
			exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
			fs: { readText: async () => "" },
			runner: { uidGid: "1001:1001" },
		},
	);
	assert.equal(result, undefined);
	assert.equal(failed, "GitHub step summary is unavailable");
});

test("runGitHubAction maps script logs to GitHub core", async () => {
	const events: string[] = [];
	const loggingAction = action({
		name: "logging-action",
		description: "Exercise GitHub logging.",
		inputs: {},
		outputs: {
			status: stringOutput({ description: "Log status." }),
		},
		run: async ({ log }) => {
			log.info("hello");
			await log.group("details", async () => {
				log.warning("careful");
			});
			return { status: "logged" };
		},
	});

	await runGitHubAction(loggingAction, {
		core: {
			getInput: () => "",
			group: async (name, run) => {
				events.push(`group:${name}`);
				return run();
			},
			info: (message) => {
				events.push(`info:${message}`);
			},
			setOutput: (name, value) => {
				events.push(`output:${name}:${value}`);
			},
			setFailed: (message) => {
				throw new Error(`unexpected failure: ${message}`);
			},
			warning: (message) => {
				events.push(`warning:${message}`);
			},
		},
		exec: { getExecOutput: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
		fs: { readText: async () => "" },
		runner: { uidGid: "1001:1001" },
	});

	assert.deepEqual(events, [
		"info:hello",
		"group:details",
		"warning:careful",
		"output:status:logged",
	]);
});
