import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportWorkflowTrace, writeWorkflowTrace } from "./tracing";
import { formatTraceDuration, renderTraceHtml, renderTraceSummary, renderTraceText } from "./trace-report";
import assert from "node:assert/strict";
import { Octokit } from "@octokit/rest";
import { SpanStatusCode } from "@opentelemetry/api";
import { onTestFinished, test, vi } from "vitest";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { action, runAction } from "./script";
import { nodeExec, nodeFs } from "./local";
import { fileActionTrace, readOperationTraces, type OperationIdentity } from "./operation-trace";

import { parseGitHubApiToken, parseGitHubRepository } from "./github-runner-api";
import { collectWorkflowTrace, WorkflowTraceError } from "./workflow-trace";

const start = "2026-10-14T10:00:00Z";
const end = "2026-10-14T10:00:10Z";
const step = {
	name: "Compile",
	number: 1,
	status: "completed",
	conclusion: "success",
	started_at: start,
	completed_at: end,
};
const job = {
	id: 42,
	name: "Build",
	status: "completed",
	conclusion: "success",
	started_at: start,
	completed_at: end,
	steps: [step],
};
const run = {
	id: 7,
	name: "CI",
	html_url: "https://github.com/acme/project/actions/runs/7",
	run_attempt: 2,
	created_at: "2026-10-14T09:00:00Z",
	run_started_at: start,
	status: "completed",
	conclusion: "success",
};
const options = {
	repository: parseGitHubRepository("acme/project"),
	runId: 7,
	attempt: 2,
	token: parseGitHubApiToken("test-token"),
};

const nativeRecording = async (override: Partial<OperationIdentity> = {}) => {
	const directory = await mkdtemp(join(tmpdir(), "hollywood-operations-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const recording = fileActionTrace(directory, {
		repository: "acme/project", runId: 7, attempt: 2, jobId: 42, stepName: "Compile", ...override,
	});
	let spans: readonly ReadableSpan[] = [];
	await runAction(action({
		name: "Native build", description: "Recording fixture", inputs: {}, outputs: {},
		run: async ({ log, exec, fs }) => {
			await log.group("Compile phase", async () => {
				await fs.readText("package.json");
				await exec(process.execPath, ["--version"]);
			});
			return {};
		},
	}), {
		with: {}, exec: nodeExec, fs: nodeFs, runner: { uidGid: "1001:1001" },
		trace: { ...recording, onEnd: async (recorded) => { spans = recorded; await recording.onEnd(recorded); } },
	});
	const root = spans.at(-1);
	assert.ok(root);
	const timing = {
		started_at: new Date(root.startTime[0] * 1000).toISOString(),
		completed_at: new Date(root.endTime[0] * 1000).toISOString(),
	};
	return { directory, spans, job: { ...job, ...timing, steps: [{ ...step, ...timing }] } };
};

const githubFetch =
	(jobs: readonly unknown[], requests: string[] = [], metadata: unknown = run) =>
	async (input: string | URL | Request): Promise<Response> => {
		const url = new URL(String(input));
		requests.push(url.pathname + url.search);
		const page = Number(url.searchParams.get("page") ?? "1");
		const isJobs = url.pathname.endsWith("/jobs");
		const body = isJobs
			? { total_count: jobs.length, jobs: jobs.slice((page - 1) * 100, page * 100) }
			: metadata;
		const response = new Response(JSON.stringify(body), {
			headers: {
				"content-type": "application/json",
				...(isJobs && page * 100 < jobs.length
					? { link: `<${url.origin}${url.pathname}?page=${page + 1}>; rel="next"` }
					: {}),
			},
		});
		Object.defineProperty(response, "url", { value: url.href });
		return response;
	};

const client = (jobs: readonly unknown[], requests: string[] = []): Octokit =>
	new Octokit({ request: { fetch: githubFetch(jobs, requests) } });

