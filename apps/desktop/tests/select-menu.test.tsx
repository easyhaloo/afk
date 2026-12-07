import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { SelectMenu } from "../src/components/SelectMenu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("SelectMenu", () => {
  it("adds an explicit centered trigger variant without changing the default class", () => {
    const props = {
      label: "选择 Provider",
      value: "auto",
      options: [{ value: "auto", label: "自动探测" }],
      onChange: vi.fn(),
    };
    let defaultRenderer!: ReturnType<typeof create>;
    let centeredRenderer!: ReturnType<typeof create>;

    act(() => {
      defaultRenderer = create(createElement(SelectMenu, props));
      centeredRenderer = create(createElement(SelectMenu, { ...props, triggerLayout: "center" }));
    });

    expect(defaultRenderer.root.findByProps({ className: "select-menu" })).toBeTruthy();
    expect(centeredRenderer.root.findByProps({ className: "select-menu centered-trigger" })).toBeTruthy();
  });

  it("opens a listbox and selects an option without a native select", () => {
    const onChange = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(createElement(SelectMenu, {
        label: "筛选状态",
        value: "all",
        options: [{ value: "all", label: "全部状态" }, { value: "done", label: "已完成" }],
        onChange,
      }));
    });

    act(() => { renderer.root.findByProps({ className: "select-menu-trigger" }).props.onClick(); });
    expect(renderer.root.findByProps({ role: "listbox" })).toBeTruthy();
    act(() => { renderer.root.findAllByProps({ role: "option" })[1].props.onClick(); });
    expect(onChange).toHaveBeenCalledWith("done");
  });

  it("keeps the pinned option while filtering a searchable menu", () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(createElement(SelectMenu, {
        label: "选择仓库",
        value: "all",
        options: [
          { value: "all", label: "全部 Issue 来源", triggerLabel: "全部" },
          { value: "github:acme/api", label: "acme/api" },
          { value: "github:acme/web", label: "acme/web" },
        ],
        onChange: vi.fn(),
        variant: "filter",
        triggerPrefix: "Issue",
        search: { label: "搜索 Issue 来源", pinnedValue: "all", emptyMessage: "没有匹配的 Issue 来源" },
      }));
    });

    act(() => { renderer.root.findByProps({ "aria-label": "选择仓库" }).props.onClick(); });
    act(() => { renderer.root.findByProps({ "aria-label": "搜索 Issue 来源" }).props.onChange({ target: { value: "web" } }); });

    expect(renderer.root.findAllByProps({ role: "option" }).map(option => option.props.title)).toEqual(["全部 Issue 来源", "acme/web"]);

    act(() => { renderer.root.findByProps({ "aria-label": "搜索 Issue 来源" }).props.onChange({ target: { value: "missing" } }); });
    expect(renderer.root.findAllByProps({ role: "option" }).map(option => option.props.title)).toEqual(["全部 Issue 来源"]);
    expect(renderer.root.findByProps({ className: "select-menu-empty" }).children).toContain("没有匹配的 Issue 来源");
  });

});
