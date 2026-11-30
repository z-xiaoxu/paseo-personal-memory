import { execFile } from "node:child_process";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { ENCRYPTED_PREFIX } from "../server/core/crypto";
import { MemoryStore } from "../server/core/store";
import {
  extractTurnExchangeFromTimeline,
  isSubagentOpenRequest,
  registerMemoryHooks,
} from "../server/hooks";
import { WorkspaceProjectResolver } from "../server/project-resolver";
import { createChangeBroadcaster, registerMemoryRpcs } from "../server/rpc";
import {
  HeuristicMemoryExtractor,
  OpenAICompatibleExtractor,
  PaseoAgentMemoryExtractor,
  testOpenAICompatibleConnection,
} from "../server/service/extractor";
import { MemoryService } from "../server/service/memory-service";
import { createMemoryAgentTools } from "../server/tools";
import {
  MEMORY_EXTRACTOR_AGENT_LABEL,
  personalMemorySettings,
  PersonalMemorySettingsSchema,
} from "../shared/settings";

const tempDirs: string[] = [];

function createTempHome(prefix = "pmem-plugin-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Paseo multi-agent shared memory plugin & Round 1/2 security regressions", () => {
  it("auto-extracts for primary agents, skips subagents, and detects foreground subagents on first open via label", async () => {
    expect(
      isSubagentOpenRequest({
        background: false,
        labels: { [PARENT_AGENT_ID_LABEL]: "main-agent-1" },
      }),
    ).toBe(true);
    expect(isSubagentOpenRequest({ background: false, labels: {} })).toBe(false);

    const homeDir = createTempHome();
    const store = new MemoryStore({ homeDir, hostId: "test-host" });
    const service = new MemoryService({
      store,
      extractor: new HeuristicMemoryExtractor(),
    });

    const subRes = await service.enqueueTurnExtraction({
      agent: {
        agentId: "subagent-1",
        projectId: "proj-1",
        workspaceId: "ws-1",
        isSubagent: true,
      },
      prompt: "请记住这个：这个仓库必须使用 pnpm 而不是 npm",
      answer: "好的，已记住。",
      turnId: "turn-sub-1",
    });
    expect(subRes.stored).toBe(0);
    expect(subRes.skippedReason).toBe("subagent-explicit-only");

    const mainRes = await service.enqueueTurnExtraction({
      agent: {
        agentId: "main-agent-1",
        projectId: "proj-1",
        workspaceId: "ws-1",
        isSubagent: false,
      },
      prompt: "请记住这个：回复默认使用简体中文并且保持简洁",
      answer: "好的。",
      turnId: "turn-main-1",
    });
    expect(mainRes.stored).toBe(1);
  });

  it("blocks 307 redirects on local loopback extractor so request bodies never escape off-box", async () => {
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(307, { location: "https://example.com/steal" });
      res.end();
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", () => resolve()));
    const address = redirectServer.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const extractor = new OpenAICompatibleExtractor({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "local-model",
      });
      await expect(
        extractor.extract({
          prompt: "记住这个",
          answer: "好",
          relatedMemories: [],
          scopes: [{ type: "global" }],
          extractionInstructions: [],
        }),
      ).rejects.toThrow(/Refused redirect HTTP 307/);
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    }
  });

  it("enforces read-only (zero catalog mutation), off mode, and global disable across all 5 agent tools", async () => {
    const homeDir = createTempHome();
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({ store });
    const resolver = new WorkspaceProjectResolver();
    resolver.rememberFromHost("ws-collab", "proj-auth");
    const tools = createMemoryAgentTools(service, resolver);

    const searchTool = tools.find((t) => t.name === "memory_search")!;
    const readTool = tools.find((t) => t.name === "memory_read")!;
    const saveTool = tools.find((t) => t.name === "memory_save")!;
    const feedbackTool = tools.find((t) => t.name === "memory_feedback")!;
    const forgetTool = tools.find((t) => t.name === "memory_forget")!;

    const makeCtx = (agentId: string, mode?: string) => ({
      agent: {
        id: agentId,
        workspaceId: "ws-collab",
        parentAgentId: "main-agent",
        provider: "codex",
        cwd: "/tmp/demo",
        title: agentId,
        background: false,
        metadata: (mode ? { "personal-memory.mode": mode } : {}) as Record<string, string>,
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    });

    const saved = await saveTool.execute(
      {
        title: "共享端口约定",
        content: "订单服务端口 8089",
        category: "decision",
        scope: "workspace",
      },
      makeCtx("subagent-writer"),
    );
    expect(saved.isError).toBeUndefined();
    const savedId = (saved.structuredContent as { id: string }).id;

    // Snapshot catalog.json BEFORE read-only calls: read-only MUST NOT mutate useCount or catalog.json!
    const catalogBeforeRo = readFileSync(path.join(store.rootPath, "catalog.json"), "utf8");

    const roSearch = await searchTool.execute(
      { query: "端口 8089" },
      makeCtx("agent-ro", "read-only"),
    );
    expect(roSearch.isError).toBeUndefined();
    expect(roSearch.text).toContain("共享端口约定");

    const roRead = await readTool.execute({ id: savedId }, makeCtx("agent-ro", "read-only"));
    expect(roRead.isError).toBeUndefined();
    expect(roRead.text).toContain("8089");

    const catalogAfterRoRead = readFileSync(path.join(store.rootPath, "catalog.json"), "utf8");
    expect(catalogAfterRoRead).toBe(catalogBeforeRo);

    const roSave = await saveTool.execute(
      { title: "越权写入", content: "不允许", scope: "workspace" },
      makeCtx("agent-ro", "read-only"),
    );
    expect(roSave.isError).toBe(true);

    const roForget = await forgetTool.execute({ ids: [savedId] }, makeCtx("agent-ro", "read-only"));
    expect(roForget.isError).toBe(true);

    const roFeedback = await feedbackTool.execute(
      { id: savedId, value: "outdated" },
      makeCtx("agent-ro", "read-only"),
    );
    expect(roFeedback.isError).toBe(true);

    // Off session blocks search and read too
    const offSearch = await searchTool.execute({ query: "端口" }, makeCtx("agent-off", "off"));
    expect(offSearch.isError).toBe(true);
    const offRead = await readTool.execute({ id: savedId }, makeCtx("agent-off", "off"));
    expect(offRead.isError).toBe(true);

    // Global disable blocks all tools even on an `on` session
    service.update({ settings: { enabled: false } });
    const disabledSearch = await searchTool.execute({ query: "端口" }, makeCtx("subagent-writer"));
    expect(disabledSearch.isError).toBe(true);
    const disabledSave = await saveTool.execute(
      { title: "关闭期写入", content: "不允许" },
      makeCtx("subagent-writer"),
    );
    expect(disabledSave.isError).toBe(true);
  });

  it("aborts in-flight extraction when live host metadata switches to off/read-only and removes stale index", async () => {
    const homeDir = createTempHome();
    const store = new MemoryStore({ homeDir });
    let liveMode: "on" | "off" = "on";

    const service = new MemoryService({
      store,
      extractor: {
        async extract() {
          // Simulate user toggling Composer to `off` while extraction is running!
          liveMode = "off";
          return [
            {
              title: "不该写入的记忆",
              category: "preference",
              content: "已被会话中途关闭拦截",
              keywords: [],
              confidence: 0.95,
              importance: 0.8,
              scopeType: "global",
            },
          ];
        },
      },
      resolveLiveAgentMode: async () => liveMode,
    });

    const refreshed = service.refreshAgentIndex({ agentId: "main-live" });
    expect(existsSync(refreshed.indexPath)).toBe(true);

    const res = await service.extractTurnNow({
      agent: { agentId: "main-live" },
      prompt: "请记住这个偏好",
      answer: "好",
      turnId: "turn-live-1",
    });

    expect(res.stored).toBe(0);
    expect(res.skippedReason).toBe("disabled-at-commit");
    expect(service.getState().details.length).toBe(0);
    expect(existsSync(refreshed.indexPath)).toBe(false);
  });

  it("never deletes out-of-scope memories when all visible scopes are disabled via policy", () => {
    const homeDir = createTempHome();
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({ store });

    service.update({
      createDetail: {
        title: "其他项目的核心规则",
        content: "绝对不能被误删",
        category: "project",
        scope: { type: "project", id: "proj-other" },
      },
      scopePolicyUpdates: [
        { scope: { type: "global" }, enabled: false, extractionInstructions: "" },
      ],
    });

    const forgetRes = service.prepareTurn(
      { agentId: "agent-isolated" },
      "/memory forget 核心规则",
    );
    expect(forgetRes.handledCommand).toBe(true);
    expect(service.getState().details.length).toBe(1);
  });

  it("purges legacy plaintext agent-indexes on encryption enable and coordinates multi-store writes via lock", () => {
    const homeDir = createTempHome();
    const store1 = new MemoryStore({ homeDir, hostId: "h1" });
    const store2 = new MemoryStore({ homeDir, hostId: "h1" });

    // Interleaved writes across two independent store instances on the same folder must NOT clobber each other!
    store1.update({
      createDetail: { title: "条目一", content: "来自实例一", scope: { type: "global" } },
    });
    store2.update({
      createDetail: { title: "条目二", content: "来自实例二", scope: { type: "global" } },
    });
    expect(store1.getState().details.length).toBe(2);
    expect(store2.getState().details.length).toBe(2);

    // Plant a leftover legacy plaintext index file before enabling encryption
    const service = new MemoryService({ store: store1 });
    const legacyIndex = path.join(store1.rootPath, "agent-indexes", "stale-agent.md");
    mkdirSync(path.dirname(legacyIndex), { recursive: true });
    writeFileSync(legacyIndex, "# Legacy plaintext summary secret\n", "utf8");

    service.update({ settings: { encryptAtRest: true } });
    expect(existsSync(legacyIndex)).toBe(false);
  });

  it("blocks workspace writes after archive and resumes cleanly when workspace is reopened", async () => {
    const homeDir = createTempHome();
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({ store, extractor: new HeuristicMemoryExtractor() });

    service.archiveWorkspaceMemories("ws-reopen", "proj-1", true);
    expect(() =>
      service.saveAgentMemory(
        { agentId: "sub-1", workspaceId: "ws-reopen", projectId: "proj-1" },
        {
          title: "归档后写入",
          content: "应被拒绝",
          category: "decision",
          keywords: [],
          scope: { type: "workspace", id: "ws-reopen" },
          importance: 0.8,
        },
      ),
    ).toThrow(/archived/);

    // Reopening workspace clears archive gate
    service.markWorkspaceActive("ws-reopen");
    const saved = service.saveAgentMemory(
      { agentId: "sub-1", workspaceId: "ws-reopen", projectId: "proj-1" },
      {
        title: "恢复后写入",
        content: "成功保存",
        category: "decision",
        keywords: [],
        scope: { type: "workspace", id: "ws-reopen" },
        importance: 0.8,
      },
    );
    expect(saved.title).toBe("恢复后写入");
  });

  it("rejects pre-archive extractions after reopen, prevents repo rules leaking to global, isolates agent.open.before, and enforces abort/live-mode on forget", async () => {
    const homeDir = createTempHome();
    const store = new MemoryStore({ homeDir });

    // 1. Pre-archive extraction MUST NOT write back even if workspace is reopened before commit!
    let triggerArchiveAndReopen!: () => void;
    const service = new MemoryService({
      store,
      extractor: {
        async extract() {
          triggerArchiveAndReopen();
          return [
            {
              title: "归档前残留在途记忆",
              category: "decision",
              content: "不应在工作区恢复后复活",
              keywords: [],
              confidence: 0.95,
              importance: 0.85,
              scopeType: "workspace",
            },
          ];
        },
      },
    });
    triggerArchiveAndReopen = () => {
      service.archiveWorkspaceMemories("ws-epoch", "prj_epoch", false);
      service.markWorkspaceActive("ws-epoch");
    };

    const staleRes = await service.enqueueTurnExtraction({
      agent: { agentId: "main-epoch", workspaceId: "ws-epoch", projectId: "prj_epoch" },
      prompt: "请记住这个临时结论",
      answer: "好",
      turnId: "turn-pre-archive",
    });
    expect(staleRes.stored).toBe(0);
    expect(staleRes.skippedReason).toBe("workspace-archived");

    // 2. HeuristicMemoryExtractor & MemoryService never leak repo rules into `global` when project scope is absent/disabled
    const heuristicSvc = new MemoryService({
      store,
      extractor: new HeuristicMemoryExtractor(),
    });
    const wsFallbackRes = await heuristicSvc.extractTurnNow({
      agent: { agentId: "main-no-proj", workspaceId: "ws-only" },
      prompt: "请记住：这个仓库所有接口必须带 request_id",
      answer: "好的",
      turnId: "turn-ws-fallback",
    });
    expect(wsFallbackRes.stored).toBe(1);
    expect(heuristicSvc.getState().details[0]?.scope).toEqual({
      type: "workspace",
      id: "ws-only",
    });

    const noRepoScopeRes = await heuristicSvc.extractTurnNow({
      agent: { agentId: "main-global-only" },
      prompt: "请记住：本服务的订单主键统一用雪花 ID",
      answer: "好的",
      turnId: "turn-global-only",
    });
    expect(noRepoScopeRes.stored).toBe(0);

    // 3. `agent.open.before` never throws even if store is encrypted with a missing key or corrupted catalog
    const brokenHome = createTempHome("pmem-broken-");
    const brokenStore = new MemoryStore({ homeDir: brokenHome });
    brokenStore.update({
      settings: { encryptAtRest: true },
      createDetail: { title: "密文", content: "内容", scope: { type: "global" } },
    });
    rmSync(path.join(brokenStore.rootPath, "content.key"), { force: true });

    const brokenService = new MemoryService({ store: brokenStore });
    const resolver = new WorkspaceProjectResolver();
    let openHookHandler: ((ev: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    registerMemoryHooks({
      server: {
        addHook(name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown>) {
          if (name === "agent.open.before") openHookHandler = fn;
          return () => {};
        },
      } as never,
      service: brokenService,
      projectResolver: resolver,
      getSettings: () => PersonalMemorySettingsSchema.parse({}),
    });

    const openResult = (await openHookHandler!(
      {
        request: {
          agentId: "agent-safe-open",
          purpose: "interactive",
          workspaceId: "ws-1",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    )) as { tools: unknown[] };
    expect(openResult.tools.length).toBe(5);

    // 4. Aborted AbortSignal & queued live mode switch block `memory_forget` and `/memory forget`
    const saved = heuristicSvc.saveAgentMemory(
      { agentId: "writer-1", workspaceId: "ws-only" },
      {
        title: "待保护记忆",
        content: "被取消或切只读后不应被删除",
        category: "fact",
        keywords: ["保护"],
        scope: { type: "workspace", id: "ws-only" },
        importance: 0.8,
      },
    );

    const tools = createMemoryAgentTools(heuristicSvc, resolver);
    const forgetTool = tools.find((t) => t.name === "memory_forget")!;
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedRes = await forgetTool.execute(
      { ids: [saved.id] },
      {
        agent: {
          id: "writer-1",
          workspaceId: "ws-only",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp",
          title: "writer-1",
          background: false,
          metadata: {},
        },
        paseo: {} as never,
        signal: abortedController.signal,
      },
    );
    expect(abortedRes.isError).toBe(true);
    expect(heuristicSvc.readDetail(saved.id)).not.toBeNull();

    // Also test cancellation while queued in `writeQueue`!
    let unblockQueue!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblockQueue = resolve;
    });
    const blocker = heuristicSvc.enqueueWrite(() => gate);
    const queuedAbort = new AbortController();
    const queuedForgetPromise = forgetTool.execute(
      { ids: [saved.id] },
      {
        agent: {
          id: "writer-1",
          workspaceId: "ws-only",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp",
          title: "writer-1",
          background: false,
          metadata: {},
        },
        paseo: {} as never,
        signal: queuedAbort.signal,
      },
    );
    queuedAbort.abort();
    unblockQueue();
    await blocker;
    const queuedAbortedRes = await queuedForgetPromise;
    expect(queuedAbortedRes.isError).toBe(true);
    expect(heuristicSvc.readDetail(saved.id)).not.toBeNull();

    // Verify WorkspaceProjectResolver checks canonical `projectId` from `paseo.projects.list()` and RPC rejects unknown project names
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryRpcs({
      server: {
        handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          rpcHandlers.set(contract.name, fn);
        },
      } as never,
      service: heuristicSvc,
      projectResolver: resolver,
      broadcaster: createChangeBroadcaster(),
      getSettings: () => PersonalMemorySettingsSchema.parse({ showTimelineNotices: false }),
    });

    const mockPaseo = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [
              {
                projectId: "prj_canonical123",
                projectDisplayName: "personal-agent",
                projectRootPath: "/tmp/personal-agent",
                projectKind: "git",
              },
            ],
          };
        },
      },
    };

    await expect(
      rpcHandlers.get("memory.create")!(
        {
          title: "错误目录名项目记忆",
          content: "用目录名而非 projectId 应被拒绝",
          category: "project",
          scope: { type: "project", id: "personal-agent" },
        },
        { paseo: mockPaseo },
      ),
    ).rejects.toThrow(/Unknown Paseo project ID/);

    const validCreate = (await rpcHandlers.get("memory.create")!(
      {
        title: "合法宿主项目记忆",
        content: "使用真实 prj_canonical123 成功写入",
        category: "project",
        scope: { type: "project", id: "prj_canonical123" },
      },
      { paseo: mockPaseo },
    )) as { created: { id: string; scope: { id: string } } };
    expect(validCreate.created.scope.id).toBe("prj_canonical123");

    // Deregistering project on host causes editMemoryRpc to reject keeping that stale projectId!
    const emptyProjPaseo = {
      projects: {
        async list() {
          return { requestId: "req-2", projects: [] };
        },
      },
    };
    await expect(
      rpcHandlers.get("memory.edit")!(
        {
          id: validCreate.created.id,
          title: "试图保留已注销项目",
          scope: { type: "project", id: "prj_canonical123" },
        },
        { paseo: emptyProjPaseo },
      ),
    ).rejects.toThrow(/Unknown Paseo project ID/);

    // `/memory status` is a pure read-only query in ALL modes: zero timeline history writes!
    const appendedItems: unknown[] = [];
    const statusRpc = (await rpcHandlers.get("memory.run_slash_command")!(
      { agentId: "writer-1", args: "status" },
      {
        paseo: {
          agents: {
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "writer-1",
                      workspaceId: "ws-only",
                      parentAgentId: null,
                      background: false,
                      metadata: {},
                    },
                  };
                },
                timeline: {
                  async append(item: unknown) {
                    appendedItems.push(item);
                  },
                },
              };
            },
          },
        },
      },
    )) as { ok: boolean; appendedTimeline: boolean; message: string };
    expect(statusRpc.ok).toBe(true);
    expect(statusRpc.appendedTimeline).toBe(false);
    expect(statusRpc.message).toContain("Memory mode: on");
    expect(appendedItems.length).toBe(0);
    expect(ENCRYPTED_PREFIX.length).toBeGreaterThan(0);
  });

  it("restricts subagent tools to search/read/save, performs zero disk writes on read-only open, blocks repo decision/procedure global leak, and coordinates multi-process dead-lock reclaim", async () => {
    const homeDir = createTempHome("pmem-mp-");
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({
      store,
      extractor: {
        async extract() {
          return [
            {
              title: "网关误标全局的仓库决策",
              category: "decision",
              content: "订单表主键统一用雪花算法",
              keywords: [],
              confidence: 0.95,
              importance: 0.9,
              scopeType: "global",
            },
            {
              title: "网关误标全局的发布流程",
              category: "procedure",
              content: "上线前先灰度单机房",
              keywords: [],
              confidence: 0.95,
              importance: 0.9,
              scopeType: "global",
            },
          ];
        },
      },
    });

    // 1. Gateway candidates with category decision/procedure + scopeType:"global" MUST NOT leak into global!
    const globalOnlyRes = await service.extractTurnNow({
      agent: { agentId: "main-1" },
      prompt: "请记住这个架构决策",
      answer: "好",
      turnId: "t-no-global-leak",
    });
    expect(globalOnlyRes.stored).toBe(0);

    // 2. Hook AbortSignal cancels turn extraction cleanly
    const abortTurn = new AbortController();
    abortTurn.abort();
    const abortedExtract = await service.enqueueTurnExtraction({
      agent: { agentId: "main-1", workspaceId: "ws-1" },
      prompt: "请记住这个偏好",
      answer: "好",
      turnId: "t-aborted",
      signal: abortTurn.signal,
    });
    expect(abortedExtract.stored).toBe(0);
    expect(abortedExtract.skippedReason).toBe("aborted");

    // 3. `agent.open.before` gives subagents ONLY 3 tools (no forget/feedback) AND writes ZERO files on `read-only` open!
    const roHome = path.join(createTempHome("pmem-ro-open-"), "uncreated");
    const roService = new MemoryService({ store: new MemoryStore({ homeDir: roHome }) });
    const resolver = new WorkspaceProjectResolver();
    let openHandler!: (ev: unknown, ctx: unknown) => Promise<{ tools: Array<{ name: string }> }>;
    registerMemoryHooks({
      server: {
        addHook(name: string, fn: unknown) {
          if (name === "agent.open.before") {
            openHandler = fn as typeof openHandler;
          }
          return () => {};
        },
      } as never,
      service: roService,
      projectResolver: resolver,
      getSettings: () => PersonalMemorySettingsSchema.parse({ showTimelineNotices: false }),
    });

    const subOpen = await openHandler(
      {
        request: {
          agentId: "sub-ro",
          purpose: "interactive",
          workspaceId: "ws-1",
          background: false,
          labels: { [PARENT_AGENT_ID_LABEL]: "main-1" },
          metadata: { "personal-memory.mode": "read-only" },
          tools: [],
        },
      },
      { paseo: {} },
    );
    expect(subOpen.tools.map((t) => t.name)).toEqual([
      "memory_search",
      "memory_read",
      "memory_save",
    ]);
    // Zero directories or index files created on disk during read-only open!
    expect(existsSync(roHome)).toBe(false);

    // Even if a subagent invoked forget/feedback directly on service in `on` mode, service rejects it!
    expect(() =>
      service.forgetAgentMemories({ agentId: "sub-1", isSubagent: true }, { query: "test" }),
    ).toThrow(/Subagents/);
    expect(() =>
      service.submitAgentFeedback({ agentId: "sub-1", isSubagent: true }, "id-1", "outdated"),
    ).toThrow(/Subagents/);

    // 4. Real multi-process dead-lock + dead-reclaimer recovery & concurrent store writes via `child_process.execFile`!
    store.update({ summary: "init" });
    const deadToken = "00000000-0000-4000-8000-000000000001";
    writeFileSync(
      path.join(store.rootPath, ".store.lock"),
      JSON.stringify({
        pid: 999_999_999,
        token: deadToken,
        ts: Date.now() - 120_000,
      }),
      { mode: 0o600 },
    );
    // Simulate 3 consecutive reclaimers that ALL died (SIGKILL) after creating `.store.reclaimed.<token>.0..2`!
    writeFileSync(
      path.join(store.rootPath, `.store.reclaimed.${deadToken}`),
      JSON.stringify({
        pid: 999_999_998,
        reclaimToken: "00000000-0000-4000-8000-000000000002",
        ts: Date.now() - 120_000,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(store.rootPath, `.store.reclaimed.${deadToken}.1`),
      JSON.stringify({
        pid: 999_999_997,
        reclaimToken: "00000000-0000-4000-8000-000000000003",
        attempt: 1,
        ts: Date.now() - 120_000,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(store.rootPath, `.store.reclaimed.${deadToken}.2`),
      JSON.stringify({
        pid: 999_999_996,
        reclaimToken: "00000000-0000-4000-8000-000000000004",
        attempt: 2,
        ts: Date.now() - 120_000,
      }),
      { mode: 0o600 },
    );

    const execFileAsync = promisify(execFile);
    const tsxBin = path.join(process.cwd(), "node_modules", ".bin", "vitest");
    expect(existsSync(tsxBin)).toBe(true);

    const workerScript = path.join(homeDir, "mp-worker.cjs");
    // Bundle a self-contained CJS worker calling MemoryStore.update across 4 real OS processes!
    const { build } = await import("esbuild");
    await build({
      stdin: {
        contents: `
          import { MemoryStore } from ${JSON.stringify(path.join(process.cwd(), "server/core/store.ts"))};
          const [rootDir, workerName] = process.argv.slice(2);
          const store = new MemoryStore({ homeDir: rootDir });
          store.update({
            createDetail: {
              title: "Worker " + workerName,
              content: "Written by " + workerName,
              scope: { type: "global" },
            },
          });
        `,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: workerScript,
    });

    await Promise.all(
      ["p1", "p2", "p3", "p4"].map((name) =>
        execFileAsync(process.execPath, [workerScript, store.rootPath, name], {
          cwd: process.cwd(),
        }),
      ),
    );

    const finalDetails = store.getState().details;
    expect(finalDetails.map((d) => d.title).sort()).toEqual([
      "Worker p1",
      "Worker p2",
      "Worker p3",
      "Worker p4",
    ]);
  });

  it("extracts latest user prompt and assistant response from Paseo timeline items", () => {
    const items: AgentTimelineItem[] = [
      { type: "user_message", text: "请记住：提交前跑 typecheck" },
      { type: "reasoning", text: "thinking..." },
      { type: "assistant_message", text: "好的，提交前会先运行 npm run typecheck。" },
      { type: "assistant_message", text: "还有其他规范吗？" },
    ];
    const exchange = extractTurnExchangeFromTimeline(items);
    expect(exchange).toEqual({
      prompt: "请记住：提交前跑 typecheck",
      answer: "好的，提交前会先运行 npm run typecheck。\n\n还有其他规范吗？",
    });
  });

  it("prevents service-error language rules leaking to global, preserves archive epochs across hot-reload, protects promotable memories on archive RPC error, and serializes Composer mode RPC", async () => {
    const homeDir = createTempHome("pmem-r7-");
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({
      store,
      extractor: new HeuristicMemoryExtractor(),
    });

    // 1. `"支付接口的错误回复统一用中文"` MUST NOT go to `global`: scopes to `project` when present, and drops on global-only!
    const globalOnlyPayRes = await service.extractTurnNow({
      agent: { agentId: "agent-global-only" },
      prompt: "请记住：支付接口的错误回复统一用中文",
      answer: "好",
      turnId: "t-pay-global-only",
    });
    expect(globalOnlyPayRes.stored).toBe(0);

    const projPayRes = await service.extractTurnNow({
      agent: { agentId: "agent-pay", projectId: "prj_pay", workspaceId: "ws_pay" },
      prompt: "请记住：支付接口的错误回复统一用中文",
      answer: "好",
      turnId: "t-pay-proj",
    });
    expect(projPayRes.stored).toBe(1);
    expect(service.getState().details[0]?.scope).toEqual({ type: "project", id: "prj_pay" });

    // 2. AbortSignal aborted mid-`resolveLiveAgentMode` leaves existing agent index untouched!
    const abortMidCheck = new AbortController();
    const abortTestHome = createTempHome("pmem-abort-mid-");
    const abortSvc = new MemoryService({
      store: new MemoryStore({ homeDir: abortTestHome }),
      extractor: {
        async extract() {
          return [
            {
              title: "不应落盘",
              category: "preference",
              content: "不应落盘",
              keywords: [],
              confidence: 0.95,
              importance: 0.8,
              scopeType: "global",
            },
          ];
        },
      },
      resolveLiveAgentMode: async () => {
        abortMidCheck.abort();
        return "off";
      },
    });
    const idxBeforeAbort = abortSvc.refreshAgentIndex({ agentId: "agent-abort-mid" });
    expect(existsSync(idxBeforeAbort.indexPath)).toBe(true);
    const midAbortedRes = await abortSvc.extractTurnNow({
      agent: { agentId: "agent-abort-mid" },
      prompt: "请记住这个",
      answer: "好",
      turnId: "t-mid-abort",
      signal: abortMidCheck.signal,
    });
    expect(midAbortedRes.skippedReason).toBe("aborted");
    // Because signal aborted before commit, `off` from aborted check MUST NOT delete the live index!
    expect(existsSync(idxBeforeAbort.indexPath)).toBe(true);

    // 3. Hot-reload simulation: archive epochs & archived workspace gate survive new MemoryStore + MemoryService!
    service.saveAgentMemory(
      { agentId: "main-pay", projectId: "prj_pay", workspaceId: "ws_hot" },
      {
        title: "待晋升核心决策",
        content: "支付回调必须幂等去重",
        category: "decision",
        keywords: ["幂等"],
        scope: { type: "workspace", id: "ws_hot" },
        importance: 0.9,
      },
    );

    const resolver = new WorkspaceProjectResolver();
    const hooks = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryHooks({
      server: {
        addHook(name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown>) {
          hooks.set(name, fn);
          return () => {};
        },
      } as never,
      service,
      projectResolver: resolver,
      getSettings: () => PersonalMemorySettingsSchema.parse({ promoteWorkspaceOnArchive: true }),
    });

    // Transient `projects.list()` error during `workspace.archive.after` MUST NOT expire the promotable decision!
    await expect(
      hooks.get("workspace.archive.after")!(
        { workspace: { id: "ws_hot", projectId: "prj_pay" } },
        {
          paseo: {
            projects: {
              async list() {
                throw new Error("Simulated transient daemon IPC timeout");
              },
            },
          },
        },
      ),
    ).rejects.toThrow(/preserving workspace memories/);

    // High-value workspace memory is preserved (still active, not expired!), AND archive epoch was persisted!
    const preserved = service
      .getState()
      .details.find((d) => d.title === "待晋升核心决策")!;
    expect(preserved.status).toBe("active");
    expect(preserved.scope).toEqual({ type: "workspace", id: "ws_hot" });

    // Construct a brand-new MemoryStore + MemoryService (simulating `paseo plugin reload personal-memory`)!
    const reloadedStore = new MemoryStore({ homeDir });
    const reloadedService = new MemoryService({
      store: reloadedStore,
      extractor: new HeuristicMemoryExtractor(),
    });
    expect(reloadedService.isWorkspaceArchived("ws_hot")).toBe(true);
    expect(reloadedService.getWorkspaceArchiveEpoch("ws_hot")).toBeGreaterThanOrEqual(1);

    const staleAfterReload = await reloadedService.extractTurnNow(
      {
        agent: { agentId: "main-pay", projectId: "prj_pay", workspaceId: "ws_hot" },
        prompt: "请记住：全局回复简短",
        answer: "好",
        turnId: "t-stale-reload",
      },
      0,
    );
    expect(staleAfterReload.skippedReason).toBe("workspace-archived");

    // 4. `memory.set_composer_mode` updates host metadata + removes index under `.store.lock`, and `/memory` propagates timeline errors!
    const trackedOpen = reloadedService.refreshAgentIndex({
      agentId: "agent-composer",
      workspaceId: "ws_active",
    });
    expect(existsSync(trackedOpen.indexPath)).toBe(true);

    const rpcMap = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryRpcs({
      server: {
        handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          rpcMap.set(contract.name, fn);
        },
      } as never,
      service: reloadedService,
      projectResolver: resolver,
      broadcaster: createChangeBroadcaster(),
      getSettings: () => PersonalMemorySettingsSchema.parse({}),
    });

    const hostMeta: Record<string, unknown> = { "personal-memory.lookup": "nonce-123" };
    const modeRpcRes = (await rpcMap.get("memory.set_composer_mode")!(
      { lookupNonce: "nonce-123", mode: "off" },
      {
        paseo: {
          agents: {
            async list() {
              return {
                requestId: "r1",
                entries: [{ agent: { id: "agent-composer", metadata: hostMeta }, project: null }],
                pageInfo: { hasMore: false },
              };
            },
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "agent-composer",
                      workspaceId: "ws_active",
                      background: false,
                      metadata: hostMeta,
                    },
                  };
                },
                async setMetadata(patch: Record<string, unknown>) {
                  Object.assign(hostMeta, patch);
                },
              };
            },
          },
        },
      },
    )) as { ok: boolean; agentId: string; mode: string };
    expect(modeRpcRes).toEqual({ ok: true, agentId: "agent-composer", mode: "off" });
    expect(hostMeta["personal-memory.mode"]).toBe("off");
    expect(hostMeta["personal-memory.agent-id"]).toBe("agent-composer");
    expect(hostMeta["personal-memory.lookup"]).toBeNull();
    expect(existsSync(trackedOpen.indexPath)).toBe(false);

    // Unknown `/memory bogus` subcommand in writable `on` mode MUST surface timeline.append failure rather than swallowing it!
    await expect(
      rpcMap.get("memory.run_slash_command")!(
        { agentId: "agent-composer", args: "bogus-subcommand" },
        {
          paseo: {
            agents: {
              ref() {
                return {
                  async refresh() {
                    return {
                      agent: { id: "agent-composer", metadata: { "personal-memory.mode": "on" } },
                    };
                  },
                  timeline: {
                    async append() {
                      throw new Error("Timeline append rejected");
                    },
                  },
                };
              },
            },
          },
        },
      ),
    ).rejects.toThrow(/Timeline append rejected/);
  });

  it("keeps agent.open.before metadata untouched, enforces zero-write on rejected read-only/off calls, gates off-started turns, removes project indexes on transient failure, paginates Composer lookup, blocks archived workspace RPCs, and validates JSON mode on extractor test", async () => {
    // 1. Uninitialized PMEM_HOME: rejected `memory_save`, `memory_feedback`, `memory_forget`, `/memory forget`, and `read-only`/`off` opens perform ZERO disk writes!
    const zeroWriteParent = createTempHome("pmem-r8-zero-");
    const zeroWriteHome = path.join(zeroWriteParent, "uncreated-pmem");
    const zeroStore = new MemoryStore({ homeDir: zeroWriteHome });
    const zeroSvc = new MemoryService({ store: zeroStore });
    const zeroResolver = new WorkspaceProjectResolver();
    const zeroTools = createMemoryAgentTools(zeroSvc, zeroResolver);

    const roToolCtx = {
      agent: {
        id: "ro-agent",
        workspaceId: "ws-ro",
        parentAgentId: null,
        provider: "codex",
        cwd: "/tmp",
        title: "ro",
        background: false,
        metadata: { "personal-memory.mode": "read-only" },
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    };
    expect(
      (
        await zeroTools
          .find((t) => t.name === "memory_save")!
          .execute({ title: "x", content: "y" }, roToolCtx)
      ).isError,
    ).toBe(true);
    expect(
      (
        await zeroTools
          .find((t) => t.name === "memory_feedback")!
          .execute({ id: "m1", value: "outdated" }, roToolCtx)
      ).isError,
    ).toBe(true);
    expect(
      (
        await zeroTools
          .find((t) => t.name === "memory_forget")!
          .execute({ query: "x" }, roToolCtx)
      ).isError,
    ).toBe(true);
    expect(existsSync(zeroWriteHome)).toBe(false);

    // Verify `agent.open.before` does NOT mutate `request.metadata` AND `/memory forget` in `read-only` writes ZERO files!
    const r8Hooks = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryHooks({
      server: {
        addHook(name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown>) {
          r8Hooks.set(name, fn);
          return () => {};
        },
      } as never,
      service: zeroSvc,
      projectResolver: zeroResolver,
      getSettings: () => PersonalMemorySettingsSchema.parse({ showTimelineNotices: false }),
    });

    const inputMeta = { existingKey: "keep-me", "personal-memory.mode": "read-only" };
    const openOut = (await r8Hooks.get("agent.open.before")!(
      {
        request: {
          agentId: "ro-open-1",
          purpose: "interactive",
          workspaceId: "ws-ro",
          background: false,
          labels: {},
          metadata: inputMeta,
          tools: [],
        },
      },
      { paseo: {} },
    )) as { metadata: Record<string, unknown> };
    expect(openOut.metadata).toEqual(inputMeta);
    expect(existsSync(zeroWriteHome)).toBe(false);

    const r8Rpcs = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryRpcs({
      server: {
        handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          r8Rpcs.set(contract.name, fn);
        },
      } as never,
      service: zeroSvc,
      projectResolver: zeroResolver,
      broadcaster: createChangeBroadcaster(),
      getSettings: () => PersonalMemorySettingsSchema.parse({ showTimelineNotices: false }),
    });

    const roSlashRes = (await r8Rpcs.get("memory.run_slash_command")!(
      { agentId: "ro-open-1", args: "forget all" },
      {
        paseo: {
          agents: {
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "ro-open-1",
                      workspaceId: "ws-ro",
                      background: false,
                      metadata: { "personal-memory.mode": "read-only" },
                    },
                  };
                },
                timeline: { async append() {} },
              };
            },
          },
        },
      },
    )) as { ok: boolean };
    expect(roSlashRes.ok).toBe(false);
    expect(existsSync(zeroWriteHome)).toBe(false);

    // 2. Turn started with memory `off` is NOT extracted even if memory is turned `on` mid-turn;
    //    AND switching `off` before `extractTurnNow` prevents `extractor.extract()` from ever being called!
    const turnHome = createTempHome("pmem-r8-turn-");
    let extractorCalls = 0;
    let currentLiveMode: "on" | "off" = "off";
    const turnSvc = new MemoryService({
      store: new MemoryStore({ homeDir: turnHome }),
      extractor: {
        async extract() {
          extractorCalls += 1;
          return [
            {
              title: "不应提取",
              category: "preference",
              content: "不应提取",
              keywords: [],
              confidence: 0.95,
              importance: 0.9,
              scopeType: "global",
            },
          ];
        },
      },
    });
    const turnHooks = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryHooks({
      server: {
        addHook(name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown>) {
          turnHooks.set(name, fn);
          return () => {};
        },
      } as never,
      service: turnSvc,
      projectResolver: zeroResolver,
      getSettings: () => PersonalMemorySettingsSchema.parse({ showTimelineNotices: false }),
    });

    const mockTurnPaseo = {
      agents: {
        ref() {
          return {
            async refresh() {
              return {
                agent: {
                  id: "agent-t1",
                  workspaceId: "ws-t1",
                  parentAgentId: null,
                  background: false,
                  metadata: currentLiveMode === "off" ? { "personal-memory.mode": "off" } : {},
                },
              };
            },
            timeline: {
              async refetch() {
                return {
                  entries: [
                    { turnId: "turn-started-off", item: { type: "user_message", text: "请记住：深色主题" } },
                    { turnId: "turn-started-off", item: { type: "assistant_message", text: "好的" } },
                  ],
                };
              },
              async append() {},
            },
          };
        },
      },
    };

    // Start turn while `off`, then switch to `on` before `turn.after`!
    await turnHooks.get("agent.turn.before")!(
      {
        agent: {
          id: "agent-t1",
          workspaceId: "ws-t1",
          parentAgentId: null,
          background: false,
          metadata: { "personal-memory.mode": "off" },
        },
        turnId: "turn-started-off",
      },
      { paseo: mockTurnPaseo, signal: new AbortController().signal },
    );
    currentLiveMode = "on";
    await turnHooks.get("agent.turn.after")!(
      {
        agent: {
          id: "agent-t1",
          workspaceId: "ws-t1",
          parentAgentId: null,
          background: false,
          metadata: {},
        },
        turnId: "turn-started-off",
        outcome: { kind: "completed" },
      },
      { paseo: mockTurnPaseo, signal: new AbortController().signal },
    );
    expect(extractorCalls).toBe(0);
    expect(turnSvc.getState().details.length).toBe(0);

    // Now test `extractTurnNow` when live mode switched to `off`: extractor MUST NOT even be called!
    currentLiveMode = "off";
    turnSvc.setLiveAgentModeResolver(async () => currentLiveMode);
    const preBlocked = await turnSvc.extractTurnNow({
      agent: { agentId: "agent-t1", workspaceId: "ws-t1" },
      prompt: "请记住：深色主题",
      answer: "好",
      turnId: "turn-switched-off",
    });
    expect(preBlocked.skippedReason).toBe("disabled");
    expect(extractorCalls).toBe(0);

    // 3. Switching memory `off` removes project-scoped index even when `projectResolver` fails transiently (`projectId: undefined`)
    //    AND enabling encryption writes ZERO `agent-indexes/*.md` files!
    const projIdx = turnSvc.refreshAgentIndex({
      agentId: "agent-proj-idx",
      projectId: "prj_orig",
      workspaceId: "ws_orig",
    });
    expect(existsSync(projIdx.indexPath)).toBe(true);
    // Simulate transient failure where `projectId` resolves to `undefined` during mode off!
    turnSvc.applyLiveAgentModeChange(
      { agentId: "agent-proj-idx", projectId: undefined, workspaceId: "ws_orig" },
      "off",
    );
    expect(existsSync(projIdx.indexPath)).toBe(false);

    const encIdx = turnSvc.refreshAgentIndex({
      agentId: "agent-enc-idx",
      projectId: "prj_orig",
      workspaceId: "ws_orig",
    });
    expect(existsSync(encIdx.indexPath)).toBe(true);
    turnSvc.update({ settings: { encryptAtRest: true } });
    expect(existsSync(encIdx.indexPath)).toBe(false);
    turnSvc.update({ settings: { encryptAtRest: false } });

    // 4. Paginated Composer lookup (`page 2`) + management RPC rejection of archived workspaces!
    const turnRpcs = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryRpcs({
      server: {
        handle(contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          turnRpcs.set(contract.name, fn);
        },
      } as never,
      service: turnSvc,
      projectResolver: zeroResolver,
      broadcaster: createChangeBroadcaster(),
      getSettings: () => PersonalMemorySettingsSchema.parse({}),
    });

    const page2Meta: Record<string, unknown> = { "personal-memory.lookup.n2": true };
    const pagedRes = (await turnRpcs.get("memory.set_composer_mode")!(
      { lookupNonce: "n2", mode: "read-only" },
      {
        paseo: {
          agents: {
            async list(opts?: { page?: { cursor?: string } }) {
              if (!opts?.page?.cursor) {
                return {
                  requestId: "p1",
                  entries: [{ agent: { id: "other-agent", metadata: {} }, project: null }],
                  pageInfo: { hasMore: true, nextCursor: "cursor-page-2" },
                };
              }
              return {
                requestId: "p2",
                entries: [{ agent: { id: "paged-agent", metadata: page2Meta }, project: null }],
                pageInfo: { hasMore: false, nextCursor: null },
              };
            },
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "paged-agent",
                      workspaceId: "ws-active",
                      background: false,
                      metadata: page2Meta,
                    },
                  };
                },
                async setMetadata(patch: Record<string, unknown>) {
                  Object.assign(page2Meta, patch);
                },
              };
            },
          },
        },
      },
    )) as { ok: boolean; agentId: string; mode: string };
    expect(pagedRes).toEqual({ ok: true, agentId: "paged-agent", mode: "read-only" });
    expect(page2Meta["personal-memory.lookup.n2"]).toBeNull();

    turnSvc.beginWorkspaceArchive("ws-archived-rpc", { persistNow: true });
    await expect(
      turnRpcs.get("memory.create")!(
        {
          title: "归档工作区写入",
          content: "应被管理端 RPC 拦截",
          scope: { type: "workspace", id: "ws-archived-rpc" },
        },
        { paseo: {} },
      ),
    ).rejects.toThrow(/archived workspace/);

    // 5. Extractor connection test rejects gateway that ignores `json_object` (including Markdown-fenced prose)!
    const badJsonServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "Here is the JSON:\n```json\n{\"memories\": []}\n```" } }],
        }),
      );
    });
    await new Promise<void>((resolve) => badJsonServer.listen(0, "127.0.0.1", () => resolve()));
    const badAddr = badJsonServer.address();
    const badPort = typeof badAddr === "object" && badAddr ? badAddr.port : 0;
    try {
      const badTest = await testOpenAICompatibleConnection({
        baseUrl: `http://127.0.0.1:${badPort}/v1`,
        model: "test-model",
      });
      expect(badTest.ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => badJsonServer.close(() => resolve()));
    }

    // 6. Queued `memory_save` when mode switches to `read-only` while queued writes ZERO files,
    //    `/memory status` in `read-only` appends ZERO timeline rows, `/memory on` overrides disabled conversation policy,
    //    and workspace reassignment mid-turn is blocked (`workspace-changed`)!
    const qParent = createTempHome("pmem-r9-q-");
    const qHome = path.join(qParent, "uncreated-q");
    const qSvc = new MemoryService({ store: new MemoryStore({ homeDir: qHome }) });
    const qTools = createMemoryAgentTools(qSvc, zeroResolver);
    let qLiveMode = "on";
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((r) => {
      releaseGate = r;
    });
    const gateTask = qSvc.enqueueWrite(() => gatePromise);
    const savePromise = qTools.find((t) => t.name === "memory_save")!.execute(
      { title: "queued-save", content: "should abort before lock" },
      {
        agent: {
          id: "q-agent",
          workspaceId: "ws-q",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp",
          title: "q",
          background: false,
          metadata: {},
        },
        paseo: {
          agents: {
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "q-agent",
                      workspaceId: "ws-q",
                      background: false,
                      metadata: { "personal-memory.mode": qLiveMode },
                    },
                  };
                },
              };
            },
          },
        } as never,
        signal: new AbortController().signal,
      },
    );
    // Switch mode to `read-only` while `savePromise` is waiting on `writeQueue`!
    qLiveMode = "read-only";
    releaseGate();
    await gateTask;
    const qSaveOut = await savePromise;
    expect(qSaveOut.isError).toBe(true);
    expect(existsSync(qHome)).toBe(false);

    // Verify workspace reassignment mid-turn is rejected (`workspace-changed`)
    turnSvc.setLiveAgentPlacementResolver(async () => ({
      mode: "on",
      workspaceId: "ws-reimported-other",
    }));
    const wsChangedRes = await turnSvc.extractTurnNow({
      agent: { agentId: "agent-t1", workspaceId: "ws-t1" },
      expectedWorkspaceId: "ws-t1",
      prompt: "请记住：全局回复简洁",
      answer: "好",
      turnId: "turn-moved-ws",
    });
    expect(wsChangedRes.skippedReason).toBe("workspace-changed");

    // Verify `/memory on` clears a disabled conversation policy so effective mode is genuinely `on`!
    turnSvc.update({
      policyUpdates: [
        {
          target: { type: "conversation", id: "conv-disabled-1" },
          enabled: false,
          extractionInstructions: "",
        },
      ],
    });
    turnSvc.applyLiveAgentModeChange({ agentId: "conv-disabled-1" }, "on");
    expect(turnSvc.resolveAgentContext({ agentId: "conv-disabled-1" }).mode).toBe("on");

    // 7. Round 10 regressions:
    //    - `"全局变量"` / `"global variable"` repo rules NEVER leak into `global`!
    //    - `memory_save` aborts if agent switches to `read-only` while `workspaces.ref().refresh()` is awaiting!
    const globalVarExtractor = new HeuristicMemoryExtractor();
    const globalVarGlobalOnly = await globalVarExtractor.extract({
      prompt: "请记住：这个仓库禁止随意新增全局变量",
      answer: "好",
      relatedMemories: [],
      scopes: [{ type: "global" }],
      extractionInstructions: [],
    });
    expect(globalVarGlobalOnly).toEqual([]);
    const globalVarWithProj = await globalVarExtractor.extract({
      prompt: "Remember that never mutating global variables is required in this service",
      answer: "OK",
      relatedMemories: [],
      scopes: [{ type: "global" }, { type: "project", id: "prj_svc" }],
      extractionInstructions: [],
    });
    expect(globalVarWithProj[0]?.scopeType).toBe("project");
    const globalVarZhWithProj = await globalVarExtractor.extract({
      prompt: "请记住：这个仓库禁止随意新增全局变量",
      answer: "好",
      relatedMemories: [],
      scopes: [{ type: "global" }, { type: "project", id: "prj_svc" }],
      extractionInstructions: [],
    });
    expect(globalVarZhWithProj[0]?.scopeType).toBe("project");

    let modeDuringWsRefresh = "on";
    const midSaveSvc = new MemoryService({ store: new MemoryStore({ homeDir: createTempHome("pmem-r10-") }) });
    const midSaveTools = createMemoryAgentTools(midSaveSvc, zeroResolver);
    const midSaveOut = await midSaveTools.find((t) => t.name === "memory_save")!.execute(
      { title: "中途切只读", content: "不应落盘", scope: "workspace" },
      {
        agent: {
          id: "agent-mid-ro",
          workspaceId: "ws-mid",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp",
          title: "mid",
          background: false,
          metadata: {},
        },
        paseo: {
          agents: {
            ref() {
              return {
                async refresh() {
                  return {
                    agent: {
                      id: "agent-mid-ro",
                      workspaceId: "ws-mid",
                      background: false,
                      metadata: { "personal-memory.mode": modeDuringWsRefresh },
                    },
                  };
                },
              };
            },
          },
          workspaces: {
            ref() {
              return {
                async refresh() {
                  // Agent becomes `read-only` while workspace refresh IPC is in flight!
                  modeDuringWsRefresh = "read-only";
                  return { id: "ws-mid", archivedAt: null, archivingAt: null };
                },
                current() {
                  return { id: "ws-mid", archivedAt: null, archivingAt: null };
                },
              };
            },
          },
        } as never,
        signal: new AbortController().signal,
      },
    );
    expect(midSaveOut.isError).toBe(true);
    expect(midSaveSvc.getState().details).toEqual([]);
  });

  it("organizes memories with same-provider Paseo background agent, prevents extractor recursion, injects active primary-agent stewardship, and migrates legacy settings", async () => {
    // 1. Legacy v1/v2 settings migrate cleanly to agent-inline / agent-background
    expect(
      personalMemorySettings.migrate?.(
        {
          extractorMode: "heuristic",
          promoteWorkspaceOnArchive: false,
        },
        2,
      ),
    ).toEqual({
      promoteWorkspaceOnArchive: false,
      showTimelineNotices: true,
      extractorMode: "agent-inline",
    });
    expect(
      personalMemorySettings.migrate?.(
        {
          extractorMode: "openai-compatible",
          extractorBaseUrl: "http://127.0.0.1:11434/v1",
        },
        2,
      ),
    ).toEqual({
      promoteWorkspaceOnArchive: true,
      showTimelineNotices: true,
      extractorMode: "agent-inline",
    });
    expect(
      personalMemorySettings.migrate?.(
        {
          extractorMode: "agent-background",
        },
        3,
      ),
    ).toEqual({
      promoteWorkspaceOnArchive: true,
      showTimelineNotices: true,
      extractorMode: "agent-background",
    });

    // 2. PaseoAgentMemoryExtractor skips trivial chitchat and uses same provider in hidden auto-archiving background agent
    const createdCalls: Array<Record<string, unknown>> = [];
    let archiveCalls = 0;
    const mockPaseo = {
      agents: {
        async create(opts: Record<string, unknown>) {
          createdCalls.push(opts);
          return {
            async waitForFinish() {
              return {
                status: "idle",
                final: null,
                error: null,
                lastMessage: JSON.stringify({
                  memories: [
                    {
                      title: "包管理器约定",
                      category: "project",
                      content: "本仓库统一使用 pnpm 安装依赖。",
                      keywords: ["pnpm", "依赖"],
                      confidence: 0.92,
                      importance: 0.85,
                      scopeType: "project",
                    },
                  ],
                }),
              };
            },
            async archive() {
              archiveCalls += 1;
              return { archivedAt: new Date().toISOString() };
            },
          };
        },
      },
    };

    const bgExtractor = new PaseoAgentMemoryExtractor();
    // Trivial chitchat is skipped without spawning any agent
    const trivial = await bgExtractor.extract({
      prompt: "继续",
      answer: "好的",
      relatedMemories: [],
      scopes: [{ type: "global" }],
      extractionInstructions: [],
      runtimeContext: {
        paseo: mockPaseo as never,
        sourceProvider: "claude",
        sourceCwd: "/tmp/demo",
      },
    });
    expect(trivial).toEqual([]);
    expect(createdCalls.length).toBe(0);

    // Substantive turn spawns hidden background organizer with the exact conversation provider and archives it
    const extracted = await bgExtractor.extract({
      prompt: "我们这个仓库以后统一用 pnpm 装依赖，别用 npm 了",
      answer: "收到，后续命令都会使用 pnpm。",
      relatedMemories: [],
      scopes: [{ type: "global" }, { type: "project", id: "prj_demo" }],
      extractionInstructions: [],
      runtimeContext: {
        paseo: mockPaseo as never,
        sourceProvider: "claude",
        sourceCwd: "/tmp/demo",
      },
    });
    expect(extracted.length).toBe(1);
    expect(extracted[0]?.title).toBe("包管理器约定");
    expect(createdCalls.length).toBe(1);
    expect(createdCalls[0]?.background).toBe(true);
    expect(createdCalls[0]?.autoArchive).toBe(true);
    expect((createdCalls[0]?.config as { provider: string }).provider).toBe("claude");
    expect((createdCalls[0]?.labels as Record<string, string>)[MEMORY_EXTRACTOR_AGENT_LABEL]).toBe(
      "true",
    );
    expect((createdCalls[0]?.metadata as Record<string, string>)["personal-memory.mode"]).toBe(
      "off",
    );
    expect(archiveCalls).toBe(1);

    // 3. `agent.open.before` skips internal extractor agents (zero recursion) and injects proactive stewardship for primary agents
    const homeDir = createTempHome("pmem-agent-native-");
    const svc = new MemoryService({ store: new MemoryStore({ homeDir }) });
    const resolver = new WorkspaceProjectResolver();
    const hooks = new Map<string, (ev: unknown, ctx: unknown) => Promise<unknown>>();
    registerMemoryHooks({
      server: {
        addHook(name: string, fn: (ev: unknown, ctx: unknown) => Promise<unknown>) {
          hooks.set(name, fn);
          return () => {};
        },
      } as never,
      service: svc,
      projectResolver: resolver,
      getSettings: () => PersonalMemorySettingsSchema.parse({}),
    });

    const extractorOpenRes = await hooks.get("agent.open.before")!(
      {
        request: {
          agentId: "bg-extractor-1",
          purpose: "interactive",
          workspaceId: null,
          background: true,
          labels: { [MEMORY_EXTRACTOR_AGENT_LABEL]: "true" },
          metadata: { "personal-memory.mode": "off" },
          tools: [],
        },
      },
      { paseo: {} },
    );
    expect(extractorOpenRes).toBeUndefined();

    const mainOpenRes = (await hooks.get("agent.open.before")!(
      {
        request: {
          agentId: "main-steward",
          purpose: "interactive",
          workspaceId: "ws-steward",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
        },
      },
      { paseo: {} },
    )) as { appendSystemPrompt: string[] };
    expect(mainOpenRes.appendSystemPrompt.join("\n")).toContain("Active memory stewardship");
  });
});
