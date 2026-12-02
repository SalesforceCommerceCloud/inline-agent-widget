// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineElement, InlineAgentWidgetElement } from "../src/custom-element";
import { renderInto } from "../src/render";

vi.mock("../src/render", () => ({ renderInto: vi.fn() }));

const tagName = "inline-agent-widget";
const render = vi.mocked(renderInto);
const update = vi.fn();
const unmount = vi.fn();

beforeAll(() => {
  defineElement();
});

beforeEach(() => {
  vi.clearAllMocks();
  render.mockReset();
  render.mockReturnValue({ update, unmount, conversationId: null });
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("inline-agent-widget custom element", () => {
  it("registers the tag idempotently", () => {
    defineElement();
    defineElement();

    expect(customElements.get(tagName)).toBe(InlineAgentWidgetElement);
    expect(document.createElement(tagName)).toBeInstanceOf(InlineAgentWidgetElement);
  });

  it("applies initial attributes on connection and updates observed attributes", () => {
    const element = document.createElement(tagName);
    element.setAttribute("header-title", "  Ask about this category  ");
    element.setAttribute("mode", "hybrid");
    element.setAttribute("page-type", "plp");
    element.setAttribute("category-id", "shoes");
    element.setAttribute("category-questions", '["How do these fit?"]');
    element.setAttribute("pre-warm", "");

    expect(render).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    document.body.append(element);

    expect(element.shadowRoot?.mode).toBe("open");
    expect(render).toHaveBeenCalledExactlyOnceWith(
      element.shadowRoot,
      expect.objectContaining({
        headerTitle: "Ask about this category",
        mode: "hybrid",
        pageType: "plp",
        categoryId: "shoes",
        categoryQuestions: ["How do these fit?"],
        preWarm: true,
      }),
      element,
    );

    element.setAttribute("data-description", "not an observed attribute");
    expect(update).not.toHaveBeenCalled();
    element.removeAttribute("pre-warm");
    element.setAttribute("header-title", "Find another product");

    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      headerTitle: "Find another product",
      categoryId: "shoes",
      preWarm: false,
    }));
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("passes search context and falls back for unrecognized modes and page types", () => {
    const element = document.createElement(tagName);
    element.setAttribute("mode", "inline");
    element.setAttribute("page-type", "srp");
    element.setAttribute("search-query", "  boots  ");
    element.setAttribute("search-questions", '["Show waterproof options"]');
    document.body.append(element);

    expect(render).toHaveBeenCalledWith(element.shadowRoot, expect.objectContaining({
      mode: "inline",
      pageType: "srp",
      searchQuery: "boots",
      srpQuestions: ["Show waterproof options"],
    }), element);

    element.setAttribute("mode", "unrecognized");
    element.setAttribute("page-type", "unrecognized");
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      scrt2Url: "",
      orgId: "",
      esDeveloperName: "",
      mode: undefined,
      pageType: undefined,
    }));
  });

  it("cleans up the old render and reconnects with current attributes", () => {
    const nextUnmount = vi.fn();
    render.mockReturnValueOnce({ update, unmount, conversationId: "conversation-1" });
    render.mockReturnValueOnce({ update: vi.fn(), unmount: nextUnmount, conversationId: null });

    const element = document.createElement(tagName) as InlineAgentWidgetElement;
    element.setAttribute("mode", "shopper-agent");
    expect(element.conversationId).toBeNull();
    document.body.append(element);
    const shadow = element.shadowRoot;
    expect(element.conversationId).toBe("conversation-1");

    element.remove();
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(element.conversationId).toBeNull();
    element.setAttribute("page-type", "pdp");
    element.setAttribute("product-name", "Next product");
    expect(update).not.toHaveBeenCalled();

    document.body.append(element);

    expect(element.shadowRoot).toBe(shadow);
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenLastCalledWith(shadow, expect.objectContaining({
      mode: "shopper-agent",
      pageType: "pdp",
      productName: "Next product",
    }), element);
    expect(element.conversationId).toBeNull();

    element.remove();
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(nextUnmount).toHaveBeenCalledTimes(1);
  });
});
