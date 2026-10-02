/**
 * Focus rebuilds replay `activeToolExecutionUpdates()` to restore a live task board (#10446).
 * Snapshots stay cached until the overall call ends (a settled async subset of a mixed call, or the
 * terminal frame of an already-returned background call); session transitions clear them all.
 */
import { expect, it } from "bun:test";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import { useSessionHarness } from "./helpers/agent-session-9";

type State = "running" | "completed" | "failed";
const h = useSessionHarness();

const result = (state: State) => ({
	content: [{ type: "text" as const, text: `Task ${state}` }],
	details: { async: { state, jobId: "job-1", type: "task" } },
});
const taskUpdate = (state: State, toolCallId = "task-1"): AgentEvent => ({
	type: "tool_execution_update",
	toolCallId,
	toolName: "task",
	args: {},
	partialResult: result(state),
});
const taskEnd = (state: State, toolCallId = "task-1"): AgentEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName: "task",
	result: result(state),
});

function setup() {
	const { session } = h.create({ settings: {}, agentId: "Main" });
	const emit = (...events: AgentEvent[]) => {
		for (const event of events) session.agent.emitExternalEvent(event);
	};
	const cachedIds = () => session.activeToolExecutionUpdates().map(event => event.toolCallId);
	return { session, emit, cachedIds };
}

it("retains a settled async subset until its mixed task call ends", () => {
	const { emit, cachedIds } = setup();
	emit(taskUpdate("running"), taskUpdate("completed"));
	expect(cachedIds()).toEqual(["task-1"]);
	emit(taskEnd("completed"));
	expect(cachedIds()).toEqual([]);
});

it("retains a terminal background snapshot after the original task call returned", () => {
	const { emit, cachedIds } = setup();
	emit(taskEnd("running"), taskUpdate("completed"));
	expect(cachedIds()).toEqual(["task-1"]);
});

it("clears snapshots across a new session", async () => {
	const { session, emit, cachedIds } = setup();
	emit(taskUpdate("running", "cached-call"), taskEnd("running", "returned-call"));
	expect(cachedIds()).toHaveLength(1);

	expect(await session.newSession()).toBe(true);
	expect(cachedIds()).toEqual([]);

	emit(taskUpdate("completed", "returned-call"));
	expect(cachedIds()).toEqual(["returned-call"]);
});

describe("AgentSession.activeToolExecutionStarts cache lifecycle", () => {
	let session: AgentSession;
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		if (session) await session.dispose();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	async function makeSession(): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		return new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: "Main",
		});
	}

	it("caches tool_execution_start until tool_execution_end", async () => {
		session = await makeSession();

		session.agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "call-1",
			toolName: "bash",
			args: { command: "sleep 10" },
		});
		expect(session.activeToolExecutionStarts().map(event => event.toolCallId)).toEqual(["call-1"]);

		session.agent.emitExternalEvent(taskEnd("completed", "call-1"));
		expect(session.activeToolExecutionStarts()).toHaveLength(0);
	});

	it("clears cached starts across a new session", async () => {
		session = await makeSession();

		session.agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "call-1",
			toolName: "bash",
			args: { command: "sleep 10" },
		});
		expect(session.activeToolExecutionStarts()).toHaveLength(1);

		expect(await session.newSession()).toBe(true);
		expect(session.activeToolExecutionStarts()).toHaveLength(0);
	});
});