/** Run the report action over `jobs`, with earlier content already in the step summary. */
const publishReport = async (jobs: readonly unknown[]) => {
	const directory = await mkdtemp(join(tmpdir(), "hollywood-report-"));
	const summary = join(directory, "step-summary.md");
	const output = join(directory, "trace");
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		await rm(directory, { recursive: true, force: true });
	});
	await writeFile(summary, earlierSummary);
	vi.stubEnv("GITHUB_TOKEN", "test-token");
	vi.stubEnv("GITHUB_STEP_SUMMARY", summary);
	vi.stubGlobal("fetch", githubFetch(jobs));
	await runAction(reportWorkflowTrace, {
		with: { repository: "acme/project", runId: "7", attempt: "2", output },
		exec: nodeExec,
		fs: nodeFs,
		runner: { uidGid: "1001:1001" },
	});
	const read = (name: string) => readFile(join(output, name), "utf8");
	return {
		published: await readFile(summary, "utf8"),
		summary: await read("summary.md"),
		html: await read("trace.html"),
		text: await read("trace.txt"),
		json: await read("trace.json"),
	};
};

const earlierSummary = "Earlier step output\n";
const occurrences = (value: string, part: string): number => value.split(part).length - 1;

test("workflow traces retain every job across API pages within one attempt", async () => {
	const requests: string[] = [];
	const report = await collectWorkflowTrace(
		options,
		client(
			Array.from({ length: 101 }, (_, index) => ({ ...job, id: index + 1 })),
			requests,
		),
	);
	assert.equal(report.spans.length, 203);
	assert.equal(
		report.spans.filter((span) => span.attributes["hollywood.kind"] === "job").length,
		101,
	);
	assert.ok(requests.every((url) => url.includes("/attempts/2")));
	assert.ok(requests.some((url) => url.includes("page=2")));
	assert.equal(new Set(report.spans.map((span) => span.spanContext().traceId)).size, 1);
});

test("a partial rerun excludes reused jobs, their results and their steps across pages", async () => {
	const earlier = { started_at: "2026-10-14T09:50:00Z", completed_at: "2026-10-14T09:51:00Z" };
	const reused = Array.from({ length: 100 }, (_, id) => ({
		...job,
		...earlier,
		id: id + 100,
		created_at: start,
		run_attempt: 2,
		conclusion: "failure",
		steps: [{ ...step, ...earlier, name: "Previous step" }],
	}));
	const skipped = { ...job, id: 44, conclusion: "skipped", completed_at: earlier.completed_at, steps: [] };
	const report = await collectWorkflowTrace(options, client([...reused, skipped, job]));
	assert.deepEqual(report.spans.map((span) => span.name).sort(), ["Build", "CI", "Compile"]);
	const root = report.spans.find((span) => span.name === "CI");
	assert.equal(root?.attributes["hollywood.result"], "success");
	assert.deepEqual(root?.duration, [10, 0]);
	await assert.rejects(collectWorkflowTrace(options, client(reused)), /No workload jobs/);
	await assert.rejects(
		collectWorkflowTrace({ ...options, excludeJobId: 100 }, client([...reused, job])),
		/absent/,
	);
});

test("a rerun keeps zero-duration work exactly at the attempt boundary", async () => {
	const instant = { ...job, completed_at: start, steps: [] };
	const report = await collectWorkflowTrace(options, client([instant]));
	assert.equal(report.spans.length, 2);
	assert.ok(report.spans.every((span) => span.attributes["hollywood.timing.available"] === true));
});

test("only reruns require an attempt start time", async () => {
	const metadata = { ...run, run_started_at: undefined };
	const fetch = githubFetch([job], [], metadata);
	const api = new Octokit({ request: { fetch } });
	await assert.rejects(collectWorkflowTrace(options, api), /run_started_at/);
	const first = await collectWorkflowTrace({ ...options, attempt: 1 }, api);
	assert.equal(first.spans.length, 3);
});

