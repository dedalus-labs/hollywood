import { AsyncLocalStorage } from "node:async_hooks";
import { basename } from "node:path";
import {
	ROOT_CONTEXT, SpanStatusCode, trace,
	type Attributes, type Context, type Span,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { hrTime } from "@opentelemetry/core";
import {
	AlwaysOnSampler, InMemorySpanExporter, SimpleSpanProcessor, TracerProvider,
	type ReadableSpan,
} from "@opentelemetry/sdk-trace";

import { ActionTraceExportError, type ScriptActionServices } from "./script";

/** Export one action's completed span tree, including partial work on failure. */
export type ActionTraceOptions = Readonly<{
	onEnd: (spans: readonly ReadableSpan[]) => Promise<void>;
	/** Non-secret identity attributes for the root action. */
	attributes?: Attributes;
}>;

export class ActionTraceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ActionTraceError";
	}
}

/** A private async context keeps concurrent actions independent of global telemetry. */
class TraceRecorder {
	/** Maps each action to its innermost open operation on the current async path. */
	readonly contexts = new AsyncLocalStorage<ReadonlyMap<ActionTracer, Context>>();
	readonly #exporter = new InMemorySpanExporter();
	readonly #provider = new TracerProvider({
		sampler: new AlwaysOnSampler(),
		resource: resourceFromAttributes({ "service.name": "hollywood" }),
		spanProcessors: [new SimpleSpanProcessor({ exporter: this.#exporter })],
	});
	readonly tracer = this.#provider.getTracer("@dedalus-labs/hollywood/runtime");
	closed = false;

	async finish(onEnd: ActionTraceOptions["onEnd"]): Promise<void> {
		try {
			await this.#provider.forceFlush();
			await onEnd([...this.#exporter.getFinishedSpans()]);
		} finally {
			this.contexts.disable();
			await this.#provider.shutdown();
		}
	}
}

/** Owns every operation started through one action's services, whatever async path starts it. */
export class ActionTracer {
	/** Unfinished operations of this action and of the actions it called. */
	readonly #pending = new Set<Span>();
	readonly #recorder: TraceRecorder;
	readonly #context: Context;
	readonly #parent: ActionTracer | undefined;
	#returned = false;

	constructor(recorder: TraceRecorder, context: Context = ROOT_CONTEXT, parent?: ActionTracer) {
		this.#recorder = recorder;
		this.#context = context;
		this.#parent = parent;
	}

	/** Run an action that must finish its own operations. The outermost one closes the trace. */
	action<Value>(
		name: string,
		run: (action: ActionTracer) => Promise<Value>,
		attributes?: Attributes,
	): Promise<Value> {
		return this.#record("action", name, async (_, context) => {
			const action = new ActionTracer(this.#recorder, context, this);
			try {
				const value = await run(action);
				if (action.#pending.size > 0)
					throw new ActionTraceError("Action returned with unfinished operations.");
				return value;
			} finally {
				action.#returned = true;
				if (this.#parent === undefined) action.#close();
			}
		}, attributes);
	}

	/** Run an operation that parents this action's later operations on the same async path. */
	run<Value>(
		kind: "command" | "file" | "group",
		name: string,
		run: (span: Span) => Promise<Value>,
	): Promise<Value> {
		const { contexts } = this.#recorder;
		return this.#record(kind, name, (span, context) =>
			contexts.run(new Map(contexts.getStore()).set(this, context), () => run(span)));
	}

	#start(span: Span): void {
		this.#pending.add(span);
		if (this.#parent !== undefined) this.#parent.#start(span);
	}

	#finish(span: Span): void {
		this.#pending.delete(span);
		if (this.#parent !== undefined) this.#parent.#finish(span);
	}

	#close(): void {
		this.#recorder.closed = true;
		const end = hrTime();
		for (const span of this.#pending) {
			span.setAttributes({ "hollywood.result": "unfinished", "hollywood.timing.partial": true });
			span.end(end);
		}
	}

	async #record<Value>(
		kind: "action" | "command" | "file" | "group",
		name: string,
		run: (span: Span, context: Context) => Promise<Value>,
		attributes: Attributes = {},
	): Promise<Value> {
		if (this.#returned || this.#recorder.closed) throw new ActionTraceError("Action trace is closed.");
		const parent = this.#recorder.contexts.getStore()?.get(this) ?? this.#context;
		// One monotonic clock avoids per-span wall-clock rounding at parent boundaries.
		const span = this.#recorder.tracer.startSpan(name, { startTime: hrTime(), attributes: {
			...attributes,
			"hollywood.kind": kind,
			"hollywood.timing.available": true,
		} }, parent);
		this.#start(span);
		try {
			const value = await run(span, trace.setSpan(parent, span));
			if (span.isRecording()) span.setAttribute("hollywood.result", "success");
			return value;
		} catch (error) {
			if (span.isRecording()) {
				span.setStatus({ code: SpanStatusCode.ERROR });
				span.setAttribute("hollywood.result", "failure");
				span.setAttribute("error.type", error instanceof Error ? error.name : typeof error);
			}
			throw error;
		} finally {
			if (span.isRecording()) span.end(hrTime());
			this.#finish(span);
		}
	}

	services(services: ScriptActionServices): ScriptActionServices {
		return {
			...services,
			exec: (file, args, options) => this.run("command", basename(file), async (span) => {
				const result = await services.exec(file, args, options);
				if (span.isRecording()) span.setAttribute("process.exit.code", result.exitCode);
				return result;
			}),
			fs: { readText: (path) => this.run("file", "Read file", () => services.fs.readText(path)) },
			log: {
				info: (message) => services.log.info(message),
				warning: (message) => services.log.warning(message),
				group: (name, run) => this.run("group", name, () => services.log.group(name, run)),
			},
		};
	}
}

export const traceAction = async <Value>(
	name: string,
	options: ActionTraceOptions,
	run: (action: ActionTracer) => Promise<Value>,
): Promise<Value> => {
	const recorder = new TraceRecorder();
	let result: { ok: true; value: Value } | { ok: false; error: unknown };
	try {
		result = { ok: true, value: await new ActionTracer(recorder).action(name, run, options.attributes) };
	} catch (error) {
		result = { ok: false, error };
	}
	try {
		await recorder.finish(options.onEnd);
	} catch (error) {
		if (!result.ok)
			throw new ActionTraceExportError([result.error, error], "Action failed and its trace could not be exported.");
		throw error;
	}
	if (!result.ok) throw result.error;
	return result.value;
};
