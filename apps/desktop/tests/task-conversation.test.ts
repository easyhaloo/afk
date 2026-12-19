import { describe, expect, it } from "vitest";
import { deriveTaskDraft } from "../src/features/task-conversation/TaskConversationPage.js";

describe("task conversation planning", () => {
  it("keeps the natural-language request and extracts multiple dependencies", () => {
    expect(deriveTaskDraft("实现登录态切换，并依赖 #34 #42")).toEqual({
      title: "实现登录态切换，并依赖",
      description: "实现登录态切换，并依赖 #34 #42",
      dependsOn: ["#34", "#42"],
    });
  });

  it("deduplicates dependencies and provides a fallback title", () => {
    expect(deriveTaskDraft("#repo/team/34 #repo/team/34")).toEqual({
      title: "未命名任务",
      description: "#repo/team/34 #repo/team/34",
      dependsOn: ["#repo/team/34"],
    });
  });
});