test("parallel spans preserve recorded intervals and parent relationships", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([
			job,
			{
				...job,
				id: 43,
				name: "Test",
				started_at: "2026-10-14T10:00:05Z",
				steps: [{ ...step, started_at: "2026-10-14T10:00:05Z" }],
			},
		]),
	);
	const root = report.spans.find((span) => span.attributes["hollywood.kind"] === "workflow");
	const jobs = report.spans.filter((span) => span.attributes["hollywood.kind"] === "job");
	assert.deepEqual(root?.duration, [10, 0]);
	assert.deepEqual(
		jobs.map((span) => span.duration),
		[
			[10, 0],
			[5, 0],
		],
	);
	assert.ok(jobs.every((span) => span.parentSpanContext?.spanId === root?.spanContext().spanId));
});

test("a job that fails to start marks the workflow as failed", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([{ ...job, conclusion: "startup_failure", steps: [] }]),
	);
	const root = report.spans.find((span) => span.attributes["hollywood.kind"] === "workflow");
	assert.equal(root?.attributes["hollywood.result"], "failure");
	assert.equal(root?.status.code, SpanStatusCode.ERROR);
});

test("unmeasured and failed steps differ from successful zero-duration work", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([
			{
				...job,
				steps: [
					{ ...step, name: "Failed", conclusion: "failure" },
					{ ...step, name: "Skipped", conclusion: "skipped", started_at: end, completed_at: start },
					{ ...step, name: "Fast", completed_at: start },
				],
			},
		]),
	);
	assert.equal(
		report.spans.find((span) => span.name === "Failed")?.status.code,
		SpanStatusCode.ERROR,
	);
	assert.equal(
		report.spans.find((span) => span.name === "Skipped")?.attributes["hollywood.timing.available"],
		false,
	);
	assert.equal(
		report.spans.find((span) => span.name === "Fast")?.attributes["hollywood.timing.available"],
		true,
	);
});

test("only an explicitly identified reporting job may be incomplete", async () => {
	const jobs = [job, { ...job, id: 99, name: "Trace", status: "in_progress" }];
	await assert.rejects(collectWorkflowTrace(options, client(jobs)), WorkflowTraceError);
	await assert.rejects(
		collectWorkflowTrace({ ...options, excludeJobId: 123 }, client(jobs)),
		/absent/,
	);
	const report = await collectWorkflowTrace({ ...options, excludeJobId: 99 }, client(jobs));
	assert.equal(
		report.spans.filter((span) => span.attributes["hollywood.kind"] === "job").length,
		1,
	);
});

test("invalid timing data fails before a misleading report can be emitted", async () => {
	for (const completed_at of ["invalid", "2026-10-14T09:59:00Z"]) {
		await assert.rejects(
			collectWorkflowTrace(options, client([{ ...job, completed_at }])),
			WorkflowTraceError,
		);
	}
});

test("jobs cancelled before starting are unmeasured and leave sibling timings intact", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([
			job,
			{
				...job,
				id: 43,
				name: "Never started",
				conclusion: "cancelled",
				started_at: "2026-10-14T10:00:31Z",
				completed_at: "2026-10-14T10:00:30Z",
				steps: [],
			},
		]),
	);
	const find = (name: string) => report.spans.find((span) => span.name === name);
	assert.equal(find("Never started")?.attributes["hollywood.timing.available"], false);
	assert.equal(find("Never started")?.attributes["hollywood.result"], "cancelled");
	assert.match(renderTraceSummary(report), /cancelled/);
	assert.deepEqual(find("Never started")?.duration, [0, 0]);
	for (const name of ["CI", "Build", "Compile"]) {
		assert.equal(find(name)?.attributes["hollywood.timing.available"], true);
		assert.deepEqual(find(name)?.duration, [10, 0]);
	}
	assert.match(renderTraceText(report), /Never started\s+Unmeasured\s+cancelled/);
	assert.match(renderTraceSummary(report), /Never started<\/b> \(Unmeasured\)/);
	assert.match(renderTraceHtml(report), /No timing recorded/);
});

