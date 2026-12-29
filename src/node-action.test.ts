import * as assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "vitest";

import { createCli, run } from "./commands";
import { action, githubActionsRunnerImage, runAction, stringOutput } from "./index";

const inspect = action({
	name: "inspect",
	description: "Check the local executor and filesystem.",
	inputs: {},
	outputs: { result: stringOutput({ description: "Observed content." }) },
	run: async ({ exec, fs }) => {
		const version = await exec(process.execPath, ["-p", "process.version"]);
		assert.equal(version.stdout.trim(), process.version);
		assert.match(await fs.readText("package.json"), /@dedalus-labs\/hollywood/);
		return { result: "ok" };
	},
});

test("runAction supplies Node services with just the inputs", async () => {
	assert.deepEqual(await runAction(inspect, { with: {} }), { result: "ok" });
});

test("a partial service injection cannot execute on the host", async () => {
	await assert.rejects(
		// @ts-expect-error JavaScript callers can supply an incomplete set.
		runAction(inspect, { with: {}, fs: { readText: async () => "" } }),
		/provide exec, fs and runner together/,
	);
});

test("run uses the selected TypeScript export and parses typed inputs on the host", async (t) => {
	const dir = await mkdtemp(join(process.cwd(), ".hollywood-node-"));
	t.onTestFinished(() => rm(dir, { force: true, recursive: true }));
	const source = join(dir, "hello.ts");
	await writeFile(source, `
		export const hello = {
			name: "hello", description: "Greet someone.",
			inputs: { count: { kind: "integer" }, label: { kind: "string" } },
			outputs: { greeting: {} },
			run: async ({ input }: { input: { count: number; label: string } }) =>
				({ greeting: (await import("yaml")).parse("name: " + input.label).name + ":" + (input.count + 1) })
		};
		export const other = 42;
	`);
	const output: string[] = [];
	const invoke = async (...args: string[]) => {
		const program = createCli({ writeOut: (text) => output.push(text) });
		for (const command of program.commands) command.exitOverride();
		await program.parseAsync(["run", source, ...args], { from: "user" });
	};
	await invoke("--export", "hello", "--with", "count=2", "--with", "label=a=b");
	assert.deepEqual(output, ["output\tgreeting=a=b:3\n"]);
	await assert.rejects(invoke("--export", "other"), /not a Hollywood action/);
	await assert.rejects(
		invoke("--export", "hello", "--with", "count=1", "--with", "count=2"),
		/Duplicate input/,
	);
	await assert.rejects(invoke("--export", "hello", "--image", "image"), /--image requires --provider/);
});

test("an explicit provider keeps its pinned default image", async () => {
	const program = createCli(
		{ writeOut: () => {} },
		{
			run: async (options) => {
				assert.equal(options.provider, "docker");
				assert.equal(options.image, githubActionsRunnerImage);
			},
		},
	);
	await program.parseAsync(["run", "example.ts", "--export", "hello", "--provider", "docker"], {
		from: "user",
	});
});

test("an unavailable provider never imports the action on the host", async (t) => {
	const workspace = await mkdtemp(join(process.cwd(), ".hollywood-node-"));
	t.onTestFinished(() => rm(workspace, { force: true, recursive: true }));
	await writeFile(join(workspace, "unsafe.ts"), 'throw new Error("host import"); export const x = {};');
	await assert.rejects(
		run({
			provider: "docker",
			image: githubActionsRunnerImage,
			actionRuntime: join(process.cwd(), "src/action-runtime.ts"),
			hostExec: async () => { throw new Error("provider offline"); },
			workspace,
			inputs: [],
			source: "unsafe.ts",
			exportName: "x",
		}, { writeOut: () => {} }),
		/provider offline/,
	);
});
