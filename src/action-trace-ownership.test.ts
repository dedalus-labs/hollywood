import * as assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "vitest";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";

import { action, runAction, type ScriptActionContext } from "./script";

type Run = (context: ScriptActionContext<{}>) => Promise<{}>;

const define = (name: string, run: Run) =>
	action({ name, description: "Ownership fixture", inputs: {}, outputs: {}, run });

const barrier = () => {
	let release = () => {};
	const promise = new Promise<void>((resolve) => { release = resolve; });
	return { promise, release };
};

const record = (run: Run, readText = async () => "contents") => {
	const spans: ReadableSpan[] = [];
	const done = runAction(define("Parent", run), {
		with: {},
		exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
		fs: { readText },
		runner: { uidGid: "1001:1001" },
		trace: { onEnd: async (recorded) => { spans.push(...recorded); } },
	});
	return { done, spans };
};

/** Describe each span as "parent > name: result", with "-" for a root. */
const tree = (spans: readonly ReadableSpan[]) => spans.map((span) => {
	const parent = spans.find((other) => other.spanContext().spanId === span.parentSpanContext?.spanId);
	return `${parent?.name ?? "-"} > ${span.name}: ${span.attributes["hollywood.result"]}`;
}).sort();

/** Read when the emitter fires, in whatever async context fires it. */
const readOn = (events: EventEmitter, { fs }: ScriptActionContext<{}>) =>
	new Promise<string>((resolve, reject) => {
		events.once("change", () => { fs.readText("notes.txt").then(resolve, reject); });
	});

test("a read started by an external event belongs to the root action", async () => {
	const events = new EventEmitter();
	const ready = once(events, "ready");
	const { done, spans } = record(async (context) => {
		const read = readOn(events, context);
		events.emit("ready");
		await read;
		await context.exec("tool", []);
		return {};
	});
	await ready;
	events.emit("change");
	await done;
	assert.deepEqual(tree(spans), [
		"- > Parent: success", "Parent > Read file: success", "Parent > tool: success",
	]);
});

test("a read started by an external event belongs to the nested action that listened", async () => {
	const events = new EventEmitter();
	const ready = once(events, "ready");
	const { done, spans } = record(async ({ call }) => {
		await call(define("Child", async (context) => {
			const read = readOn(events, context);
			events.emit("ready");
			await read;
			return {};
		}), {});
		return {};
	});
	await ready;
	events.emit("change");
	await done;
	assert.deepEqual(tree(spans), [
		"- > Parent: success", "Child > Read file: success", "Parent > Child: success",
	]);
});

test("a nested action that fires an event does not own the listener's read", async () => {
	const events = new EventEmitter();
	const gate = barrier();
	const { done, spans } = record(async (context) => {
		const read = readOn(events, context);
		await context.call(define("Child", async () => { events.emit("change"); return {}; }), {});
		gate.release();
		await read;
		return {};
	}, async () => { await gate.promise; return "contents"; });
	await done;
	assert.deepEqual(tree(spans), [
		"- > Parent: success", "Parent > Child: success", "Parent > Read file: success",
	]);
});

test("a nested action cannot return before its group, even when the parent waits", async () => {
	const gate = barrier();
	let group: Promise<void> = Promise.resolve();
	const { done, spans } = record(async ({ call }) => {
		try {
			return await call(define("Child", async ({ log }) => {
				group = log.group("Work", () => gate.promise);
				return {};
			}), {});
		} finally {
			gate.release();
			await group;
		}
	});
	await assert.rejects(done, /Action returned with unfinished operations/);
	assert.deepEqual(tree(spans), [
		"- > Parent: failure", "Child > Work: success", "Parent > Child: failure",
	]);
});

test("a nested action owns operations left running by its finished group", async () => {
	const gate = barrier();
	let read: Promise<string> = Promise.resolve("");
	const { done, spans } = record(async ({ call }) => {
		await assert.rejects(call(define("Child", async ({ fs, log }) => {
			await log.group("Work", async () => { read = fs.readText("notes.txt"); });
			return {};
		}), {}), /Action returned with unfinished operations/);
		gate.release();
		await read;
		return {};
	}, async () => { await gate.promise; return "contents"; });
	await done;
	assert.deepEqual(tree(spans), [
		"- > Parent: success", "Child > Work: success", "Parent > Child: failure", "Work > Read file: success",
	]);
});

test("a nested action that returned starts nothing more while its parent runs", async () => {
	const events = new EventEmitter();
	let reads = 0;
	const { done, spans } = record(async ({ call, fs }) => {
		let late: Promise<string> = Promise.resolve("");
		await call(define("Child", async (context) => { late = readOn(events, context); return {}; }), {});
		events.emit("change");
		await assert.rejects(late, /Action trace is closed/);
		assert.equal(reads, 0);
		await fs.readText("notes.txt");
		return {};
	}, async () => { reads += 1; return "contents"; });
	await done;
	assert.equal(reads, 1);
	assert.deepEqual(tree(spans), [
		"- > Parent: success", "Parent > Child: success", "Parent > Read file: success",
	]);
});
