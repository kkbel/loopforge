export const HARNESS_STATES = [
  "prepare",
  "acquire_resources",
  "build_candidate",
  "launch_runtime",
  "seed_or_restore_session",
  "navigate",
  "act",
  "observe",
  "assert",
  "collect_evidence",
  "verdict",
  "archive",
  "finalize",
  "classify",
  "repair_candidate",
  "retry",
  "stop_with_unavailable",
] as const;

export type HarnessState = (typeof HARNESS_STATES)[number];
export type TerminalState = "finalize" | "stop_with_unavailable";

export type HarnessErrorCode =
  | "INVALID_STATE_TRANSITION"
  | "BUDGET_EXCEEDED"
  | "CANCELLED"
  | "INVALID_CHECKPOINT"
  | "HANDLER_MISSING"
  | "RUN_FAILED";

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: HarnessErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
    this.details = details;
  }
}

export interface RunBudget {
  maxSteps: number;
  maxIterations: number;
  stepsUsed: number;
  iterationsUsed: number;
}

export interface CancellationState {
  cancelled: boolean;
  reason?: string;
}

export interface MachineSnapshot<Context extends Record<string, unknown>> {
  state: HarnessState;
  context: Context;
  history: HarnessState[];
  budget: RunBudget;
  cancellation: CancellationState;
}

export interface StepResult<Context extends Record<string, unknown>> {
  next?: HarnessState;
  patch?: Partial<Context>;
  /** Set true when the step cannot run in the current environment. */
  unavailable?: boolean;
  result?: unknown;
}

export interface StepInput<Context extends Record<string, unknown>> {
  state: HarnessState;
  snapshot: Readonly<MachineSnapshot<Context>>;
  signal: AbortSignal;
}

export type StepHandler<Context extends Record<string, unknown>> = (
  input: StepInput<Context>,
) => StepResult<Context> | Promise<StepResult<Context>>;

export type StepHandlers<Context extends Record<string, unknown>> = Partial<
  Record<HarnessState, StepHandler<Context>>
>;

export interface RunResult<Context extends Record<string, unknown>> {
  snapshot: MachineSnapshot<Context>;
  outputs: unknown[];
}

const TRANSITIONS: Record<HarnessState, readonly HarnessState[]> = {
  prepare: ["acquire_resources"],
  acquire_resources: ["build_candidate"],
  build_candidate: ["launch_runtime"],
  launch_runtime: ["seed_or_restore_session"],
  seed_or_restore_session: ["navigate"],
  navigate: ["act"],
  act: ["observe"],
  observe: ["assert"],
  assert: ["collect_evidence"],
  collect_evidence: ["verdict"],
  verdict: ["archive", "classify", "stop_with_unavailable"],
  archive: ["finalize"],
  finalize: [],
  classify: ["repair_candidate", "stop_with_unavailable"],
  repair_candidate: ["retry"],
  retry: ["build_candidate", "stop_with_unavailable"],
  stop_with_unavailable: [],
};

function cloneSnapshot<Context extends Record<string, unknown>>(
  snapshot: MachineSnapshot<Context>,
): MachineSnapshot<Context> {
  return {
    state: snapshot.state,
    context: { ...snapshot.context },
    history: [...snapshot.history],
    budget: { ...snapshot.budget },
    cancellation: { ...snapshot.cancellation },
  };
}

export class HarnessStateMachine<Context extends Record<string, unknown>> {
  private snapshotValue: MachineSnapshot<Context>;
  private readonly handlers: StepHandlers<Context>;
  private readonly controller = new AbortController();

