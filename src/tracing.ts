import { mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";

import { parseGitHubApiToken, parseGitHubRepository } from "./github-runner-api";
import { action, integerInput, pathInput, stringInput } from "./script";
import { collectWorkflowTrace, WorkflowTraceError, type WorkflowTrace } from "./workflow-trace";
import { renderTraceHtml, renderTraceSummary, renderTraceText } from "./trace-report";

export { collectWorkflowTrace, WorkflowTraceError } from "./workflow-trace";
export type { WorkflowTrace, WorkflowTraceOptions } from "./workflow-trace";
export { renderTraceHtml, renderTraceSummary, renderTraceText } from "./trace-report";
export type { ActionTraceOptions } from "./action-trace";
export { ActionTraceError } from "./action-trace";
export { fileActionTrace } from "./operation-trace";
export type { OperationIdentity } from "./operation-trace";

/** Write an offline explorer, GitHub summary, text cascade, and standard OTLP JSON. */
export const writeWorkflowTrace = async (
	report: WorkflowTrace,
	directory: string,
): Promise<void> => {
	const json = JsonTraceSerializer.serializeRequest([...report.spans]);
	if (json === undefined)
		throw new WorkflowTraceError("OpenTelemetry could not serialize the trace.");
	await mkdir(directory, { recursive: true });
	await Promise.all([
		writeFile(join(directory, "trace.html"), renderTraceHtml(report)),
		writeFile(join(directory, "summary.md"), renderTraceSummary(report)),
		writeFile(join(directory, "trace.txt"), renderTraceText(report)),
		writeFile(join(directory, "trace.json"), json),
	]);
};

/** GitHub discards a step's whole summary when its file is larger than this. */
const stepSummaryLimit = 1_048_576;

/** Append the summary to a GitHub step summary file, shortened to the space left in it. */
export const appendTraceSummary = async (report: WorkflowTrace, path: string): Promise<void> => {
	const file = await open(path, "a");
	try {
		const { size } = await file.stat();
		await file.appendFile(renderTraceSummary(report, stepSummaryLimit - size));
	} finally {
		await file.close();
	}
};

export const reportWorkflowTrace = action({
	name: "Report workflow trace",
	description: "Collect workflow spans and render an offline trace explorer.",
	localActionPath: "hollywood-trace",
	inputs: {
		repository: stringInput({ description: "GitHub OWNER/REPOSITORY." }),
		runId: integerInput({ description: "Workflow run ID." }),
		attempt: integerInput({ description: "Workflow attempt number." }),
		excludeJobId: integerInput({
			description: "Reporter job ID to exclude. Zero includes every job.",
			default: "0",
		}),
		output: pathInput({
			description: "Directory for trace artifacts.",
			default: ".hollywood/trace",
		}),
		operations: pathInput({ description: "Downloaded native operation trace directory.", default: "" }),
	},
	outputs: {},
	run: async ({ input, log }) => {
		const token = process.env["GITHUB_TOKEN"];
		const summary = process.env["GITHUB_STEP_SUMMARY"];
		if (token === undefined || summary === undefined)
			throw new WorkflowTraceError("GITHUB_TOKEN and GITHUB_STEP_SUMMARY are required.");
		const report = await collectWorkflowTrace({
			repository: parseGitHubRepository(input.repository),
			token: parseGitHubApiToken(token),
			runId: input.runId,
			attempt: input.attempt,
			...(input.excludeJobId === 0 ? {} : { excludeJobId: input.excludeJobId }),
			...(input.operations === "" ? {} : { operations: input.operations }),
		});
		await writeWorkflowTrace(report, input.output);
		await appendTraceSummary(report, summary);
		log.info(renderTraceText(report));
		return {};
	},
});
