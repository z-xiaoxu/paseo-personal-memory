import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../server/core/store";
import { MemoryService } from "../server/service/memory-service";
import { HeuristicMemoryExtractor } from "../server/service/extractor";

const tempDirs: string[] = [];
function createTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pmem-svc-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MemoryService: two-hop index, async extraction, and local snapshot merge", () => {
  it("generates Agent-specific total memory index without leaking out-of-scope details", async () => {
    const home = createTempHome();
    const store = new MemoryStore({ homeDir: home, hostId: "mac-local" });
    const service = new MemoryService({ store, extractor: new HeuristicMemoryExtractor() });

    service.update({
      createDetail: {
        title: "全局编码偏好",
        category: "preference",
        content: "使用 TypeScript strict 模式。",
        scope: { type: "global" },
      },
    });
    service.update({
      createDetail: {
        title: "项目 A 规范",
        category: "project",
        content: "项目 A 禁止直接操作生产库。",
        scope: { type: "project", id: "proj-a" },
      },
    });
    service.update({
      createDetail: {
        title: "项目 B 机密规范",
        category: "project",
        content: "项目 B 独有逻辑。",
        scope: { type: "project", id: "proj-b" },
      },
    });

    const prepared = service.prepareTurn(
      { agentId: "codex-1", projectId: "proj-a" },
      "请记住以后写测试优先使用 vitest",
    );
    expect(prepared.handledCommand).toBe(false);
    expect(prepared.systemPrompt).toContain(prepared.indexPath);
    expect(prepared.systemPrompt).toContain("Do not read memory by default");

    const indexMd = readFileSync(prepared.indexPath, "utf8");
    expect(indexMd).toContain("全局编码偏好");
    expect(indexMd).toContain("项目 A 规范");
    expect(indexMd).not.toContain("项目 B 机密规范");
    expect(indexMd).toContain('path: "../details/');
    expect(indexMd).not.toContain("Global memory overview");

    service.update({ summary: "长期个人总览" });
    const withSummaryMd = readFileSync(prepared.indexPath, "utf8");
    expect(withSummaryMd).toContain("Global memory overview");
    expect(withSummaryMd).toContain("relative_path:");

    service.update({ summary: "" });
    const clearedSummaryMd = readFileSync(prepared.indexPath, "utf8");
    expect(clearedSummaryMd).not.toContain("Global memory overview");

    const extracted = await service.enqueueTurnExtraction({
      agent: { agentId: "codex-1", projectId: "proj-a" },
      prompt: "请记住以后写测试优先使用 vitest",
      answer: "好的，已记录。",
      turnId: "turn-1",
    });
    expect(extracted.stored).toBe(1);

    const refreshedMd = readFileSync(prepared.indexPath, "utf8");
    expect(refreshedMd).toContain("vitest");

    const offRes = service.prepareTurn({ agentId: "codex-1", projectId: "proj-a" }, "/memory off");
    expect(offRes.handledCommand).toBe(true);
    const disabledMd = readFileSync(offRes.indexPath, "utf8");
    expect(disabledMd).toContain("Memory is disabled for this Agent.");
  });

  it("merges local snapshots idempotently without duplicating items", () => {
    const homeA = createTempHome();
    const homeB = createTempHome();

    const storeA = new MemoryStore({ homeDir: homeA, hostId: "host-a" });
    const storeB = new MemoryStore({ homeDir: homeB, hostId: "host-b" });
    const svcA = new MemoryService({ store: storeA });
    const svcB = new MemoryService({ store: storeB });

    svcA.update({
      summary: "偏好 A",
      createDetail: {
        title: "来自 A 的记忆",
        category: "preference",
        content: "终端使用 Ghostty",
        scope: { type: "global" },
      },
    });
    svcB.update({
      summary: "偏好 B",
      createDetail: {
        title: "来自 B 的记忆",
        category: "project",
        content: "构建命令是 npm run typecheck",
        scope: { type: "project", id: "repo-1" },
      },
    });

    const snapA = svcA.getSyncSnapshot();
    const snapB = svcB.getSyncSnapshot();

    svcA.mergeSyncSnapshot(snapB);
    svcB.mergeSyncSnapshot(snapA);

    expect(svcA.getState().details.length).toBe(2);
    expect(svcB.getState().details.length).toBe(2);

    // Repeating merge must remain idempotent
    svcA.mergeSyncSnapshot(svcB.getSyncSnapshot());
    expect(svcA.getState().details.length).toBe(2);
  });
});
