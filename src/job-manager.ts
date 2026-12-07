import { createHash, randomUUID } from "node:crypto";
import { evaluateDecisionCard, validateManualDecision } from "./approval-policy.js";
import { LingerApiError, LingerClient } from "./client.js";
import {
  extractBoundedMessageHtmlFragments,
  extractMessageDocumentRefs,
  hydrateReplyDocuments,
  mergeDocumentRefs,
  readDocument,
} from "./documents.js";
import type {
  ActivityEvidenceStatus,
  ApprovalEvaluation,
  DecisionAnswerAction,
  DecisionApprovalScope,
  DecisionRequestedMessageCard,
  InputReceipt,
  JobRecord,
  LingerMcpConfig,
  Message,
  MessageAttachment,
  MessageSegment,
  PaginationEvidenceState,
  PendingCardInfo,
  ProgressChannels,
  ReplyDocumentRef,
  ReplyDocumentSummary,
  ReplyHtmlFragment,
  RoomEventEnvelope,
  RoomMode,
  RoomRunStatus,
  StageEvidenceStatus,
  TenantAgent,
  TenantAgentAvailabilitySnapshot,
  WorkerReportedBudget,
  WorkerReportedPhase,
  WorkerReportedProgress,
} from "./types.js";

const MAX_TERMINAL_JOBS = 100;
const MAX_INPUT_RECEIPTS = 50;
const MAX_INPUT_KEYS = 10_000;
const MAX_REPORT_CHARS = 600;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeCardDetails(card: DecisionRequestedMessageCard): Record<string, unknown> {
  switch (card.kind) {
    case "runtime_permission":
      return { runtime_permission: card.runtime_permission ?? null };
    case "question":
      return { question: card.question ?? null };
    case "connector_write":
      return { connector_write: card.connector_write ?? null };
    case "agent_change":
      return { agent_change: card.agent_change ?? null };
    case "connection_auth":
      return { connection_auth: card.connection_auth ?? null };
    case "provider_key":
      return { provider_key: card.provider_key ?? null };
    case "browser_connection":
      return { browser_connection: card.browser_connection ?? null };
    case "computer_permission":
      return { computer_permission: card.computer_permission ?? null };
    case "search_key":
      return { search_key: card.search_key ?? null };
    case "room_creation":
      return { room_creation: card.room_creation ?? null };
    case "profile_setup_apps":
    case "profile_setup_sources":
      return { profile_setup: card.profile_setup ?? null };
    default:
      return {};
  }
}

export interface AgentDirectoryEntry {
  actor_id: string;
  display_name: string;
  agent_type: "general" | "anotherme";
  description: string;
  model: string;
  visibility_scope: "sponsor" | "workspace";
  availability: TenantAgentAvailabilitySnapshot["availability"] | null;
}

export interface JobResultSnapshot {
  job_id: string;
  status: JobRecord["status"];
  task_state: string;
  new_replies: JobResultSnapshot["replies"];
  new_reply_count: number;
  progress_changed: boolean;
  input_receipt_changed: boolean;
  response_mode: "full" | "incremental";
  changed: boolean;
  progress: ReturnType<JobManager["progressSummary"]>;
  input_receipts: InputReceipt[];
  reply_changed: boolean;
  status_changed: boolean;
  stage_changed: boolean;
  next_cursor: number;
  has_more: boolean;
  cursor_truncated: boolean | "unknown";
  events_drained_complete: boolean | "unknown";
  pagination_state: PaginationEvidenceState;
  room_id: string;
  cursor_seq: number;
  agent_actor_id: string;
  agent_name: string;
  run_id?: string;
  run_status?: RoomRunStatus["status"];
  replied: boolean;
  stop_reason?: string;
  reply_text: string;
  replies: Array<{
    message_id: string;
    created_at: string;
    text: string;
    attachments: MessageAttachment[];
    documents: ReplyDocumentRef[];
    html_fragments: ReplyHtmlFragment[];
  }>;
  documents: ReplyDocumentSummary[];
  pending_cards: PendingCardInfo[];
  auto_approvals: JobRecord["autoApprovals"];
  hint?: string;
}

