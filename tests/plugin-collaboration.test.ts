import { execFile } from "node:child_process";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { RpcInput } from "@getpaseo/plugin";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { ENCRYPTED_PREFIX } from "../server/core/crypto";
import { MemoryStore } from "../server/core/store";
import { buildMemoryTotalDocument } from "../server/core/total-document";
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
  resolvePaseoProviderSlashModel,
  testOpenAICompatibleConnection,
} from "../server/service/extractor";
import { MemoryService } from "../server/service/memory-service";
import { MemoryScheduleRunner } from "../server/service/scheduler";
import { createMemoryAgentTools } from "../server/tools";
import { searchMemoriesRpc } from "../shared/contracts";
import { categoryForKind, memoryKind, MemoryCategorySchema } from "../shared/memory-types";
import {
  DEFAULT_HOST_SYNC_SETTINGS,
  DEFAULT_MEMORY_SCHEDULES,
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

describe("Memory screen filters", () => {
  it("preserves the stored category when editing any entry without changing its displayed type", () => {
    for (const category of MemoryCategorySchema.options) {
      expect(categoryForKind(memoryKind(category), category)).toBe(category);
    }
    expect(categoryForKind("knowledge")).toBe("fact");
    expect(categoryForKind("knowledge", "decision")).toBe("fact");
    expect(categoryForKind("procedure", "project")).toBe("procedure");
  });

  it("filters knowledge independently of scope and history, keeping raw category searches exact", async () => {
    const store = new MemoryStore({ homeDir: createTempHome() });
    const project = { type: "project", id: "prj_example" } as const;
    for (const category of ["fact", "project", "other", "procedure"] as const) {
      store.update({
        createDetail: {
          title: category,
          content: "release notes",
          category,
          scope: category === "fact" ? { type: "global" } : project,
        },
      });
    }
    store.update({
      createDetail: {
        title: "old",
        content: "release notes",
        scope: project,
        category: "fact",
        validUntil: "2000-01-01T00:00:00.000Z",
      },
    });

    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    registerMemoryRpcs({
      server: {
        handle(contract: { name: string }, fn: (input: unknown) => Promise<unknown>) {
          handlers.set(contract.name, fn);
        },
      } as never,
      service: new MemoryService({ store }),
      projectResolver: new WorkspaceProjectResolver(),
      broadcaster: createChangeBroadcaster(),
      getSettings: () => PersonalMemorySettingsSchema.parse({}),
    });
    const search = async (filters: Partial<RpcInput<typeof searchMemoriesRpc>>) => {
      const input = searchMemoriesRpc.input.parse({ query: "", category: "knowledge", ...filters });
      const result = await handlers.get(searchMemoriesRpc.name)!(input);
      return searchMemoriesRpc.output.parse(result).items;
    };

    expect((await search({})).map((d) => d.category).sort()).toEqual(["fact", "other", "project"]);
    const projectMatches = await search({ scopeType: "project", query: "release" });
    expect(projectMatches.map((d) => d.category).sort()).toEqual(["other", "project"]);
    expect((await search({ category: "fact" })).map((d) => d.title)).toEqual(["fact"]);
    const history = await search({ scopeType: "project", includeInactive: true, query: "release" });
    expect(history).toHaveLength(3);
    expect(history.find((d) => d.title === "old")?.status).toBe("expired");
  });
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

  it("prevents compactor recursion, injects active primary-agent stewardship, resolves provider/model, and migrates legacy settings", async () => {
    // 1. Legacy v1–v4 settings migrate cleanly to v5 (stripping legacy extractorMode while preserving schedules)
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
      schedules: DEFAULT_MEMORY_SCHEDULES,
      hostSync: DEFAULT_HOST_SYNC_SETTINGS,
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
      schedules: DEFAULT_MEMORY_SCHEDULES,
      hostSync: DEFAULT_HOST_SYNC_SETTINGS,
    });
    expect(
      personalMemorySettings.migrate?.(
        {
          extractorMode: "agent-background",
        },
        4,
      ),
    ).toEqual({
      promoteWorkspaceOnArchive: true,
      showTimelineNotices: true,
      schedules: DEFAULT_MEMORY_SCHEDULES,
      hostSync: DEFAULT_HOST_SYNC_SETTINGS,
    });

    // 2. `resolvePaseoProviderSlashModel` resolves provider default model into strict `"provider/model"` format
    const mockPaseo = {
      providers: {
        async listModels(provider: string) {
          return {
            provider,
            models: [
              {
                provider,
                id: "claude-sonnet-4-6",
                label: "Claude Sonnet 4.6",
                isDefault: true,
                isSelectable: true,
              },
            ],
          };
        },
      },
    };
    const slashModel = await resolvePaseoProviderSlashModel({
      paseo: mockPaseo as never,
      provider: "claude",
    });
    expect(slashModel).toBe("claude/claude-sonnet-4-6");

    // 3. `agent.open.before` skips internal compactor agents (zero recursion) and injects proactive stewardship for primary agents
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

  it("tracks query access in writable `on` mode and runs multi-schedule LRU/GC + explicit provider/model compaction", async () => {
    const homeDir = createTempHome("pmem-scheduler-");
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({ store });
    const resolver = new WorkspaceProjectResolver();
    resolver.rememberFromHost("ws-sched", "prj_sched");
    const tools = createMemoryAgentTools(service, resolver);

    const searchTool = tools.find((t) => t.name === "memory_search")!;
    const readTool = tools.find((t) => t.name === "memory_read")!;

    // Seed 4 overlapping memories in `prj_sched`
    const createdIds: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const st = service.update({
        createDetail: {
          title: `构建脚本规范 ${i}`,
          content: `提交前需运行 npm run verify（条目 ${i}）`,
          category: "procedure",
          keywords: ["verify", "npm"],
          scope: { type: "project", id: "prj_sched" },
          origin: "automatic",
          importance: 0.7,
        },
      });
      createdIds.push(st.details[st.details.length - 1]!.id);
    }

    const onToolCtx = {
      agent: {
        id: "agent-on-reader",
        workspaceId: "ws-sched",
        parentAgentId: null,
        provider: "antigravity",
        cwd: "/tmp/demo",
        title: "main",
        background: false,
        metadata: { "personal-memory.mode": "on" },
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    };

    const sRes = await searchTool.execute({ query: "npm verify" }, onToolCtx);
    expect(sRes.isError).toBeUndefined();
    const topSearchedId = (sRes.structuredContent as { items: Array<{ id: string }> }).items[0]!.id;
    const rRes = await readTool.execute({ id: topSearchedId }, onToolCtx);
    expect(rRes.isError).toBeUndefined();

    // Search exposure MUST NOT increment useCount; only real `memory_read` increments useCount and sets lastUsedAt!
    const refreshedEntry = store.getCatalogEntry(topSearchedId)!;
    expect(refreshedEntry.useCount).toBe(1);
    expect(refreshedEntry.lastUsedAt).not.toBeNull();

    // Create a stale orphan index file >8 days old and verify `lru-gc` schedule prunes it
    const orphanIndex = service.agentIndex.pathForAgent("orphan-agent", "prj_old", "ws_old");
    mkdirSync(path.dirname(orphanIndex), { recursive: true, mode: 0o700 });
    writeFileSync(orphanIndex, "# stale index\n", { mode: 0o600 });

    const launchedConfigs: string[] = [];
    const mockSchedulePaseo = {
      providers: {
        async snapshot() {
          return {
            entries: [
              { provider: "antigravity", enabled: true, status: "ready" },
              { provider: "codex", enabled: true, status: "ready" },
            ],
          };
        },
        async listModels(provider: string) {
          return {
            provider,
            models: [{ provider, id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
          };
        },
      },
      agents: {
        async create(opts: { config: { provider: string } }) {
          launchedConfigs.push(opts.config.provider);
          return {
            async waitForFinish() {
              return {
                status: "idle",
                final: null,
                error: null,
                lastMessage: JSON.stringify({
                  merges: [
                    {
                      sourceIds: [createdIds[0], createdIds[1]],
                      title: "统一构建校验规范",
                      category: "procedure",
                      content: "代码变更后统一执行 npm run verify 进行类型、测试与打包检查。",
                      keywords: ["verify", "测试"],
                      importance: 0.88,
                    },
                  ],
                }),
              };
            },
            async archive() {
              return { archivedAt: new Date().toISOString() };
            },
          };
        },
      },
    };

    const scheduler = new MemoryScheduleRunner({
      service,
      getPaseo: () => mockSchedulePaseo as never,
    });
    scheduler.syncSchedules([
      {
        id: "sched-custom-lru",
        name: "每 6 小时 LRU 淘汰",
        enabled: true,
        kind: "lru-gc",
        intervalHours: 6,
        provider: "auto",
        model: "",
      },
      {
        id: "sched-custom-codex",
        name: "Codex 定时合并",
        enabled: true,
        kind: "agent-compact",
        intervalHours: 24,
        provider: "codex",
        model: "gpt-6.2-astra",
      },
    ]);

    // Prune orphan index when running consolidate far enough in the future (8 days)
    const futureConsolidate = await service.consolidateAsync(Date.now() + 8 * 86_400_000);
    expect(futureConsolidate.prunedIndexesCount).toBe(1);
    expect(existsSync(orphanIndex)).toBe(false);

    const runResult = await scheduler.executeSchedule("sched-custom-codex");
    expect(runResult.ok).toBe(true);
    expect(launchedConfigs).toEqual(["codex/gpt-6.2-astra"]);
    expect(runResult.summary).toContain("codex/gpt-6.2-astra");
    expect(runResult.summary).toContain("merged 2 into 1");

    const statuses = scheduler.getStatuses();
    expect(statuses.find((s) => s.id === "sched-custom-codex")?.lastError).toBeNull();
    scheduler.stop();
  });

  it("prevents queued query usage writes after switching to read-only, guards workspace archive vs compaction, handles 720h timers safely, and preserves non-index files", async () => {
    const homeDir = createTempHome("pmem-codex-fixes-");
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({ store });
    const resolver = new WorkspaceProjectResolver();
    resolver.rememberFromHost("ws-race", "prj_race");
    const tools = createMemoryAgentTools(service, resolver);
    const searchTool = tools.find((t) => t.name === "memory_search")!;
    const readTool = tools.find((t) => t.name === "memory_read")!;

    service.update({
      createDetail: {
        title: "并发只读测试记忆",
        content: "队列等待期间切为 read-only 不应增加 useCount",
        category: "fact",
        keywords: ["并发", "只读"],
        scope: { type: "project", id: "prj_race" },
      },
    });
    const targetId = service.getState().details[0]!.id;

    // 1. Queue a blocker on `service.enqueueWrite`, start `memory_search` in `on` mode, flip live host metadata to `read-only` BEFORE queue drains -> ZERO useCount / catalog write!
    let liveAgentMode: "on" | "read-only" = "on";
    const mockLivePaseo = {
      agents: {
        ref(id: string) {
          return {
            async refresh() {
              return {
                agent: {
                  id,
                  workspaceId: "ws-race",
                  background: false,
                  labels: {},
                  metadata: { "personal-memory.mode": liveAgentMode },
                },
              };
            },
          };
        },
      },
    };

    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const blockerTask = service.enqueueWrite(() => blockerGate);
    const catalogSnapshotBeforeRoSwitch = readFileSync(
      path.join(store.rootPath, "catalog.json"),
      "utf8",
    );

    const searchPromise = searchTool.execute(
      { query: "并发 只读" },
      {
        agent: {
          id: "agent-switch-ro",
          workspaceId: "ws-race",
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/tmp/demo",
          title: "main",
          background: false,
          metadata: { "personal-memory.mode": "on" },
        },
        paseo: mockLivePaseo as never,
        signal: new AbortController().signal,
      },
    );

    // Wait a tick so `searchTool` reaches `enqueueWrite`, then switch live mode to `read-only` and release blocker!
    await new Promise((r) => setTimeout(r, 15));
    liveAgentMode = "read-only";
    releaseBlocker();
    await blockerTask;
    const searchOut = await searchPromise;
    expect(searchOut.isError).toBeUndefined();
    expect(store.getCatalogEntry(targetId)?.useCount).toBe(0);
    expect(readFileSync(path.join(store.rootPath, "catalog.json"), "utf8")).toBe(
      catalogSnapshotBeforeRoSwitch,
    );

    // 2. Duplicate schedule IDs rejected by schema, and 720h schedule does NOT overflow Node 32-bit timer into a 1ms loop!
    expect(
      PersonalMemorySettingsSchema.safeParse({
        schedules: [
          { id: "dup-1", name: "A", enabled: true, kind: "lru-gc", intervalHours: 6, provider: "auto", model: "" },
          { id: "dup-1", name: "B", enabled: true, kind: "lru-gc", intervalHours: 12, provider: "auto", model: "" },
        ],
      }).success,
    ).toBe(false);

    let consolidateSpyCount = 0;
    const origConsolidateAsync = service.consolidateAsync.bind(service);
    service.consolidateAsync = async (...args) => {
      consolidateSpyCount += 1;
      return origConsolidateAsync(...args);
    };

    const longRunner = new MemoryScheduleRunner({
      service,
      getPaseo: () => undefined,
    });
    longRunner.syncSchedules([
      {
        id: "sched-720h",
        name: "30 天长周期任务",
        enabled: true,
        kind: "lru-gc",
        intervalHours: 720,
        provider: "auto",
        model: "",
      },
    ]);
    await new Promise((r) => setTimeout(r, 40));
    expect(consolidateSpyCount).toBe(0);
    longRunner.stop();

    // 3. Workspace archive epoch blocks stale workspace compaction commit!
    for (let i = 1; i <= 2; i += 1) {
      service.update({
        createDetail: {
          title: `工作区临时笔记 ${i}`,
          content: `内容 ${i}`,
          scope: { type: "workspace", id: "ws-arch-race" },
        },
      });
    }
    const wsItems = service
      .getState()
      .details.filter((d) => d.scope.type === "workspace" && d.scope.id === "ws-arch-race");
    const epochBeforeArchive = service.getWorkspaceArchiveEpoch("ws-arch-race");
    await service.beginWorkspaceArchiveAsync("ws-arch-race");

    const wsCompacted = await service.applyScheduledCompaction(
      { type: "workspace", id: "ws-arch-race" },
      [
        {
          sourceIds: wsItems.map((w) => w.id),
          title: "不应写入已归档工作区的合并项",
          category: "project",
          content: "已归档拦截",
          keywords: [],
          importance: 0.8,
        },
      ],
      { expectedWorkspaceEpoch: epochBeforeArchive },
    );
    expect(wsCompacted).toEqual({ mergedGroups: 0, supersededCount: 0, retiredCount: 0 });

    // 4. `pruneStaleIndexes` preserves non-index backup files in `agent-indexes/`!
    const customBackup = path.join(store.rootPath, "agent-indexes", "my-manual-notes.bak");
    mkdirSync(path.dirname(customBackup), { recursive: true, mode: 0o700 });
    writeFileSync(customBackup, "keep me", { mode: 0o600 });
    const pruned = service.agentIndex.pruneStaleIndexes(
      new Set(),
      7 * 86_400_000,
      Date.now() + 30 * 86_400_000,
    );
    expect(pruned).toBe(0);
    expect(existsSync(customBackup)).toBe(true);

    // 5. Switching session to `off` while `memory_search` waits on `enqueueWrite` denies returning stale pre-queue items!
    let liveOffSwitchMode: "on" | "off" = "on";
    const mockOffSwitchPaseo = {
      agents: {
        ref(id: string) {
          return {
            async refresh() {
              return {
                agent: {
                  id,
                  workspaceId: "ws-race",
                  background: false,
                  labels: {},
                  metadata: { "personal-memory.mode": liveOffSwitchMode },
                },
              };
            },
          };
        },
      },
    };
    let releaseOffBlocker!: () => void;
    const offBlockerGate = new Promise<void>((r) => {
      releaseOffBlocker = r;
    });
    const offBlockerTask = service.enqueueWrite(() => offBlockerGate);

    const offReadPromise = readTool.execute(
      { id: targetId },
      {
        agent: {
          id: "agent-switch-off",
          workspaceId: "ws-race",
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/tmp/demo",
          title: "main",
          background: false,
          metadata: { "personal-memory.mode": "on" },
        },
        paseo: mockOffSwitchPaseo as never,
        signal: new AbortController().signal,
      },
    );
    await new Promise((r) => setTimeout(r, 15));
    liveOffSwitchMode = "off";
    releaseOffBlocker();
    await offBlockerTask;
    const offReadOut = await offReadPromise;
    expect(offReadOut.isError).toBe(true);

    // 6. Timer trigger skips paused schedules, excludes personal sensitive notes under `manual-only`, and lazily skips workspaces archived mid-run!
    service.update({ settings: { sensitiveMemoryPolicy: "manual-only" } });
    for (let i = 1; i <= 4; i += 1) {
      service.update({
        createDetail: {
          title: `普通项目约定 ${i}`,
          content: `常规代码约定内容 ${i}`,
          scope: { type: "project", id: "prj_lazy_1" },
        },
      });
      service.update({
        createDetail: {
          title: `第二工作区约定 ${i}`,
          content: `第二工作区协作内容 ${i}`,
          scope: { type: "workspace", id: "ws_lazy_2" },
        },
      });
    }
    service.saveAgentMemory(
      { agentId: "main-explicit", projectId: "prj_lazy_1", modeOverride: "on" },
      {
        title: "体检病历备忘",
        content: "患者病历记录编号 1024，不应发送至自动合并模型",
        category: "fact",
        keywords: ["病历"],
        scope: { type: "project", id: "prj_lazy_1" },
        importance: 0.7,
      },
    );

    const sentPrompts: string[] = [];
    const lazyPaseo = {
      providers: {
        async listModels(provider: string) {
          return {
            provider,
            models: [{ provider, id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
          };
        },
      },
      agents: {
        async create(opts: { prompt: string }) {
          sentPrompts.push(opts.prompt);
          // While the first scope (`prj_lazy_1`) is running in the LLM, archive `ws_lazy_2`!
          await service.beginWorkspaceArchiveAsync("ws_lazy_2");
          return {
            async waitForFinish() {
              return {
                status: "idle",
                final: null,
                error: null,
                lastMessage: JSON.stringify({ merges: [] }),
              };
            },
            async archive() {
              return { archivedAt: new Date().toISOString() };
            },
          };
        },
      },
    };

    const lazyRunner = new MemoryScheduleRunner({
      service,
      getPaseo: () => lazyPaseo as never,
    });
    lazyRunner.syncSchedules([
      {
        id: "sched-paused",
        name: "已暂停计划",
        enabled: false,
        kind: "agent-compact",
        intervalHours: 6,
        provider: "codex",
        model: "gpt-6.2-sol",
      },
      {
        id: "sched-lazy-active",
        name: "按需取批合并",
        enabled: true,
        kind: "agent-compact",
        intervalHours: 6,
        provider: "codex",
        model: "gpt-6.2-sol",
      },
    ]);

    const timerOnPaused = await lazyRunner.executeSchedule("sched-paused", undefined, "timer");
    expect(timerOnPaused.ok).toBe(false);
    expect(sentPrompts.length).toBe(0);

    const activeRun = await lazyRunner.executeSchedule("sched-lazy-active", undefined, "timer");
    expect(activeRun.ok).toBe(true);
    // Only `prj_lazy_1` was sent to LLM; `ws_lazy_2` was archived mid-run BEFORE its batch was read, and `"病历"` was excluded!
    expect(sentPrompts.length).toBe(1);
    expect(sentPrompts[0]).not.toContain("病历");
    expect(sentPrompts[0]).not.toContain("第二工作区协作内容");
    lazyRunner.stop();

    // 7. Pausing an in-flight timer schedule resets `running: false` so re-enabling & running again succeeds,
    //    disabled `scopePolicies` block compaction commit inside the lock, and cross-process archive is detected!
    let unblockInFlightModel!: () => void;
    const inFlightGate = new Promise<void>((r) => {
      unblockInFlightModel = r;
    });
    const pauseTestPaseo = {
      providers: {
        async listModels(provider: string) {
          return {
            provider,
            models: [{ provider, id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
          };
        },
      },
      agents: {
        async create() {
          return {
            async waitForFinish() {
              await inFlightGate;
              return {
                status: "idle",
                final: null,
                error: null,
                lastMessage: JSON.stringify({ merges: [] }),
              };
            },
            async archive() {
              unblockInFlightModel();
              return { archivedAt: new Date().toISOString() };
            },
          };
        },
      },
    };
    const pauseRunner = new MemoryScheduleRunner({
      service,
      getPaseo: () => pauseTestPaseo as never,
    });
    pauseRunner.syncSchedules([
      {
        id: "sched-pause-midrun",
        name: "运行中暂停测试",
        enabled: true,
        kind: "agent-compact",
        intervalHours: 6,
        provider: "codex",
        model: "gpt-6.2-sol",
      },
    ]);
    const runningTimerPromise = pauseRunner.executeSchedule(
      "sched-pause-midrun",
      undefined,
      "timer",
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(pauseRunner.getStatuses()[0]?.running).toBe(true);

    // Pause while running -> aborts in-flight run AND clears `running: true` so subsequent run is NOT stuck!
    pauseRunner.syncSchedules([
      {
        id: "sched-pause-midrun",
        name: "运行中暂停测试",
        enabled: false,
        kind: "agent-compact",
        intervalHours: 6,
        provider: "codex",
        model: "gpt-6.2-sol",
      },
    ]);
    const abortedMidRun = await runningTimerPromise;
    expect(abortedMidRun.ok).toBe(false);
    expect(pauseRunner.getStatuses()[0]?.running).toBe(false);

    // Re-enable and run again -> NOT blocked by stale `running: true`!
    pauseRunner.syncSchedules([
      {
        id: "sched-pause-midrun",
        name: "运行中暂停测试",
        enabled: true,
        kind: "lru-gc",
        intervalHours: 6,
        provider: "auto",
        model: "",
      },
    ]);
    const rerunAfterPause = await pauseRunner.executeSchedule("sched-pause-midrun");
    expect(rerunAfterPause.ok).toBe(true);
    pauseRunner.stop();

    // Disabling scopePolicy blocks `applyScheduledCompaction` under lock!
    const prjItems = service
      .getState()
      .details.filter((d) => d.scope.type === "project" && d.scope.id === "prj_lazy_1");
    service.update({
      scopePolicyUpdates: [
        {
          scope: { type: "project", id: "prj_lazy_1" },
          enabled: false,
          extractionInstructions: "",
        },
      ],
    });
    const blockedByScopePolicy = await service.applyScheduledCompaction(
      { type: "project", id: "prj_lazy_1" },
      [
        {
          sourceIds: [prjItems[0]!.id, prjItems[1]!.id],
          title: "被禁用作用域应拦截",
          category: "project",
          content: "不应写入",
          keywords: [],
          importance: 0.8,
        },
      ],
    );
    expect(blockedByScopePolicy).toEqual({ mergedGroups: 0, supersededCount: 0, retiredCount: 0 });

    // Cross-process archive detection: Process A marks workspace active, Process B archives on disk -> Process A detects archived!
    service.markWorkspaceActive("ws-cross-proc");
    expect(service.isWorkspaceArchived("ws-cross-proc")).toBe(false);
    const peerService = new MemoryService({ store: new MemoryStore({ homeDir }) });
    await peerService.beginWorkspaceArchiveAsync("ws-cross-proc");
    expect(service.isWorkspaceArchived("ws-cross-proc")).toBe(true);
  });

  it("expires temporary agent workspace notes on archive while promoting decisions, helpful notes, and high-importance items, and tracks lastExtractedAt only for agent saves", () => {
    const homeDir = createTempHome("pmem-archive-promote-");
    const store = new MemoryStore({ homeDir });
    const service = new MemoryService({ store });

    // Manual UI saves must NOT bump lastExtractedAt
    service.update({
      createDetail: {
        title: "Manual UI note",
        content: "Created from UI",
        category: "fact",
        keywords: [],
        scope: { type: "global" },
        origin: "explicit",
        sourceAgentId: "user-ui",
      },
    });
    expect(service.getState().lastExtractedAt).toBeNull();

    const ctx = { agentId: "agent-ws", workspaceId: "ws-promo", projectId: "prj-promo" };
    const tempNote = service.saveAgentMemory(ctx, {
      title: "Temporary staging flag",
      content: "Debug flag enabled on staging",
      category: "fact",
      keywords: ["staging"],
      scope: { type: "workspace", id: "ws-promo" },
      importance: 0.75,
    });
    const helpfulNote = service.saveAgentMemory(ctx, {
      title: "Helpful finding",
      content: "Useful investigation note",
      category: "fact",
      keywords: ["finding"],
      scope: { type: "workspace", id: "ws-promo" },
      importance: 0.7,
    });
    service.update({ feedback: { id: helpfulNote.id, value: "helpful" } });

    const decisionNote = service.saveAgentMemory(ctx, {
      title: "Architecture decision",
      content: "Keep zero runtime deps",
      category: "decision",
      keywords: ["arch"],
      scope: { type: "workspace", id: "ws-promo" },
      importance: 0.7,
    });
    const highImpNote = service.saveAgentMemory(ctx, {
      title: "Critical invariant",
      content: "Never bypass catalog lock",
      category: "procedure",
      keywords: ["lock"],
      scope: { type: "workspace", id: "ws-promo" },
      importance: 0.85,
    });

    expect(service.getState().lastExtractedAt).not.toBeNull();

    const archived = service.archiveWorkspaceMemories("ws-promo", "prj-promo", true);
    expect(archived.expiredCount).toBe(2);
    expect(archived.promotedTitles).toHaveLength(2);

    const byId = new Map(archived.state.details.map((d) => [d.id, d]));
    expect(byId.get(tempNote.id)?.status).toBe("expired");
    expect(byId.get(decisionNote.id)?.status).toBe("expired");
    expect(byId.get(helpfulNote.id)?.scope).toEqual({ type: "project", id: "prj-promo" });
    expect(byId.get(highImpNote.id)?.scope).toEqual({ type: "project", id: "prj-promo" });
  });

  it("deduplicates memory_save as automatic, prevents unhelpful recency boost, guards fuzzy forget, and preserves memories when archiving while globally disabled", async () => {
    const dir = createTempHome("pmem-recall-evict-");
    const store = new MemoryStore({ homeDir: dir });
    const service = new MemoryService({ store });
    const resolver = new WorkspaceProjectResolver();
    resolver.rememberFromHost("ws-q", "prj_q");
    const tools = createMemoryAgentTools(service, resolver);
    const saveTool = tools.find((t) => t.name === "memory_save")!;
    const forgetTool = tools.find((t) => t.name === "memory_forget")!;
    const ctx = {
      agentId: "agent-q",
      projectId: "prj_q",
      workspaceId: "ws-q",
      isSubagent: false,
    };

    // 1. memory_save defaults to automatic and deduplicates identical content idempotently
    const first = service.saveAgentMemory(ctx, {
      title: "测试工具",
      content: "本项目使用 vitest 运行单测",
      category: "project",
      keywords: ["vitest"],
      scope: { type: "project", id: "prj_q" },
      importance: 0.7,
    });
    const second = service.saveAgentMemory(ctx, {
      title: "单测框架别名",
      content: "本项目使用 vitest 运行单测",
      category: "project",
      keywords: ["vitest"],
      scope: { type: "project", id: "prj_q" },
      importance: 0.7,
    });
    expect(first.origin).toBe("automatic");
    expect(second.id).toBe(first.id);
    expect(store.getState().statusCounts.active).toBe(1);

    // 2. Repeated unhelpful feedback on automatic memory transitions it to disputed (accelerated eviction)
    service.submitAgentFeedback(ctx, first.id, "unhelpful");
    expect(store.getCatalogEntry(first.id)?.status).toBe("active");
    service.submitAgentFeedback(ctx, first.id, "unhelpful");
    expect(store.getCatalogEntry(first.id)?.status).toBe("disputed");

    // 3. memory_forget(query) only deletes exact phrase matches and refuses fuzzy collateral deletion
    const refundTimeout = service.saveAgentMemory(ctx, {
      title: "退款超时",
      content: "退款接口超时阈值 5s",
      category: "fact",
      keywords: ["退款超时"],
      scope: { type: "project", id: "prj_q" },
      importance: 0.7,
    });
    const loginTimeout = service.saveAgentMemory(ctx, {
      title: "登录超时",
      content: "登录态 30 分钟超时",
      category: "fact",
      keywords: ["登录超时"],
      scope: { type: "project", id: "prj_q" },
      importance: 0.7,
    });
    const refundRecon = service.saveAgentMemory(ctx, {
      title: "退款对账",
      content: "每日 T+1 退款对账",
      category: "fact",
      keywords: ["退款对账"],
      scope: { type: "project", id: "prj_q" },
      importance: 0.7,
    });
    const toolCtx = {
      agent: {
        id: "agent-q",
        workspaceId: "ws-q",
        parentAgentId: null,
        provider: "antigravity",
        cwd: "/tmp/demo",
        title: "main",
        background: false,
        metadata: { "personal-memory.mode": "on" },
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    };

    const forgetRes = await forgetTool.execute({ query: "退款超时" }, toolCtx);
    expect((forgetRes.structuredContent as { deletedCount: number }).deletedCount).toBe(1);
    expect(store.getCatalogEntry(refundTimeout.id)).toBeNull();
    expect(store.getCatalogEntry(loginTimeout.id)).not.toBeNull();
    expect(store.getCatalogEntry(refundRecon.id)).not.toBeNull();

    // Fuzzy-only query deletes 0 and surfaces candidates instead
    const fuzzyForgetRes = await forgetTool.execute({ query: "退款 登录" }, toolCtx);
    expect((fuzzyForgetRes.structuredContent as { deletedCount: number }).deletedCount).toBe(0);
    expect(store.getCatalogEntry(loginTimeout.id)).not.toBeNull();
    expect(store.getCatalogEntry(refundRecon.id)).not.toBeNull();

    // 4. Archiving a workspace while global memory is disabled MUST NOT expire existing workspace memories
    const wsSaved = await saveTool.execute(
      {
        title: "关键架构决策",
        content: "统一使用事件总线解耦",
        category: "decision",
        scope: "workspace",
        importance: 0.9,
      },
      toolCtx,
    );
    expect(wsSaved.isError).toBeUndefined();
    const wsMemId = (wsSaved.structuredContent as { id: string }).id;

    service.update({ settings: { enabled: false } });
    const hookMap = new Map<string, (payload: unknown, ctx: unknown) => Promise<void>>();
    registerMemoryHooks({
      server: {
        addHook(name: string, handler: (payload: unknown, ctx: unknown) => Promise<void>) {
          hookMap.set(name, handler);
          return () => {};
        },
      } as never,
      service,
      projectResolver: resolver,
      getSettings: () =>
        PersonalMemorySettingsSchema.parse({
          promoteWorkspaceOnArchive: true,
          showTimelineNotices: false,
          schedules: [],
        }),
    });
    await hookMap.get("workspace.archive.after")!(
      { workspace: { id: "ws-q", projectId: "prj_q" } },
      { paseo: {} as never, signal: new AbortController().signal },
    );
    expect(store.getCatalogEntry(wsMemId)?.status).toBe("active");
  });

  it("isolates hostOnly memories, persists first-run scheduleNextDueAt, supports compaction retirements, and enforces total index maxChars", async () => {
    const dir = createTempHome("pmem-p0-p1-");
    const store = new MemoryStore({ homeDir: dir });
    const service = new MemoryService({ store });
    const resolver = new WorkspaceProjectResolver();
    const tools = createMemoryAgentTools(service, resolver);
    const saveTool = tools.find((t) => t.name === "memory_save")!;

    const toolCtx = {
      agent: {
        id: "agent-host",
        workspaceId: null,
        parentAgentId: null,
        provider: "antigravity",
        cwd: "/tmp/demo",
        title: "main",
        background: false,
        metadata: { "personal-memory.mode": "on" },
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    };

    // 1. memory_save supports host: "local" (hostOnly) and host: "this" (shared, appliesToHostId)
    const savedHost = await saveTool.execute(
      {
        title: "DevBox CLI path",
        content: "Official gh lives at ~/.local/bin/gh on this Linux box.",
        category: "fact",
        scope: "global",
        host: "local",
      },
      toolCtx,
    );
    expect(savedHost.isError).toBeUndefined();
    const hostMemId = (savedHost.structuredContent as { id: string; hostOnly: boolean }).id;
    expect((savedHost.structuredContent as { hostOnly: boolean }).hostOnly).toBe(true);
    expect(store.getCatalogEntry(hostMemId)?.hostOnly).toBe(true);

    const savedThisHost = await saveTool.execute(
      {
        title: "Linux DevBox proxy setup",
        content: "DevBox uses sys-proxy-rd-relay on port 8118.",
        category: "fact",
        scope: "global",
        host: "this",
      },
      toolCtx,
    );
    expect(savedThisHost.isError).toBeUndefined();
    const thisHostMemId = (savedThisHost.structuredContent as { id: string; appliesToHostId: string | null }).id;
    expect(store.getCatalogEntry(thisHostMemId)?.hostOnly).toBeUndefined();
    expect(store.getCatalogEntry(thisHostMemId)?.appliesToHostId).toBe(store.getState().hostId);

    // 2. Compaction retirements expire automatic entries, ignore explicit entries, and respect hostOnly partition
    const autoStale = service.saveAgentMemory(
      { agentId: "agent-host", isSubagent: false },
      {
        title: "Old PPE debug flag",
        content: "Temporary skip_ecpm_threshold enabled for 4119",
        category: "fact",
        keywords: ["ppe"],
        scope: { type: "global" },
        importance: 0.7,
      },
    );
    const explicitKeep = service.saveAgentMemory(
      { agentId: "agent-host", isSubagent: false },
      {
        title: "Pinned rule",
        content: "User explicitly pinned this preference",
        category: "preference",
        keywords: ["rule"],
        scope: { type: "global" },
        importance: 0.9,
        origin: "explicit",
      },
    );

    const compacted = await service.applyScheduledCompaction(
      { type: "global" },
      [
        {
          sourceIds: [hostMemId, autoStale.id],
          title: "Invalid mixed merge",
          category: "fact",
          content: "Should be rejected because hostOnly differs",
          keywords: ["mixed"],
          importance: 0.8,
        },
      ],
      {
        retirements: [
          { id: autoStale.id, reason: "obsolete PPE debug flag" },
          { id: explicitKeep.id, reason: "must not retire explicit" },
        ],
      },
    );
    expect(compacted.mergedGroups).toBe(0);
    expect(compacted.retiredCount).toBe(1);
    expect(store.getCatalogEntry(autoStale.id)?.status).toBe("expired");
    expect(store.getCatalogEntry(explicitKeep.id)?.status).toBe("active");
    expect(store.getCatalogEntry(hostMemId)?.status).toBe("active");

    // 3. Scheduler persists first-run nextDueAt across restart
    const runner1 = new MemoryScheduleRunner({ service, getPaseo: () => undefined });
    runner1.syncSchedules([
      {
        id: "sched-weekly",
        name: "Weekly compact",
        enabled: true,
        kind: "agent-compact",
        intervalHours: 168,
        provider: "auto",
        model: "",
      },
    ]);
    await service.enqueueWrite(() => undefined);
    const persistedDue1 = store.getScheduleNextDueAt()["sched-weekly"];
    expect(typeof persistedDue1).toBe("string");
    runner1.stop();

    const runner2 = new MemoryScheduleRunner({ service, getPaseo: () => undefined });
    runner2.syncSchedules([
      {
        id: "sched-weekly",
        name: "Weekly compact",
        enabled: true,
        kind: "agent-compact",
        intervalHours: 168,
        provider: "auto",
        model: "",
      },
    ]);
    await service.enqueueWrite(() => undefined);
    expect(store.getScheduleNextDueAt()["sched-weekly"]).toBe(persistedDue1);
    runner2.stop();

    // 4. Total document renders host_only metadata without source_agents bloat and enforces maxChars
    const state = service.getState();
    const activeDetails = state.details.filter((d) => d.status === "active");
    const fullDoc = buildMemoryTotalDocument({
      agentId: "agent-host",
      totalDocumentPath: path.join(dir, "agent-indexes", "agent-host--test.md"),
      memoryRoot: dir,
      enabled: true,
      scopes: [{ type: "global" }],
      details: activeDetails,
    });
    expect(fullDoc).not.toContain("source_agents:");
    expect(fullDoc).toContain("host_only: true");

    const budgetedDoc = buildMemoryTotalDocument({
      agentId: "agent-host",
      totalDocumentPath: path.join(dir, "agent-indexes", "agent-host--test.md"),
      memoryRoot: dir,
      enabled: true,
      scopes: [{ type: "global" }],
      summaryPath: state.summaryPath,
      details: activeDetails,
      maxChars: 1_200,
    });
    expect(budgetedDoc.length).toBeLessThanOrEqual(1_200);
  });

  it("defaults memory_save scope by policy-enabled project/workspace order and hides summary hints when global is disabled", async () => {
    const scopeDir = createTempHome("pmem-default-scope-");
    const scopeSvc = new MemoryService({ store: new MemoryStore({ homeDir: scopeDir }) });
    const scopeResolver = new WorkspaceProjectResolver();
    scopeResolver.rememberFromHost("ws-with-proj", "prj-bound");
    const scopeTools = createMemoryAgentTools(scopeSvc, scopeResolver);
    const scopeSave = scopeTools.find((t) => t.name === "memory_save")!;

    const makeScopeCtx = (workspaceId: string) => ({
      agent: {
        id: `agent-${workspaceId}`,
        workspaceId,
        parentAgentId: null,
        provider: "antigravity",
        cwd: "/tmp/demo",
        title: "main",
        background: false,
        metadata: { "personal-memory.mode": "on" },
      },
      paseo: {} as never,
      signal: new AbortController().signal,
    });

    const defaultProj = await scopeSave.execute(
      {
        title: "默认落项目作用域",
        content: "仓库级决策未传 scope 时应优先落到 project。",
        category: "decision",
      },
      makeScopeCtx("ws-with-proj"),
    );
    expect(defaultProj.isError).toBeUndefined();
    expect((defaultProj.structuredContent as { scope: { type: string; id?: string } }).scope).toEqual({
      type: "project",
      id: "prj-bound",
    });

    // When project scope is disabled by policy, omitted scope falls back to enabled workspace,
    // while explicit scope: "project" is still strictly rejected.
    scopeSvc.update({
      scopePolicyUpdates: [
        {
          scope: { type: "project", id: "prj-bound" },
          enabled: false,
          extractionInstructions: "",
        },
      ],
    });
    const fallbackEnabledWs = await scopeSave.execute(
      {
        title: "项目禁用时回退工作区",
        content: "项目记忆策略关闭后，省略 scope 应落到可用 workspace。",
        category: "fact",
      },
      makeScopeCtx("ws-with-proj"),
    );
    expect(fallbackEnabledWs.isError).toBeUndefined();
    expect(
      (fallbackEnabledWs.structuredContent as { scope: { type: string; id?: string } }).scope,
    ).toEqual({
      type: "workspace",
      id: "ws-with-proj",
    });

    const rejectedExplicitProj = await scopeSave.execute(
      {
        title: "显式指定已禁用项目",
        content: "显式请求被禁用作用域必须拒绝。",
        category: "fact",
        scope: "project",
      },
      makeScopeCtx("ws-with-proj"),
    );
    expect(rejectedExplicitProj.isError).toBe(true);

    // When both project and workspace are disabled, non-preference save MUST NOT widen to global.
    scopeSvc.update({
      scopePolicyUpdates: [
        {
          scope: { type: "workspace", id: "ws-with-proj" },
          enabled: false,
          extractionInstructions: "",
        },
      ],
    });
    const rejectedBothDisabled = await scopeSave.execute(
      {
        title: "双禁用不得泄露全局",
        content: "仓库记忆不应静默降级写入全局。",
        category: "fact",
      },
      makeScopeCtx("ws-with-proj"),
    );
    expect(rejectedBothDisabled.isError).toBe(true);

    const fallbackWs = await scopeSave.execute(
      {
        title: "无项目时回退工作区",
        content: "未绑定 Paseo 项目时回退到 workspace。",
        category: "fact",
      },
      makeScopeCtx("ws-no-proj"),
    );
    expect(fallbackWs.isError).toBeUndefined();
    expect((fallbackWs.structuredContent as { scope: { type: string; id?: string } }).scope).toEqual({
      type: "workspace",
      id: "ws-no-proj",
    });

    const prefGlobal = await scopeSave.execute(
      {
        title: "偏好仍默认全局",
        content: "回复简洁分点。",
        category: "preference",
      },
      makeScopeCtx("ws-with-proj"),
    );
    expect(prefGlobal.isError).toBeUndefined();
    expect((prefGlobal.structuredContent as { scope: { type: string } }).scope).toEqual({
      type: "global",
    });

    // When global scope is disabled by policy, read-only prompt must NOT hint `id: "summary"` even if summary is non-empty.
    scopeSvc.update({
      summary: "非空个人说明书",
      scopePolicyUpdates: [
        {
          scope: { type: "global" },
          enabled: false,
          extractionInstructions: "",
        },
      ],
    });
    const roNoGlobal = scopeSvc.refreshAgentIndex({
      agentId: "agent-no-global",
      workspaceId: "ws-no-proj",
      modeOverride: "read-only",
    });
    expect(roNoGlobal.systemPrompt).not.toContain('id: "summary"');
  });
});
