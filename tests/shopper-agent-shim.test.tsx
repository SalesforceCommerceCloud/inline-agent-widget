// @vitest-environment jsdom
/**
 * Shopper-agent shim probes: when the UMD mounts with mode="shopper-agent",
 * it must (a) render pills + input without opening a SCRT2 session, and
 * (b) emit an `inline-agent-widget:handoff` CustomEvent on the host element
 * every time a pill is clicked or the form is submitted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  ShopperAgentShim,
  HANDOFF_EVENT,
  type HandoffEventDetail,
} from "../src/ShopperAgentShim";
import { renderInto } from "../src/render";
import type { WidgetConfig } from "../src/provider/types";

const BASE_CONFIG: WidgetConfig = {
  scrt2Url: "",
  orgId: "",
  esDeveloperName: "",
  mode: "shopper-agent",
  productName: "Muddier Trucker",
  pdpQuestions: ["Does this fit kids?", "Is it waterproof?"],
};

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("ShopperAgentShim", () => {
  it("renders pills + input without opening a SCRT2 session", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    render(<ShopperAgentShim config={BASE_CONFIG} hostElement={host} />);

    expect(screen.getByRole("button", { name: "Does this fit kids?" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Is it waterproof?" })).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Ask a question" })).toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("templates the product name into the input placeholder", () => {
    render(<ShopperAgentShim config={BASE_CONFIG} />);
    const textarea = screen.getByRole("textbox", { name: "Ask a question" }) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("Ask me anything about Muddier Trucker");
  });

  it("falls back to the generic placeholder when no product name is set", () => {
    render(<ShopperAgentShim config={{ ...BASE_CONFIG, productName: undefined }} />);
    const textarea = screen.getByRole("textbox", { name: "Ask a question" }) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("Ask me anything");
  });

  it("renders the default header title when headerTitle is not set", () => {
    render(<ShopperAgentShim config={BASE_CONFIG} />);
    expect(screen.getByText("Ask Assistant")).toBeDefined();
  });

  it("renders a custom header title from config", () => {
    render(
      <ShopperAgentShim
        config={{ ...BASE_CONFIG, headerTitle: "Product Expert" }}
      />,
    );
    expect(screen.getByText("Product Expert")).toBeDefined();
    expect(screen.queryByText("Ask Assistant")).toBeNull();
  });

  it("honors an explicit placeholder override from config", () => {
    render(
      <ShopperAgentShim
        config={{ ...BASE_CONFIG, placeholder: "What's on your mind?" }}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Ask a question" }) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("What's on your mind?");
  });

  it("dispatches a handoff event on the host element when a pill is clicked", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(<ShopperAgentShim config={BASE_CONFIG} hostElement={host} />);
    fireEvent.click(screen.getByRole("button", { name: "Does this fit kids?" }));

    expect(handler).toHaveBeenCalledTimes(1);
    const ev = handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>;
    expect(ev.type).toBe(HANDOFF_EVENT);
    expect(ev.bubbles).toBe(true);
    expect(ev.detail).toEqual({
      question: "Does this fit kids?",
      productName: "Muddier Trucker",
      source: "pill",
    });
  });

  it("dispatches a handoff event with source='input' on form submit", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(<ShopperAgentShim config={BASE_CONFIG} hostElement={host} />);
    const textarea = screen.getByRole("textbox", { name: "Ask a question" });
    fireEvent.change(textarea, { target: { value: "Does it ship to Canada?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send question" }));

    expect(handler).toHaveBeenCalledTimes(1);
    const detail = (handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>).detail;
    expect(detail.question).toBe("Does it ship to Canada?");
    expect(detail.source).toBe("input");
  });

  it("submits on Enter without shift", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(<ShopperAgentShim config={BASE_CONFIG} hostElement={host} />);
    const textarea = screen.getByRole("textbox", { name: "Ask a question" });
    fireEvent.change(textarea, { target: { value: "Hello?" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does NOT submit on Shift+Enter", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(<ShopperAgentShim config={BASE_CONFIG} hostElement={host} />);
    const textarea = screen.getByRole("textbox", { name: "Ask a question" });
    fireEvent.change(textarea, { target: { value: "Hello?" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

    expect(handler).not.toHaveBeenCalled();
  });

  it("ignores empty or whitespace-only submissions", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(<ShopperAgentShim config={BASE_CONFIG} hostElement={host} />);
    const textarea = screen.getByRole("textbox", { name: "Ask a question" });
    fireEvent.change(textarea, { target: { value: "   " } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(handler).not.toHaveBeenCalled();
  });

  it("renders no pills section when pdpQuestions is empty", () => {
    render(<ShopperAgentShim config={{ ...BASE_CONFIG, pdpQuestions: [] }} />);
    expect(screen.queryByRole("list", { name: "Suggested questions" })).toBeNull();
  });

  it("event bubbles out of the shadow root to a document-level listener", async () => {
    // Full UMD renderInto path — shim lives inside a shadow root; composed:true
    // + bubbles:true means the host app's document-level listener should still
    // see the event. This is the real-world storefront integration shape.
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });

    const handler = vi.fn();
    document.addEventListener(HANDOFF_EVENT, handler as EventListener);

    let handle: ReturnType<typeof renderInto> | null = null;
    await act(async () => {
      handle = renderInto(shadow, BASE_CONFIG, host);
    });
    try {
      const pill = shadow.querySelector(".pill") as HTMLButtonElement | null;
      expect(pill).not.toBeNull();
      await act(async () => {
        pill!.click();
      });

      expect(handler).toHaveBeenCalledTimes(1);
      const detail = (handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>).detail;
      expect(detail.question).toBe("Does this fit kids?");
      expect(detail.source).toBe("pill");
    } finally {
      handle?.unmount();
      document.removeEventListener(HANDOFF_EVENT, handler as EventListener);
    }
  });

  it("does NOT fetch anything when mounted via renderInto in shopper-agent mode", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });

    let handle: ReturnType<typeof renderInto> | null = null;
    await act(async () => {
      handle = renderInto(shadow, BASE_CONFIG, host);
    });
    try {
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      handle?.unmount();
    }
  });

  it("renders categoryQuestions as pills on a PLP page", () => {
    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "plp",
          categoryId: "mens-jackets",
          categoryName: "Men's Jackets",
          categoryQuestions: ["What's on sale?", "Most popular?"],
          pdpQuestions: ["Should not appear"],
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "What's on sale?" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Most popular?" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Should not appear" })).toBeNull();
  });

  it("renders no pills on SRP page when srpQuestions is empty", () => {
    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "srp",
          searchQuery: "waterproof jackets",
          pdpQuestions: ["Should not appear"],
        }}
      />,
    );
    expect(screen.queryByRole("list", { name: "Suggested questions" })).toBeNull();
  });

  it("renders srpQuestions as pills on an SRP page", () => {
    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "srp",
          searchQuery: "waterproof jackets",
          srpQuestions: ["Any deals?", "Top rated?"],
          pdpQuestions: ["Should not appear"],
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Any deals?" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Top rated?" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Should not appear" })).toBeNull();
  });

  it("uses PLP placeholder when no productName", () => {
    render(
      <ShopperAgentShim
        config={{ ...BASE_CONFIG, productName: undefined, pageType: "plp" }}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Ask a question" }) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("Ask me about this category");
  });

  it("uses SRP placeholder when no productName", () => {
    render(
      <ShopperAgentShim
        config={{ ...BASE_CONFIG, productName: undefined, pageType: "srp" }}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Ask a question" }) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("Ask me about these results");
  });

  it("includes pageContextType and pageContextData in handoff event for PLP", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "plp",
          categoryId: "mens-jackets",
          categoryName: "Men's Jackets",
          categoryQuestions: ["What's on sale?"],
        }}
        hostElement={host}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "What's on sale?" }));

    const detail = (handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>).detail;
    expect(detail.pageContextType).toBe("plp_inline");
    expect(detail.pageContextData).toEqual({ category: { id: "mens-jackets", name: "Men's Jackets" } });
  });

  it("includes pageContextType and pageContextData in handoff event for SRP", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "srp",
          searchQuery: "waterproof jackets",
        }}
        hostElement={host}
      />,
    );
    const textarea = screen.getByRole("textbox", { name: "Ask a question" });
    fireEvent.change(textarea, { target: { value: "Any deals?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send question" }));

    const detail = (handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>).detail;
    expect(detail.pageContextType).toBe("srp_inline");
    expect(detail.pageContextData).toEqual({ query: "waterproof jackets" });
  });

  it("omits category name from handoff when categoryName is not set", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "plp",
          categoryId: "electronics",
          categoryQuestions: ["What's popular?"],
        }}
        hostElement={host}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "What's popular?" }));

    const detail = (handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>).detail;
    expect(detail.pageContextType).toBe("plp_inline");
    expect(detail.pageContextData).toEqual({ category: { id: "electronics" } });
  });

  it("omits pageContext fields when PLP has no categoryId or categoryName", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const handler = vi.fn();
    host.addEventListener(HANDOFF_EVENT, handler as EventListener);

    render(
      <ShopperAgentShim
        config={{
          ...BASE_CONFIG,
          pageType: "plp",
          categoryQuestions: ["Question?"],
        }}
        hostElement={host}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Question?" }));

    const detail = (handler.mock.calls[0][0] as CustomEvent<HandoffEventDetail>).detail;
    expect(detail.pageContextType).toBeUndefined();
    expect(detail.pageContextData).toBeUndefined();
  });

  it("renderInto skips SCRT2 config validation in shopper-agent mode", async () => {
    // SCRT2 fields deliberately blank — the old guard would render a
    // "missing required config" error. With mode="shopper-agent" the shim
    // should render instead.
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });

    let handle: ReturnType<typeof renderInto> | null = null;
    await act(async () => {
      handle = renderInto(
        shadow,
        { ...BASE_CONFIG, scrt2Url: "", orgId: "", esDeveloperName: "" },
        host,
      );
    });
    try {
      expect(shadow.querySelector(".iaw-config-error")).toBeNull();
      expect(shadow.querySelector(".widget-header-title")).not.toBeNull();
    } finally {
      handle?.unmount();
    }
  });
});
