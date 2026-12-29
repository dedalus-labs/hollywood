import { formatTraceDuration, renderTraceHtml, renderTraceSummary, renderTraceText } from "./trace-report";
import assert from "node:assert/strict";
import { Octokit } from "@octokit/rest";
import { SpanStatusCode } from "@opentelemetry/api";
import { test } from "vitest";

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
	created_at: start,
	status: "completed",
	conclusion: "success",
};
const options = {
	repository: parseGitHubRepository("acme/project"),
	runId: 7,
	attempt: 2,
	token: parseGitHubApiToken("test-token"),
};

const client = (jobs: readonly unknown[], requests: string[] = []): Octokit =>
	new Octokit({
		request: {
			fetch: async (input: string | URL | Request) => {
				const url = new URL(String(input));
				requests.push(url.pathname + url.search);
				const page = Number(url.searchParams.get("page") ?? "1");
				const isJobs = url.pathname.endsWith("/jobs");
				const body = isJobs
					? { total_count: jobs.length, jobs: jobs.slice((page - 1) * 100, page * 100) }
					: run;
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
			},
		},
	});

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
	assert.match(html, /x="500.000"[^>]*width="500.000"/);
});