  constructor(context: Context, handlers: StepHandlers<Context>, budget?: Partial<RunBudget>) {
    const maxSteps = budget?.maxSteps ?? 100;
    const maxIterations = budget?.maxIterations ?? 3;
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || !Number.isInteger(maxIterations) || maxIterations < 0) {
      throw new HarnessError("BUDGET_EXCEEDED", "Run budget must use positive integer limits", { maxSteps, maxIterations });
    }
    this.handlers = handlers;
    this.snapshotValue = {
      state: "prepare",
      context: { ...context },
      history: ["prepare"],
      budget: { maxSteps, maxIterations, stepsUsed: 0, iterationsUsed: 0 },
      cancellation: { cancelled: false },
    };
  }

  static resume<Context extends Record<string, unknown>>(
    checkpoint: MachineSnapshot<Context>,
    handlers: StepHandlers<Context>,
  ): HarnessStateMachine<Context> {
    if (!HARNESS_STATES.includes(checkpoint.state) || checkpoint.history.at(-1) !== checkpoint.state) {
      throw new HarnessError("INVALID_CHECKPOINT", "Checkpoint state and history are inconsistent");
    }
    if (checkpoint.budget.stepsUsed < 0 || checkpoint.budget.stepsUsed > checkpoint.budget.maxSteps || checkpoint.budget.iterationsUsed < 0) {
      throw new HarnessError("INVALID_CHECKPOINT", "Checkpoint budget is invalid");
    }
    const machine = new HarnessStateMachine(checkpoint.context, handlers, checkpoint.budget);
    machine.snapshotValue = cloneSnapshot(checkpoint);
    if (checkpoint.cancellation.cancelled) machine.controller.abort(checkpoint.cancellation.reason);
    return machine;
  }

  get snapshot(): MachineSnapshot<Context> {
    return cloneSnapshot(this.snapshotValue);
  }

  checkpoint(): MachineSnapshot<Context> {
    return this.snapshot;
  }

  cancel(reason = "cancelled"): void {
    this.snapshotValue.cancellation = { cancelled: true, reason };
    this.controller.abort(reason);
  }

  transition(next: HarnessState): void {
    const current = this.snapshotValue.state;
    if (next === "stop_with_unavailable" && current !== "finalize" && current !== "stop_with_unavailable") {
      this.snapshotValue.state = next;
      this.snapshotValue.history.push(next);
      return;
    }
    if (!TRANSITIONS[current].includes(next)) {
      throw new HarnessError("INVALID_STATE_TRANSITION", `Cannot transition from ${current} to ${next}`, { current, next });
    }
    this.snapshotValue.state = next;
    this.snapshotValue.history.push(next);
  }

  async run(): Promise<RunResult<Context>> {
    const outputs: unknown[] = [];
    while (!this.isTerminal()) {
      this.ensureCanContinue();
      const state = this.snapshotValue.state;
      const handler = this.handlers[state];
      if (!handler) throw new HarnessError("HANDLER_MISSING", `No handler registered for state ${state}`, { state });
      const input: StepInput<Context> = { state, snapshot: this.snapshot, signal: this.controller.signal };
      let step: StepResult<Context>;
      try {
        step = await handler(input);
      } catch (error) {
        if (error instanceof HarnessError) throw error;
        throw new HarnessError("RUN_FAILED", `Handler failed in state ${state}`, { state, cause: String(error) });
      }
      this.snapshotValue.budget.stepsUsed += 1;
      if (step.patch) this.snapshotValue.context = { ...this.snapshotValue.context, ...step.patch };
      if (step.result !== undefined) outputs.push(step.result);
      const next = step.unavailable ? "stop_with_unavailable" : step.next;
      if (!next) throw new HarnessError("INVALID_STATE_TRANSITION", `Handler for ${state} did not select a next state`, { state });
      if (next === "retry") {
        this.snapshotValue.budget.iterationsUsed += 1;
        if (this.snapshotValue.budget.iterationsUsed > this.snapshotValue.budget.maxIterations) {
          throw new HarnessError("BUDGET_EXCEEDED", "Maximum retry iterations exceeded", { ...this.snapshotValue.budget });
        }
      }
      this.transition(next);
    }
    return { snapshot: this.snapshot, outputs };
  }

  private isTerminal(): boolean {
    return this.snapshotValue.state === "finalize" || this.snapshotValue.state === "stop_with_unavailable";
  }

  private ensureCanContinue(): void {
    if (this.snapshotValue.cancellation.cancelled || this.controller.signal.aborted) {
      throw new HarnessError("CANCELLED", this.snapshotValue.cancellation.reason ?? "Run cancelled");
    }
    if (this.snapshotValue.budget.stepsUsed >= this.snapshotValue.budget.maxSteps) {
      throw new HarnessError("BUDGET_EXCEEDED", "Maximum state-machine steps exceeded", { ...this.snapshotValue.budget });
    }
  }
}

export function allowedTransitions(state: HarnessState): readonly HarnessState[] {
  return TRANSITIONS[state];
}

export interface HarnessProcessOptions {
  runId: string;
  worktreeId: string;
  env?: NodeJS.ProcessEnv;
}

/** Spawn a child with an explicit harness ownership marker for cleanup. */
export function harnessProcessEnv(options: HarnessProcessOptions): NodeJS.ProcessEnv {
  if (!options?.runId || !options?.worktreeId) throw new HarnessError("RUN_FAILED", "runId and worktreeId are required");
  return { ...process.env, ...(options.env ?? {}), HARNESS_RUN_ID: options.runId, HARNESS_WORKTREE_ID: options.worktreeId };
}

/** Best-effort process-tree termination. Windows uses taskkill /T; callers still quarantine resources. */
export async function terminateHarnessProcess(pid: number, retries = 3): Promise<{ terminated: boolean; attempts: number }> {
  if (!Number.isInteger(pid) || pid <= 0) return { terminated: false, attempts: 0 };
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  for (let attempt = 1; attempt <= Math.max(1, retries); attempt++) {
    try {
      if (process.platform === "win32") await run("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
      else process.kill(pid, "SIGTERM");
      return { terminated: true, attempts: attempt };
    } catch {
      if (attempt < retries) await new Promise(resolve => setTimeout(resolve, 50 * 2 ** (attempt - 1)));
    }
  }
  return { terminated: false, attempts: Math.max(1, retries) };
}
