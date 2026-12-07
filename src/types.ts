export type ActorKind = "human" | "agent";

export interface ActorRef {
  id: string;
  tenant_id: string;
  kind: ActorKind;
  display_name: string;
}

export interface Actor extends ActorRef {
  account_id?: string;
  handle?: string;
  email?: string;
  created_at: string;
}

export interface CurrentIdentity {
  account: {
    id: string;
    email: string;
    created_at: string;
  };
  actors: Actor[];
  server_capabilities?: string[];
}

export interface Session {
  id: string;
  account_id: string;
  created_at: string;
  expires_at: string;
  identity: CurrentIdentity;
}

export interface PageMeta {
  next_cursor?: string;
  has_more: boolean;
}

export interface TenantAgent {
  actor: Actor;
  agent_management_id: string;
  agent_type: "general" | "anotherme";
  description: string;
  configuration_revision: number;
  instructions: string;
  runtime: {
    model: string;
    reasoning_effort?: string;
    placement?: {
      type: "local";
      computer_id?: string;
      runtime_type?: string;
      workspace_grant_id?: string;
    };
  };
  visibility_scope: "sponsor" | "workspace";
  created_by: ActorRef;
  created_at: string;
  updated_at: string;
}

export interface TenantAgentPage {
  items: TenantAgent[];
  page: PageMeta;
}

export type AgentAvailabilityStatus = "online" | "error" | "offline" | "unknown";

export interface TenantAgentAvailabilitySnapshot {
  actor_id: string;
  availability: {
    status: AgentAvailabilityStatus;
    label: string;
    reason?: string;
    active_task_count: number;
    current_activity?: {
      summary: string;
      run_id?: string;
      work_item_id?: string;
    };
  };
}

export interface TenantAgentAvailabilityPage {
  items: TenantAgentAvailabilitySnapshot[];
  page: PageMeta;
}

export type RoomKind = "room" | "direct" | "thread";

export interface Room {
  id: string;
  tenant_id: string;
  kind: RoomKind;
  name: string;
  description?: string;
  created_by: ActorRef;
  created_at: string;
  updated_at: string;
  direct_peer?: ActorRef;
  direct_peer_active?: boolean;
  snapshot_room_seq?: number;
}

export interface RoomListItem extends Room {
  latest_room_seq: number;
  read_through_room_seq: number;
  unread_message_count: number;
  unread_mention_count: number;
}

export interface RoomPage {
  items: RoomListItem[];
  page: PageMeta;
}

export type MessageSegment =
  | { type: "text"; content: string }
  | { type: "reference"; content: string; target: string; target_type: "user" | "agent" }
  | { type: "document"; content: string; document_id: string; presentation?: "inline" | "card" | "canvas" }
  | { type: "file"; content: string; document_id: string; document_version_id: string; filename?: string; media_type?: string }
  | { type: "html_fragment"; content: string; html: string }
  | {
      type: "artifact_tree";
      content: string;
      publication_group_id: string;
      root_path: string;
      file_count: number;
      directory_count: number;
      total_bytes: number;
      entry_document_id?: string;
      entry_document_version_id?: string;
    }
  | { type: string; content: string; [key: string]: unknown };

export interface DocumentCapabilities {
  read: boolean;
  write: boolean;
  manage: boolean;
  delete: boolean;
  duplicate: boolean;
  export: boolean;
  comment: boolean;
  use_as_context: boolean;
}

export interface DocumentVersionRef {
  id: string;
  version_number: number;
  sha256: string;
}

export interface DocumentMetadata {
  id: string;
  tenant_id: string;
  title: string;
  format: string;
  representation_format: string;
  status: "active" | "trashed";
  current_version: DocumentVersionRef | null;
  draft_capability: "none" | "read" | "write";
  can_edit_native_content: boolean;
  capabilities: DocumentCapabilities;
  created_at: string;
  updated_at: string;
}

