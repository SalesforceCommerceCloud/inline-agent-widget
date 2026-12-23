// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { App } from "../../src/App";
import { HANDOFF_EVENT } from "../../src/ShopperAgentShim";
import { QuestionPills } from "../../src/components/QuestionPills";
import { createWidgetTelemetry } from "../../src/observability/o11y";
import { WidgetContext } from "../../src/provider/context";
import { initialWidgetState } from "../../src/provider/reducer";
import type { WidgetConfig } from "../../src/provider/types";
import { installMockTelemetry } from "../helpers/mock-o11y";

const config: WidgetConfig = {
  orgId: "00DTest",
  esDeveloperName: "TestAgent",
  scrt2Url: "https://example.test",
  pdpQuestions: ["First private question", "Second private question"],
};

let mock: ReturnType<typeof installMockTelemetry>;
let visibility: (visible: boolean) => void;
const observe = vi.fn();

beforeAll(() => { mock = installMockTelemetry(); });
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) {
      visibility = (isIntersecting) => callback(
        [{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver,
      );
    }
    observe = observe;
    disconnect = vi.fn();
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function events() {
  await vi.advanceTimersByTimeAsync(50);
  return mock.log.mock.calls.map(([, payload]) => payload);
}

it("observes the list without pre-warming and counts a visible starter group once", async () => {
  const view = render(<App config={config} />);
  expect(observe).toHaveBeenCalledWith(view.getByRole("list"));
  visibility(false);
  expect(await events()).toEqual([]);
  visibility(true);
  visibility(true);
  view.rerender(<App config={{ ...config, headerTitle: "Updated" }} />);
  expect(observe).toHaveBeenCalledOnce();
  expect(await events()).toEqual([
    expect.objectContaining({ op: "suggestions_shown", configDev: expect.stringContaining("count=2;kind=starter") }),
  ]);
});

it("counts only displayed follow-ups, preserves routing and ignores callbacks for replaced lists", async () => {
  const sendMessage = vi.fn();
  const dispatchEvent = vi.spyOn(window, "dispatchEvent");
  const telemetry = createWidgetTelemetry(config);
  const renderPills = () => (
    <WidgetContext.Provider value={{
      telemetry, sendMessage, config: { ...config, mode: "hybrid" }, dispatch: vi.fn(), warmUp: vi.fn(),
      state: {
        ...initialWidgetState,
        askedQuestions: ["Already asked"],
        followUpSuggestions: [
          { text: "Already asked" }, { text: "Inline" }, { text: "Handoff", answerable_by: "shopper-agent" },
        ],
      },
    }}>
      <QuestionPills />
    </WidgetContext.Provider>
  );
  const view = render(renderPills());
  const stale = visibility;
  view.rerender(renderPills());
  stale(true);
  visibility(true);
  fireEvent.click(view.getByText("Inline"));
  fireEvent.click(view.getByText("Handoff"));
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(sendMessage).toHaveBeenCalledWith("Inline", "followup");
  expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: HANDOFF_EVENT }));
  view.rerender(renderPills());
  visibility(true);
  const logged = await events();
  expect(logged.map((event) => event.op)).toEqual([
    "suggestions_shown", "suggestion_clicked", "suggestion_clicked", "suggestions_shown",
  ]);
  expect(logged[0].configDev).toContain("count=2;kind=followup");
  expect(logged[1].configDev).toContain("count=2;position=1;kind=followup");
  expect(logged[2].configDev).toContain("count=2;position=2;kind=followup");
});

it("reports a shim click without launching a session or exposing question text", async () => {
  const host = document.createElement("div");
  const handoff = vi.fn();
  host.addEventListener(HANDOFF_EVENT, handoff);
  const view = render(<App config={{ ...config, mode: "shopper-agent" }} hostElement={host} />);
  visibility(true);
  fireEvent.click(view.getByText("Second private question"));
  expect(handoff).toHaveBeenCalledOnce();
  const logged = await events();
  expect(logged.map((event) => event.op)).toEqual(["suggestions_shown", "suggestion_clicked"]);
  expect(logged[1].configDev).toContain("count=2;position=2;kind=starter");
  expect(JSON.stringify(logged)).not.toContain("private question");
});

it("keeps handoffs working when visibility tracking is blocked", async () => {
  vi.stubGlobal("IntersectionObserver", class { constructor() { throw new Error("blocked"); } });
  const handoff = vi.fn();
  const host = document.createElement("div");
  host.addEventListener(HANDOFF_EVENT, handoff);
  const view = render(<App config={{ ...config, mode: "shopper-agent" }} hostElement={host} />);
  fireEvent.click(view.getByText("First private question"));
  expect(handoff).toHaveBeenCalledOnce();
  expect((await events()).map((event) => event.op)).toEqual(["suggestion_clicked"]);
});

it("skips telemetry in handoff-only mode without identifiers", async () => {
  const view = render(<App config={{ ...config, mode: "shopper-agent", orgId: "" }} />);
  fireEvent.click(view.getByText("First private question"));
  expect(observe).not.toHaveBeenCalled();
  expect(await events()).toEqual([]);
});
