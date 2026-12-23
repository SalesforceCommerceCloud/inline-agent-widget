// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMockTelemetry } from "../helpers/mock-o11y";

const context = { orgId: "00Dtest", esDeveloperName: "TestAgent" };
let mock: ReturnType<typeof installMockTelemetry>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  mock = installMockTelemetry();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.cookie = "dw_dnt=; Max-Age=0; path=/";
});

it.each([
  ["VITE_O11Y_ENABLED", undefined],
  ["VITE_O11Y_ENABLED", "false"],
  ["VITE_O11Y_API_KEY", ""],
  ["VITE_O11Y_ENDPOINT", ""],
  ["VITE_O11Y_API_KEY", "  "],
  ["VITE_O11Y_ENDPOINT", "  "],
] as const)("keeps telemetry off with %s set to %s", async (name, value) => {
  vi.stubEnv(name, value);
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const telemetry = createWidgetTelemetry(context);
  expect(telemetry.enabled).toBe(false);
  telemetry.session.connected();
  await vi.advanceTimersByTimeAsync(50);
  expect(mock.sdk.registerInstrumentedApp).not.toHaveBeenCalled();
});

it.each([true, false])("never revives queued events after opt-out and opt-in (cookieStore=%s)", async (hasStore) => {
  const { log, sdk } = mock;
  const store = new EventTarget();
  vi.stubGlobal("cookieStore", hasStore ? store : undefined);
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const telemetry = createWidgetTelemetry(context);
  telemetry.interaction("suggestion_clicked");
  await vi.advanceTimersByTimeAsync(1);
  expect(sdk.registerInstrumentedApp).toHaveBeenCalledOnce();
  expect(log).not.toHaveBeenCalled();

  document.cookie = "dw_dnt=1; path=/";
  if (hasStore) {
    store.dispatchEvent(Object.assign(new Event("change"), {
      changed: [{ name: "dw_dnt", value: "1" }],
    }));
  } else {
    // Without Cookie Store, the next event observes the opt-out.
    telemetry.failure("send_failed");
  }
  document.cookie = "dw_dnt=0; path=/";
  telemetry.interaction("question_sent");
  await vi.advanceTimersByTimeAsync(50);
  expect(log.mock.calls.map(([, payload]) => payload.op)).toEqual(["question_sent"]);
});

it("times the first connection, recovery across retries, and a fresh handshake independently", async () => {
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  vi.advanceTimersByTime(10);
  const { session } = createWidgetTelemetry(context);
  session.connecting();
  vi.advanceTimersByTime(20);
  session.connected();
  session.connected();
  session.reconnecting(1);
  vi.advanceTimersByTime(30);
  session.reconnecting(2);
  vi.advanceTimersByTime(40);
  session.connected();
  session.reconnecting(1);
  session.connecting();
  vi.advanceTimersByTime(5);
  session.connected();
  session.message(new Date(Date.now() - 300).toISOString());
  session.message(String(Date.now() - 200));
  session.message(Date.now() - 400);
  session.end("unmounted");
  await vi.advanceTimersByTimeAsync(50);

  const events = mock.log.mock.calls.map(([, payload]) => payload);
  expect(events.map(({ op }) => op)).toEqual([
    "session_started", "connect_succeeded", "reconnect_succeeded", "connect_succeeded", "session_ended",
  ]);
  expect(events[0].configDev).toContain("evalAtMs=0;mountMs=10;readyMs=30");
  expect(events[1].configDev).toContain("connectMs=20");
  expect(events[2].configDev).toContain("recoverMs=70;attempts=2");
  expect(events[3].configDev).toContain("connectMs=5");
  expect(events[4].configDev).toContain("durationMs=95;idleMs=200;reason=unmounted");
});

it("does not report an end after an opt-out discards the start", async () => {
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const { session } = createWidgetTelemetry(context);
  session.connected();
  await vi.advanceTimersByTimeAsync(1);
  document.cookie = "dw_dnt=1; path=/";
  await vi.advanceTimersByTimeAsync(50);
  document.cookie = "dw_dnt=0; path=/";
  session.end("unmounted");
  await vi.advanceTimersByTimeAsync(50);
  expect(mock.log).not.toHaveBeenCalled();
});

it("keeps a session that never connects silent", async () => {
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const { session } = createWidgetTelemetry(context);
  session.connecting();
  session.end("unmounted");
  await vi.advanceTimersByTimeAsync(50);
  expect(mock.sdk.registerInstrumentedApp).not.toHaveBeenCalled();
});

function mockWidgetScript() {
  vi.stubGlobal("InlineAgentO11ySdk", undefined);
  const script = document.createElement("script");
  script.src = "https://cdn.example.test/widget/inline-agent-widget.umd.js";
  vi.spyOn(document, "currentScript", "get").mockReturnValue(script);
}

it("does not retry a failed SDK download for later events or widget instances", async () => {
  mockWidgetScript();
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const telemetry = createWidgetTelemetry(context);
  telemetry.interaction("suggestion_clicked");
  const selector = 'script[src$="o11y-sdk.umd.js"]';
  const loader = document.querySelector(selector)!;
  loader.dispatchEvent(new Event("error"));
  await vi.advanceTimersByTimeAsync(50);

  telemetry.interaction("question_sent");
  createWidgetTelemetry(context).session.connected();
  await vi.advanceTimersByTimeAsync(50);
  expect(document.querySelectorAll(selector)).toHaveLength(1);
  loader.remove();
});

it("discards a session opted out while the SDK is loading", async () => {
  mockWidgetScript();
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const { session } = createWidgetTelemetry(context);
  session.connected();
  const loader = document.querySelector<HTMLScriptElement>('script[src$="o11y-sdk.umd.js"]')!;
  expect(loader.src).toBe("https://cdn.example.test/widget/o11y-sdk.umd.js");
  document.cookie = "dw_dnt=1; path=/";
  vi.stubGlobal("InlineAgentO11ySdk", mock.sdk);
  loader.dispatchEvent(new Event("load"));
  loader.remove();
  await vi.advanceTimersByTimeAsync(1);
  document.cookie = "dw_dnt=0; path=/";
  session.end("navigated_away");
  await vi.advanceTimersByTimeAsync(50);
  expect(mock.log).not.toHaveBeenCalled();
});

it("does not report an end if the SDK throws while logging the start", async () => {
  mock.log.mockImplementationOnce(() => { throw new Error("SDK unavailable"); });
  const { createWidgetTelemetry } = await import("../../src/observability/o11y");
  const { session } = createWidgetTelemetry(context);
  session.connected();
  await vi.advanceTimersByTimeAsync(50);
  session.end("navigated_away");
  await vi.advanceTimersByTimeAsync(50);
  expect(mock.log.mock.calls.map(([, payload]) => payload.op)).toEqual(["session_started"]);
});
