import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { JobManager } from "../src/job-manager.js";

interface StoredMessage {
  id: string;
  tenant_id: string;
  room_id: string;
  author: { id: string; tenant_id: string; kind: "human" | "agent"; display_name: string };
  message_kind: "conversation" | "agent_runtime" | "room_notice";
  raw_message: string;
  segments: Array<Record<string, unknown>>;
  attachments: unknown[];
  card?: Record<string, unknown>;
  reply_to_message_id?: string;
  created_at: string;
}

class MockTeamHubServer {
  private server;
  baseUrl = "";
  private seq = 0;
  private cookieToken = "tok_1";
  expireNextEventPoll = false;
  delayEventsMs = 0;
  delayDecisionMs = 0;
  messageFailure: "unauthorized" | "conflict" | "disconnect" | "hang" | "badrequest" | "forbidden" | "servererror" | null = null;
  readonly rooms = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, StoredMessage>();
  readonly eventsByRoom = new Map<string, Array<Record<string, unknown>>>();
  readonly decisions = new Map<string, { messageId: string; roomId: string; card: Record<string, unknown> }>();
  readonly canceledRuns: string[] = [];
  readonly idempotencySeen = new Set<string>();
  readonly documents = new Map<
    string,
    {
      meta: Record<string, unknown>;
      filename: string;
      mediaType: string;
      bytes: Buffer;
      retry202Once?: boolean;
    }
  >();

