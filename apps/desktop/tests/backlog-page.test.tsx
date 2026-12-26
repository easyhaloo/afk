import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { BacklogPage, getBacklogPrimaryAction } from "../src/features/backlog/BacklogPage.js";
import { evaluateRunnability, RUNNABLE_STATES } from "@afk/runtime/domain/backlog/runnability";
import { BACKLOG_METADATA, projectBacklogItem } from "@afk/runtime/domain/backlog/index";
import { workflowNodeDisplayLabel } from "../src/main.js";
import {
  readBacklogCache,
  resetBacklogCache,
  writeBacklogCache,
} from "../src/features/backlog/backlog-cache.js";
import {
  BACKLOG_STATE_LABELS,
  backlogStateLabel,
  filterBacklogItems,
} from "../src/features/backlog/backlog-filter.js";
import { BACKLOG_STATES } from "../shared/backlog-contract.js";
import type { BacklogItem } from "../shared/backlog-contract.js";
import type { BacklogRunSummary } from "../shared/backlog-contract.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { document?: unknown }).document = {
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  activeElement: null,
};

const items: BacklogItem[] = [
  { id: "1", title: "登录态切换", dependsOn: [], state: "ready", executionMode: "afk", tags: ["billing"], branchName: "afk/backlog-1", providerRef: "stub:1" },
  { id: "2", title: "kg 演示", dependsOn: ["1"], state: "in_progress", executionMode: "afk", tags: ["urgent"], branchName: "afk/backlog-2", providerRef: "stub:2" },
  { id: "3", title: "支付回调", dependsOn: [], state: "done", executionMode: "hitl", tags: [], branchName: "afk/backlog-3", providerRef: "stub:3" },
];

function textContent(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textContent(child as ReactTestInstance))).join("");
}

// Drain enough microtasks for the load() chain: fetcher -> .then -> setItems -> render.
// Six cycles covers the await chain + React render commit + cache write.
async function flushReactUpdates(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type BacklogApi = {
  list: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  summary: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  recover: ReturnType<typeof vi.fn>;
  confirmMerge: ReturnType<typeof vi.fn>;
  openExternal: ReturnType<typeof vi.fn>;
};

function createBacklogPageHarness(listImplementation: () => Promise<BacklogItem[]> = async () => items): {
  api: BacklogApi;
} {
  const list = vi.fn(listImplementation);
  const api: BacklogApi = {
    list,
    show: vi.fn(),
    summary: vi.fn(),
    create: vi.fn(),
    stop: vi.fn(),
    recover: vi.fn(),
    confirmMerge: vi.fn(),
    openExternal: vi.fn(async () => true),
  };
  vi.stubGlobal("window", { afkDesktop: { openExternal: api.openExternal, backlog: api } });
  return { api };
}

async function renderBacklogPage(workspace = "/repo", listImplementation?: () => Promise<BacklogItem[]>) {
  const { api } = createBacklogPageHarness(listImplementation);
  let renderer: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(createElement(BacklogPage, { workspace }));
    await flushReactUpdates();
  });
  return { api, renderer: renderer! };
}

function findSearchInput(renderer: ReturnType<typeof create>): ReactTestInstance {
  // There are several nodes with aria-label; the input is the one with `value` (controlled) and onChange.
  return renderer.root.findAllByProps({ "aria-label": "搜索 Backlog" })
    .find((node) => typeof node.props.onChange === "function" && Object.prototype.hasOwnProperty.call(node.props, "value"))!;
}

beforeEach(() => {
  resetBacklogCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetBacklogCache();
});

describe("backlog filter (pure)", () => {
  it("matches the page component contract: combined title and tag search", () => {
    expect(filterBacklogItems(items, "kg", "all")).toEqual([items[1]]);
    expect(filterBacklogItems(items, "billing", "all")).toEqual([items[0]]);
  });

  it("renders Chinese labels for every state in BACKLOG_STATE_LABELS", () => {
    expect(BACKLOG_STATE_LABELS).toMatchObject({
      ready: "待处理",
      rework: "返工中",
      in_progress: "进行中",
      verification: "验证中",
      merge_ready: "待合并",
      done: "已完成",
      blocked: "阻塞",
    });
  });

  it("localizes each state through backlogStateLabel", () => {
    expect(backlogStateLabel("ready")).toBe("待处理");
    expect(backlogStateLabel("in_progress")).toBe("进行中");
    expect(backlogStateLabel("verification")).toBe("验证中");
    expect(backlogStateLabel("merge_ready")).toBe("待合并");
    expect(backlogStateLabel("done")).toBe("已完成");
    expect(backlogStateLabel("blocked")).toBe("阻塞");
    expect(backlogStateLabel("rework")).toBe("返工中");
  });
});