test("cancelled work keeps every valid interval and drops only the inverted one", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([
			{
				...job,
				conclusion: "cancelled",
				steps: [
					{ ...step, completed_at: "2026-10-14T10:00:04Z" },
					{ ...step, name: "Interrupted", number: 2, conclusion: "cancelled", started_at: "2026-10-14T10:00:04Z" },
					{ ...step, name: "Never started", number: 3, conclusion: "cancelled", started_at: end, completed_at: "2026-10-14T10:00:09Z" },
				],
			},
		]),
	);
	assert.deepEqual(
		["Build", "Compile", "Interrupted", "Never started"].map((name) => {
			const span = report.spans.find((candidate) => candidate.name === name);
			return [name, span?.attributes["hollywood.timing.available"], span?.duration];
		}),
		[
			["Build", true, [10, 0]],
			["Compile", true, [4, 0]],
			["Interrupted", true, [6, 0]],
			["Never started", false, [0, 0]],
		],
	);
});

test("inverted intervals stay malformed unless the work itself was cancelled", async () => {
	const inverted = { started_at: end, completed_at: start };
	for (const conclusion of ["success", "failure", "timed_out", "neutral", null]) {
		await assert.rejects(
			collectWorkflowTrace(options, client([{ ...job, ...inverted, conclusion }])),
			/completion precedes its start/,
		);
		await assert.rejects(
			collectWorkflowTrace(
				options,
				client([{ ...job, conclusion: "cancelled", steps: [{ ...step, ...inverted, conclusion }] }]),
			),
			/completion precedes its start/,
		);
	}
	await assert.rejects(
		collectWorkflowTrace(
			options,
			client([{ ...job, conclusion: "cancelled", completed_at: "invalid" }]),
		),
		/Invalid GitHub timestamp/,
	);
});

test("measured children set the window when parent timing is unavailable", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([{ ...job, started_at: null, completed_at: null }]),
	);
	assert.deepEqual(
		report.spans.find((span) => span.attributes["hollywood.kind"] === "workflow")?.duration,
		[10, 0],
	);
	assert.equal(
		report.spans.find((span) => span.name === "Build")?.attributes["hollywood.timing.available"],
		false,
	);
});

test("an entirely skipped workload has no measured window", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([{ ...job, conclusion: "skipped", started_at: end, completed_at: start, steps: [] }]),
	);
	assert.ok(report.spans.every((span) => span.attributes["hollywood.timing.available"] === false));
});

test("rounded durations carry into seconds and minutes", () => {
	assert.deepEqual(
		[999.9, 59_994, 59_999, 119_949, 119_999].map(formatTraceDuration),
		["1.00 s", "59.99 s", "1m 0.0s", "1m 59.9s", "2m 0.0s"],
	);
});

test("workflow and span names stay on one terminal line", async () => {
	const name = "Build\nCI\u001b[31m";
	const report = await collectWorkflowTrace(options, client([{ ...job, name }]));
	const text = renderTraceText({ ...report, name });
	assert.equal(text.split("\n")[0], "Hollywood / Build CI [31m / attempt 2");
	assert.ok(!text.includes(name));
});

test("summary and terminal views retain unmeasured and failed operations", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([
			{
				...job,
				steps: [
					{ ...step, name: "Failed", conclusion: "failure" },
					{ ...step, name: "Skipped", conclusion: "skipped", started_at: null, completed_at: null },
				],
			},
		]),
	);
	assert.match(renderTraceSummary(report), /Unmeasured/);
	assert.match(renderTraceSummary(report), /🔴/);
	assert.match(renderTraceText(report), /Failed\s+10.00 s\s+failure/);
	assert.match(renderTraceText(report), /Skipped\s+Unmeasured\s+skipped/);
});

test("summary names cannot inject active HTML", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([{ ...job, name: '<img src=x onerror="alert(1)">' }]),
	);
	assert.doesNotMatch(renderTraceSummary(report), /<img src=x/);
	assert.match(renderTraceSummary(report), /&lt;img/);
});