export interface DocumentVersionMetadata {
  id: string;
  document_id: string;
  version_number: number;
  filename: string;
  representation_format: string;
  media_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

export interface DocumentDownloadResult {
  filename?: string;
  media_type: string;
  sha256?: string;
  size_bytes: number;
  bytes: Buffer;
}

export interface ReplyDocumentRef {
  document_id: string;
  document_version_id?: string;
  title: string;
  source_type: "document" | "file" | "attachment" | "artifact_tree";
  presentation?: "inline" | "card" | "canvas";
  filename?: string;
  media_type?: string;
  size_bytes?: number;
  unavailable?: boolean;
}

export interface CachedDocumentEntry {
  summary: ReplyDocumentSummary;
  updatedAt?: string;
  maxChars: number;
  immutable: boolean;
}

export interface ReplyDocumentSummary {
  document_id: string;
  document_version_id?: string;
  title: string;
  source_type: ReplyDocumentRef["source_type"];
  presentation?: "inline" | "card" | "canvas";
  status: "inlined" | "truncated" | "binary" | "skipped" | "error";
  format?: string;
  representation_format?: string;
  filename?: string;
  media_type?: string;
  size_bytes?: number;
  total_chars?: number;
  returned_chars?: number;
  content?: string;
  has_more?: boolean;
  next_offset?: number;
  error?: string;
}

export interface ReplyHtmlFragment {
  title: string;
  html: string;
  truncated: boolean;
}

export interface MessageAttachment {
  id: string;
  document_id: string;
  document_version_id: string;
  source_room_id?: string;
  filename: string;
  media_type: string;
  size_bytes: number;
  sha256: string;
  available: boolean;
}

export type DecisionKind =
  | "connector_write"
  | "agent_change"
  | "question"
  | "runtime_permission"
  | "profile_setup_apps"
  | "profile_setup_sources"
  | "connection_auth"
  | "provider_key"
  | "browser_connection"
  | "room_creation"
  | "computer_permission"
  | "search_key";

export type DecisionStatus =
  | "pending"
  | "approved"
  | "executing"
  | "succeeded"
  | "failed"
  | "unknown"
  | "denied"
  | "expired"
  | "answered"
  | "consumed"
  | "authorizing";

export interface RuntimePermissionComputerApp {
  bundle_id: string;
  app_name: string;
  computer_id: string;
  can_remember: boolean;
}

export interface RuntimePermissionDecisionView {
  kind: "code" | "gui";
  title: string;
  rationale: string;
  tool: string;
  input: string;
  script?: { path: string; sha256?: string; body: string };
  patch?: string;
  page?: { url: string; title?: string; target_role?: string; target_name?: string };
  screenshot?: { url: string; width: number; height: number };
  computer_app?: RuntimePermissionComputerApp;
}

export interface DecisionQuestionOption {
  id: string;
  label: string;
}

export interface DecisionQuestion {
  id: string;
  prompt: string;
  input: "radio" | "checkbox";
  options: DecisionQuestionOption[];
}

export interface QuestionDecisionView {
  questions: DecisionQuestion[];
}

export interface ConnectorWriteDecisionView {
  kind: "message" | "change";
  app: string;
  title: string;
  account: string;
  tool: string;
  input: string;
  message?: {
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    destination?: string;
    body: string;
    format: string;
  };
  fields?: Array<{ label: string; value: string }>;
  can_remember?: boolean;
}

export interface AgentChangeDecisionView {
  action: "create" | "update";
  target_actor_id?: string;
  agent_name: string;
  changes: Array<{ field: string; before?: string; after: string }>;
}

export interface DecisionRequestedMessageCard {
  card_type: "personal_notice";
  intent: "decision_requested";
  version: number;
  decision_owner: { id: string; kind: "human"; display_name: string };
  requester: { id: string; kind: ActorKind; display_name: string };
  decision_id: string;
  kind: DecisionKind;
  title: string;
  status: DecisionStatus;
  outcome?: string;
  expires_at?: string;
  decided_at?: string;
  runtime_permission?: RuntimePermissionDecisionView;
  question?: QuestionDecisionView;
  connector_write?: ConnectorWriteDecisionView;
  agent_change?: AgentChangeDecisionView;
  connection_auth?: { app_key: string; account?: string; connection_id?: string };
  provider_key?: { app_key?: string };
  browser_connection?: { computer_id: string };
  computer_permission?: { computer_id: string; subject: string; permissions: string[]; reason?: string };
  search_key?: { backend: string; origin: string; reason: string };
  room_creation?: { name: string; description?: string; member_ids: string[]; origin_room_id: string };
  profile_setup?: { apps?: string[]; more_apps?: string[] };
}

export type MessageKind = "conversation" | "agent_runtime" | "room_notice";

export interface Message {
  id: string;
  tenant_id: string;
  room_id: string;
  author: ActorRef;
  message_kind: MessageKind;
  raw_message: string;
  segments: MessageSegment[];
  attachments: MessageAttachment[];
  card?: DecisionRequestedMessageCard;
  card_context_message_id?: string;
  reply_to_message_id?: string;
  created_at: string;
}

export interface MessagePage {
  items: Message[];
  page: PageMeta;
  snapshot_room_seq: number;
}

export type RoomRunState = "active" | "completed" | "aborted";

export type RoomRunVisibilityKind =
  | "foreground"
  | "starting"
  | "background_callback"
  | "background_check"
  | "background_proactive"
  | "background_routine";

export interface RoomRunStatus {
  run_id: string;
  room_id: string;
  replied: boolean;
  agent: { id: string; kind: "agent"; display_name: string };
  status: RoomRunState;
  queued?: boolean;
  visibility_kind?: RoomRunVisibilityKind;
  queue_ahead?: number;
  visibility_title?: string;
  event_ordinal: number;
  stop_reason?: string;
  created_at: string;
  updated_at: string;
}

export interface RoomRunStatusList {
  items: RoomRunStatus[];
}

export interface RoomRunCancelResult {
  run_id: string;
  status: string;
  agent_actor_id?: string;
  message_ids?: string[];
}

export type RoomEventPayload =
  | { kind: "message.created"; message: Message }
  | { kind: "card.changed"; message_id: string; version: number }
  | { kind: "agent_run.status_changed"; run: RoomRunStatus }
  | { kind: string; [key: string]: unknown };

export interface RoomEventEnvelope {
  event_id: string;
  tenant_id: string;
  room_id: string;
  room_seq: number;
  occurred_at: string;
  event_type: string;
  actor?: ActorRef;
  payload: RoomEventPayload;
}

export interface RoomEventPage {
  items: RoomEventEnvelope[];
  latest_room_seq: number;
  has_more: boolean;
}

export type DecisionApprovalScope = "once" | "task" | "always";
export type DecisionAnswerAction = "approve" | "deny" | "submit" | "skipped";

export interface DecisionRequest {
  expected_version: number;
  decision: DecisionAnswerAction;
  comment?: string;
  answers?: Record<string, string | string[]>;
  remember?: boolean;
  approval_scope?: DecisionApprovalScope;
}

export type ApprovalMode = "tiered" | "relay" | "manual";
export type RoomMode = "bridge" | "direct";

export interface ApprovalPolicyConfig {
  mode: ApprovalMode;
  allowedTools: string[];
  allowedCommandPrefixes: string[];
  denyPatterns: RegExp[];
  allowGuiAutoApprove: boolean;
  allowHumanConfirmedRelay: boolean;
}

export interface LingerMcpConfig {
  baseUrl: string;
  email?: string;
  password?: string;
  keychainService?: string;
  sessionFile: string;
  localIdentityKey?: string;
  localIdentityOrigin?: string;
  roomMode: RoomMode;
  bridgeRoomName: string;
  approvalPolicy: ApprovalPolicyConfig;
  pollIntervalMs: number;
  defaultWaitSeconds: number;
  maxConcurrency: number;
  requestTimeoutMs: number;
  autoInlineDocuments: boolean;
  inlineDocumentMaxChars: number;
  documentMaxDownloadBytes: number;
  downloadDir: string;
}

export type ApprovalTier = "auto" | "codex" | "human";
export type ApprovalAction = "auto_approve" | "relay_to_codex" | "require_human";

export interface ApprovalEvaluation {
  tier: ApprovalTier;
  action: ApprovalAction;
  reason: string;
  matchedRule?: string;
}

export interface PendingCardInfo {
  message_id: string;
  room_id: string;
  decision_id: string;
  version: number;
  kind: DecisionKind;
  title: string;
  status: DecisionStatus;
  expires_at?: string;
  tier: ApprovalTier;
  action: ApprovalAction;
  policy_reason: string;
  codex_can_decide: boolean;
  details: Record<string, unknown>;
}

export interface AutoApprovalAuditEntry {
  decision_id: string;
  version: number;
  kind: DecisionKind;
  title: string;
  matched_rule: string;
  outcome: "approved" | "conflict_or_expired" | "error";
  error?: string;
}

export type JobStatus = "running" | "completed" | "aborted" | "pending_approval";
export type ActivityEvidenceStatus = "evidenced" | "unknown";
export type StageEvidenceStatus = "evidenced" | "historical_only" | "unknown";
export type PaginationEvidenceState = "drained" | "truncated" | "unobserved" | "unknown_latest_failed";

export interface WorkerReportedPhase {
  value: string;
  source_message_id: string;
  reported_at: string;
  evidence_source: "worker_message_text";
  verified_by_solver: false;
}

export interface WorkerReportedBudget {
  used: number;
  limit: number;
  raw: string;
  source_message_id: string;
  reported_at: string;
  evidence_source: "worker_message_text";
  verified_by_solver: false;
}

export interface WorkerReportedProgress {
  phase: WorkerReportedPhase | "unknown";
  budget: WorkerReportedBudget | "unknown";
  note: string;
}

export interface ProgressChannels {
  delivered: {
    status:
      | "none"
      | "initial_worker_replied"
      | "all_followups_worker_replied"
      | "partial_followups_worker_replied"
      | "followup_committed_unconfirmed";
    committed_count: number;
    worker_replied_count: number;
    unconfirmed_count: number;
    initial_task: {
      status: "worker_replied" | "unconfirmed";
      reply_count: number;
    };
    followup_inputs: {
      status: "none" | "all_worker_replied" | "partial_worker_replied" | "committed_unconfirmed";
      committed_count: number;
      worker_replied_count: number;
      unconfirmed_count: number;
      receipts: Array<{
        message_id: string;
        dispatch_status: "committed";
        delivery_status: "unknown" | "worker_replied";
        worker_reply_id: string | null;
        worker_reply_at: string | null;
      }>;
    };
  };
  worker_reported: {
    status: "reported" | "unknown";
    phase: WorkerReportedPhase | "unknown";
    budget: WorkerReportedBudget | "unknown";
    last_report_at: string | null;
    last_report_message_id: string | null;
  };
  agent_presentation: {
    stage_evidence_status: StageEvidenceStatus;
    current_stage: string | null;
    last_observed_stage: string | null;
    run_status: RoomRunState | null;
    run_queued: boolean | null;
  };
  real_solver_activity: {
    status: "unknown";
    reason: string;
  };
}

export interface InputReceipt {
  job_id: string;
  room_id: string;
  message_id: string;
  idempotency_key: string;
  dispatch_status: "committed";
  delivery_status: "unknown" | "worker_replied";
  execution_status: "unknown";
  target_run: "unknown";
  pause_confirmation_status: "unknown";
  pause_confirmation_reason: string;
  committed_at: string;
  worker_reply_id?: string;
  worker_reply_at?: string;
}

export interface JobRecord {
  id: string;
  roomId: string;
  agentActorId: string;
  agentName: string;
  prompt: string;
  triggerMessageId: string;
  seenTrigger: boolean;
  cursorSeq: number;
  runId?: string;
  runStatus?: RoomRunState;
  runQueued?: boolean;
  runVisibilityKind?: RoomRunVisibilityKind;
  runQueueAhead?: number;
  runVisibilityTitle?: string;
  replied: boolean;
  stopReason?: string;
  status: JobStatus;
  replies: Message[];
  replyMessageIds: Set<string>;
  replySequences: Map<string, number>;
  inputReceipts?: Map<string, InputReceipt>;
  inputReceiptSeq?: number;
  lastActivityAt?: string;
  activitySource?: string;
  currentStage?: string;
  stageSource?: string;
  stageAt?: string;
  stageActivityId?: string;
  stageSeq?: number;
  statusSeq?: number;
  runEventSeq?: number;
  presentationRunId?: string;
  presentationOrdinal?: number;
  cardsByMessageId: Map<string, DecisionRequestedMessageCard>;
  processedCardVersions: Map<string, string>;
  hydratedDocuments?: Map<string, CachedDocumentEntry>;
  followupWaiting?: boolean;
  autoApprovals: AutoApprovalAuditEntry[];
  createdAt: string;
  updatedAt: string;
}