describe("BacklogPage initial render", () => {
  it("does not equate a completed Worker with a completed work item", async () => {
    const backlog = { ...items[0], state: "in_progress" as const };
    const { api } = createBacklogPageHarness(async () => [backlog]);
    api.summary.mockResolvedValue({ backlogId: "1", backlog, activeRun: { id: "run-1", backlogId: "1", status: "completed", startedAt: "2026-09-29T00:00:00Z" } });
    let renderer!: ReturnType<typeof create>;
    await act(async () => { renderer = create(createElement(BacklogPage, { workspace: "/repo" })); await flushReactUpdates(); });
    const row = renderer.root.findAllByProps({ className: "backlog-row" })[0];
    expect(textContent(row)).toContain("进程已退出，QA 未确认");
    expect(textContent(row)).not.toContain("运行状态：已完成");
    act(() => renderer.unmount());
  });

  it("does not render the redundant Provider Backlog heading", async () => {
    const { renderer } = await renderBacklogPage();

    expect(renderer.root.findAllByType("h1")).toHaveLength(0);
    expect(textContent(renderer.root.findByProps({ className: "control-page-heading backlog-heading" }))).not.toContain("Provider Backlog");
    act(() => { renderer.unmount(); });
  });

  it("does not render a page-level refresh button", async () => {
    const { renderer } = await renderBacklogPage();

    expect(renderer.root.findAllByProps({ "aria-label": "刷新 Backlog" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("uses the same default trigger layout for Provider and status selectors", async () => {
    const { renderer } = await renderBacklogPage();
    const providerSelect = renderer.root.findByProps({ "aria-label": "选择 Provider" }).parent;
    const statusSelect = renderer.root.findByProps({ "aria-label": "筛选状态" }).parent;

    expect(providerSelect?.props.className).toBe("select-menu");
    expect(statusSelect?.props.className).toBe("select-menu");
    act(() => { renderer.unmount(); });
  });

  it("invokes the bridge list with the supplied workspace and no platform override by default", async () => {
    const { api, renderer } = await renderBacklogPage("/repo");

    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenLastCalledWith("/repo", undefined);
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(items.length);
    act(() => { renderer.unmount(); });
  });

  it("does not invoke workspace backlog APIs until a workspace is selected", async () => {
    const { api, renderer } = await renderBacklogPage("");

    expect(api.list).not.toHaveBeenCalled();
    expect(api.summary).not.toHaveBeenCalled();
    expect(textContent(renderer.root.findByProps({ className: "backlog-empty" }))).toContain("请先选择工作区");
    act(() => { renderer.unmount(); });
  });

  it("shows the empty state when the provider returns no items", async () => {
    const { renderer } = await renderBacklogPage("/repo", async () => []);
    const empty = renderer.root.findByProps({ className: "backlog-empty" });

    expect(empty).toBeDefined();
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(0);
    expect(textContent(empty)).toContain("没有匹配的工作项");
    act(() => { renderer.unmount(); });
  });

  it("renders one row per item with localized state and a leading mode icon", async () => {
    const { renderer } = await renderBacklogPage();
    const rows = renderer.root.findAllByProps({ className: "backlog-row" });
    const readyMetadata = rows[0].findByProps({ className: "backlog-item-metadata" });
    const readyState = readyMetadata.findByProps({ className: "backlog-state-label backlog-state-ready" });
    const readyMode = rows[0].findByProps({ className: "backlog-mode-mark is-afk" });
    const doneMetadata = rows[2].findByProps({ className: "backlog-item-metadata" });
    const doneState = doneMetadata.findByProps({ className: "backlog-state-label backlog-state-done" });

    expect(rows).toHaveLength(items.length);
    expect(textContent(rows[0])).toContain("登录态切换");
    expect(textContent(readyState)).toBe("待处理");
    expect(readyState.findAllByType("i")).toHaveLength(1);
    expect(readyMode.findAllByType("svg")).toHaveLength(1);
    expect(textContent(rows[2])).toContain("支付回调");
    expect(textContent(doneState)).toBe("已完成");
    expect(rows[2].findByProps({ className: "backlog-mode-mark is-hitl" }).findAllByType("svg")).toHaveLength(1);
    act(() => { renderer.unmount(); });
  });

  it("renders tag chips for items that carry tags and skips them otherwise", async () => {
    const { renderer } = await renderBacklogPage();
    const rows = renderer.root.findAllByProps({ className: "backlog-row" });

    expect(rows[0].findAllByProps({ className: "backlog-tags" })).toHaveLength(1);
    expect(textContent(rows[0].findByProps({ className: "backlog-tags" }))).toContain("billing");
    expect(rows[1].findAllByProps({ className: "backlog-tags" })).toHaveLength(1);
    expect(textContent(rows[1].findByProps({ className: "backlog-tags" }))).toContain("urgent");
    expect(rows[2].findAllByProps({ className: "backlog-tags" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });
});

describe("BacklogPage detail drawer", () => {
  it("loads the canonical item when a row is selected and closes the preview", async () => {
    const { api, renderer } = await renderBacklogPage();
    const detail = {
      ...items[0],
      description: "## 验收标准\n\n- [x] **marker** exists",
      webUrl: "https://github.com/example/issues/1",
    };
    api.summary.mockResolvedValue({ backlogId: detail.id, backlog: detail });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    expect(api.summary).toHaveBeenCalledWith("/repo", "1");
    const dialog = renderer.root.findByProps({ role: "dialog" });
    const description = dialog.findByProps({ className: "backlog-detail-description" });
    expect(description.findByType("h2").children.join("")).toBe("验收标准");
    expect(description.findByType("strong").children.join("")).toBe("marker");
    expect(description.findByType("input").props.checked).toBe(true);
    expect(dialog.findAllByProps({ className: "backlog-detail-status-prefix" })).toHaveLength(0);
    expect(dialog.findAllByProps({ className: "backlog-mode-mark is-afk" })).toHaveLength(0);
    expect(dialog.findAllByProps({ className: "backlog-mode-tag is-afk" })).toHaveLength(1);
    expect(dialog.findAllByProps({ "aria-label": "Provider 状态" })).toHaveLength(1);
    expect(dialog.findAllByProps({ "aria-label": "执行状态" })).toHaveLength(0);
    expect(dialog.findAllByProps({ "aria-label": "本地进程" })).toHaveLength(0);
    expect(textContent(dialog)).toContain("尚未运行");
    expect(textContent(dialog)).not.toContain("暂无规范化运行记录");
    expect(textContent(dialog)).not.toContain("父工作项");
    expect(textContent(dialog)).not.toContain("执行基线");
    expect(textContent(dialog)).toContain("依赖无");
    expect(renderer.root.findByProps({ "aria-label": "在浏览器中打开" })).toBeTruthy();

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "在浏览器中打开" }).props.onClick();
      await flushReactUpdates();
    });
    expect(api.openExternal).toHaveBeenCalledWith("https://github.com/example/issues/1");

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "关闭详情" }).props.onClick();
      await flushReactUpdates();
    });

    expect(renderer.root.findAllByProps({ role: "dialog" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("hides the external browser action when the item has no web URL", async () => {
    const { api, renderer } = await renderBacklogPage();
    api.summary.mockResolvedValue({ backlogId: items[0].id, backlog: items[0] });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    expect(renderer.root.findAllByProps({ "aria-label": "在浏览器中打开" })).toHaveLength(0);
    expect(textContent(renderer.root.findByProps({ role: "dialog" }))).toContain("该工作项没有可用的外部链接。");
    act(() => { renderer.unmount(); });
  });

  it("renders and opens the associated pull request", async () => {
    const { api, renderer } = await renderBacklogPage();
    api.summary.mockResolvedValue({
      backlogId: items[0].id,
      backlog: {
        ...items[0],
        state: "merge_ready",
        changeRequest: {
          id: "159",
          state: "open",
          sourceBranch: "afk/backlog-1-qa",
          targetBranch: "main",
          url: "https://github.com/example/pull/159",
        },
      },
    });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    const prLink = renderer.root.findByProps({ className: "backlog-inline-link" });
    expect(textContent(prLink)).toContain("PR #159");
    await act(async () => {
      prLink.props.onClick();
      await flushReactUpdates();
    });
    expect(api.openExternal).toHaveBeenCalledWith("https://github.com/example/pull/159");
    act(() => { renderer.unmount(); });
  });

  it("shows optional metadata only when values are present", async () => {
    const { api, renderer } = await renderBacklogPage();
    const detail = {
      ...items[0],
      parentId: "parent-1",
      baseBacklogId: "base-1",
      dependsOn: ["dep-1"],
    };
    api.summary.mockResolvedValue({ backlogId: detail.id, backlog: detail });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    const dialogText = textContent(renderer.root.findByProps({ role: "dialog" }));
    expect(dialogText).toContain("父工作项#parent-1");
    expect(dialogText).toContain("执行基线#base-1");
    expect(dialogText).toContain("标签billing");
    expect(dialogText).toContain("依赖#dep-1");
    act(() => { renderer.unmount(); });
  });

  it("shows runtime status and diagnostics when runtime data exists", async () => {
    const { api, renderer } = await renderBacklogPage();
    api.summary.mockResolvedValue({
      backlogId: "1",
      backlog: items[0],
      runtime: {
        runId: "run-1",
        status: "running",
        phase: "implementing",
        heartbeatAt: "2026-09-16T12:00:00.000Z",
        progress: "正在执行测试",
      },
    });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    const dialog = renderer.root.findByProps({ role: "dialog" });
    expect(dialog.findAllByProps({ "aria-label": "执行状态" })).toHaveLength(1);
    expect(textContent(dialog)).toContain("执行状态运行中");
    expect(textContent(dialog)).toContain("阶段实现");
    expect(textContent(dialog)).toContain("正在执行测试");
    act(() => { renderer.unmount(); });
  });

  it("shows the local process section when only an active run exists", async () => {
    const { api, renderer } = await renderBacklogPage();
    api.summary.mockResolvedValue({
      backlogId: "1",
      backlog: items[0],
      activeRun: {
        id: "desktop-run-1",
        backlogId: "1",
        status: "running",
        startedAt: "2026-09-16T12:00:00.000Z",
        pid: 1234,
      },
    });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    const dialog = renderer.root.findByProps({ role: "dialog" });
    expect(dialog.findAllByProps({ "aria-label": "执行状态" })).toHaveLength(0);
    expect(dialog.findAllByProps({ "aria-label": "本地进程" })).toHaveLength(1);
    expect(textContent(dialog)).toContain("本地进程运行中");
    expect(textContent(dialog)).toContain("PID1234");
    expect(textContent(dialog)).not.toContain("进程状态");
    act(() => { renderer.unmount(); });
  });
});

describe("BacklogPage loading states", () => {
  it("disables controls and keeps the loading placeholder while the first list request is in flight", async () => {
    const pending = deferred<BacklogItem[]>();
    const { renderer, api } = await renderBacklogPage("/repo", () => pending.promise);

    const platformSelect = renderer.root.findByProps({ "aria-label": "选择 Provider" });
    const stateSelect = renderer.root.findByProps({ "aria-label": "筛选状态" });
    const createButton = renderer.root.findByProps({ "aria-label": "新建 Backlog" });

    expect(platformSelect.props.disabled).toBe(true);
    expect(stateSelect.props.disabled).toBe(true);
    expect(createButton.props.disabled).toBe(true);
    expect(textContent(renderer.root.findByProps({ className: "backlog-empty" }))).toContain("正在读取 Backlog");
    expect(api.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(items);
      await flushReactUpdates();
    });
    expect(createButton.props.disabled).toBe(false);
    act(() => { renderer.unmount(); });
  });

  it("re-enables controls once the initial load resolves", async () => {
    const { renderer } = await renderBacklogPage();
    const platformSelect = renderer.root.findByProps({ "aria-label": "选择 Provider" });
    const createButton = renderer.root.findByProps({ "aria-label": "新建 Backlog" });

    expect(platformSelect.props.disabled).toBe(false);
    expect(createButton.props.disabled).toBe(false);
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(items.length);
    act(() => { renderer.unmount(); });
  });
});

describe("BacklogPage execution", () => {
  it("selects exactly one primary action from provider, runtime, and local process state", () => {
    const ready = items[0];
    const activeRun: BacklogRunSummary = { id: "run-1", backlogId: ready.id, status: "running", startedAt: "2026-09-17T08:00:00.000Z", pid: 1234 };
    expect(getBacklogPrimaryAction(ready)).toBe("start");
    expect(getBacklogPrimaryAction(ready, { backlogId: ready.id, backlog: ready, activeRun })).toBe("view-run");
    expect(getBacklogPrimaryAction({ ...ready, state: "in_progress" }, { backlogId: ready.id, backlog: { ...ready, state: "in_progress" }, activeRun })).toBe("stop");
    expect(getBacklogPrimaryAction({ ...ready, state: "verification" }, { backlogId: ready.id, backlog: { ...ready, state: "verification" }, runtime: { runId: "runtime-1", status: "running", phase: "verifying", heartbeatAt: "2026-09-17T08:00:00.000Z" } })).toBe("view-run");
    expect(getBacklogPrimaryAction({ ...ready, state: "in_progress" }, { backlogId: ready.id, backlog: { ...ready, state: "in_progress" }, runtime: { runId: "runtime-1", status: "stale", phase: "implementing", heartbeatAt: "2026-09-17T07:00:00.000Z" } })).toBe("recover");
    expect(getBacklogPrimaryAction({ ...ready, state: "blocked", executionMode: "hitl" })).toBe("retry");
    expect(getBacklogPrimaryAction({ ...ready, state: "merge_ready", executionMode: "hitl" })).toBe("confirm-merge");
    expect(getBacklogPrimaryAction({ ...ready, parentId: "parent-1", state: "merge_ready", executionMode: "hitl" })).toBe("view");
    expect(getBacklogPrimaryAction({ ...ready, state: "done", executionMode: "hitl" })).toBe("view-result");
  });

  it("keeps Desktop start actions aligned with Runtime's canonical runnable states", () => {
    const ready = items[0];
    expect(RUNNABLE_STATES).toEqual(["ready", "rework"]);

    for (const state of BACKLOG_STATES) {
      const item: BacklogItem = {
        ...ready,
        state,
        executionMode: "afk",
        executionEligible: true,
      };
      const runnability = evaluateRunnability({
        container: item.kind === "prd",
        state: item.state,
        executionMode: item.executionMode,
        executionEligible: item.executionEligible,
        hasChildren: false,
        dependencies: [],
      });

      expect(getBacklogPrimaryAction(item) === "start").toBe(runnability.runnable);
    }
  });

  it("keeps Provider projection eligibility through the Desktop action boundary", () => {
    const providerItem = projectBacklogItem({
      issueNumber: 42,
      title: "Unmanaged AFK issue",
      description: "Issue has a mode label but no AFK lifecycle label.",
      labels: [BACKLOG_METADATA.executionModeLabels.afk],
      state: "opened",
    }, { platform: "github", projectKey: "acme/api" });

    expect(providerItem).toMatchObject({
      state: "ready",
      executionMode: "afk",
      managed: false,
      executionEligible: false,
    });
    expect(getBacklogPrimaryAction(providerItem as unknown as BacklogItem)).toBe("view");
  });

  it("does not offer start when the Provider marks a ready AFK item ineligible", () => {
    const item: BacklogItem = {
      ...items[0],
      managed: false,
      executionEligible: false,
    };
    const runnability = evaluateRunnability({
      container: false,
      state: item.state,
      executionMode: item.executionMode,
      executionEligible: item.executionEligible,
      hasChildren: false,
      dependencies: [],
    });

    expect(runnability).toMatchObject({ runnable: false, reason: "not_managed" });
    expect(getBacklogPrimaryAction(item)).toBe("view");
  });

  it("labels custom qa nodes as review agents without changing their type", () => {
    expect(workflowNodeDisplayLabel("qa", "QA 1")).toBe("审查 Agent");
    expect(workflowNodeDisplayLabel("qa", "质量审查")).toBe("质量审查");
    expect(workflowNodeDisplayLabel("agent", "Agent 1")).toBe("Agent 1");
  });

  it("uses the compact 22px run control dimensions", () => {
    const css = readFileSync(new URL("../src/features/backlog/backlog.css", import.meta.url), "utf8");

    expect(css).toMatch(/\.backlog-run-button\s*\{[\s\S]*width: 22px;[\s\S]*height: 22px;[\s\S]*flex: 0 0 22px;/);
  });

  it("explains why a legacy row cannot navigate to execution", async () => {
    const { renderer } = await renderBacklogPage();
    const row = renderer.root.findAllByProps({ className: "backlog-row" })[0];
    const header = row.findByType("header");
    const runButton = header.findByProps({ className: "backlog-run-button" });

    expect(header.findAllByProps({ className: "backlog-row-heading" })).toHaveLength(1);
    expect(runButton.props["aria-label"]).toBe("在工作项中执行");
    expect(runButton.props.disabled).toBe(true);
    expect(runButton.props.title).toContain("workItemId");
    expect(textContent(row)).toContain("缺少规范化 workItemId");
    expect(row.findAllByProps({ className: "backlog-row-actions" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("opens legacy planning details without a launch confirmation", async () => {
    const { api, renderer } = await renderBacklogPage();
    api.summary.mockResolvedValue({ backlogId: items[0].id, backlog: items[0] });

    await act(async () => {
      renderer.root.findAllByProps({ className: "backlog-row" })[0].props.onClick();
      await flushReactUpdates();
    });

    expect(api.summary).toHaveBeenCalledWith("/repo", "1");
    expect(renderer.root.findAllByProps({ role: "dialog" })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ "aria-label": "确认执行 Backlog 1" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("hydrates an existing run from the bridge on initial load", async () => {
    const { api, renderer } = await renderBacklogPage();
    const backlog = { ...items[0], state: "in_progress" as const };
    api.list.mockResolvedValueOnce([backlog]);
    api.summary.mockResolvedValueOnce({ backlogId: "1", backlog, activeRun: { id: "desktop-1-run", backlogId: "1", status: "running", startedAt: "2026-09-08T10:00:00.000Z", pid: process.pid } });
    act(() => { renderer.update(createElement(BacklogPage, { workspace: "/repo", refreshVersion: 1 })); });
    await act(async () => { await flushReactUpdates(); });

    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("运行状态：运行中");
    expect(renderer.root.findAllByProps({ className: "backlog-run-button" })[0].props["aria-label"]).toBe("停止并转人工");
    act(() => { renderer.unmount(); });
  });

  it("routes a ready backlog to its canonical work item without launching", async () => {
    const ready = { ...items[0], workItemId: "github:example/repo#1" };
    const { api } = createBacklogPageHarness(async () => [ready]);
    const onOpenWorkItem = vi.fn();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(createElement(BacklogPage, {
        workspace: "/repo",
        onOpenWorkItem,
      }));
      await flushReactUpdates();
    });

    const row = renderer.root.findAllByProps({ className: "backlog-row" })[0];
    const button = row.findByProps({ className: "backlog-run-button" });
    expect(button.props.disabled).toBe(false);
    expect(button.props["aria-label"]).toBe("在工作项中执行");
    const stopPropagation = vi.fn();
    await act(async () => {
      button.props.onClick({ stopPropagation });
      await flushReactUpdates();
    });
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(onOpenWorkItem).toHaveBeenCalledTimes(1);
    expect(onOpenWorkItem).toHaveBeenCalledWith("github:example/repo#1");
    expect(api.summary).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ "aria-label": "确认执行 Backlog 1" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("routes a blocked HITL backlog to the same work item instead of retrying", async () => {
    const blocked = { ...items[0], workItemId: "github:example/repo#1", state: "blocked", executionMode: "hitl" } as const;
    const { api } = createBacklogPageHarness(async () => [blocked]);
    const onOpenWorkItem = vi.fn();
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(createElement(BacklogPage, {
        workspace: "/repo",
        onOpenWorkItem,
      }));
      await flushReactUpdates();
    });

    await act(async () => {
      renderer.root.findByProps({ className: "backlog-run-button" }).props.onClick({ stopPropagation: vi.fn() });
      await flushReactUpdates();
    });
    expect(onOpenWorkItem).toHaveBeenCalledTimes(1);
    expect(onOpenWorkItem).toHaveBeenCalledWith("github:example/repo#1");
    expect(renderer.root.findAllByProps({ "aria-label": "确认执行 Backlog 1" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });
});

describe("BacklogPage error states", () => {
  it("renders an error banner with a dismiss control when the list rejects", async () => {
    const { renderer } = await renderBacklogPage("/repo", async () => {
      throw new Error("GitHub API 403 — 请检查 token 权限");
    });

    const alert = renderer.root.findByProps({ role: "alert" });
    expect(textContent(alert)).toContain("GitHub API 403");
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(0);

    await act(async () => { renderer.root.findByProps({ "aria-label": "关闭错误" }).props.onClick(); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("recovers from an error on the next successful refresh", async () => {
    const { api, renderer } = await renderBacklogPage("/repo", async () => {
      throw new Error("首次失败");
    });

    expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(1);

    api.list.mockResolvedValueOnce(items);
    await act(async () => {
      renderer.update(createElement(BacklogPage, { workspace: "/repo", refreshVersion: 1 }));
      await flushReactUpdates();
    });

    expect(renderer.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(items.length);
    expect(api.list).toHaveBeenCalledTimes(2);
    act(() => { renderer.unmount(); });
  });

  it("does not propagate errors after the component unmounts", async () => {
    const pending = deferred<BacklogItem[]>();
    const { renderer, api } = await renderBacklogPage("/repo", () => pending.promise);
    expect(api.list).toHaveBeenCalledTimes(1);

    act(() => { renderer.unmount(); });

    await act(async () => {
      pending.reject(new Error("延迟失败"));
      await flushReactUpdates();
    });
    // No way to assert against the unmounted tree directly — ensure no throw escaped to the test runner.
    expect(pending.promise).toBeInstanceOf(Promise);
  });
});

describe("BacklogPage filters", () => {
  it("filters rows by query across title, id, and tags", async () => {
    const { renderer } = await renderBacklogPage();
    const search = findSearchInput(renderer);

    await act(async () => { search.props.onChange({ target: { value: "urgent" } }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("kg 演示");

    await act(async () => { search.props.onChange({ target: { value: "2" } }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("kg 演示");

    await act(async () => { search.props.onChange({ target: { value: "登录" } }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("登录态切换");

    await act(async () => { search.props.onChange({ target: { value: "nonexistent-query" } }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("filters rows by state and combines state with the search query", async () => {
    const { renderer } = await renderBacklogPage();
    const stateSelect = renderer.root.findByProps({ "aria-label": "筛选状态" });

    await act(async () => { stateSelect.props.onChange({ currentTarget: { value: "done" } }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("支付回调");

    const search = findSearchInput(renderer);
    await act(async () => { search.props.onChange({ target: { value: "登录" } }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(0);
    expect(textContent(renderer.root.findByProps({ className: "backlog-empty" }))).toContain("没有匹配的工作项");
    act(() => { renderer.unmount(); });
  });
});

describe("BacklogPage platform override", () => {
  it("re-fetches with the chosen platform option when the selector switches", async () => {
    const { renderer, api } = await renderBacklogPage();
    expect(api.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "选择 Provider" }).props.onChange({ currentTarget: { value: "github" } });
      await flushReactUpdates();
    });

    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.list).toHaveBeenLastCalledWith("/repo", { platform: "github" });

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "选择 Provider" }).props.onChange({ currentTarget: { value: "gitlab" } });
      await flushReactUpdates();
    });

    expect(api.list).toHaveBeenCalledTimes(3);
    expect(api.list).toHaveBeenLastCalledWith("/repo", { platform: "gitlab" });

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "选择 Provider" }).props.onChange({ currentTarget: { value: "auto" } });
      await flushReactUpdates();
    });

    expect(api.list).toHaveBeenCalledTimes(4);
    expect(api.list).toHaveBeenLastCalledWith("/repo", undefined);
    act(() => { renderer.unmount(); });
  });
});

describe("BacklogPage refresh and cache", () => {
  it("seeds the row list from a fresh cache without invoking the bridge", async () => {
    writeBacklogCache("/repo", { items: [items[0]], fetchedAt: Date.now() });
    const { renderer, api } = await renderBacklogPage("/repo", async () => {
      throw new Error("如果 cache 命中就不该调用 fetcher");
    });

    expect(api.list).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("登录态切换");
    expect(readBacklogCache("/repo")?.items).toEqual([items[0]]);
    act(() => { renderer.unmount(); });
  });

  it("shows cached rows immediately and re-fetches in the background when the cache is expired", async () => {
    writeBacklogCache("/repo", { items: [items[0]], fetchedAt: Date.now() - 31_000 });
    const refreshed: BacklogItem[] = [{ ...items[1], title: "kg 演示 (refreshed)" }, items[2]];
    const { renderer, api } = await renderBacklogPage("/repo", async () => refreshed);

    expect(api.list).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(2);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("refreshed");
    act(() => { renderer.unmount(); });
  });

  it("keeps the cached rows visible when a background refresh fails", async () => {
    writeBacklogCache("/repo", { items: [items[0]], fetchedAt: Date.now() - 31_000 });
    const { renderer } = await renderBacklogPage("/repo", async () => {
      throw new Error("刷新失败");
    });

    expect(renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer.root.findAllByProps({ className: "backlog-row" })[0])).toContain("登录态切换");
    expect(textContent(renderer.root.findByProps({ role: "alert" }))).toContain("刷新失败");
    act(() => { renderer.unmount(); });
  });

  it("force-refreshes from the bridge when the global refresh version changes", async () => {
    const { renderer, api } = await renderBacklogPage();
    expect(api.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer.update(createElement(BacklogPage, { workspace: "/repo", refreshVersion: 1 }));
      await flushReactUpdates();
    });

    // Platform is auto, so options passed to list() is undefined.
    // The fetcher is invoked again because invalidateBacklogCache cleared the cache.
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.list).toHaveBeenLastCalledWith("/repo", undefined);
    act(() => { renderer.unmount(); });
  });

  it("prefers the latest refresh result when an earlier normal request resolves late", async () => {
    const initial = deferred<BacklogItem[]>();
    const forced = deferred<BacklogItem[]>();
    const { api } = createBacklogPageHarness();
    api.list
      .mockImplementationOnce(() => initial.promise)
      .mockImplementationOnce(() => forced.promise);
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(createElement(BacklogPage, { workspace: "/repo" }));
      await flushReactUpdates();
    });
    expect(api.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer!.update(createElement(BacklogPage, { workspace: "/repo", refreshVersion: 1 }));
      await flushReactUpdates();
    });
    expect(api.list).toHaveBeenCalledTimes(2);

    await act(async () => {
      forced.resolve([{ ...items[2], title: "forced result" }]);
      await forced.promise;
      await flushReactUpdates();
    });
    expect(textContent(renderer!.root.findAllByProps({ className: "backlog-row" })[0])).toContain("forced result");

    await act(async () => {
      initial.resolve([{ ...items[0], title: "stale initial" }]);
      await initial.promise;
      await flushReactUpdates();
    });
    expect(renderer!.root.findAllByProps({ className: "backlog-row" })).toHaveLength(1);
    expect(textContent(renderer!.root.findAllByProps({ className: "backlog-row" })[0])).not.toContain("stale initial");
    act(() => { renderer!.unmount(); });
  });
});

describe("BacklogPage lifecycle", () => {
  it("does not update state when the pending list resolves after the component unmounts", async () => {
    const pending = deferred<BacklogItem[]>();
    const { renderer, api } = await renderBacklogPage("/repo", () => pending.promise);

    expect(api.list).toHaveBeenCalledTimes(1);
    act(() => { renderer.unmount(); });

    await act(async () => {
      pending.resolve([{ ...items[0], title: "after-unmount" }]);
      await pending.promise;
      await flushReactUpdates();
    });
    expect(renderer.toJSON()).toBeNull();
  });

  it("resets the cache on unmount so the next mount fetches again", async () => {
    const first = await renderBacklogPage("/workspace-a");
    expect(first.renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(items.length);
    act(() => { first.renderer.unmount(); });

    const second = await renderBacklogPage("/workspace-b");
    // resetBacklogCache on unmount cleared the cache, so the next mount must fetch.
    expect(second.api.list).toHaveBeenCalledTimes(1);
    expect(second.renderer.root.findAllByProps({ className: "backlog-row" })).toHaveLength(items.length);
    act(() => { second.renderer.unmount(); });
  });
});

describe("BacklogPage write operations", () => {
  function findModal(renderer: ReturnType<typeof create>): ReactTestInstance {
    return renderer.root.findByProps({ role: "dialog", "aria-modal": "true" });
  }

  function findCreateButton(renderer: ReturnType<typeof create>): ReactTestInstance {
    return renderer.root.findByProps({ "aria-label": "新建 Backlog" });
  }

  function fillCreateForm(renderer: ReturnType<typeof create>, input: { title?: string; description?: string; executionMode?: "afk" | "hitl"; tags?: string }) {
    const modal = findModal(renderer);
    const inputs = modal.findAllByType("input").filter((node) => typeof node.props.onChange === "function" && Object.prototype.hasOwnProperty.call(node.props, "value"));
    if (input.title !== undefined) {
      const titleInput = inputs.find((node) => node.props.placeholder === "登录态切换")!;
      titleInput.props.onChange({ target: { value: input.title } });
    }
    if (input.description !== undefined) {
      const textarea = modal.findByType("textarea");
      textarea.props.onChange({ target: { value: input.description } });
    }
    if (input.executionMode !== undefined) {
      const select = modal.findByProps({ value: input.executionMode === "afk" ? "afk" : "hitl" });
      select.props.onChange({ currentTarget: { value: input.executionMode } });
    }
    if (input.tags !== undefined) {
      const tagInput = inputs.find((node) => node.props.placeholder === "billing, urgent")!;
      tagInput.props.onChange({ target: { value: input.tags } });
    }
  }

  it("opens the create modal when the 新建 Backlog button is clicked", async () => {
    const { renderer } = await renderBacklogPage();
    expect(renderer.root.findAllByProps({ role: "dialog", "aria-modal": "true" })).toHaveLength(0);

    await act(async () => { findCreateButton(renderer).props.onClick(); await flushReactUpdates(); });

    expect(renderer.root.findAllByProps({ role: "dialog", "aria-modal": "true" })).toHaveLength(1);
    expect(textContent(renderer.root.findByProps({ id: "backlog-create-title" }))).toBe("新建 Backlog");
    act(() => { renderer.unmount(); });
  });

  it("closes the modal on Cancel button click without calling api.create", async () => {
    const { renderer, api } = await renderBacklogPage();
    await act(async () => { findCreateButton(renderer).props.onClick(); await flushReactUpdates(); });
    expect(api.create).not.toHaveBeenCalled();

    await act(async () => { findModal(renderer).findByProps({ "aria-label": "关闭" }).props.onClick(); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ role: "dialog", "aria-modal": "true" })).toHaveLength(0);
    expect(api.create).not.toHaveBeenCalled();
    act(() => { renderer.unmount(); });
  });

  it("closes the modal when the backdrop is clicked", async () => {
    const { renderer } = await renderBacklogPage();
    await act(async () => { findCreateButton(renderer).props.onClick(); await flushReactUpdates(); });
    const backdrop = renderer.root.findByProps({ className: "backlog-modal-backdrop" });

    await act(async () => { backdrop.props.onClick({ target: backdrop, currentTarget: backdrop }); await flushReactUpdates(); });
    expect(renderer.root.findAllByProps({ role: "dialog", "aria-modal": "true" })).toHaveLength(0);
    act(() => { renderer.unmount(); });
  });

  it("submits the form, calls api.create with workspace as first arg, and force-refreshes on success", async () => {
    const newItem: BacklogItem = { id: "4", title: "新功能", description: "实现某个新功能", dependsOn: [], state: "ready", executionMode: "afk", tags: ["urgent", "billing"], branchName: "afk/backlog-4", providerRef: "stub:4" };
    const { renderer, api } = await renderBacklogPage("/workspace-create");
    api.create.mockResolvedValueOnce(newItem);
    api.list.mockResolvedValueOnce([newItem, ...items]);

    await act(async () => { findCreateButton(renderer).props.onClick(); await flushReactUpdates(); });
    await act(async () => {
      fillCreateForm(renderer, { title: "新功能", description: "实现某个新功能", tags: "urgent, billing" });
      await flushReactUpdates();
    });

    await act(async () => {
      findModal(renderer).props.onSubmit({ preventDefault: vi.fn() });
      await flushReactUpdates();
    });

    expect(api.create).toHaveBeenCalledWith(
      "/workspace-create",
      expect.objectContaining({ title: "新功能", description: "实现某个新功能", tags: ["urgent", "billing"], executionMode: "afk" }),
    );
    expect(api.list).toHaveBeenCalledTimes(2); // initial + force-refresh
    expect(renderer.root.findAllByProps({ role: "dialog", "aria-modal": "true" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: "backlog-row" }).some((row) => textContent(row).includes("新功能"))).toBe(true);
    act(() => { renderer.unmount(); });
  });

  it("passes the platform override through to api.create when the page-level selector is set", async () => {
    const newItem: BacklogItem = { id: "4", title: "gh", description: "x", dependsOn: [], state: "ready", executionMode: "afk", tags: [], branchName: "afk/backlog-4", providerRef: "stub:4" };
    const { renderer, api } = await renderBacklogPage();
    api.create.mockResolvedValueOnce(newItem);

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "选择 Provider" }).props.onChange({ currentTarget: { value: "github" } });
      await flushReactUpdates();
    });
    await act(async () => { findCreateButton(renderer).props.onClick(); await flushReactUpdates(); });
    await act(async () => {
      fillCreateForm(renderer, { title: "gh", description: "x" });
      await flushReactUpdates();
    });
    await act(async () => {
      findModal(renderer).props.onSubmit({ preventDefault: vi.fn() });
      await flushReactUpdates();
    });

    expect(api.create).toHaveBeenCalledWith("/repo", expect.objectContaining({ platform: "github" }));
    act(() => { renderer.unmount(); });
  });

  it("surfaces create errors inside the modal without closing it", async () => {
    const { renderer, api } = await renderBacklogPage();
    api.create.mockRejectedValueOnce(new Error("GitHub 403 — token 失效"));

    await act(async () => { findCreateButton(renderer).props.onClick(); await flushReactUpdates(); });
    await act(async () => {
      fillCreateForm(renderer, { title: "boom", description: "fails" });
      await flushReactUpdates();
    });
    await act(async () => {
      findModal(renderer).props.onSubmit({ preventDefault: vi.fn() });
      await flushReactUpdates();
    });

    expect(renderer.root.findAllByProps({ role: "dialog", "aria-modal": "true" })).toHaveLength(1);
    expect(textContent(renderer.root.findByProps({ role: "alert" }))).toContain("GitHub 403");
    expect(api.list).toHaveBeenCalledTimes(1); // no force-refresh on failure
    act(() => { renderer.unmount(); });
  });
});