export class JobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly sendKeys = new Map<string, string>();
  private readonly eventHasMore = new Map<string, boolean>();
  private readonly drainAttemptSeq = new Map<string, number>();
  private readonly drainOutcomes = new Map<string, {
    attemptSeq: number;
    ok: boolean;
    at: string;
    hasMore?: boolean;
    lastSuccessAt?: string;
    lastSuccessHasMore?: boolean;
    lastSuccessCursor?: number;
    error?: string;
  }>();
  private readonly jobLocks = new Map<string, Promise<unknown>>();
  private readonly activeAgentRoomKeys = new Set<string>();
  private inFlightStarts = 0;

  constructor(
    private readonly client: LingerClient,
    private readonly config: LingerMcpConfig
  ) {}

  private agentRoomKey(roomId: string, agentActorId: string): string {
    return `${roomId}:${agentActorId}`;
  }

  private withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.jobLocks.get(jobId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.jobLocks.set(jobId, tail);
    void tail.then(() => {
      if (this.jobLocks.get(jobId) === tail) {
        this.jobLocks.delete(jobId);
      }
    });
    return next;
  }

  private pruneTerminalJobs(excludeJobId?: string): void {
    const terminal: Array<[string, JobRecord]> = [];
    for (const [id, job] of this.jobs.entries()) {
      if (
        id !== excludeJobId &&
        !job.followupWaiting &&
        (job.status === "completed" || job.status === "aborted")
      ) {
        terminal.push([id, job]);
      }
    }
    const excess = terminal.length - MAX_TERMINAL_JOBS;
    if (excess <= 0) {
      return;
    }
    terminal.sort((a, b) => Date.parse(a[1].updatedAt) - Date.parse(b[1].updatedAt));
    for (let i = 0; i < excess; i++) {
      const item = terminal[i];
      if (item) {
        this.jobs.delete(item[0]);
      }
    }
  }

  async listAgentsWithAvailability(): Promise<AgentDirectoryEntry[]> {
    const [agents, availabilityList] = await Promise.all([
      this.client.listAgents(),
      this.client.listAgentAvailability(),
    ]);
    const availabilityMap = new Map(availabilityList.map((item) => [item.actor_id, item.availability]));
    return agents.map((agent) => ({
      actor_id: agent.actor.id,
      display_name: agent.actor.display_name,
      agent_type: agent.agent_type,
      description: agent.description,
      model: agent.runtime.model,
      visibility_scope: agent.visibility_scope,
      availability: availabilityMap.get(agent.actor.id) ?? null,
    }));
  }

  private async resolveAgent(
    agentRef: string
  ): Promise<{ agent: TenantAgent; availability: TenantAgentAvailabilitySnapshot["availability"] | null }> {
    const [agents, availabilityList] = await Promise.all([
      this.client.listAgents(),
      this.client.listAgentAvailability(),
    ]);
    const trimmed = agentRef.trim();
    const byId = agents.find((a) => a.actor.id === trimmed);
    const matches =
      byId !== undefined
        ? [byId]
        : agents.filter((a) => a.actor.display_name.toLowerCase() === trimmed.toLowerCase());

    if (matches.length === 0) {
      const availableNames = agents.map((a) => `${a.actor.display_name} (${a.actor.id})`).join(", ");
      throw new Error(`Agent "${agentRef}" not found. Available agents: ${availableNames || "none"}`);
    }
    if (matches.length > 1) {
      const ids = matches.map((a) => a.actor.id).join(", ");
      throw new Error(`Agent name "${agentRef}" is ambiguous (${ids}); pass the exact actor_id instead.`);
    }
    const agent = matches[0] as TenantAgent;
    const availability = availabilityList.find((item) => item.actor_id === agent.actor.id)?.availability ?? null;
    return { agent, availability };
  }

  private countActiveJobs(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running" || job.status === "pending_approval" || job.followupWaiting) {
        count++;
      }
    }
    return count;
  }

  private hasActiveJobForAgentInRoom(
    roomId: string,
    agentActorId: string,
    excludeJobId?: string
  ): boolean {
    if (!excludeJobId && this.activeAgentRoomKeys.has(this.agentRoomKey(roomId, agentActorId))) {
      return true;
    }
    for (const job of this.jobs.values()) {
      if (
        job.id !== excludeJobId &&
        job.roomId === roomId &&
        job.agentActorId === agentActorId &&
        (job.status === "running" || job.status === "pending_approval" || job.followupWaiting)
      ) {
        return true;
      }
    }
    return false;
  }

  async askAgent(input: {
    agent: string;
    prompt: string;
    roomId?: string;
    roomMode?: RoomMode;
    waitSeconds?: number;
  }): Promise<JobResultSnapshot> {
    if (!input.prompt.trim()) {
      throw new Error("prompt must not be blank");
    }
    if (this.countActiveJobs() + this.inFlightStarts >= this.config.maxConcurrency) {
      throw new Error(
        `Concurrent job limit (${this.config.maxConcurrency}) reached. Finish or cancel existing jobs before starting another.`
      );
    }

    this.inFlightStarts++;
    let reservedKey: string | null = null;
    let job: JobRecord;
    try {
      const { agent, availability } = await this.resolveAgent(input.agent);
      if (availability?.status === "offline") {
        throw new Error(
          `Agent "${agent.actor.display_name}" is currently offline (${availability.label}). Check that its Local Computer is running in Linger.`
        );
      }

      const effectiveMode = input.roomMode ?? this.config.roomMode;
      const room = input.roomId
        ? await this.client.getRoom(input.roomId)
        : effectiveMode === "direct"
          ? await this.client.openDirectRoom(agent.actor.id)
          : await this.client.ensureBridgeRoom(this.config.bridgeRoomName);

      if (room.kind === "direct" && room.direct_peer?.id !== agent.actor.id) {
        throw new Error(
          `Room "${room.id}" is a direct room for peer "${room.direct_peer?.display_name ?? room.direct_peer?.id}", not "${agent.actor.display_name}".`
        );
      }

      if (this.hasActiveJobForAgentInRoom(room.id, agent.actor.id)) {
        throw new Error(
          `Agent "${agent.actor.display_name}" already has an active job in room "${room.id}". Wait for it to finish, cancel it, or specify a different room_id.`
        );
      }

      reservedKey = this.agentRoomKey(room.id, agent.actor.id);
      this.activeAgentRoomKeys.add(reservedKey);

      const baselinePage = await this.client.listMessages(room.id, 1);
      const baselineSeq = baselinePage.snapshot_room_seq;

      const segments: MessageSegment[] =
        room.kind === "direct"
          ? [{ type: "text", content: input.prompt }]
          : [
              {
                type: "reference",
                content: `@${agent.actor.display_name}`,
                target: agent.actor.id,
                target_type: "agent",
              },
              { type: "text", content: ` ${input.prompt}` },
            ];

      const sent = await this.client.sendMessage(room.id, segments);
      const nowIso = new Date().toISOString();
      job = {
        id: `job_${randomUUID()}`,
        roomId: room.id,
        agentActorId: agent.actor.id,
        agentName: agent.actor.display_name,
        prompt: input.prompt,
        triggerMessageId: sent.id,
        seenTrigger: false,
        cursorSeq: baselineSeq,
        replied: false,
        status: "running",
        replies: [],
        replyMessageIds: new Set(),
        replySequences: new Map(),
        cardsByMessageId: new Map(),
        processedCardVersions: new Map(),
        hydratedDocuments: new Map(),
        autoApprovals: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.jobs.set(job.id, job);
      this.pruneTerminalJobs(job.id);
    } finally {
      if (reservedKey) {
        this.activeAgentRoomKeys.delete(reservedKey);
      }
      this.inFlightStarts--;
    }

    const waitSeconds = input.waitSeconds ?? this.config.defaultWaitSeconds;
    if (waitSeconds <= 0) {
      return this.toSnapshot(job);
    }
    return this.waitForJob(job.id, waitSeconds);
  }

  async waitForJob(
    jobId: string,
    waitSeconds?: number,
    waitForFollowup: boolean = false,
    afterCursor?: number,
    incrementalOnly: boolean = false
  ): Promise<JobResultSnapshot> {
    {
      const job = this.jobs.get(jobId);
      if (!job) {
        throw new Error(`Unknown job_id "${jobId}"`);
      }

      if (incrementalOnly && afterCursor === undefined) {
        throw new LingerApiError(400, "CURSOR_REQUIRED", "incremental_only requires after_cursor");
      }
      if (afterCursor !== undefined && afterCursor > job.cursorSeq) throw new LingerApiError(400, "INVALID_CURSOR", "Cursor is ahead of applied events");
      if (job.status === "aborted") {
        return this.toSnapshot(job, afterCursor, incrementalOnly);
      }

      const wasCompleted = job.status === "completed";
      if (wasCompleted && !waitForFollowup) {
        return this.toSnapshot(job, afterCursor, incrementalOnly);
      }

      if (wasCompleted && this.hasActiveJobForAgentInRoom(job.roomId, job.agentActorId, job.id)) {
        throw new Error(
          `Cannot wait for follow-up on "${job.id}" because another active job is currently running for "${job.agentName}" in room "${job.roomId}".`
        );
      }

      if (wasCompleted) {
        job.followupWaiting = true;
      }

      try {
        const waitMs = Math.max(0, (waitSeconds ?? this.config.defaultWaitSeconds) * 1000);
        const deadline = Date.now() + waitMs;
        const initialReplyCount = job.replies.length;
        const initialRunId = job.runId;
        let sawFollowupActivity = false;

        do {
          if (wasCompleted && this.hasActiveJobForAgentInRoom(job.roomId, job.agentActorId, job.id)) {
            throw new Error(
              `Follow-up interrupted on "${job.id}" because another job started for "${job.agentName}" in room "${job.roomId}".`
            );
          }

          await this.drainRoomEvents(job);
          const approvedInTick = await this.evaluateAndHandleCards(job);
          if (job.runId !== initialRunId || job.runStatus === "active" || approvedInTick > 0) {
            sawFollowupActivity = true;
          }

          if ((job.status as string) === "aborted" || job.runStatus === "aborted") {
            job.status = "aborted";
            job.updatedAt = new Date().toISOString();
            this.pruneTerminalJobs(job.id);
            return this.toSnapshot(job, afterCursor, incrementalOnly);
          }

          if (this.collectPendingCards(job).length > 0) {
            job.status = "pending_approval";
            job.updatedAt = new Date().toISOString();
            return this.toSnapshot(job, afterCursor, incrementalOnly);
          }

          if (wasCompleted) {
            if ((job.replies.length > initialReplyCount || sawFollowupActivity) && job.runStatus === "completed") {
              job.status = "completed";
              job.updatedAt = new Date().toISOString();
              return this.toSnapshot(job, afterCursor, incrementalOnly);
            }
          } else if (job.runStatus === "completed") {
            job.status = "completed";
            job.updatedAt = new Date().toISOString();
            this.pruneTerminalJobs(job.id);
            return this.toSnapshot(job, afterCursor, incrementalOnly);
          }

          if (incrementalOnly && this.deltaFlags(job, afterCursor!).changed) {
            if (!wasCompleted || job.runStatus === "active") job.status = "running";
            return this.toSnapshot(job, afterCursor, true);
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            break;
          }
          await sleep(Math.min(this.config.pollIntervalMs, remainingMs));
        } while (Date.now() < deadline);

        if ((job.status as string) === "aborted") return this.toSnapshot(job, afterCursor, incrementalOnly);
        job.status =
          wasCompleted && job.runStatus !== "active" && job.runStatus !== undefined
            ? "completed"
            : "running";
        job.updatedAt = new Date().toISOString();
        return this.toSnapshot(job, afterCursor, incrementalOnly);
      } finally {
        job.followupWaiting = false;
      }
    }
  }

  private recordActivity(job: JobRecord, at: string | undefined, source: string): void {
    if (at && Number.isFinite(Date.parse(at)) && (!job.lastActivityAt || Date.parse(at) >= Date.parse(job.lastActivityAt))) { job.lastActivityAt = at; job.activitySource = source; }
  }

  private paginationEvidence(jobId: string): {
    has_more: boolean;
    cursor_truncated: boolean | "unknown";
    events_drained_complete: boolean | "unknown";
    pagination_state: PaginationEvidenceState;
    latest_drain_status: "succeeded" | "failed" | "unobserved";
    latest_drain_at: string | null;
    latest_drain_error: string | null;
    last_successful_drain_at: string | null;
    last_successful_drain_has_more: boolean | null;
    last_successful_drain_cursor: number | null;
  } {
    const outcome = this.drainOutcomes.get(jobId);
    if (!outcome) {
      return {
        has_more: false,
        cursor_truncated: "unknown",
        events_drained_complete: "unknown",
        pagination_state: "unobserved",
        latest_drain_status: "unobserved",
        latest_drain_at: null,
        latest_drain_error: null,
        last_successful_drain_at: null,
        last_successful_drain_has_more: null,
        last_successful_drain_cursor: null,
      };
    }
    if (!outcome.ok) {
      return {
        has_more: false,
        cursor_truncated: "unknown",
        events_drained_complete: "unknown",
        pagination_state: "unknown_latest_failed",
        latest_drain_status: "failed",
        latest_drain_at: outcome.at,
        latest_drain_error: outcome.error ?? "unknown error",
        last_successful_drain_at: outcome.lastSuccessAt ?? null,
        last_successful_drain_has_more: outcome.lastSuccessHasMore ?? null,
        last_successful_drain_cursor: outcome.lastSuccessCursor ?? null,
      };
    }
    const hm = Boolean(outcome.hasMore);
    return {
      has_more: hm,
      cursor_truncated: hm,
      events_drained_complete: !hm,
      pagination_state: hm ? "truncated" : "drained",
      latest_drain_status: "succeeded",
      latest_drain_at: outcome.at,
      latest_drain_error: null,
      last_successful_drain_at: outcome.lastSuccessAt ?? outcome.at,
      last_successful_drain_has_more: outcome.lastSuccessHasMore ?? hm,
      last_successful_drain_cursor: outcome.lastSuccessCursor ?? null,
    };
  }

  private extractWorkerReportedProgress(job: JobRecord): WorkerReportedProgress {
    let phase: WorkerReportedPhase | "unknown" = "unknown";
    let budget: WorkerReportedBudget | "unknown" = "unknown";
    const phaseRe = /(?:^|[\n\r;；,，\s])(?:阶段|Phase|phase)\s*[:：=]\s*([^\n\r;；。]{1,80})/i;
    const budgetRe = /(?:预算|budget|实际(?:全波)?启动|solver[_\s]?starts?)\s*[:：=]?\s*(\d{1,3})\s*\/\s*(\d{1,3})/i;

    for (let i = job.replies.length - 1; i >= 0; i--) {
      const msg = job.replies[i];
      if (!msg) continue;
      const raw = msg.raw_message ?? "";
      if (!raw) continue;
      if (phase === "unknown") {
        const pm = raw.match(phaseRe);
        if (pm && pm[1]) {
          const val = pm[1].trim();
          if (val) {
            phase = {
              value: val,
              source_message_id: msg.id,
              reported_at: msg.created_at,
              evidence_source: "worker_message_text",
              verified_by_solver: false,
            };
          }
        }
      }
      if (budget === "unknown") {
        const bm = raw.match(budgetRe);
        if (bm) {
          const used = Number(bm[1]);
          const limit = Number(bm[2]);
          if (Number.isInteger(used) && Number.isInteger(limit) && limit > 0) {
            budget = {
              used,
              limit,
              raw: `${used}/${limit}`,
              source_message_id: msg.id,
              reported_at: msg.created_at,
              evidence_source: "worker_message_text",
              verified_by_solver: false,
            };
          }
        }
      }
      if (phase !== "unknown" && budget !== "unknown") break;
    }

    return {
      phase,
      budget,
      note: "Extracted only from explicit Worker Room messages; not verified against local CST Model.log or budget_ledger.json.",
    };
  }

  private buildProgressChannels(
    job: JobRecord,
    stageEvidenceStatus: StageEvidenceStatus,
    stageActive: boolean,
    workerReported: WorkerReportedProgress
  ): ProgressChannels {
    const receipts = [...(job.inputReceipts?.values() ?? [])];
    const committedCount = receipts.length;
    const workerRepliedCount = receipts.filter((r) => r.delivery_status === "worker_replied").length;
    const unconfirmedCount = committedCount - workerRepliedCount;
    const followupStatus: ProgressChannels["delivered"]["followup_inputs"]["status"] =
      committedCount === 0
        ? "none"
        : unconfirmedCount === 0
          ? "all_worker_replied"
          : workerRepliedCount > 0
            ? "partial_worker_replied"
            : "committed_unconfirmed";
    const deliveredStatus: ProgressChannels["delivered"]["status"] =
      committedCount === 0
        ? (job.replies.length > 0 ? "initial_worker_replied" : "none")
        : unconfirmedCount === 0
          ? "all_followups_worker_replied"
          : workerRepliedCount > 0
            ? "partial_followups_worker_replied"
            : "followup_committed_unconfirmed";
    const last = job.replies.at(-1);
    return {
      delivered: {
        status: deliveredStatus,
        committed_count: committedCount,
        worker_replied_count: workerRepliedCount,
        unconfirmed_count: unconfirmedCount,
        initial_task: {
          status: job.replies.length > 0 ? "worker_replied" : "unconfirmed",
          reply_count: job.replies.length,
        },
        followup_inputs: {
          status: followupStatus,
          committed_count: committedCount,
          worker_replied_count: workerRepliedCount,
          unconfirmed_count: unconfirmedCount,
          receipts: receipts.map((r) => ({
            message_id: r.message_id,
            dispatch_status: r.dispatch_status,
            delivery_status: r.delivery_status,
            worker_reply_id: r.worker_reply_id ?? null,
            worker_reply_at: r.worker_reply_at ?? null,
          })),
        },
      },
      worker_reported: {
        status: job.replies.length > 0 ? "reported" : "unknown",
        phase: workerReported.phase,
        budget: workerReported.budget,
        last_report_at: last?.created_at ?? null,
        last_report_message_id: last?.id ?? null,
      },
      agent_presentation: {
        stage_evidence_status: stageEvidenceStatus,
        current_stage: stageActive ? job.currentStage ?? null : null,
        last_observed_stage: job.currentStage ?? null,
        run_status: job.runStatus ?? null,
        run_queued: job.runQueued ?? null,
      },
      real_solver_activity: {
        status: "unknown",
        reason: "Linger Room HTTP API does not expose local CST solver state, Model.log, or budget_ledger.json.",
      },
    };
  }

  progressSummary(job: JobRecord) {
    const last = job.replies.at(-1);
    const text = last?.raw_message ?? null;
    const stageActive = job.status === "running" && job.runStatus === "active" && !job.runQueued;
    const hasEvidencedActivity = Boolean(job.lastActivityAt && job.activitySource);
    const hasObservedStage = Boolean(job.currentStage && job.stageSource);
    const activityStatus: ActivityEvidenceStatus = hasEvidencedActivity ? "evidenced" : "unknown";
    const stageEvidenceStatus: StageEvidenceStatus = (stageActive && hasObservedStage)
      ? "evidenced"
      : hasObservedStage
        ? "historical_only"
        : "unknown";
    const pag = this.paginationEvidence(job.id);
    const workerReported = this.extractWorkerReportedProgress(job);
    const progressChannels = this.buildProgressChannels(job, stageEvidenceStatus, stageActive, workerReported);
    return {
      task_state: this.taskState(job),
      activity_status: activityStatus,
      activity_scope: "historical_observed_only" as const,
      activity_evidence_note: "Reflects historical observed room/run events only; does not imply solver is currently advancing.",
      stage_evidence_status: stageEvidenceStatus,
      last_activity_at: job.lastActivityAt ?? null,
      activity_source: job.activitySource ?? null,
      current_stage: stageActive ? job.currentStage ?? null : null,
      stage_source: stageActive ? job.stageSource ?? null : null,
      stage_at: stageActive ? job.stageAt ?? null : null,
      last_observed_stage: job.currentStage ?? null,
      last_observed_stage_source: job.stageSource ?? null,
      last_observed_stage_at: job.stageAt ?? null,
      last_worker_report: text?.slice(0, MAX_REPORT_CHARS) ?? null,
      report_truncated: (text?.length ?? 0) > MAX_REPORT_CHARS,
      report_at: last?.created_at ?? null,
      pending_decision_count: this.collectPendingCards(job).length,
      cursor_truncated: pag.cursor_truncated,
      events_drained_complete: pag.events_drained_complete,
      pagination_state: pag.pagination_state,
      latest_drain_status: pag.latest_drain_status,
      latest_drain_at: pag.latest_drain_at,
      latest_drain_error: pag.latest_drain_error,
      last_successful_drain_at: pag.last_successful_drain_at,
      last_successful_drain_has_more: pag.last_successful_drain_has_more,
      last_successful_drain_cursor: pag.last_successful_drain_cursor,
      worker_reported_progress: workerReported,
      progress_channels: progressChannels,
      cst_execution_observability: {
        current_plan: "unknown" as const,
        budget_count: "unknown" as const,
        solver_stage: "unknown" as const,
        solver_log_updates: "unknown" as const,
        reason: "Linger Room HTTP API exposes room messages/events/run presentation only; local CST plan, budget_ledger, solver stage, and Model.log updates are not observable via Linger MCP.",
      },
    };
  }

  getStatus(jobId: string): Record<string, unknown> {
    const job = this.jobs.get(jobId);
    if (!job) throw new LingerApiError(404, "JOB_NOT_FOUND", "Unknown job_id");
    const pag = this.paginationEvidence(job.id);
    return {
      job_id: job.id, status: job.status, room_id: job.roomId, run_id: job.runId ?? null,
      run_status: job.runStatus ?? null, run_queued: job.runQueued ?? null, ...this.progressSummary(job),
      latest_cursor: job.cursorSeq,
      has_more: pag.has_more,
      input_receipts: this.receipts(job),
    };
  }

  private taskState(job: JobRecord): string {
    return job.status === "pending_approval" ? "waiting_user_decision"
      : job.status === "running" && job.runQueued ? "queued"
      : job.status;
  }

  private receipts(job: JobRecord): InputReceipt[] {
    return [...(job.inputReceipts?.values() ?? [])].map(receipt => ({...receipt}));
  }

  private correlateWorkerReply(job: JobRecord, msg: Message, seq: number): void {
    const input = msg.reply_to_message_id ? job.inputReceipts?.get(msg.reply_to_message_id) : undefined;
    if (!input || input.worker_reply_id || msg.author.id !== job.agentActorId
        || msg.room_id !== job.roomId || msg.message_kind !== "conversation") return;
    input.delivery_status = "worker_replied";
    input.worker_reply_id = msg.id;
    input.worker_reply_at = msg.created_at;
    job.inputReceiptSeq = Math.max(job.inputReceiptSeq ?? 0, seq);
  }

  private deltaFlags(job: JobRecord, cursor: number) {
    const reply_changed = (job.replySequences.get(job.replies.at(-1)?.id ?? "") ?? 0) > cursor;
    const status_changed = (job.statusSeq ?? 0) > cursor;
    const stage_changed = (job.stageSeq ?? 0) > cursor;
    const input_receipt_changed = (job.inputReceiptSeq ?? 0) > cursor;
    return {reply_changed, status_changed, stage_changed, progress_changed: stage_changed,
            input_receipt_changed, changed: reply_changed || status_changed || stage_changed || input_receipt_changed};
  }

  async sendInput(jobId: string, message: string, key?: string): Promise<Record<string, unknown>> {
    const job = this.jobs.get(jobId);
    if (!job) throw new LingerApiError(404, "JOB_NOT_FOUND", "Unknown job_id");
    if (!message.trim()) throw new LingerApiError(400, "INVALID_INPUT", "Message must not be blank");
    if (key !== undefined && !key.trim()) throw new LingerApiError(400, "INVALID_INPUT", "idempotency_key must not be blank");
    const idempotencyKey = key?.trim() ?? `mcp-${randomUUID()}`;
    const scoped = `${job.roomId}:${idempotencyKey}`;
    const signature = createHash("sha256").update(JSON.stringify([job.id, message])).digest("hex");
    const existing = this.sendKeys.get(scoped);
    if (existing !== undefined && existing !== signature) {
      throw new LingerApiError(409, "IDEMPOTENCY_CONFLICT", "Idempotency key already used for different input or job");
    }
    const cached = this.receipts(job).find(r => r.idempotency_key === idempotencyKey);
    if (cached && existing === signature) {
      return {
        ...cached,
        reused: true,
        hint: "Commit is room persistence only. Worker reply linkage confirms a direct reply, not runtime delivery to a specific Run or execution.",
      };
    }
    if (job.status !== "running") throw new LingerApiError(409, "JOB_NOT_RUNNING", "Job is not running");
    if (!this.sendKeys.has(scoped) && this.sendKeys.size >= MAX_INPUT_KEYS) {
      this.sendKeys.delete(this.sendKeys.keys().next().value!);
    }
    this.sendKeys.set(scoped, signature);
    const room = await this.client.getRoom(job.roomId);
    if (job.status !== "running") throw new LingerApiError(409, "JOB_NOT_RUNNING", "Job is not running");
    const segments: MessageSegment[] = room.kind === "direct" ? [{type:"text",content:message}] : [{type:"reference",content:`@${job.agentName}`,target:job.agentActorId,target_type:"agent"},{type:"text",content:` ${message}`}];
    let sent: Message;
    try {
      sent = await this.client.sendMessage(job.roomId, segments, idempotencyKey);
    } catch (err) {
      if (err instanceof LingerApiError) throw err;
      throw new LingerApiError(0, "DELIVERY_UNKNOWN", `Message commit could not be confirmed; retry with idempotency_key ${idempotencyKey}`);
    }
    if (!sent.id || sent.room_id !== job.roomId) {
      throw new LingerApiError(0, "DELIVERY_UNKNOWN", `Unexpected commit response; retry with idempotency_key ${idempotencyKey}`);
    }
    const receipts = (job.inputReceipts ??= new Map());
    let receipt = receipts.get(sent.id);
    if (!receipt) {
      receipt = {
        job_id: job.id, message_id: sent.id, room_id: job.roomId, idempotency_key: idempotencyKey,
        dispatch_status: "committed", delivery_status: "unknown", execution_status: "unknown",
        target_run: "unknown",
        pause_confirmation_status: "unknown",
        pause_confirmation_reason: "TeamHub Public API does not expose message-to-process pause confirmation",
        committed_at: sent.created_at,
      };
      receipts.set(sent.id, receipt);
      if (receipts.size > MAX_INPUT_RECEIPTS) receipts.delete(receipts.keys().next().value!);
      const already = job.replies.find(m => m.reply_to_message_id === sent.id);
      if (already) this.correlateWorkerReply(job, already, job.replySequences.get(already.id) ?? 0);
    }
    return {...receipt,
      hint: "Commit is room persistence only. Worker reply linkage confirms a direct reply, not runtime delivery to a specific Run or execution."};
  }

  private async drainRoomEvents(job: JobRecord): Promise<void> {
    const attemptSeq = await this.withJobLock(job.id, async () => {
      const next = (this.drainAttemptSeq.get(job.id) ?? 0) + 1;
      this.drainAttemptSeq.set(job.id, next);
      return next;
    });
    try {
      for (let pageCount = 0; pageCount < 500; pageCount++) {
        const cursor = await this.withJobLock(job.id, async () => job.cursorSeq);
        const page = await this.client.listRoomEvents(job.roomId, cursor, 200);
        const resolved = new Map<string, Message | null>();
        const presentations = new Map<string, Array<{event_ordinal:number|string; event:Record<string, unknown>}>>();
        for (const event of page.items) {
          if (event.payload.kind === "agent_run.status_changed" && "run" in event.payload) {
            const run = event.payload.run as RoomRunStatus;
            if (run.agent.id === job.agentActorId && !presentations.has(run.run_id)) {
              presentations.set(run.run_id, await this.fetchPresentation(
                job.roomId, run.run_id, job.presentationRunId === run.run_id ? job.presentationOrdinal ?? 0 : 0
              ));
            }
          }
          if (event.payload.kind === "card.changed" && typeof event.payload.message_id === "string") {
            const id = event.payload.message_id;
            try { resolved.set(id, await this.client.getMessage(job.roomId, id)); }
            catch (err) { if (err instanceof LingerApiError && err.status === 404) resolved.set(id, null); else throw err; }
          }
        }
        const advanced = await this.withJobLock(job.id, async () => {
          if (this.jobs.get(job.id) !== job) return false;
          const before = job.cursorSeq;
          for (const event of [...page.items].sort((a,b) => a.room_seq - b.room_seq)) {
            if (event.room_seq <= job.cursorSeq) continue;
            const run = event.payload.kind === "agent_run.status_changed" ? event.payload.run as RoomRunStatus : undefined;
            this.applyRoomEvent(job, event, resolved, run ? presentations.get(run.run_id) ?? [] : []);
            job.cursorSeq = event.room_seq;
          }
          const now = new Date().toISOString();
          if (job.cursorSeq >= cursor) this.eventHasMore.set(job.id, page.has_more);
          const prev = this.drainOutcomes.get(job.id);
          if (!prev || attemptSeq >= prev.attemptSeq) {
            this.drainOutcomes.set(job.id, {
              attemptSeq,
              ok: true,
              at: now,
              hasMore: page.has_more,
              lastSuccessAt: now,
              lastSuccessHasMore: page.has_more,
              lastSuccessCursor: job.cursorSeq,
            });
          }
          return job.cursorSeq > before;
        });
        if (!page.has_more || !advanced) break;
      }
    } catch (err) {
      await this.withJobLock(job.id, async () => {
        const prev = this.drainOutcomes.get(job.id);
        if (!prev || attemptSeq >= prev.attemptSeq) {
          this.drainOutcomes.set(job.id, {
            attemptSeq,
            ok: false,
            at: new Date().toISOString(),
            lastSuccessAt: prev?.lastSuccessAt,
            lastSuccessHasMore: prev?.lastSuccessHasMore,
            lastSuccessCursor: prev?.lastSuccessCursor,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      throw err;
    }
  }

  private applyRoomEvent(job: JobRecord, event: RoomEventEnvelope, resolved: Map<string, Message | null>, presentation: Array<{event_ordinal:number|string; event:Record<string, unknown>}>): void {
    const payload = event.payload;
    if (payload.kind === "message.created" && "message" in payload) {
      const msg = payload.message as Message;
      if (msg.id === job.triggerMessageId) {
        job.seenTrigger = true;
        return;
      }
      if (!job.seenTrigger) {
        return;
      }
      if (msg.card && msg.card.intent === "decision_requested") {
        if (msg.card.requester.id === job.agentActorId) {
          const hadPending = this.collectPendingCards(job).length > 0;
          job.cardsByMessageId.set(msg.id, msg.card);
          if (hadPending !== (this.collectPendingCards(job).length > 0)) job.statusSeq = event.room_seq;
        }
        return;
      }
      if (
        msg.author.id === job.agentActorId &&
        msg.message_kind === "conversation" &&
        !job.replyMessageIds.has(msg.id)
      ) {
        job.replyMessageIds.add(msg.id);
        job.replies.push(msg);
        job.replySequences.set(msg.id, event.room_seq);
        this.recordActivity(job, msg.created_at || event.occurred_at, "worker_message");
        this.correlateWorkerReply(job, msg, event.room_seq);
      }
      return;
    }

    if (payload.kind === "card.changed" && "message_id" in payload) {
      const messageId = payload.message_id as string;
      if (!job.cardsByMessageId.has(messageId)) {
        return;
      }
      const updatedMessage = resolved.get(messageId);
      if (updatedMessage?.card) { const hadPending = this.collectPendingCards(job).length > 0; this.setCardIfNewer(job, messageId, updatedMessage.card); if (hadPending !== (this.collectPendingCards(job).length > 0)) job.statusSeq = event.room_seq; }
      return;
    }

    if (payload.kind === "agent_run.status_changed" && "run" in payload) {
      if (!job.seenTrigger) {
        return;
      }
      const run = payload.run as RoomRunStatus;
      if (run.agent.id !== job.agentActorId) {
        return;
      }
      this.recordActivity(job, run.updated_at || event.occurred_at, "run_status");
      if (job.runStatus !== run.status || job.runId !== run.run_id ||
          Boolean(job.runQueued) !== Boolean(run.queued) ||
          (job.runQueueAhead ?? null) !== (run.queue_ahead ?? null)) job.statusSeq = event.room_seq;
      job.runEventSeq = event.room_seq;
      this.applyPresentation(job, run.run_id, event.room_seq, run.updated_at || event.occurred_at, presentation.filter(item => Number(item.event_ordinal) <= Number(run.event_ordinal)));
      job.runId = run.run_id;
      job.runStatus = run.status;
      job.runQueued = run.queued;
      job.runVisibilityKind = run.visibility_kind;
      job.runQueueAhead = run.queue_ahead;
      job.runVisibilityTitle = run.visibility_title;
      job.replied = run.replied;
      job.stopReason = run.stop_reason;
    }
  }

  private async fetchPresentation(roomId: string, runId: string, after: number): Promise<Array<{event_ordinal:number|string; event:Record<string, unknown>}>> {
    const result: Array<{event_ordinal:number|string; event:Record<string, unknown>}> = [];
    for (let i=0;i<500;i++) {
      let page;
      try { page = await this.client.listPresentationEvents(roomId, runId, after); }
      catch (err) { if (err instanceof LingerApiError && (err.status === 404 || err.status === 501)) return result; throw err; }
      const before = after;
      for (const item of page.items) { const n = Number(item.event_ordinal); if (Number.isSafeInteger(n) && n > after) { result.push(item); after = n; } }
      if (!page.has_more || after <= before) return result;
    }
    throw new Error("Presentation pagination limit exceeded");
  }

  private applyPresentation(job: JobRecord, runId: string, seq: number, at: string, items: Array<{event_ordinal:number|string; event:Record<string, unknown>}>): void {
    if (job.presentationRunId !== runId) {
      job.presentationRunId = runId;
      job.presentationOrdinal = 0;
      job.currentStage = job.stageSource = job.stageAt = job.stageActivityId = undefined;
    }
    for (const item of items) {
      const ordinal = Number(item.event_ordinal);
      if (!Number.isSafeInteger(ordinal) || ordinal <= (job.presentationOrdinal ?? 0)) continue;
      const event = item.event;
      let stage: string | undefined;
      if (event.type === "plan.updated" && Array.isArray(event.steps)) {
        const step = event.steps.find((v: any) => v && v.status === "in_progress" && typeof v.content === "string") as {content:string} | undefined;
        stage = step?.content;
      } else if ((event.type === "activity.started" || event.type === "activity.updated") && typeof (event.title ?? event.detail) === "string") stage = String(event.title ?? event.detail);
      else if (event.type === "activity.finished" && typeof event.activity_id === "string" && event.activity_id === job.stageActivityId) { job.currentStage = undefined; job.stageSource = undefined; job.stageActivityId = undefined; job.stageAt = at; job.stageSeq = seq; }
      if (stage) {
        const activityId = typeof event.activity_id === "string" ? event.activity_id : undefined;
        if (stage !== job.currentStage || activityId !== job.stageActivityId) {
          job.currentStage = stage; job.stageSource = String(event.type);
          job.stageActivityId = activityId; job.stageAt = at; job.stageSeq = seq;
        }
      } else if (event.type === "plan.updated" && Array.isArray(event.steps) &&
                 job.stageSource === "plan.updated" && job.currentStage) {
        job.currentStage = job.stageSource = job.stageAt = undefined;
        job.stageSeq = seq;
      }
      job.presentationOrdinal = ordinal;
    }
  }

  private setCardIfNewer(job: JobRecord, messageId: string, nextCard: DecisionRequestedMessageCard): void {
    const existing = job.cardsByMessageId.get(messageId);
    if (!existing || nextCard.version >= existing.version) {
      job.cardsByMessageId.set(messageId, nextCard);
    }
  }

  private async evaluateAndHandleCards(job: JobRecord): Promise<number> {
    const candidates = await this.withJobLock(job.id, async () => {
      const result: Array<{ messageId: string; card: DecisionRequestedMessageCard; evaluation: ApprovalEvaluation; key: string }> = [];
      for (const [messageId, card] of job.cardsByMessageId) {
        const key = `${card.decision_id}:${card.version}`;
        if (card.requester.id !== job.agentActorId || card.status !== "pending" || job.processedCardVersions.has(key)) continue;
        const evaluation = evaluateDecisionCard(card, this.config.approvalPolicy);
        if (evaluation.action !== "auto_approve") continue;
        job.processedCardVersions.set(key, "in_flight");
        result.push({messageId, card, evaluation, key});
      }
      return result;
    });
    let count = 0;
    for (const {messageId, card, evaluation, key} of candidates) {
      let updated: Message | null = null;
      let error: unknown;
      try { updated = await this.client.decideDecision(card.decision_id, {expected_version: card.version, decision: "approve"}); }
      catch (err) { error = err; if (err instanceof LingerApiError && err.status === 409) updated = await this.client.getMessage(job.roomId, messageId).catch(() => null); }
      await this.withJobLock(job.id, async () => {
        if (this.jobs.get(job.id) !== job) return;
        if (updated?.card) this.setCardIfNewer(job, messageId, updated.card);
        const conflict = error instanceof LingerApiError && error.status === 409;
        if (!error) { count++; job.processedCardVersions.set(key, "auto_approve"); if (job.runStatus === "completed") job.runStatus = undefined; }
        else if (conflict) job.processedCardVersions.set(key, "conflict");
        else job.processedCardVersions.delete(key);
        job.autoApprovals.push({decision_id:card.decision_id,version:card.version,kind:card.kind,title:card.title,matched_rule:evaluation.matchedRule ?? "policy",outcome:!error ? "approved" : conflict ? "conflict_or_expired" : "error",...(error ? {error: (error as Error).message} : {})});
      });
    }
    return count;
  }

  private collectPendingCards(job: JobRecord): PendingCardInfo[] {
    const pending: PendingCardInfo[] = [];
    for (const [messageId, card] of job.cardsByMessageId.entries()) {
      if (card.requester.id !== job.agentActorId || card.status !== "pending") {
        continue;
      }
      const evaluation = evaluateDecisionCard(card, this.config.approvalPolicy);
      pending.push({
        message_id: messageId,
        room_id: job.roomId,
        decision_id: card.decision_id,
        version: card.version,
        kind: card.kind,
        title: card.title,
        status: card.status,
        expires_at: card.expires_at,
        tier: evaluation.tier,
        action: evaluation.action,
        policy_reason: evaluation.reason,
        codex_can_decide: evaluation.action === "relay_to_codex",
        details: summarizeCardDetails(card),
      });
    }
    return pending;
  }

  private findCardByDecisionId(decisionId: string): {
    card: DecisionRequestedMessageCard;
    job: JobRecord;
    messageId: string;
  } | null {
    for (const job of this.jobs.values()) {
      for (const [messageId, card] of job.cardsByMessageId.entries()) {
        if (card.decision_id === decisionId) {
          return { card, job, messageId };
        }
      }
    }
    return null;
  }

  async decideCard(input: {
    decisionId: string;
    expectedVersion?: number;
    decision: DecisionAnswerAction;
    comment?: string;
    answers?: Record<string, string | string[]>;
    remember?: boolean;
    approvalScope?: DecisionApprovalScope;
    humanConfirmed?: boolean;
    roomId?: string;
    messageId?: string;
  }): Promise<{
    ok: boolean;
    status: string;
    decision_id: string;
    card?: DecisionRequestedMessageCard;
    reason?: string;
  }> {
    const cached = this.findCardByDecisionId(input.decisionId);
    const submit = async () => {
      let card = cached ? (cached.job.cardsByMessageId.get(cached.messageId) ?? cached.card) : undefined;
      if (!card && input.roomId && input.messageId) {
        const message = await this.client.getMessage(input.roomId, input.messageId);
        if (message.card && message.card.decision_id === input.decisionId) {
          card = message.card;
        }
      }

      const validation = validateManualDecision(
        card,
        input.decision,
        input.humanConfirmed ?? false,
        this.config.approvalPolicy,
        {
          comment: input.comment,
          answers: input.answers,
          remember: input.remember,
          approvalScope: input.approvalScope,
        }
      );
      if (!validation.allowed) {
        return {
          ok: false,
          status: "blocked_by_policy",
          decision_id: input.decisionId,
          card,
          reason: validation.reason,
        };
      }

      const expectedVersion = input.expectedVersion ?? card?.version;
      if (!expectedVersion || expectedVersion < 1) {
        throw new Error("expected_version is required when the card is not cached locally");
      }

      try {
        const updated = await this.client.decideDecision(input.decisionId, {
          expected_version: expectedVersion,
          decision: input.decision,
          comment: input.comment,
          answers: input.answers,
          ...(input.remember !== undefined ? { remember: input.remember } : {}),
          ...(input.approvalScope !== undefined ? { approval_scope: input.approvalScope } : {}),
        });

        if (cached && updated.card) {
          this.setCardIfNewer(cached.job, cached.messageId, updated.card);
          if (cached.job.runStatus === "completed") {
            cached.job.runStatus = undefined;
          }
          if (this.collectPendingCards(cached.job).length === 0 && cached.job.status === "pending_approval") {
            cached.job.status = "running";
          }
        }

        return {
          ok: true,
          status: updated.card?.status ?? "submitted",
          decision_id: input.decisionId,
          card: updated.card,
        };
      } catch (err) {
        if (err instanceof LingerApiError && err.status === 409) {
          if (cached) {
            const latest = await this.client.getMessage(cached.job.roomId, cached.messageId).catch(() => null);
            if (latest?.card) {
              this.setCardIfNewer(cached.job, cached.messageId, latest.card);
            }
          }
          return {
            ok: false,
            status: "conflict_or_expired",
            decision_id: input.decisionId,
            reason: err.message,
          };
        }
        throw err;
      }
    };

    return submit();
  }

  async cancelJob(jobId: string): Promise<Record<string, unknown>> {
    {
      const job = this.jobs.get(jobId);
      if (!job) {
        throw new Error(`Unknown job_id "${jobId}"`);
      }
      if (job.status === "completed" || job.status === "aborted") {
        return {
          job_id: job.id,
          canceled: false,
          reason: `Job is already in terminal status "${job.status}"`,
        };
      }
      await this.drainRoomEvents(job);
      let runId = job.runId;
      if (!runId) {
        const statuses = await this.client.listRunStatuses(job.roomId);
        runId = statuses.items.find((run) => run.agent.id === job.agentActorId && run.status === "active")?.run_id;
      }
      if (!runId) {
        return {
          job_id: job.id,
          canceled: false,
          reason: "No active run_id found for this job yet",
        };
      }
      const receipt = await this.client.cancelRun(job.roomId, runId);
      job.status = "aborted";
      job.runStatus = "aborted";
      job.updatedAt = new Date().toISOString();
      this.pruneTerminalJobs(job.id);
      return {
        job_id: job.id,
        run_id: runId,
        canceled: true,
        receipt,
      };
    }
  }

  async readDocument(input: {
    documentId: string;
    documentVersionId?: string;
    offset?: number;
    maxChars?: number;
    saveToFile?: boolean;
  }): Promise<Record<string, unknown>> {
    return readDocument(this.client, this.config, input);
  }

  private async toSnapshot(job: JobRecord, afterCursor?: number, incrementalOnly = false): Promise<JobResultSnapshot> {
    const snapshotCursor = job.cursorSeq;
    const lower = afterCursor ?? 0;
    const flags = this.deltaFlags(job, lower);
    const progress = this.progressSummary(job);
    const input_receipts = incrementalOnly && !flags.input_receipt_changed ? [] : this.receipts(job);
    const pendingCards = this.collectPendingCards(job);
    const autoApprovals = [...job.autoApprovals];
    const pag = this.paginationEvidence(job.id);
    const hasMore = pag.has_more;
    const selected = incrementalOnly
      ? job.replies.filter(msg => (job.replySequences.get(msg.id) ?? 0) > lower)
      : job.replies;
    const collectedRefs: ReplyDocumentRef[] = [];
    const fragmentsByMessage = extractBoundedMessageHtmlFragments(selected, this.config.inlineDocumentMaxChars);
    const replies = selected.map((msg) => {
      const docs = extractMessageDocumentRefs(msg);
      collectedRefs.push(...docs);
      return {
        message_id: msg.id,
        created_at: msg.created_at,
        text: msg.raw_message,
        attachments: msg.attachments,
        documents: docs,
        html_fragments: fragmentsByMessage.get(msg.id) ?? [],
      };
    });

    const uniqueRefs = mergeDocumentRefs(collectedRefs);
    const hydratedCache = (job.hydratedDocuments ??= new Map());
    const documentsPromise = uniqueRefs.length
      ? hydrateReplyDocuments(this.client, this.config, uniqueRefs, hydratedCache)
      : Promise.resolve<ReplyDocumentSummary[]>([]);
    const statusFields = {
      job_id: job.id, status: job.status, task_state: this.taskState(job), room_id: job.roomId,
      agent_actor_id: job.agentActorId, agent_name: job.agentName, run_id: job.runId, run_status: job.runStatus,
      ...(job.runQueued !== undefined ? { run_queued: job.runQueued } : {}),
      ...(job.runVisibilityKind !== undefined ? { run_visibility_kind: job.runVisibilityKind } : {}),
      ...(job.runQueueAhead !== undefined ? { run_queue_ahead: job.runQueueAhead } : {}),
      ...(job.runVisibilityTitle !== undefined ? { run_visibility_title: job.runVisibilityTitle } : {}),
      replied: job.replied, stop_reason: job.stopReason,
    };
    const newReplies = replies.filter(r => (job.replySequences.get(r.message_id) ?? 0) > lower);
    const documents = await documentsPromise;

    const needsManualRead = documents.some(
      (doc) =>
        doc.status === "truncated" ||
        doc.status === "binary" ||
        (doc.status === "skipped" && /linger_read_document/.test(doc.error ?? ""))
    );

    return {
      ...statusFields, ...flags, progress, input_receipts,
      response_mode: incrementalOnly ? "incremental" : "full",
      new_replies: newReplies, new_reply_count: newReplies.length,
      next_cursor: snapshotCursor, cursor_seq: snapshotCursor, has_more: hasMore,
      cursor_truncated: pag.cursor_truncated, events_drained_complete: pag.events_drained_complete,
      pagination_state: pag.pagination_state,
      reply_text: replies.map((r) => r.text).join("\n\n"),
      replies, documents, pending_cards: pendingCards, auto_approvals: autoApprovals,
      ...(needsManualRead
        ? {
            hint: "Some documents are truncated, skipped, or binary. Call linger_read_document(document_id, ...) to paginate text or save binary files locally.",
          }
        : {}),
    };
  }
}