test("offline HTML keeps span names inert and recorded intervals proportional", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([
			{
				...job,
				name: '</script><img src=x onerror="alert(1)">',
				steps: [{ ...step, started_at: "2026-10-14T10:00:05Z" }],
			},
		]),
	);
	const html = renderTraceHtml(report);
	assert.doesNotMatch(html, /<img src=x/);
	assert.match(html, /&lt;\/script&gt;&lt;img/);
	assert.match(html, /x="500.000000"[^>]*width="500.000"/);
});

test("a report over the summary limit keeps complete files and publishes a valid short summary", async () => {
	const steps = Array.from({ length: 18 }, (_, index) => ({
		...step,
		name: `Step ${index + 1}`,
		number: index + 1,
	}));
	const jobs = Array.from({ length: 256 }, (_, index) => ({
		...job,
		id: index + 1,
		name: `Shard ${index + 1}`,
		conclusion: index === 255 ? "failure" : "success",
		steps,
	}));
	const spanCount = 1 + 256 + 256 * 18;
	const report = await publishReport(jobs);

	assert.ok(Buffer.byteLength(report.summary) > 1_048_576);
	assert.equal(occurrences(report.summary, "<tr><td>"), spanCount - 1);
	assert.equal(occurrences(report.html, 'class="node"'), spanCount);
	assert.equal(occurrences(report.text, "Step "), 256 * 18);
	assert.equal(JSON.parse(report.json).resourceSpans[0].scopeSpans[0].spans.length, spanCount);

	assert.ok(Buffer.byteLength(report.published) <= 1_048_576);
	assert.ok(report.published.startsWith(`${earlierSummary}<h2>`));
	assert.match(report.published, /shortened to fit/);
	for (const tag of ["details", "table", "tr"])
		assert.equal(occurrences(report.published, `<${tag}>`), occurrences(report.published, `</${tag}>`));
	assert.equal(occurrences(report.published, "<details>"), 256);
	const failure = report.published.slice(report.published.indexOf("<b>Shard 256</b>"));
	assert.equal(occurrences(failure, "<tr><td>"), 19);
});

test("a report within the summary limit is published unchanged", async () => {
	const report = await publishReport([job]);
	assert.equal(report.published, earlierSummary + report.summary);
});

test("a shortened summary never exceeds its limit", async () => {
	const report = await collectWorkflowTrace(
		options,
		client([job, { ...job, id: 43, name: "Prüfung", steps: Array(40).fill(step) }]),
	);
	const complete = renderTraceSummary(report);
	const size = Buffer.byteLength(complete);
	assert.equal(renderTraceSummary(report, size), complete);
	for (let limit = size - 1; limit > 400; limit -= 97) {
		const summary = renderTraceSummary(report, limit);
		assert.ok(Buffer.byteLength(summary) <= limit);
		assert.match(summary, /shortened to fit/);
	}
	assert.throws(() => renderTraceSummary(report, 100), WorkflowTraceError);
});

test("trace files include standard OTLP IDs and timestamps", async () => {
	const report = await collectWorkflowTrace(options, client([job]));
	const directory = await mkdtemp(join(tmpdir(), "hollywood-trace-"));
	await writeWorkflowTrace(report, directory);
	const json = JSON.parse(await readFile(join(directory, "trace.json"), "utf8"));
	const spans = json.resourceSpans[0].scopeSpans[0].spans;
	assert.equal(spans.length, 3);
	assert.ok(spans.every((span: { traceId: string }) => /^[a-f0-9]{32}$/.test(span.traceId)));
	assert.ok(
		spans.every(
			(span: { startTimeUnixNano: string }) =>
				BigInt(span.startTimeUnixNano) === BigInt(Date.parse(start)) * 1_000_000n,
		),
	);
	assert.match(
		await readFile(join(directory, "trace.html"), "utf8"),
		/<title>CI \/ Hollywood trace<\/title>/,
	);
});

