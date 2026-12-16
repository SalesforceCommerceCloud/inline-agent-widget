// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../src/mount";
import { renderInto } from "../src/render";
import type { WidgetConfig } from "../src/provider/types";

vi.mock("../src/render", () => ({ renderInto: vi.fn() }));

const render = vi.mocked(renderInto);
const unmount = vi.fn();
const config: WidgetConfig = {
  scrt2Url: "",
  orgId: "",
  esDeveloperName: "",
  mode: "shopper-agent",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  render.mockReturnValue({ update: vi.fn(), unmount, conversationId: null });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mount", () => {
  it("prefers the supplied host and reuses its shadow root", () => {
    const other = document.createElement("div");
    other.id = "other-host";
    document.body.append(other);
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });

    const handle = mount({ ...config, element: host, elementId: other.id });

    expect(render).toHaveBeenCalledExactlyOnceWith(shadow, config);
    expect(other.shadowRoot).toBeNull();
    handle.unmount();
    handle.unmount();
    expect(unmount).toHaveBeenCalledTimes(1);
  });

  it("mounts immediately when the host ID is present", () => {
    const host = document.createElement("div");
    host.id = "ready-host";
    document.body.append(host);

    const handle = mount({ ...config, elementId: host.id });

    expect(host.shadowRoot?.mode).toBe("open");
    expect(render).toHaveBeenCalledExactlyOnceWith(host.shadowRoot, config);
    handle.unmount();
    expect(unmount).toHaveBeenCalledTimes(1);
  });

  it("waits for a matching host and clears the timeout after mounting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = mount({ ...config, elementId: "late-host", timeout: 50 });

    document.body.append(document.createElement("div"));
    await Promise.resolve();
    expect(render).not.toHaveBeenCalled();

    const host = document.createElement("div");
    host.id = "late-host";
    document.body.append(host);
    await Promise.resolve();

    expect(host.shadowRoot?.mode).toBe("open");
    expect(render).toHaveBeenCalledExactlyOnceWith(host.shadowRoot, config);
    vi.advanceTimersByTime(50);
    expect(warn).not.toHaveBeenCalled();
    handle.unmount();
    expect(unmount).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending mount when unmounted before the host appears", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = mount({ ...config, elementId: "canceled-host", timeout: 50 });
    handle.unmount();

    const host = document.createElement("div");
    host.id = "canceled-host";
    document.body.append(host);
    await Promise.resolve();
    vi.advanceTimersByTime(50);

    expect(host.shadowRoot).toBeNull();
    expect(render).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("stops waiting after the default deadline", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = mount({ ...config, elementId: "expired-host" });

    vi.advanceTimersByTime(4999);
    expect(warn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "inline-agent-widget: element #expired-host not found within 5000ms.",
    );

    const host = document.createElement("div");
    host.id = "expired-host";
    document.body.append(host);
    await Promise.resolve();

    expect(host.shadowRoot).toBeNull();
    expect(render).not.toHaveBeenCalled();
    handle.unmount();
  });

  it("warns when no host or host ID is specified", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = mount(config);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "inline-agent-widget: mount() requires `element` or `elementId`.",
    );
    expect(render).not.toHaveBeenCalled();
    handle.unmount();
  });
});