  constructor() {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveListen) => this.server.listen(0, "127.0.0.1", resolveListen));
    const addr = this.server.address() as { port: number };
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
  }

  private pushEvent(roomId: string, eventType: string, payload: Record<string, unknown>): number {
    const list = this.eventsByRoom.get(roomId) ?? [];
    const roomSeq = list.length + 1;
    list.push({
      event_id: `evt_${++this.seq}`,
      tenant_id: "tenant_1",
      room_id: roomId,
      room_seq: roomSeq,
      occurred_at: new Date().toISOString(),
      event_type: eventType,
      payload,
    });
    this.eventsByRoom.set(roomId, list);
    return roomSeq;
  }

  appendAgentMessage(
    roomId: string,
    text: string,
    card?: Record<string, unknown>,
    extras?: {
      segments?: Array<Record<string, unknown>>;
      attachments?: Array<Record<string, unknown>>;
      replyTo?: string;
      authorId?: string;
    }
  ): StoredMessage {
    const id = `msg_${++this.seq}`;
    const segments = extras?.segments ?? [{ type: "text", content: text }];
    const msg: StoredMessage = {
      id,
      tenant_id: "tenant_1",
      room_id: roomId,
      author: { id: extras?.authorId ?? "agent_opu", tenant_id: "tenant_1", kind: "agent", display_name: "opu" },
      ...(extras?.replyTo ? {reply_to_message_id: extras.replyTo} : {}),
      message_kind: "conversation",
      raw_message: text,
      segments,
      attachments: extras?.attachments ?? [],
      card,
      created_at: new Date().toISOString(),
    };
    this.messages.set(id, msg);
    if (card) {
      this.decisions.set(card.decision_id as string, { messageId: id, roomId, card });
    }
    this.pushEvent(roomId, "message.created", { kind: "message.created", message: msg });
    return msg;
  }

  emitRunStatus(roomId: string, runId: string, status: "active" | "completed" | "aborted", replied: boolean, stopReason?: string) {
    this.pushEvent(roomId, "agent_run.status_changed", {
      kind: "agent_run.status_changed",
      run: {
        run_id: runId,
        room_id: roomId,
        replied,
        agent: { id: "agent_opu", kind: "agent", display_name: "opu" },
        status,
        event_ordinal: ++this.seq,
        ...(stopReason ? { stop_reason: stopReason } : {}),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
  }

  private triggerScenario(roomId: string, prompt: string) {
    const runId = `run_${++this.seq}`;
    this.emitRunStatus(roomId, runId, "active", false);

    if (prompt.includes("SCENARIO_HOLD")) return;
    if (prompt.includes("SCENARIO_MULTI_MSG")) {
      // Simulate TeamHub setting replied=true early on an active run before final completion.
      this.appendAgentMessage(roomId, "收到，正在核查资料...");
      this.emitRunStatus(roomId, runId, "active", true);
      setTimeout(() => {
        this.emitRunStatus(roomId, runId, "active", false);
        this.appendAgentMessage(roomId, "核查完成，最终结论：可以上线。");
        this.emitRunStatus(roomId, runId, "completed", true);
      }, 150);
      return;
    }

    if (prompt.includes("SCENARIO_ASYNC_LONG")) {
      setTimeout(() => {
        this.appendAgentMessage(roomId, "长耗时分析已完成。");
        this.emitRunStatus(roomId, runId, "completed", true);
      }, 650);
      return;
    }

    if (prompt.includes("SCENARIO_AUTO_ALLOW")) {
      this.appendAgentMessage(roomId, "需要检查 git 状态", {
        card_type: "personal_notice",
        intent: "decision_requested",
        version: 1,
        decision_owner: { id: "human_1", kind: "human", display_name: "刘博" },
        requester: { id: "agent_opu", kind: "agent", display_name: "opu" },
        decision_id: "dec_auto_git",
        kind: "runtime_permission",
        title: "Run git status",
        status: "pending",
        runtime_permission: {
          kind: "code",
          title: "Run git status",
          rationale: "Check clean working tree",
          tool: "run_command",
          input: "git status",
        },
      });
      return;
    }

    if (prompt.includes("SCENARIO_CHAINED_DANGER")) {
      this.appendAgentMessage(roomId, "需要执行危险命令", {
        card_type: "personal_notice",
        intent: "decision_requested",
        version: 1,
        decision_owner: { id: "human_1", kind: "human", display_name: "刘博" },
        requester: { id: "agent_opu", kind: "agent", display_name: "opu" },
        decision_id: "dec_danger",
        kind: "runtime_permission",
        title: "Run chained command",
        status: "pending",
        runtime_permission: {
          kind: "code",
          title: "Run chained command",
          rationale: "Cleanup",
          tool: "run_command",
          input: "git status && rm -rf /",
        },
      });
      return;
    }

    if (prompt.includes("SCENARIO_QUESTION")) {
      this.appendAgentMessage(roomId, "请选择发布方式", {
        card_type: "personal_notice",
        intent: "decision_requested",
        version: 1,
        decision_owner: { id: "human_1", kind: "human", display_name: "刘博" },
        requester: { id: "agent_opu", kind: "agent", display_name: "opu" },
        decision_id: "dec_question_1",
        kind: "question",
        title: "选择部署环境",
        status: "pending",
        question: {
          questions: [
            {
              id: "env",
              prompt: "目标环境",
              input: "radio",
              options: [
                { id: "staging", label: "Staging" },
                { id: "prod", label: "Production" },
              ],
            },
          ],
        },
      });
      return;
    }

    if (prompt.includes("SCENARIO_HIGH_RISK")) {
      this.appendAgentMessage(roomId, "请求对外发邮件与系统权限", {
        card_type: "personal_notice",
        intent: "decision_requested",
        version: 1,
        decision_owner: { id: "human_1", kind: "human", display_name: "刘博" },
        requester: { id: "agent_opu", kind: "agent", display_name: "opu" },
        decision_id: "dec_connector_1",
        kind: "connector_write",
        title: "Send Gmail",
        status: "pending",
        connector_write: {
          kind: "message",
          app: "gmail",
          title: "Send Gmail",
          account: "user@example.com",
          tool: "GMAIL_SEND_EMAIL",
          input: "{}",
        },
      });
      this.appendAgentMessage(roomId, "请求屏幕录制权限", {
        card_type: "personal_notice",
        intent: "decision_requested",
        version: 1,
        decision_owner: { id: "human_1", kind: "human", display_name: "刘博" },
        requester: { id: "agent_opu", kind: "agent", display_name: "opu" },
        decision_id: "dec_comp_perm_1",
        kind: "computer_permission",
        title: "Screen Recording",
        status: "pending",
          computer_permission: {
            computer_id: "comp_1",
            subject: "Linger",
            permissions: ["screen_recording"],
          },
        });
      return;
    }

    if (prompt.includes("SCENARIO_DOC_INLINE")) {
      const docId = "doc_bk_small";
      const body = Buffer.from("# Linger MCP 调研结论\n- Linger 是 MCP 宿主客户端\n- 通过 /v0 HTTP API 可安全桥接");
      this.documents.set(docId, {
        filename: "linger-mcp-research.md",
        mediaType: "text/markdown",
        bytes: body,
        retry202Once: true,
        meta: {
          id: docId,
          tenant_id: "tenant_1",
          title: "Linger MCP 调研报告",
          format: "native",
          representation_format: "markdown",
          status: "active",
          current_version: null,
          draft_capability: "read",
          can_edit_native_content: true,
          capabilities: { read: true, write: false, manage: false, delete: false, duplicate: true, export: true, comment: true, use_as_context: true },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
      this.appendAgentMessage(roomId, "调研已完成，详见文档卡片：Linger MCP 调研报告", undefined, {
        segments: [
          { type: "text", content: "调研已完成，详见文档卡片：" },
          { type: "document", content: "Linger MCP 调研报告", document_id: docId, presentation: "card" },
        ],
      });
      this.emitRunStatus(roomId, runId, "completed", true);
      return;
    }

    if (prompt.includes("SCENARIO_DOC_TRUNCATED")) {
      const docId = "doc_bk_huge";
      const content = `${"A".repeat(1100)}TAIL_MARKER`;
      this.documents.set(docId, {
        filename: "huge-report.md",
        mediaType: "text/markdown",
        bytes: Buffer.from(content),
        meta: {
          id: docId,
          tenant_id: "tenant_1",
          title: "超长调研报告",
          format: "native",
          representation_format: "markdown",
          status: "active",
          current_version: null,
          draft_capability: "read",
          can_edit_native_content: true,
          capabilities: { read: true, write: false, manage: false, delete: false, duplicate: true, export: true, comment: true, use_as_context: true },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
      this.appendAgentMessage(roomId, "完整超长报告已生成超长调研报告", undefined, {
        segments: [
          { type: "text", content: "完整超长报告已生成" },
          { type: "document", content: "超长调研报告", document_id: docId, presentation: "card" },
        ],
      });
      this.emitRunStatus(roomId, runId, "completed", true);
      return;
    }

    if (prompt.includes("SCENARIO_BINARY_ATT")) {
      const docId = "doc_bin_pdf";
      const binBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0x42, 0x49, 0x4e]);
      this.documents.set(docId, {
        filename: "architecture.pdf",
        mediaType: "application/pdf",
        bytes: binBytes,
        meta: {
          id: docId,
          tenant_id: "tenant_1",
          title: "architecture.pdf",
          format: "file",
          representation_format: "binary",
          status: "active",
          current_version: { id: "ver_bin_1", version_number: 1, sha256: "c".repeat(64) },
          draft_capability: "none",
          can_edit_native_content: false,
          capabilities: { read: true, write: false, manage: false, delete: false, duplicate: true, export: true, comment: true, use_as_context: true },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
      this.appendAgentMessage(roomId, "架构 PDF 附件已上传", undefined, {
        segments: [{ type: "text", content: "架构 PDF 附件已上传" }],
        attachments: [
          {
            id: "att_pdf",
            document_id: docId,
            document_version_id: "ver_bin_1",
            filename: "architecture.pdf",
            media_type: "application/pdf",
            size_bytes: binBytes.length,
            sha256: "c".repeat(64),
            available: true,
          },
        ],
      });
      this.emitRunStatus(roomId, runId, "completed", true);
      return;
    }

    if (prompt.includes("SCENARIO_FOLLOWUP_ASYNC")) {
      this.appendAgentMessage(roomId, "收到，我先启动后台任务深入查一下。");
      this.emitRunStatus(roomId, runId, "completed", true);
      setTimeout(() => {
        const followupRunId = `run_followup_${++this.seq}`;
        const docId = "doc_followup_1";
        this.documents.set(docId, {
          filename: "followup.md",
          mediaType: "text/markdown",
          bytes: Buffer.from("## 后台异步补充结论\n实测验证完成。"),
          meta: {
            id: docId,
            tenant_id: "tenant_1",
            title: "后台调研报告",
            format: "native",
            representation_format: "markdown",
            status: "active",
            current_version: null,
            draft_capability: "read",
            can_edit_native_content: true,
            capabilities: { read: true, write: false, manage: false, delete: false, duplicate: true, export: true, comment: true, use_as_context: true },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        });
        this.emitRunStatus(roomId, followupRunId, "active", false);
        this.appendAgentMessage(roomId, "后台任务完成：后台调研报告", undefined, {
          segments: [
            { type: "text", content: "后台任务完成：" },
            { type: "document", content: "后台调研报告", document_id: docId, presentation: "card" },
          ],
        });
        this.emitRunStatus(roomId, followupRunId, "completed", true);
      }, 220);
      return;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedUrl = new URL(req.url ?? "/", this.baseUrl);
    const path = parsedUrl.pathname;

    if (req.method === "POST" && path === "/v0/auth/login") {
      this.cookieToken = `tok_${++this.seq}`;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `teamhub_session=${this.cookieToken}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end(
        JSON.stringify({
          id: "sess_1",
          account_id: "acct_1",
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 86400_000).toISOString(),
          identity: {
            account: { id: "acct_1", email: "liubo@example.com", created_at: new Date().toISOString() },
            actors: [{ id: "human_1", tenant_id: "tenant_1", kind: "human", display_name: "刘博", created_at: new Date().toISOString() }],
          },
        })
      );
      return;
    }

    if (!(req.headers.cookie ?? "").includes(`teamhub_session=${this.cookieToken}`)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "expired", request_id: "r1" } }));
      return;
    }

    if (req.method === "GET" && path === "/v0/tenants/tenant_1/agents") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              actor: { id: "agent_opu", tenant_id: "tenant_1", kind: "agent", display_name: "opu", created_at: new Date().toISOString() },
              agent_management_id: "mgmt_opu",
              agent_type: "general",
              description: "Deep research analyst",
              configuration_revision: 1,
              instructions: "Analyze deeply",
              runtime: { model: "claude-opus-5.5" },
              visibility_scope: "workspace",
              created_by: { id: "human_1", tenant_id: "tenant_1", kind: "human", display_name: "刘博" },
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
          page: { has_more: false },
        })
      );
      return;
    }

    if (req.method === "GET" && path === "/v0/tenants/tenant_1/agent-availability") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [{ actor_id: "agent_opu", availability: { status: "online", label: "Online", active_task_count: 0 } }],
          page: { has_more: false },
        })
      );
      return;
    }

    if (req.method === "GET" && path === "/v0/tenants/tenant_1/rooms") {
      const items = [...this.rooms.values()].map((room) => ({
        ...room,
        latest_room_seq: Math.max(1, (this.eventsByRoom.get(room.id as string) ?? []).length),
        read_through_room_seq: 0,
        unread_message_count: 0,
        unread_mention_count: 0,
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items, page: { has_more: false } }));
      return;
    }

    if (req.method === "POST" && path === "/v0/tenants/tenant_1/rooms") {
      const body = JSON.parse(rawBody) as { name: string; description?: string };
      const room = {
        id: `room_${++this.seq}`,
        tenant_id: "tenant_1",
        kind: "room",
        name: body.name,
        description: body.description ?? "",
        created_by: { id: "human_1", tenant_id: "tenant_1", kind: "human", display_name: "刘博" },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.rooms.set(room.id, room);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(room));
      return;
    }

    const roomLookup = /^\/v0\/rooms\/([^/]+)$/.exec(path);
    if (roomLookup && req.method === "GET") {
      const room = this.rooms.get(decodeURIComponent(roomLookup[1] as string));
      res.writeHead(room ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(room ?? {error:{code:"NOT_FOUND",message:"not found"}}));
      return;
    }
    const msgMatch = /^\/v0\/rooms\/([^/]+)\/messages$/.exec(path);
    if (msgMatch) {
      const roomId = decodeURIComponent(msgMatch[1] as string);
      if (req.method === "GET") {
        const roomMsgs = [...this.messages.values()].filter((m) => m.room_id === roomId);
        const events = this.eventsByRoom.get(roomId) ?? [];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            items: roomMsgs,
            page: { has_more: false },
            snapshot_room_seq: events.length,
          })
        );
        return;
      }
      if (req.method === "POST") {
        if (this.messageFailure) {
          const failure = this.messageFailure; this.messageFailure = null;
          if (failure === "disconnect") { req.socket.destroy(); return; }
          if (failure === "hang") { await new Promise(resolve => setTimeout(resolve, 1300)); res.writeHead(504); res.end(); return; }
          const codes = {unauthorized:[401,"UNAUTHENTICATED"],conflict:[409,"IDEMPOTENCY_CONFLICT"],badrequest:[400,"BAD_REQUEST"],forbidden:[403,"FORBIDDEN"],servererror:[500,"SERVER_ERROR"]} as const;
          const [status, code] = codes[failure];
          res.writeHead(status, {"Content-Type":"application/json"});
          res.end(JSON.stringify({error:{code,message:"mock failure"}}));
          return;
        }
        const idemKey = req.headers["idempotency-key"];
        if (typeof idemKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(idemKey)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "INVALID_IDEMPOTENCY_KEY", message: "bad key", request_id: "r" } }));
          return;
        }
        assert.equal(this.idempotencySeen.has(idemKey), false);
        this.idempotencySeen.add(idemKey);
        const body = JSON.parse(rawBody) as {
          raw_message: string;
          segments: Array<{ type: string; content: string; target?: string; target_type?: string }>;
        };
        assert.equal(body.segments.map((s) => s.content).join(""), body.raw_message);
        const msgId = `msg_${++this.seq}`;
        const msg: StoredMessage = {
          id: msgId,
          tenant_id: "tenant_1",
          room_id: roomId,
          author: { id: "human_1", tenant_id: "tenant_1", kind: "human", display_name: "刘博" },
          message_kind: "conversation",
          raw_message: body.raw_message,
          segments: body.segments,
          attachments: [],
          created_at: new Date().toISOString(),
        };
        this.messages.set(msgId, msg);
        this.pushEvent(roomId, "message.created", { kind: "message.created", message: msg });
        if (body.segments.some((s) => s.type === "reference" && s.target === "agent_opu" && s.target_type === "agent")) {
          this.triggerScenario(roomId, body.raw_message);
        }
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(msg));
        return;
      }
    }

    const singleMsgMatch = /^\/v0\/rooms\/([^/]+)\/messages\/([^/]+)$/.exec(path);
    if (singleMsgMatch && req.method === "GET") {
      const roomId = decodeURIComponent(singleMsgMatch[1] as string);
      const messageId = decodeURIComponent(singleMsgMatch[2] as string);
      const msg = this.messages.get(messageId);
      if (!msg || msg.room_id !== roomId) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "MESSAGE_NOT_FOUND", message: "not found", request_id: "r" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(msg));
      return;
    }

    const presentation = /^\/v0\/rooms\/([^/]+)\/runs\/([^/]+)\/runtime-presentation-events$/.exec(path);
    if (presentation && req.method === "GET") {
      const after = Number(parsedUrl.searchParams.get("after") ?? "0");
      res.writeHead(200, {"Content-Type":"application/json"});
      res.end(JSON.stringify({items:after < 1 ? [{event_ordinal:"1",segment_id:"segment1",event:{type:"plan.updated",steps:[{status:"in_progress",content:"Inspect evidence"}]}}] : [],has_more:false}));
      return;
    }

    const eventsMatch = /^\/v0\/rooms\/([^/]+)\/events$/.exec(path);
    if (eventsMatch && req.method === "GET") {
      if (this.delayEventsMs) { const ms = this.delayEventsMs; this.delayEventsMs = 0; await new Promise(resolve => setTimeout(resolve, ms)); }
      if (this.expireNextEventPoll) {
        this.expireNextEventPoll = false;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "session expired", request_id: "r_exp" } }));
        return;
      }
      const roomId = decodeURIComponent(eventsMatch[1] as string);
      const after = Number.parseInt(parsedUrl.searchParams.get("after") ?? "0", 10);
      const all = this.eventsByRoom.get(roomId) ?? [];
      const remaining = all.filter((e) => (e.room_seq as number) > after);
      const page = remaining.slice(0, 2);
      const items = page.length && after > 0 ? [all.find(e => e.room_seq === after), ...page].filter(Boolean) : page;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items,
          latest_room_seq: all.length,
          has_more: remaining.length > page.length,
        })
      );
      return;
    }

    const decideMatch = /^\/v0\/decisions\/([^/]+)$/.exec(path);
    if (decideMatch && req.method === "POST") {
      if (this.delayDecisionMs) { const ms = this.delayDecisionMs; this.delayDecisionMs = 0; await new Promise(resolve => setTimeout(resolve, ms)); }
      const decisionId = decodeURIComponent(decideMatch[1] as string);
      const entry = this.decisions.get(decisionId);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "CARD_SOURCE_NOT_FOUND", message: "not found", request_id: "r" } }));
        return;
      }
      const reqBody = JSON.parse(rawBody) as { expected_version: number; decision: string; comment?: string; answers?: Record<string, unknown> };
      const card = entry.card;
      if (reqBody.decision === "approve" && reqBody.comment) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INVALID_CARD", message: "comment forbidden on approve", request_id: "r" } }));
        return;
      }
      if (card.kind === "computer_permission" && reqBody.decision !== "deny") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INVALID_CARD", message: "cannot approve computer_permission via API", request_id: "r" } }));
        return;
      }
      if (card.status !== "pending" || reqBody.expected_version !== card.version) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "CARD_CONFLICT", message: "version mismatch or not pending", request_id: "r" } }));
        return;
      }

      card.version = (card.version as number) + 1;
      card.status = reqBody.decision === "approve" ? "approved" : reqBody.decision === "submit" ? "answered" : "denied";
      const msg = this.messages.get(entry.messageId)!;
      msg.card = { ...card };
      this.pushEvent(entry.roomId, "card.changed", { kind: "card.changed", message_id: entry.messageId, version: card.version });

      if (decisionId === "dec_auto_git" && reqBody.decision === "approve") {
        setTimeout(() => {
          this.appendAgentMessage(entry.roomId, "git status 干净，工作区无未提交改动。");
          this.emitRunStatus(entry.roomId, `run_after_${decisionId}`, "completed", true);
        }, 40);
      } else if (decisionId === "dec_danger" && reqBody.decision === "deny") {
        setTimeout(() => {
          this.appendAgentMessage(entry.roomId, "已取消危险命令执行。");
          this.emitRunStatus(entry.roomId, `run_after_${decisionId}`, "completed", true);
        }, 40);
      } else if (decisionId === "dec_question_1" && reqBody.decision === "submit") {
        setTimeout(() => {
          this.appendAgentMessage(entry.roomId, `收到环境选择：${JSON.stringify(reqBody.answers)}`);
          this.emitRunStatus(entry.roomId, `run_after_${decisionId}`, "completed", true);
        }, 40);
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(msg));
      return;
    }

    const cancelMatch = /^\/v0\/rooms\/([^/]+)\/runs\/([^/]+)\/cancel$/.exec(path);
    if (cancelMatch && req.method === "POST") {
      // Strictly enforce OpenAPI RoomRunCancelRequest: required request_id, additionalProperties: false.
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      const keys = Object.keys(body);
      if (
        keys.length !== 1 ||
        keys[0] !== "request_id" ||
        typeof body.request_id !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(body.request_id)
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INVALID_REQUEST", message: "invalid RoomRunCancelRequest", request_id: "r" } }));
        return;
      }
      const runId = decodeURIComponent(cancelMatch[2] as string);
      this.canceledRuns.push(runId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ run_id: runId, status: "active", agent_actor_id: "agent_opu", message_ids: [] }));
      return;
    }

    const docMetaMatch = /^\/v0\/documents\/([^/]+)$/.exec(path);
    if (docMetaMatch && req.method === "GET") {
      const docId = decodeURIComponent(docMetaMatch[1] as string);
      const entry = this.documents.get(docId);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "missing doc", request_id: "r_doc" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(entry.meta));
      return;
    }

    const docDlMatch = /^\/v0\/documents\/([^/]+)\/downloads$/.exec(path);
    if (docDlMatch && req.method === "GET") {
      const docId = decodeURIComponent(docDlMatch[1] as string);
      const entry = this.documents.get(docId);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "missing doc", request_id: "r_doc_dl" } }));
        return;
      }
      if (entry.retry202Once) {
        entry.retry202Once = false;
        res.writeHead(202, { "Content-Type": "application/json", "Retry-After": "1" });
        res.end(JSON.stringify({ error: { code: "RENDERING", message: "rendering", request_id: "r_202" } }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": entry.mediaType,
        "Content-Disposition": `attachment; filename="${entry.filename}"`,
      });
      res.end(entry.bytes);
      return;
    }

    const docVerMatch = /^\/v0\/document-versions\/([^/]+)\/content$/.exec(path);
    if (docVerMatch && req.method === "GET") {
      const verId = decodeURIComponent(docVerMatch[1] as string);
      for (const entry of this.documents.values()) {
        const curVer = entry.meta.current_version as { id?: string } | null;
        if (curVer?.id === verId) {
          res.writeHead(200, {
            "Content-Type": entry.mediaType,
            "Content-Disposition": `attachment; filename="${entry.filename}"`,
          });
          res.end(entry.bytes);
          return;
        }
      }
      res.writeHead(404);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  }
}

function parseToolJson(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const first = result.content[0]?.text ?? "";
  return JSON.parse(first) as Record<string, unknown>;
}

test("Stdio MCP Server E2E flows with opu tiered approval policy", async t => {
  const tempDir = await mkdtemp(join(tmpdir(), "linger-e2e-"));
  const sessionFile = join(tempDir, "session.json");
  const downloadDir = join(tempDir, "downloads");
  const mock = new MockTeamHubServer();
  await mock.start();

  const serverEntry = resolve(process.cwd(), "dist/src/index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      PATH: process.env.PATH ?? "",
      LINGER_URL: mock.baseUrl,
      LINGER_EMAIL: "liubo@example.com",
      LINGER_PASSWORD: "demo-password",
      LINGER_SESSION_FILE: sessionFile,
      LINGER_DOWNLOAD_DIR: downloadDir,
      LINGER_INLINE_DOCUMENT_MAX_CHARS: "1024",
      LINGER_POLL_INTERVAL_MS: "100",
      LINGER_REQUEST_TIMEOUT_MS: "1000",
      LINGER_DEFAULT_WAIT_SECONDS: "2",
      LINGER_APPROVAL_MODE: "tiered",
    },
  });
  const client = new Client({ name: "e2e-test-client", version: "0.1.0" });

  try {
    await client.connect(transport);

    // 1. Discover agents
    const listed = parseToolJson(
      (await client.callTool({ name: "linger_list_agents", arguments: {} })) as never
    );
    const agents = listed.agents as Array<Record<string, unknown>>;
    assert.equal(agents.length, 1);
    assert.equal(agents[0]?.display_name, "opu");

    // 2. Multi-message response ignores early active replied=true flip and waits for completed status
    const multi = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_MULTI_MSG", wait_seconds: 5 },
      })) as never
    );
    assert.equal(multi.status, "completed");
    assert.match(multi.reply_text as string, /正在核查资料/);
    assert.match(multi.reply_text as string, /可以上线/);

    // 3. Long-running async job returns running job_id, then concurrent linger_get_reply + 401 recovery completes cleanly
    mock.expireNextEventPoll = true;
    const asyncStart = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_ASYNC_LONG", wait_seconds: 0 },
      })) as never
    );
    assert.equal(asyncStart.status, "running");
    assert.ok(typeof asyncStart.job_id === "string");

    const sameAgentBlocked = await client.callTool({name:"linger_ask_agent",arguments:{agent:"opu",prompt:"SCENARIO_MULTI_MSG",wait_seconds:1}});
    assert.equal(sameAgentBlocked.isError, true);
    const pendingPoll = client.callTool({ name: "linger_get_reply", arguments: { job_id: asyncStart.job_id, wait_seconds: 2 } });
    await new Promise(resolve => setTimeout(resolve, 100));
    const statusStart = Date.now();
    const cached = parseToolJson((await client.callTool({name:"linger_get_status",arguments:{job_id:asyncStart.job_id}})) as never);
    assert.equal(cached.task_state, "running");
    assert.equal(cached.current_stage, "Inspect evidence");
    assert.ok(Date.now() - statusStart < 500);
    const sent = parseToolJson((await client.callTool({name:"linger_send_input",arguments:{job_id:asyncStart.job_id,message:"Follow-up",idempotency_key:"input-key-123"}})) as never);
    assert.equal(sent.dispatch_status, "committed");
    assert.equal(sent.delivery_status, "unknown");
    assert.equal(sent.execution_status, "unknown");
    assert.equal(sent.target_run, "unknown");
    assert.ok(Date.now() - statusStart < 500);
    mock.messageFailure = "unauthorized";
    const reauthenticated = parseToolJson((await client.callTool({name:"linger_send_input",arguments:{job_id:asyncStart.job_id,message:"Auth retry",idempotency_key:"input-auth-123"}})) as never);
    assert.equal(reauthenticated.dispatch_status, "committed");
    mock.messageFailure = "conflict";
    const apiConflict = await client.callTool({name:"linger_send_input",arguments:{job_id:asyncStart.job_id,message:"conflict",idempotency_key:"input-conflict-123"}});
    assert.equal(parseToolJson(apiConflict as never).error, "IDEMPOTENCY_CONFLICT");
    mock.messageFailure = "disconnect";
    const disconnected = await client.callTool({name:"linger_send_input",arguments:{job_id:asyncStart.job_id,message:"disconnect",idempotency_key:"input-disconnect-123"}});
    assert.equal(parseToolJson(disconnected as never).error, "DELIVERY_UNKNOWN");
    const conflict = await client.callTool({name:"linger_send_input",arguments:{job_id:asyncStart.job_id,message:"Different",idempotency_key:"input-key-123"}});
    assert.equal(parseToolJson(conflict as never).error, "IDEMPOTENCY_CONFLICT");
    await pendingPoll;
    const delta = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:asyncStart.job_id,wait_seconds:0,after_cursor:asyncStart.cursor_seq}})) as never);
    assert.ok((delta.new_reply_count as number) > 0);
    const repeated = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:asyncStart.job_id,wait_seconds:0,after_cursor:asyncStart.cursor_seq}})) as never);
    assert.deepEqual(repeated.new_replies, delta.new_replies);
    const summary = parseToolJson((await client.callTool({name:"linger_get_status",arguments:{job_id:asyncStart.job_id}})) as never);
    assert.ok(summary.last_activity_at);
    assert.ok(["run_status", "worker_message"].includes(summary.activity_source as string));
    assert.ok(summary.last_worker_report);
    assert.equal(summary.current_stage, null);
    assert.equal(summary.last_observed_stage, "Inspect evidence");
    assert.equal(summary.last_observed_stage_source, "plan.updated");
    assert.equal(delta.stage_changed, true);
    const activityAt = summary.last_activity_at;
    await client.callTool({name:"linger_get_reply",arguments:{job_id:asyncStart.job_id,wait_seconds:0}});
    const summaryAgain = parseToolJson((await client.callTool({name:"linger_get_status",arguments:{job_id:asyncStart.job_id}})) as never);
    assert.equal(summaryAgain.last_activity_at, activityAt);
    const empty = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:asyncStart.job_id,wait_seconds:0,after_cursor:delta.next_cursor}})) as never);
    assert.equal(empty.new_reply_count, 0);
    assert.equal(empty.reply_changed, false);
    const invalidCursor = await client.callTool({name:"linger_get_reply",arguments:{job_id:asyncStart.job_id,wait_seconds:0,after_cursor:(delta.next_cursor as number) + 1}});
    assert.equal(parseToolJson(invalidCursor as never).error,"INVALID_CURSOR");
    const ended = await client.callTool({name:"linger_send_input",arguments:{job_id:asyncStart.job_id,message:"too late"}});
    assert.equal(parseToolJson(ended as never).error, "JOB_NOT_RUNNING");

    const [asyncDoneA, asyncDoneB] = await Promise.all([
      client.callTool({ name: "linger_get_reply", arguments: { job_id: asyncStart.job_id, wait_seconds: 5 } }),
      client.callTool({ name: "linger_get_reply", arguments: { job_id: asyncStart.job_id, wait_seconds: 5 } }),
    ]);
    assert.equal(parseToolJson(asyncDoneA as never).status, "completed");
    assert.equal(parseToolJson(asyncDoneB as never).status, "completed");
    assert.match(parseToolJson(asyncDoneA as never).reply_text as string, /长耗时分析已完成/);

    // 4. Allowlisted runtime_permission(code) auto-approved with audit record
    const autoApproved = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_AUTO_ALLOW", wait_seconds: 5 },
      })) as never
    );
    assert.equal(autoApproved.status, "completed");
    assert.match(autoApproved.reply_text as string, /git status 干净/);
    const audits = autoApproved.auto_approvals as Array<Record<string, unknown>>;
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.outcome, "approved");
    assert.equal(audits[0]?.matched_rule, "cmd_prefix:git status");

    // 5. Chained dangerous shell command is NOT auto-approved -> pending_approval -> Codex denies
    const chained = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_CHAINED_DANGER", wait_seconds: 3 },
      })) as never
    );
    assert.equal(chained.status, "pending_approval");
    const dangerCards = chained.pending_cards as Array<Record<string, unknown>>;
    assert.equal(dangerCards.length, 1);
    assert.equal(dangerCards[0]?.decision_id, "dec_danger");
    assert.equal(dangerCards[0]?.codex_can_decide, true);
    const pendingSummary = parseToolJson((await client.callTool({name:"linger_get_status",arguments:{job_id:chained.job_id}})) as never);
    assert.equal(pendingSummary.task_state, "waiting_user_decision");
    assert.equal(pendingSummary.pending_decision_count, 1);
    const pendingSend = await client.callTool({name:"linger_send_input",arguments:{job_id:chained.job_id,message:"not while awaiting"}});
    assert.equal(parseToolJson(pendingSend as never).error, "JOB_NOT_RUNNING");
    const missing = await client.callTool({name:"linger_get_status",arguments:{job_id:"missing"}});
    assert.equal(parseToolJson(missing as never).error, "JOB_NOT_FOUND");

    const denyRes = parseToolJson(
      (await client.callTool({
        name: "linger_decide_card",
        arguments: { decision_id: "dec_danger", decision: "deny", comment: "Contains chained rm -rf" },
      })) as never
    );
    assert.equal(denyRes.ok, true);

    const afterDeny = parseToolJson(
      (await client.callTool({
        name: "linger_get_reply",
        arguments: { job_id: chained.job_id, wait_seconds: 3 },
      })) as never
    );
    assert.equal(afterDeny.status, "completed");
    assert.match(afterDeny.reply_text as string, /已取消危险命令执行/);

    // 6. Question card delegated to Codex -> submit answers -> completes
    const qStart = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_QUESTION", wait_seconds: 3 },
      })) as never
    );
    assert.equal(qStart.status, "pending_approval");
    const submitQ = parseToolJson(
      (await client.callTool({
        name: "linger_decide_card",
        arguments: {
          decision_id: "dec_question_1",
          decision: "submit",
          answers: { env: "staging" },
        },
      })) as never
    );
    assert.equal(submitQ.ok, true);

    const qDone = parseToolJson(
      (await client.callTool({
        name: "linger_get_reply",
        arguments: { job_id: qStart.job_id, wait_seconds: 3 },
      })) as never
    );
    assert.equal(qDone.status, "completed");
    assert.match(qDone.reply_text as string, /staging/);

    // 7. High-risk connector_write & computer_permission stay human-only; stale version triggers conflict_or_expired
    const highRisk = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_HIGH_RISK", wait_seconds: 2 },
      })) as never
    );
    assert.equal(highRisk.status, "pending_approval");
    const hrCards = highRisk.pending_cards as Array<Record<string, unknown>>;
    assert.equal(hrCards.length, 2);
    assert.ok(hrCards.every((c) => c.tier === "human" && c.codex_can_decide === false));

    const blockedConnector = parseToolJson(
      (await client.callTool({
        name: "linger_decide_card",
        arguments: { decision_id: "dec_connector_1", decision: "approve" },
      })) as never
    );
    assert.equal(blockedConnector.ok, false);
    assert.equal(blockedConnector.status, "blocked_by_policy");

    const blockedCompPerm = parseToolJson(
      (await client.callTool({
        name: "linger_decide_card",
        arguments: { decision_id: "dec_comp_perm_1", decision: "approve", human_confirmed: true },
      })) as never
    );
    assert.equal(blockedCompPerm.ok, false);
    assert.equal(blockedCompPerm.status, "blocked_by_policy");

    const uncachedBlocked = parseToolJson(
      (await client.callTool({
        name: "linger_decide_card",
        arguments: { decision_id: "dec_unknown_uncached", decision: "approve", human_confirmed: true },
      })) as never
    );
    assert.equal(uncachedBlocked.ok, false);
    assert.equal(uncachedBlocked.status, "blocked_by_policy");

    const staleConflict = parseToolJson(
      (await client.callTool({
        name: "linger_decide_card",
        arguments: { decision_id: "dec_connector_1", decision: "deny", expected_version: 99 },
      })) as never
    );
    assert.equal(staleConflict.ok, false);
    assert.equal(staleConflict.status, "conflict_or_expired");

    // 8. Cancel job (validates OpenAPI RoomRunCancelRequest) & list/read rooms
    const cancelRes = parseToolJson(
      (await client.callTool({
        name: "linger_cancel_job",
        arguments: { job_id: highRisk.job_id },
      })) as never
    );
    assert.equal(cancelRes.canceled, true);

    const roomsRes = parseToolJson(
      (await client.callTool({ name: "linger_list_rooms", arguments: {} })) as never
    );
    assert.equal((roomsRes.rooms as Array<unknown>).length, 1);

    const readRoomRes = parseToolJson(
      (await client.callTool({ name: "linger_read_room", arguments: { room_id: highRisk.room_id, limit: 5 } })) as never
    );
    assert.ok(Array.isArray(readRoomRes.items));

    // 9. Document card auto-inlines small Markdown content in a single call (including 202 retry)
    const docInlined = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_DOC_INLINE", wait_seconds: 5 },
      })) as never
    );
    assert.equal(docInlined.status, "completed");
    const inlinedDocs = docInlined.documents as Array<Record<string, unknown>>;
    assert.equal(inlinedDocs.length, 1);
    assert.equal(inlinedDocs[0]?.status, "inlined");
    assert.match(inlinedDocs[0]?.content as string, /Linger MCP 调研结论/);

    // 10. Truncated large document prompts hint + linger_read_document pagination retrieves full tail
    const docTrunc = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_DOC_TRUNCATED", wait_seconds: 5 },
      })) as never
    );
    const truncDocs = docTrunc.documents as Array<Record<string, unknown>>;
    assert.equal(truncDocs[0]?.status, "truncated");
    assert.equal(truncDocs[0]?.next_offset, 1024);
    assert.match(docTrunc.hint as string, /linger_read_document/);

    const tailRead = parseToolJson(
      (await client.callTool({
        name: "linger_read_document",
        arguments: { document_id: "doc_bk_huge", offset: 1024, max_chars: 1024 },
      })) as never
    );
    assert.match(tailRead.content as string, /TAIL_MARKER$/);
    assert.equal(tailRead.has_more, false);

    // 11. Binary attachment marks status="binary" and save_to_file persists a 0600 local copy
    const binRes = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_BINARY_ATT", wait_seconds: 5 },
      })) as never
    );
    const binDocs = binRes.documents as Array<Record<string, unknown>>;
    assert.equal(binDocs[0]?.status, "binary");

    const savedBinRes = parseToolJson(
      (await client.callTool({
        name: "linger_read_document",
        arguments: { document_id: "doc_bin_pdf", save_to_file: true },
      })) as never
    );
    assert.equal(savedBinRes.is_binary, true);
    assert.ok(typeof savedBinRes.saved_path === "string");
    const binStats = await stat(savedBinRes.saved_path as string);
    if (process.platform !== "win32") assert.equal(binStats.mode & 0o777, 0o600);
    assert.equal((await readFile(savedBinRes.saved_path as string)).slice(0, 8).toString("utf8"), "%PDF-1.7");

    // 12. Follow-up async delivery on an already-completed job is captured via wait_for_followup=true
    const initialDone = parseToolJson(
      (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_FOLLOWUP_ASYNC", wait_seconds: 2 },
      })) as never
    );
    assert.equal(initialDone.status, "completed");
    assert.match(initialDone.reply_text as string, /先启动后台任务/);

      // While wait_for_followup is polling, a concurrent ask_agent on the same agent/room is rejected cleanly.
      const followupPromise = client.callTool({
        name: "linger_get_reply",
        arguments: { job_id: initialDone.job_id, wait_seconds: 5, wait_for_followup: true },
      });
      const concurrentDuringFollowup = (await client.callTool({
        name: "linger_ask_agent",
        arguments: { agent: "opu", prompt: "SCENARIO_MULTI_MSG", wait_seconds: 1 },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      assert.equal(concurrentDuringFollowup.isError, true);
      assert.match(concurrentDuringFollowup.content[0]?.text ?? "", /already has an active job/);

      const followupDone = parseToolJson((await followupPromise) as never);
    assert.equal(followupDone.status, "completed");
    assert.match(followupDone.reply_text as string, /后台任务完成/);
    const followupDocs = followupDone.documents as Array<Record<string, unknown>>;
    assert.equal(followupDocs.length, 1);
    assert.equal(followupDocs[0]?.status, "inlined");
    assert.match(followupDocs[0]?.content as string, /后台异步补充结论/);
    mock.delayDecisionMs = 600;
    const slowApprovalJob = parseToolJson((await client.callTool({name:"linger_ask_agent",arguments:{agent:"opu",prompt:"SCENARIO_AUTO_ALLOW",wait_seconds:0}})) as never);
    const approvalPoll = client.callTool({name:"linger_get_reply",arguments:{job_id:slowApprovalJob.job_id,wait_seconds:2}});
    await new Promise(resolve => setTimeout(resolve, 120));
    let latency = Date.now();
    await client.callTool({name:"linger_get_status",arguments:{job_id:slowApprovalJob.job_id}});
    const approvalSend = parseToolJson((await client.callTool({name:"linger_send_input",arguments:{job_id:slowApprovalJob.job_id,message:"approval concurrency",idempotency_key:"approval-input-123"}})) as never);
    assert.equal(approvalSend.dispatch_status, "committed");
    const approvalLatency = Date.now() - latency;
    t.diagnostic(`Approval HTTP held 600ms; status and send completed in ${approvalLatency}ms`);
    assert.ok(approvalLatency < 500, "status and send must not wait for approval HTTP");
    await approvalPoll;
    const held = parseToolJson((await client.callTool({name:"linger_ask_agent",arguments:{agent:"opu",prompt:"SCENARIO_HOLD",wait_seconds:0}})) as never);
    mock.delayEventsMs = 600;
    const slowPoll = client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:1}});
    await new Promise(resolve => setTimeout(resolve, 100));
    latency = Date.now();
    await client.callTool({name:"linger_get_status",arguments:{job_id:held.job_id}});
    const concurrentSend = parseToolJson((await client.callTool({name:"linger_send_input",arguments:{job_id:held.job_id,message:"while events hang",idempotency_key:"event-input-123"}})) as never);
    assert.equal(concurrentSend.dispatch_status, "committed");
    const eventLatency = Date.now() - latency;
    t.diagnostic(`Events HTTP held 600ms; status and send completed in ${eventLatency}ms`);
    assert.ok(eventLatency < 500, "status and send must not wait for event HTTP");
    await slowPoll;
    for (const [failure, expected] of [["badrequest","BAD_REQUEST"],["forbidden","FORBIDDEN"],["servererror","SERVER_ERROR"]] as const) {
      mock.messageFailure = failure;
      const response = await client.callTool({name:"linger_send_input",arguments:{job_id:held.job_id,message:failure,idempotency_key:`error-${failure}-123`}});
      assert.equal(parseToolJson(response as never).error, expected);
    }
    mock.messageFailure = "hang";
    const timeoutResult = await client.callTool({name:"linger_send_input",arguments:{job_id:held.job_id,message:"timeout probe",idempotency_key:"timeout-key-123"}});
    const timeoutJson = parseToolJson(timeoutResult as never);
    assert.equal(timeoutJson.error, "DELIVERY_UNKNOWN");
    assert.match(String(timeoutJson.message), /timeout-key-123/);
    const retry = parseToolJson((await client.callTool({name:"linger_send_input",arguments:{job_id:held.job_id,message:"timeout probe",idempotency_key:"timeout-key-123"}})) as never);
    assert.equal(retry.idempotency_key, "timeout-key-123");
    assert.equal(retry.dispatch_status, "committed");
    assert.equal(retry.delivery_status, "unknown");
    const before = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:0}})) as never);
    const roomId = held.room_id as string;
    mock.appendAgentMessage(roomId,"A plain worker reply");
    const replyOnly = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:0,after_cursor:before.next_cursor}})) as never);
    assert.equal(replyOnly.reply_changed,true);
    assert.equal(replyOnly.status_changed,false);
    assert.equal(replyOnly.stage_changed,false);

    const invalidDelta = await client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:0,incremental_only:true}});
    assert.equal(parseToolJson(invalidDelta as never).error, "CURSOR_REQUIRED");
    const receipt = async () => {
      const summary = parseToolJson((await client.callTool({name:"linger_get_status",arguments:{job_id:held.job_id}})) as never);
      return (summary.input_receipts as Array<Record<string, unknown>>).find(r => r.message_id === retry.message_id);
    };
    assert.equal((await receipt())?.delivery_status, "unknown");
    mock.appendAgentMessage(roomId,"Different actor",undefined,{replyTo:retry.message_id as string,authorId:"another_agent"});
    const wrong = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:0,after_cursor:replyOnly.next_cursor,incremental_only:true}})) as never);
    assert.equal(wrong.changed,false);
    assert.deepEqual(wrong.replies,[]);
    assert.deepEqual(wrong.documents,[]);
    assert.equal((await receipt())?.delivery_status,"unknown");

    const pollAt = Date.now();
    const waitForDelta = client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:4,after_cursor:wrong.next_cursor,incremental_only:true}});
    await new Promise(resolve => setTimeout(resolve,100));
    const ack = mock.appendAgentMessage(roomId,"Explicit Worker reply to input",undefined,{replyTo:retry.message_id as string});
    const eventDelta = parseToolJson((await waitForDelta) as never);
    assert.ok(Date.now()-pollAt < 3500,"incremental wait should wake on the reply");
    assert.equal(eventDelta.response_mode,"incremental");
    assert.equal(eventDelta.input_receipt_changed,true);
    assert.equal(eventDelta.reply_changed,true);
    assert.equal((eventDelta.replies as unknown[]).length,1);
    assert.equal(eventDelta.reply_text,"Explicit Worker reply to input");
    assert.equal((await receipt())?.worker_reply_id,ack.id);
    assert.equal((await receipt())?.target_run,"unknown");
    assert.equal((await receipt())?.execution_status,"unknown");

    const noNew = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:0,after_cursor:eventDelta.next_cursor,incremental_only:true}})) as never);
    assert.equal(noNew.changed,false);
    assert.deepEqual(noNew.replies,[]);
    assert.deepEqual(noNew.input_receipts,[]);
    mock.emitRunStatus(roomId,replyOnly.run_id as string,"completed",true);
    const statusOnly = parseToolJson((await client.callTool({name:"linger_get_reply",arguments:{job_id:held.job_id,wait_seconds:0,after_cursor:noNew.next_cursor,incremental_only:true}})) as never);
    assert.equal(statusOnly.status_changed,true);
    assert.equal(statusOnly.reply_changed,false);
    const cachedCommit = parseToolJson((await client.callTool({name:"linger_send_input",arguments:{job_id:held.job_id,message:"timeout probe",idempotency_key:"timeout-key-123"}})) as never);
    assert.equal(cachedCommit.reused,true);
    assert.equal(cachedCommit.message_id,retry.message_id);
    assert.equal(cachedCommit.delivery_status,"worker_replied");

  } finally {
    await client.close().catch(() => undefined);
    await mock.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("JobManager avoids false progress_changed/status_changed wakes and enforces sendInput key/receipt boundaries", async () => {
  let seq = 1;
  let presOrdinal = 0;
  const events: Array<Record<string, unknown>> = [];
  const presItems: Array<{ event_ordinal: number; event: Record<string, unknown> }> = [];
  const fakeClient = {
    getRoom: async () => ({ id: "r1", kind: "direct" }),
    sendMessage: async (roomId: string, _segments: unknown, idempotencyKey?: string) => ({
      id: `m-${idempotencyKey}`,
      room_id: roomId,
      created_at: new Date().toISOString(),
    }),
    listRoomEvents: async (_roomId: string, afterSeq: number) => ({
      items: events.filter((e) => (e.room_seq as number) > afterSeq),
      has_more: false,
    }),
    listPresentationEvents: async (_roomId: string, _runId: string, afterOrdinal: number) => ({
      items: presItems.filter((p) => p.event_ordinal > afterOrdinal),
      has_more: false,
    }),
  } as never;

  const jobs = new JobManager(fakeClient, {
    defaultWaitSeconds: 1,
    pollIntervalMs: 25,
    inlineDocumentMaxChars: 1000,
    approvalPolicy: { mode: "manual" },
  } as never);

  // Seed a running job cleanly via internal jobs map
  const job = {
    id: "job-reg-1",
    roomId: "r1",
    agentActorId: "agent-1",
    agentName: "worker",
    triggerMessageId: "trig-1",
    seenTrigger: true,
    status: "running",
    cursorSeq: 1,
    replies: [],
    replyMessageIds: new Set<string>(),
    replySequences: new Map<string, number>(),
    cardsByMessageId: new Map(),
    processedCardVersions: new Map(),
    autoApprovals: [],
    replied: false,
    runStatus: "active",
    runId: "run-1",
    runQueued: undefined,
    runQueueAhead: undefined,
  };
  (jobs as unknown as { jobs: Map<string, unknown> }).jobs.set(job.id, job);

  // 1) Blank idempotency_key must be rejected
  await assert.rejects(
    () => jobs.sendInput(job.id, "hello", "   "),
    (err: { code?: string }) => err.code === "INVALID_INPUT"
  );

  // 2) Initial sendInput commits and preserves unknown delivery/execution/target_run; reused retry retains hint
  const first = await jobs.sendInput(job.id, "hello", "k-1");
  assert.equal(first.dispatch_status, "committed");
  assert.equal(first.delivery_status, "unknown");
  assert.equal(first.execution_status, "unknown");
  assert.equal(first.target_run, "unknown");
  assert.equal(first.pause_confirmation_status, "unknown");
  const reused = await jobs.sendInput(job.id, "hello", "k-1");
  assert.equal(reused.reused, true);
  assert.equal(reused.dispatch_status, "committed");
  assert.equal(typeof reused.hint, "string");

  // 3) Duplicate status with queued=false / queue_ahead=null vs initial undefined must NOT trigger status_changed
  seq = 2;
  events.push({
    room_seq: seq,
    occurred_at: new Date().toISOString(),
    payload: {
      kind: "agent_run.status_changed",
      run: {
        run_id: "run-1",
        status: "active",
        queued: false,
        queue_ahead: null,
        replied: false,
        event_ordinal: presOrdinal,
        updated_at: new Date().toISOString(),
        agent: { id: "agent-1" },
      },
    },
  });
  const noFalseStatus = await jobs.waitForJob(job.id, 0, false, 1, true);
  assert.equal(noFalseStatus.status_changed, false);
  assert.equal(noFalseStatus.changed, false);

  // 4) activity.started followed by activity.updated with identical stage & activity_id must NOT trigger stage_changed
  presOrdinal = 1;
  presItems.push({
    event_ordinal: presOrdinal,
    event: { type: "activity.started", title: "Running CST", activity_id: "act-1" },
  });
  seq = 3;
  events.push({
    room_seq: seq,
    occurred_at: new Date().toISOString(),
    payload: {
      kind: "agent_run.status_changed",
      run: {
        run_id: "run-1",
        status: "active",
        queued: false,
        queue_ahead: null,
        replied: false,
        event_ordinal: presOrdinal,
        updated_at: new Date().toISOString(),
        agent: { id: "agent-1" },
      },
    },
  });
  const firstStage = await jobs.waitForJob(job.id, 0, false, 2, true);
  assert.equal(firstStage.stage_changed, true);
  assert.equal(firstStage.progress_changed, true);

  presOrdinal = 2;
  presItems.push({
    event_ordinal: presOrdinal,
    event: { type: "activity.updated", title: "Running CST", activity_id: "act-1" },
  });
  seq = 4;
  events.push({
    room_seq: seq,
    occurred_at: new Date().toISOString(),
    payload: {
      kind: "agent_run.status_changed",
      run: {
        run_id: "run-1",
        status: "active",
        queued: false,
        queue_ahead: null,
        replied: false,
        event_ordinal: presOrdinal,
        updated_at: new Date().toISOString(),
        agent: { id: "agent-1" },
      },
    },
  });
  const sameStage = await jobs.waitForJob(job.id, 0, false, 3, true);
  assert.equal(sameStage.stage_changed, false);
  assert.equal(sameStage.progress_changed, false);
  assert.equal(sameStage.changed, false);

  // 5) Evidenced active stage & drained pagination, plus historical_only when queued/completed, and unknown when unobserved/failed
  assert.equal(sameStage.progress.activity_status, "evidenced");
  assert.equal(sameStage.progress.activity_scope, "historical_observed_only");
  assert.equal(sameStage.progress.stage_evidence_status, "evidenced");
  assert.equal(sameStage.progress.cst_execution_observability.current_plan, "unknown");
  assert.equal(sameStage.progress.cst_execution_observability.budget_count, "unknown");
  assert.equal(sameStage.progress.cst_execution_observability.solver_stage, "unknown");
  assert.equal(sameStage.progress.cst_execution_observability.solver_log_updates, "unknown");
  assert.equal(sameStage.cursor_truncated, false);
  assert.equal(sameStage.events_drained_complete, true);
  assert.equal(sameStage.pagination_state, "drained");

  // Queued & completed states must NOT claim current stage is evidenced when current_stage is null
  const mutableJob = job as { runQueued?: boolean; status: string; runStatus?: string };
  mutableJob.runQueued = true;
  const queuedStatus = jobs.getStatus(job.id) as Record<string, unknown>;
  assert.equal(queuedStatus.task_state, "queued");
  assert.equal(queuedStatus.current_stage, null);
  assert.equal(queuedStatus.stage_evidence_status, "historical_only");

  mutableJob.runQueued = false;
  mutableJob.status = "completed";
  mutableJob.runStatus = "completed";
  const completedStatus = jobs.getStatus(job.id) as Record<string, unknown>;
  assert.equal(completedStatus.current_stage, null);
  assert.equal(completedStatus.stage_evidence_status, "historical_only");

  // Unread fresh job (before any drainRoomEvents) -> three-state pagination MUST be "unknown" / "unobserved", NOT true!
  const makeTestJob = (id: string, roomId: string) => ({
    id,
    roomId,
    agentActorId: "agent-1",
    agentName: "worker",
    triggerMessageId: `trig-${id}`,
    seenTrigger: true,
    status: "running",
    cursorSeq: 1,
    replies: [],
    replyMessageIds: new Set<string>(),
    replySequences: new Map<string, number>(),
    cardsByMessageId: new Map<string, unknown>(),
    processedCardVersions: new Map<string, string>(),
    autoApprovals: [],
    replied: false,
  });

  const unreadJobs = new JobManager(fakeClient, {
    defaultWaitSeconds: 1,
    pollIntervalMs: 25,
    inlineDocumentMaxChars: 1000,
    approvalPolicy: { mode: "manual" },
  } as never);
  const unreadJob = makeTestJob("job-unread-1", "r-unread");
  (unreadJobs as unknown as { jobs: Map<string, unknown> }).jobs.set(unreadJob.id, unreadJob);
  const unreadStatus = unreadJobs.getStatus(unreadJob.id) as Record<string, unknown>;
  assert.equal(unreadStatus.activity_status, "unknown");
  assert.equal(unreadStatus.stage_evidence_status, "unknown");
  assert.equal(unreadStatus.has_more, false);
  assert.equal(unreadStatus.cursor_truncated, "unknown");
  assert.equal(unreadStatus.events_drained_complete, "unknown");
  assert.equal(unreadStatus.pagination_state, "unobserved");

  // Truncated pagination (has_more=true) -> cursor_truncated=true, events_drained_complete=false
  const truncClient = {
    getRoom: async () => ({ id: "r-trunc", kind: "direct" }),
    listRoomEvents: async () => ({ items: [], has_more: true }),
    listPresentationEvents: async () => ({ items: [], has_more: false }),
    sendMessage: async () => ({ id: "msg-trunc-1", room_id: "r-trunc", created_at: new Date().toISOString() }),
  } as never;
  const truncJobs = new JobManager(truncClient, {
    defaultWaitSeconds: 1,
    pollIntervalMs: 25,
    inlineDocumentMaxChars: 1000,
    approvalPolicy: { mode: "manual" },
  } as never);
  const truncJob = makeTestJob("job-trunc-1", "r-trunc");
  (truncJobs as unknown as { jobs: Map<string, unknown> }).jobs.set(truncJob.id, truncJob);
  const truncSnap = await truncJobs.waitForJob(truncJob.id, 0);
  assert.equal(truncSnap.has_more, true);
  assert.equal(truncSnap.cursor_truncated, true);
  assert.equal(truncSnap.events_drained_complete, false);
  assert.equal(truncSnap.pagination_state, "truncated");

  // Failed drainRoomEvents -> pagination remains "unknown" / "unobserved"
  const failClient = {
    getRoom: async () => ({ id: "r-fail", kind: "direct" }),
    listRoomEvents: async () => { throw new Error("network error"); },
    listPresentationEvents: async () => ({ items: [], has_more: false }),
  } as never;
  const failJobs = new JobManager(failClient, {
    defaultWaitSeconds: 1,
    pollIntervalMs: 25,
    inlineDocumentMaxChars: 1000,
    approvalPolicy: { mode: "manual" },
  } as never);
  const failJob = makeTestJob("job-fail-1", "r-fail");
  (failJobs as unknown as { jobs: Map<string, unknown> }).jobs.set(failJob.id, failJob);
  await assert.rejects(() => failJobs.waitForJob(failJob.id, 0), /network error/);
  const failStatus = failJobs.getStatus(failJob.id) as Record<string, unknown>;
  assert.equal(failStatus.cursor_truncated, "unknown");
  assert.equal(failStatus.events_drained_complete, "unknown");
  assert.equal(failStatus.pagination_state, "unknown_latest_failed");
  assert.equal(failStatus.latest_drain_status, "failed");
  assert.equal(failStatus.last_successful_drain_at, null);

  // 6) Drained -> next failure, Truncated -> failure, Multi-page mid-failure, and Concurrent stale failure must NOT overwrite newer success
  let seqMode: "drained" | "fail" | "trunc" | "multipage_fail" | "concurrent" = "drained";
  let multiPageCalls = 0;
  let concCalls = 0;
  const seqClient = {
    getRoom: async () => ({ id: "r-seq", kind: "direct" }),
    listRoomEvents: async (_roomId: string, afterSeq: number) => {
      if (seqMode === "drained") return { items: [{ room_seq: afterSeq + 1, occurred_at: new Date().toISOString(), payload: { kind: "noop" } }], has_more: false };
      if (seqMode === "fail") throw new Error("fetch failed");
      if (seqMode === "trunc") return { items: [], has_more: true };
      if (seqMode === "multipage_fail") {
        multiPageCalls++;
        if (multiPageCalls === 1) return { items: [{ room_seq: afterSeq + 1, occurred_at: new Date().toISOString(), payload: { kind: "noop" } }], has_more: true };
        throw new Error("page 2 failed");
      }
      concCalls++;
      if (concCalls === 1) {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("stale concurrent error");
      }
      return { items: [{ room_seq: afterSeq + 1, occurred_at: new Date().toISOString(), payload: { kind: "noop" } }], has_more: false };
    },
    listPresentationEvents: async () => ({ items: [], has_more: false }),
  } as never;
  const seqJobs = new JobManager(seqClient, {
    defaultWaitSeconds: 1,
    pollIntervalMs: 25,
    inlineDocumentMaxChars: 1000,
    approvalPolicy: { mode: "manual" },
  } as never);
  const seqJob = makeTestJob("job-seq-1", "r-seq");
  (seqJobs as unknown as { jobs: Map<string, unknown> }).jobs.set(seqJob.id, seqJob);

  // Drained -> next failure
  const drainedSnap = await seqJobs.waitForJob(seqJob.id, 0);
  assert.equal(drainedSnap.events_drained_complete, true);
  assert.equal(drainedSnap.pagination_state, "drained");
  seqMode = "fail";
  await assert.rejects(() => seqJobs.waitForJob(seqJob.id, 0), /fetch failed/);
  const afterFail = seqJobs.getStatus(seqJob.id) as Record<string, unknown>;
  assert.equal(afterFail.events_drained_complete, "unknown");
  assert.equal(afterFail.cursor_truncated, "unknown");
  assert.equal(afterFail.pagination_state, "unknown_latest_failed");
  assert.equal(afterFail.last_successful_drain_has_more, false);
  assert.ok(typeof afterFail.last_successful_drain_at === "string");

  // Truncated -> next failure
  seqMode = "trunc";
  const truncSnap2 = await seqJobs.waitForJob(seqJob.id, 0);
  assert.equal(truncSnap2.pagination_state, "truncated");
  seqMode = "fail";
  await assert.rejects(() => seqJobs.waitForJob(seqJob.id, 0), /fetch failed/);
  const afterTruncFail = seqJobs.getStatus(seqJob.id) as Record<string, unknown>;
  assert.equal(afterTruncFail.events_drained_complete, "unknown");
  assert.equal(afterTruncFail.cursor_truncated, "unknown");
  assert.equal(afterTruncFail.last_successful_drain_has_more, true);

  // Multi-page mid-failure (page 1 succeeded with has_more=true, page 2 threw)
  seqMode = "multipage_fail";
  await assert.rejects(() => seqJobs.waitForJob(seqJob.id, 0), /page 2 failed/);
  const afterMidFail = seqJobs.getStatus(seqJob.id) as Record<string, unknown>;
  assert.equal(afterMidFail.events_drained_complete, "unknown");
  assert.equal(afterMidFail.pagination_state, "unknown_latest_failed");

  // Concurrent: stale failure starts first, newer success finishes second -> must NOT overwrite newer success!
  seqMode = "concurrent";
  const p1 = seqJobs.waitForJob(seqJob.id, 0).catch((e: Error) => e);
  await new Promise((r) => setTimeout(r, 5));
  const p2 = seqJobs.waitForJob(seqJob.id, 0);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.ok(r1 instanceof Error);
  assert.equal((r2 as { events_drained_complete: unknown }).events_drained_complete, true);
  const afterConc = seqJobs.getStatus(seqJob.id) as Record<string, unknown>;
  assert.equal(afterConc.events_drained_complete, true);
  assert.equal(afterConc.pagination_state, "drained");
});

test("JobManager exposes Worker-reported phase/budget visibility while keeping real solver activity unknown", async () => {
  const events: Array<Record<string, unknown>> = [];
  let seq = 1;
  const fakeClient = {
    getRoom: async () => ({ id: "room-prog-1", kind: "direct" }),
    sendMessage: async (roomId: string, _segments: unknown, idempotencyKey?: string) => ({
      id: `m-${idempotencyKey}`,
      room_id: roomId,
      created_at: new Date().toISOString(),
    }),
    listRoomEvents: async (_roomId: string, afterSeq: number) => ({
      items: events.filter((e) => Number(e.room_seq) > afterSeq),
      has_more: false,
    }),
    listPresentationEvents: async () => ({ items: [], has_more: false }),
  } as never;

  const jobs = new JobManager(fakeClient, {
    defaultWaitSeconds: 1,
    pollIntervalMs: 25,
    inlineDocumentMaxChars: 1000,
    approvalPolicy: { mode: "manual" },
  } as never);

  const job = {
    id: "job-prog-1",
    roomId: "room-prog-1",
    agentActorId: "agent-1",
    agentName: "cst worker",
    triggerMessageId: "trig-1",
    seenTrigger: true,
    status: "running",
    cursorSeq: 1,
    replies: [],
    replyMessageIds: new Set<string>(),
    replySequences: new Map<string, number>(),
    cardsByMessageId: new Map(),
    processedCardVersions: new Map(),
    autoApprovals: [],
    replied: false,
    runStatus: "active",
    runId: "run-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  (jobs as unknown as { jobs: Map<string, unknown> }).jobs.set(job.id, job);

  // 1) Before any Worker reply: delivered is none, initial_task unconfirmed, followup_inputs none
  const initial = jobs.getStatus(job.id) as { progress_channels: Record<string, Record<string, unknown>> };
  assert.equal(initial.progress_channels.delivered?.status, "none");
  assert.equal((initial.progress_channels.delivered?.initial_task as { status: string }).status, "unconfirmed");
  assert.equal((initial.progress_channels.delivered?.followup_inputs as { status: string }).status, "none");
  assert.equal(initial.progress_channels.worker_reported?.status, "unknown");
  assert.equal(initial.progress_channels.worker_reported?.phase, "unknown");
  assert.equal(initial.progress_channels.worker_reported?.budget, "unknown");
  assert.equal(initial.progress_channels.real_solver_activity?.status, "unknown");

  // 2) Unrelated initial Worker reply arrives first -> initial_worker_replied, followup_inputs still none
  const initReply = {
    id: "worker-init-1",
    tenant_id: "t1",
    room_id: "room-prog-1",
    room_seq: ++seq,
    author: { id: "agent-1", tenant_id: "t1", kind: "agent", display_name: "cst worker" },
    message_kind: "conversation",
    raw_message: "收到，开始检查。",
    segments: [{ type: "text", content: "收到，开始检查。" }],
    attachments: [],
    created_at: new Date().toISOString(),
  };
  events.push({ room_seq: seq, occurred_at: initReply.created_at, payload: { kind: "message.created", message: initReply } });
  const afterInit = await jobs.waitForJob(job.id, 0);
  assert.equal(afterInit.progress.progress_channels.delivered.status, "initial_worker_replied");
  assert.equal(afterInit.progress.progress_channels.delivered.initial_task.status, "worker_replied");
  assert.equal(afterInit.progress.progress_channels.delivered.followup_inputs.status, "none");
  assert.equal(afterInit.progress.worker_reported_progress.phase, "unknown");
  assert.equal(afterInit.progress.worker_reported_progress.budget, "unknown");

  // 3) Send follow-up input AFTER prior unrelated reply -> must be followup_committed_unconfirmed (NOT worker_replied!)
  await jobs.sendInput(job.id, "status?", "prog-key-001");
  const afterSend1 = jobs.getStatus(job.id) as { progress_channels: Record<string, Record<string, unknown>> };
  assert.equal(afterSend1.progress_channels.delivered?.status, "followup_committed_unconfirmed");
  assert.equal((afterSend1.progress_channels.delivered?.followup_inputs as { status: string }).status, "committed_unconfirmed");
  assert.equal(afterSend1.progress_channels.delivered?.committed_count, 1);
  assert.equal(afterSend1.progress_channels.delivered?.worker_replied_count, 0);
  assert.equal(afterSend1.progress_channels.delivered?.unconfirmed_count, 1);

  // 4) Worker posts a message with mismatched reply_to_message_id -> followup must STILL be unconfirmed!
  const mismatchedMsg = {
    id: "worker-mismatch-1",
    tenant_id: "t1",
    room_id: "room-prog-1",
    room_seq: ++seq,
    author: { id: "agent-1", tenant_id: "t1", kind: "agent", display_name: "cst worker" },
    message_kind: "conversation",
    raw_message: "阶段: 第1批预处理",
    reply_to_message_id: "unrelated-msg-999",
    segments: [{ type: "text", content: "阶段: 第1批预处理" }],
    attachments: [],
    created_at: new Date().toISOString(),
  };
  events.push({ room_seq: seq, occurred_at: mismatchedMsg.created_at, payload: { kind: "message.created", message: mismatchedMsg } });
  const afterMismatch = await jobs.waitForJob(job.id, 0);
  assert.equal(afterMismatch.progress.progress_channels.delivered.status, "followup_committed_unconfirmed");
  assert.equal(afterMismatch.progress.progress_channels.delivered.followup_inputs.status, "committed_unconfirmed");
  assert.equal(afterMismatch.progress.progress_channels.delivered.followup_inputs.receipts[0]?.delivery_status, "unknown");

  // 5) Send second follow-up, then Worker replies ONLY to first follow-up -> partial_followups_worker_replied
  await jobs.sendInput(job.id, "budget?", "prog-key-002");
  const repMsg1 = {
    id: "worker-rep-1",
    tenant_id: "t1",
    room_id: "room-prog-1",
    room_seq: ++seq,
    author: { id: "agent-1", tenant_id: "t1", kind: "agent", display_name: "cst worker" },
    message_kind: "conversation",
    raw_message: "阶段: 第2批扫描\n预算: 4/16",
    reply_to_message_id: "m-prog-key-001",
    segments: [{ type: "text", content: "阶段: 第2批扫描\n预算: 4/16" }],
    attachments: [],
    created_at: new Date().toISOString(),
  };
  events.push({ room_seq: seq, occurred_at: repMsg1.created_at, payload: { kind: "message.created", message: repMsg1 } });
  const afterPartial = await jobs.waitForJob(job.id, 0);
  assert.equal(afterPartial.progress.progress_channels.delivered.status, "partial_followups_worker_replied");
  assert.equal(afterPartial.progress.progress_channels.delivered.followup_inputs.status, "partial_worker_replied");
  assert.equal(afterPartial.progress.progress_channels.delivered.worker_replied_count, 1);
  assert.equal(afterPartial.progress.progress_channels.delivered.unconfirmed_count, 1);
  assert.equal(afterPartial.progress.progress_channels.delivered.followup_inputs.receipts[0]?.delivery_status, "worker_replied");
  assert.equal(afterPartial.progress.progress_channels.delivered.followup_inputs.receipts[1]?.delivery_status, "unknown");

  // 6) Worker replies to second follow-up -> all_followups_worker_replied, while real_solver_activity stays unknown
  const repMsg2 = {
    id: "worker-rep-2",
    tenant_id: "t1",
    room_id: "room-prog-1",
    room_seq: ++seq,
    author: { id: "agent-1", tenant_id: "t1", kind: "agent", display_name: "cst worker" },
    message_kind: "conversation",
    raw_message: "预算已回报 4/16",
    reply_to_message_id: "m-prog-key-002",
    segments: [{ type: "text", content: "预算已回报 4/16" }],
    attachments: [],
    created_at: new Date().toISOString(),
  };
  events.push({ room_seq: seq, occurred_at: repMsg2.created_at, payload: { kind: "message.created", message: repMsg2 } });
  const afterRep = await jobs.waitForJob(job.id, 0);
  assert.equal(afterRep.progress.progress_channels.delivered.status, "all_followups_worker_replied");
  assert.equal(afterRep.progress.progress_channels.delivered.followup_inputs.status, "all_worker_replied");
  assert.equal(afterRep.progress.progress_channels.delivered.unconfirmed_count, 0);
  const wr = afterRep.progress.worker_reported_progress;
  assert.notEqual(wr.phase, "unknown");
  assert.equal((wr.phase as { value: string }).value, "第2批扫描");
  assert.equal((wr.phase as { verified_by_solver: boolean }).verified_by_solver, false);
  assert.equal((wr.phase as { source_message_id: string }).source_message_id, "worker-rep-1");
  assert.notEqual(wr.budget, "unknown");
  assert.equal((wr.budget as { used: number }).used, 4);
  assert.equal((wr.budget as { limit: number }).limit, 16);
  assert.equal((wr.budget as { raw: string }).raw, "4/16");
  assert.equal((wr.budget as { verified_by_solver: boolean }).verified_by_solver, false);
  assert.equal(afterRep.progress.cst_execution_observability.budget_count, "unknown");
  assert.equal(afterRep.progress.progress_channels.real_solver_activity.status, "unknown");
});