test("native operations attach to their exact step with nanosecond intervals", async () => {
	const native = await nativeRecording();
	const report = await collectWorkflowTrace({ ...options, operations: native.directory }, client([native.job]));
	assert.equal(report.spans.length, 7);
	assert.equal(new Set(report.spans.map((span) => span.spanContext().traceId)).size, 1);
	for (const original of native.spans) {
		const attached = report.spans.find((span) => span.links[0]?.context.spanId === original.spanContext().spanId);
		assert.ok(attached);
		assert.deepEqual(attached.startTime, original.startTime);
		assert.deepEqual(attached.endTime, original.endTime);
	}
	const root = report.spans.find((span) => span.name === "Native build");
	const parent = report.spans.find((span) => span.spanContext().spanId === root?.parentSpanContext?.spanId);
	assert.equal(parent?.attributes["github.step.number"], 1);
	assert.match(renderTraceText(report), /Compile phase/);
	assert.match(renderTraceSummary(report), /Compile phase/);
	assert.match(renderTraceHtml(report), /Compile phase/);
});

for (const mismatch of [{ attempt: 3 }, { runId: 8 }, { repository: "acme/another" }]) {
	test(`operation identity rejects ${JSON.stringify(mismatch)}`, async () => {
		const native = await nativeRecording(mismatch);
		await assert.rejects(collectWorkflowTrace({ ...options, operations: native.directory }, client([native.job])),
			/different repository, run, or attempt/);
	});
}

test("operation attachment rejects absent or duplicate step names", async () => {
	const native = await nativeRecording();
	for (const steps of [[], [step, { ...step, number: 2 }]]) {
		await assert.rejects(collectWorkflowTrace({ ...options, operations: native.directory }, client([{ ...job, steps }])),
			/match exactly one/);
	}
	await assert.rejects(collectWorkflowTrace({ ...options, operations: native.directory }, client([{ ...job, id: 43 }])),
		/match exactly one/);
});

test("duplicate operation recordings cannot attach to one step", async () => {
	const native = await nativeRecording();
	const [file] = await readdir(native.directory);
	assert.ok(file);
	await writeFile(join(native.directory, "duplicate.otlp.json"), await readFile(join(native.directory, file)));
	await assert.rejects(collectWorkflowTrace({ ...options, operations: native.directory }, client([native.job])),
		/Multiple operation traces/);
});

test("operation files reject missing parents, cycles, mixed IDs, duplicate IDs, and invalid times", async () => {
	const native = await nativeRecording();
	const [file] = await readdir(native.directory);
	assert.ok(file);
	const path = join(native.directory, file);
	const original = await readFile(path, "utf8");
	type WireSpan = { spanId: string; parentSpanId?: string; traceId: string; endTimeUnixNano: string };
	const mutations: ((span: WireSpan) => void)[] = [
		(span) => { span.parentSpanId = "f".repeat(16); },
		(span) => { span.parentSpanId = span.spanId; },
		(span) => { span.traceId = "f".repeat(32); },
		(span) => { span.endTimeUnixNano = "1"; },
	];
	for (const mutate of mutations) {
		const document: { resourceSpans: { scopeSpans: { spans: WireSpan[] }[] }[] } = JSON.parse(original);
		const spans = document.resourceSpans[0]?.scopeSpans[0]?.spans;
		const span = spans?.[0];
		assert.ok(span);
		mutate(span);
		await writeFile(path, JSON.stringify(document));
		await assert.rejects(readOperationTraces(native.directory));
	}
	const document: { resourceSpans: { scopeSpans: { spans: WireSpan[] }[] }[] } = JSON.parse(original);
	const spans = document.resourceSpans[0]?.scopeSpans[0]?.spans;
	assert.ok(spans?.[0]);
	spans.push(spans[0]);
	await writeFile(path, JSON.stringify(document));
	await assert.rejects(readOperationTraces(native.directory), /unique span IDs/);
});

test("requesting operation files from an empty directory fails explicitly", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hollywood-empty-operations-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	await assert.rejects(readOperationTraces(directory), /No operation traces/);
});
