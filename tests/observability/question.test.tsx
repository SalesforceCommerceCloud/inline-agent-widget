// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { App } from "../../src/App";
import { WidgetProvider } from "../../src/provider/WidgetProvider";
import { useWidget } from "../../src/provider/context";
import { buildSessionKey, saveSession } from "../../src/provider/session-store";
import { TEST_ACCESS_TOKEN, TEST_CONVERSATION_ID } from "../helpers/fixtures";
import { ConnectionManager } from "../../src/provider/connection-manager";
import type { WidgetConfig } from "../../src/provider/types";
import { AgentforceApiError, AgentforceClient, AgentforceNetworkError, type AgentforceEventMap } from "../../src/sdk";
import { installMockTelemetry } from "../helpers/mock-o11y";

const config: WidgetConfig = {
  orgId: "00DTest",
  esDeveloperName: "TestAgent",
  scrt2Url: "https://example.test",
};
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let mock: ReturnType<typeof installMockTelemetry>;

beforeAll(() => { mock = installMockTelemetry(); });
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(AgentforceClient.prototype, "on");
  vi.spyOn(ConnectionManager.prototype, "connect").mockImplementation(() => wait(20));
  vi.spyOn(ConnectionManager.prototype, "waitForWelcome").mockImplementation(() => wait(30));
  vi.spyOn(AgentforceClient.prototype, "sendMessage").mockImplementation(async (_text, _context, id) => {
    await wait(100);
    return id!;
  });
});
afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(50);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  history.replaceState(null, "", "/");
  document.cookie = "dw_dnt=; Max-Age=0; path=/";
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function submitText(overrides: Partial<WidgetConfig> = {}) {
  const view = render(<App config={{ ...config, ...overrides }} />);
  fireEvent.change(view.getByRole("textbox"), { target: { value: "Private question" } });
  fireEvent.click(view.getByRole("button", { name: "Send question" }));
  return view;
}

function emit<K extends keyof AgentforceEventMap>(name: K, payload: AgentforceEventMap[K]) {
  const handler = vi.mocked(AgentforceClient.prototype.on).mock.calls.find(([event]) => event === name)![1];
  act(() => (handler as (data: AgentforceEventMap[K]) => void)(payload));
}

function emitCurrentEcho() {
  const messageId = vi.mocked(AgentforceClient.prototype.sendMessage).mock.lastCall?.[2];
  if (!messageId) throw new Error("Expected a message ID on the outgoing request");
  emit("user_echo", { conversationId: "c", messageId, timestamp: "2026-10-28T20:00:05Z" });
}

const reply = {
  conversationId: "c", messageId: "answer", timestamp: "2026-10-28T20:00:06Z",
  sender: { role: "Chatbot" }, content: "Private answer",
};

function failures() {
  return mock.log.mock.calls.filter(([schema]) => schema === "failure").map(([, event]) => event);
}

function events(op: "question_outcome" | "question_sent" | "agent_replied") {
  return mock.log.mock.calls.filter(([, event]) => event.op === op)
    .map(([, event]) => Object.fromEntries(event.configDev.split(";").map((tag: string) => tag.split("="))));
}

it("reports a PDP starter only after acknowledgement, without the question or product ID", async () => {
  history.replaceState(null, "", "/product/private-product");
  const view = render(<App config={{ ...config, pdpQuestions: ["Private starter"] }} />);
  fireEvent.click(view.getByText("Private starter"));
  await advance(149);
  expect(events("question_sent")).toEqual([]);
  await advance(51);
  expect(events("question_sent")).toEqual([expect.objectContaining({
    surface: "inline", source: "starter", productIdSent: "true", sendMs: "150", networkMs: "100",
    questionId: expect.any(String), attemptId: expect.any(String),
  })]);
  expect(JSON.stringify(mock.log.mock.calls)).not.toMatch(/Private starter|private-product/);
});

it("keeps the question ID, resets the attempt clock and reports only the successful retry", async () => {
  vi.mocked(AgentforceClient.prototype.sendMessage).mockRejectedValueOnce(
    new AgentforceNetworkError("Private question", 3),
  );
  submitText({ pageType: "plp", categoryId: "shoes" });
  await advance(250);
  expect(AgentforceClient.prototype.sendMessage).toHaveBeenCalledTimes(2);
  emitCurrentEcho();
  emit("message", reply);
  await advance(50);
  expect(failures()).toEqual([expect.objectContaining({
    errMessage: "send_failed", errCode: 0, configDev: expect.stringContaining("attempts=3;errType=network"),
  })]);
  expect(JSON.stringify(failures())).not.toContain("Private question");
  const [first, retry] = events("question_outcome");
  expect(first).toMatchObject({ outcome: "error", sent: "false", elapsedMs: "50" });
  expect(retry).toMatchObject({ questionId: first.questionId, outcome: "answered", sent: "true" });
  expect(retry.attemptId).not.toBe(first.attemptId);
  expect(events("question_sent")).toEqual([expect.objectContaining({
    questionId: retry.questionId, attemptId: retry.attemptId, productIdSent: "false", sendMs: "150", networkMs: "100",
  })]);
  expect(events("question_sent")[0]).not.toHaveProperty("source");
  expect(events("agent_replied")).toEqual([expect.objectContaining({
    questionId: retry.questionId, attemptId: retry.attemptId, preSendMs: "50", responseMs: "150",
  })]);
});

it("reports an error for each failed attempt and no successful send", async () => {
  vi.mocked(AgentforceClient.prototype.sendMessage).mockRejectedValue(new Error("offline"));
  submitText();
  await advance(200);
  expect(events("question_outcome").map((event) => event.outcome)).toEqual(["error", "error"]);
  expect(failures().map((event) => event.errMessage)).toEqual(["send_failed", "send_failed"]);
  expect(AgentforceClient.prototype.sendMessage).toHaveBeenCalledTimes(2);
  expect(events("question_sent")).toEqual([]);
});

it("drops a pending send if the shopper opts out before acknowledgement", async () => {
  submitText();
  await advance(60);
  document.cookie = "dw_dnt=1; path=/";
  await advance(100);
  document.cookie = "dw_dnt=0; path=/";
  await advance(50);
  expect(AgentforceClient.prototype.sendMessage).toHaveBeenCalledOnce();
  expect(events("question_sent")).toEqual([]);
});

it("ignores acknowledgements after unmount", async () => {
  const view = submitText();
  await advance(60);
  view.unmount();
  await advance(200);
  expect(events("question_outcome")).toEqual([
    expect.objectContaining({ outcome: "exited", sent: "false", elapsedMs: "60" }),
  ]);
  expect(events("question_sent")).toEqual([]);
});

it("keeps reply timing without question details when an attempt ID is unavailable", async () => {
  vi.spyOn(crypto, "randomUUID")
    .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
    .mockImplementationOnce(() => { throw new Error("unavailable"); });
  submitText();
  await advance(200);
  emitCurrentEcho();
  emit("message", reply);
  await advance(50);
  expect(AgentforceClient.prototype.sendMessage).toHaveBeenCalledOnce();
  expect(events("question_sent")).toEqual([]);
  expect(events("question_outcome")).toEqual([]);
  const [timing] = events("agent_replied");
  expect(timing).toMatchObject({ responseMs: "150", streamed: "false" });
  for (const key of ["questionId", "attemptId", "preSendMs", "late"]) expect(timing).not.toHaveProperty(key);
});

it("ignores a replayed shopper echo and answer when tracking the current question", async () => {
  submitText();
  await advance(200);
  emit("user_echo", { conversationId: "c", messageId: "previous", timestamp: "2026-10-28T20:00:01Z" });
  emit("streaming_token", { conversationId: "c", token: "old" });
  emit("message", { ...reply, messageId: "previous-answer", timestamp: "2026-10-28T20:00:02Z" });
  await advance(50);
  expect(events("agent_replied")).toEqual([]);
  expect(events("question_outcome")).toEqual([]);

  emitCurrentEcho();
  emit("message", reply);
  await advance(50);
  expect(events("agent_replied")).toEqual([expect.objectContaining({ responseMs: "200", streamed: "false" })]);
  expect(events("question_outcome")).toEqual([expect.objectContaining({ outcome: "answered" })]);
});

it("counts a buffered answer before acknowledgement once, ignoring the welcome and duplicates", async () => {
  submitText();
  await advance(60);
  emit("message", { ...reply, timestamp: "2026-10-28T20:00:00Z" });
  emit("message", reply);
  emitCurrentEcho();
  emit("message", reply);
  await advance(140);
  const [sent] = events("question_sent");
  expect(events("question_outcome")).toEqual([expect.objectContaining({
    questionId: sent.questionId, attemptId: sent.attemptId,
    outcome: "answered", elapsedMs: "60", sent: "true",
  })]);
  const replies = events("agent_replied");
  expect(replies).toEqual([expect.objectContaining({
    questionId: sent.questionId, attemptId: sent.attemptId, responseMs: "10", preSendMs: "50",
    streamed: "false", late: "false",
  })]);
  expect(replies[0]).not.toHaveProperty("firstTokenMs");
  expect(JSON.stringify(mock.log.mock.calls)).not.toContain("Private answer");
});

it("times the first answer token and final reply from the SDK send", async () => {
  submitText();
  await advance(60);
  emit("streaming_token", { conversationId: "c", token: "welcome" });
  emitCurrentEcho();
  await advance(40);
  emit("streaming_token", { conversationId: "c", token: "first" });
  await advance(100);
  emit("streaming_token", { conversationId: "c", token: "second" });
  await advance(200);
  emit("message", reply);
  emit("message", { ...reply, messageId: "another" });
  await advance(50);
  const [sent] = events("question_sent");
  expect(events("agent_replied")).toEqual([expect.objectContaining({
    surface: "inline", questionId: sent.questionId, attemptId: sent.attemptId,
    preSendMs: "50", responseMs: "350", firstTokenMs: "50", streamed: "true", late: "false",
  })]);
});

it("waits for acknowledgement before reporting a human handoff", async () => {
  submitText();
  await advance(60);
  emitCurrentEcho();
  emit("message", { ...reply, sender: { role: "Agent" } });
  await advance(60);
  expect(events("question_outcome")).toEqual([]);
  await advance(80);
  expect(events("question_outcome")).toEqual([
    expect.objectContaining({ outcome: "human_handoff", sent: "true", elapsedMs: "150" }),
  ]);
  expect(events("agent_replied")).toEqual([]);
});

it("marks an interrupted stream and suppresses a second outcome after a late reply", async () => {
  submitText();
  await advance(200);
  emitCurrentEcho();
  emit("streaming_token", { conversationId: "c", token: "partial" });
  emit("reconnecting", { attempt: 1, maxAttempts: 3 });
  await advance(9850);
  emit("message", reply);
  emit("message", reply);
  await advance(50);
  expect(failures().map((event) => event.errMessage)).toEqual(["send_timeout"]);
  const [sent] = events("question_sent");
  expect(events("agent_replied")).toEqual([expect.objectContaining({
    questionId: sent.questionId, attemptId: sent.attemptId, late: "true", streamed: "true",
    responseMs: "10000", firstTokenMs: "150", preSendMs: "50",
  })]);
  expect(events("question_outcome")).toEqual([expect.objectContaining({
    outcome: "timeout", sent: "true", interrupted: "true", elapsedMs: "10000",
  })]);
});

it("keeps the session and pending question active across a back-forward cache restore", async () => {
  submitText();
  emit("connected", undefined);
  await advance(200);
  window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  await advance(50);
  expect(mock.log.mock.calls.map(([, event]) => event.op)).not.toContain("session_ended");
  expect(events("question_outcome")).toEqual([]);

  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  emitCurrentEcho();
  emit("message", reply);
  await advance(50);
  expect(events("agent_replied")).toHaveLength(1);
  expect(events("question_outcome")).toEqual([expect.objectContaining({ outcome: "answered" })]);
});

it("reports an exit before session end and ignores a later unmount", async () => {
  const view = submitText();
  emit("connected", undefined);
  await advance(200);
  window.dispatchEvent(new Event("pagehide"));
  view.unmount();
  await advance(50);
  expect(mock.log.mock.calls.slice(-2).map(([, event]) => event.op)).toEqual(["question_outcome", "session_ended"]);
  expect(events("question_outcome")).toEqual([expect.objectContaining({ outcome: "exited", sent: "true" })]);
});

it("flushes an exit immediately if the page hides during the first handshake", async () => {
  submitText();
  window.dispatchEvent(new Event("pagehide"));
  await advance(0);
  expect(mock.log.mock.calls.map(([, event]) => event.op)).toEqual(["question_outcome"]);
  expect(events("question_outcome")[0]).toMatchObject({ outcome: "exited", sent: "false" });
  await advance(250);
  expect(events("question_sent")).toEqual([]);
});

function delayAcknowledgementPastTimeout() {
  vi.mocked(AgentforceClient.prototype.sendMessage).mockImplementationOnce(async () => {
    await wait(10_100);
    return "sdk-message-id";
  });
}

it("reports a late acknowledgement and reply without replacing the timeout outcome", async () => {
  delayAcknowledgementPastTimeout();
  submitText();
  await advance(10_060);
  expect(events("question_sent")).toEqual([]);
  emitCurrentEcho();
  emit("message", reply);
  await advance(200);

  expect(failures().map((event) => event.errMessage)).toEqual(["send_timeout"]);
  expect(events("question_outcome")).toEqual([
    expect.objectContaining({ outcome: "timeout", sent: "false", elapsedMs: "10000" }),
  ]);
  const [{ questionId, attemptId }] = events("question_outcome");
  expect(events("agent_replied")).toEqual([
    expect.objectContaining({ questionId, attemptId, late: "true" }),
  ]);
  expect(events("question_sent")).toEqual([
    expect.objectContaining({ questionId, attemptId, sendMs: "10150", networkMs: "10100" }),
  ]);
});

it("ignores a late acknowledgement if the shopper leaves after the timeout", async () => {
  delayAcknowledgementPastTimeout();
  submitText();
  await advance(10_060);
  window.dispatchEvent(new Event("pagehide"));
  await advance(200);
  expect(events("question_outcome").map((event) => event.outcome)).toEqual(["timeout"]);
  expect(events("question_sent")).toEqual([]);
});

function mockHandshake() {
  vi.mocked(ConnectionManager.prototype.connect).mockRestore();
  vi.spyOn(AgentforceClient.prototype, "createConversation").mockResolvedValue("c");
  return vi.spyOn(AgentforceClient.prototype, "connect").mockResolvedValue(undefined);
}

function renderWidget() {
  return renderHook(useWidget, {
    wrapper: ({ children }) => <WidgetProvider config={config}>{children}</WidgetProvider>,
  }).result;
}

it("reports one failed handshake shared by warm-up and send, then retries successfully", async () => {
  const connect = mockHandshake().mockRejectedValueOnce(new AgentforceApiError("private", 503, "private body"));
  const result = renderWidget();
  await act(async () => {
    result.current.warmUp();
    const sent = result.current.sendMessage("Private question");
    await vi.advanceTimersByTimeAsync(200);
    expect(await sent).toBe(true);
  });
  expect(connect).toHaveBeenCalledTimes(2);
  expect(failures()).toEqual([expect.objectContaining({
    errMessage: "connect_failed", errCode: 503, configDev: expect.stringContaining("errType=api"),
  })]);
  expect(failures()[0].configDev).toContain("surface=inline");
  expect(JSON.stringify(failures())).not.toContain("private");
});

it("reports a failed stored-session restore and lets the fresh handshake succeed", async () => {
  mockHandshake();
  saveSession(buildSessionKey(config.orgId, config.esDeveloperName), {
    accessToken: TEST_ACCESS_TOKEN, conversationId: TEST_CONVERSATION_ID, lastEventId: null,
  });
  vi.spyOn(AgentforceClient.prototype, "restore").mockRejectedValue(new AgentforceApiError("expired", 401));
  submitText({ persistSession: true });
  await advance(200);
  expect(failures()).toEqual([expect.objectContaining({ errMessage: "session_recovery_failed", errCode: 401 })]);
  expect(events("question_sent")).toHaveLength(1);
  expect(JSON.stringify(mock.log.mock.calls)).not.toContain(TEST_ACCESS_TOKEN);
});

it("classifies a failed handshake after expiry as recovery, then resets for the next attempt", async () => {
  mockHandshake().mockRejectedValue(new Error("offline"));
  const result = renderWidget();
  emit("error", { code: "SESSION_EXPIRED", recoverable: false, message: "expired" });
  await act(async () => {
    await result.current.sendMessage("Question");
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(failures().map((event) => event.errMessage)).toEqual(["session_recovery_failed", "connect_failed"]);
});

it("does not double-count a late rejection after a timeout", async () => {
  vi.mocked(AgentforceClient.prototype.sendMessage).mockImplementationOnce(async () => {
    await wait(10_100);
    throw new AgentforceNetworkError("late");
  });
  submitText();
  await advance(10_400);
  expect(failures().map((event) => event.errMessage)).toEqual(["send_timeout"]);
  expect(events("question_sent")).toHaveLength(1);
});

it("reports safe SDK fields and skips expected session expiry", async () => {
  render(<App config={config} />);
  emit("error", { code: "SSE_ERROR", recoverable: true, message: "private details" });
  emit("error", { code: "private;forged=true", recoverable: false, message: "private details" });
  emit("error", { code: "SESSION_EXPIRED", recoverable: false, message: "expired" });
  await advance(50);
  expect(failures().map((event) => event.errMessage)).toEqual(["sdk_error", "sdk_error"]);
  expect(failures()[0].configDev).toContain("recoverable=true;code=SSE_ERROR");
  expect(failures()[1].configDev).toContain("recoverable=false;code=unknown");
  expect(JSON.stringify(failures())).not.toMatch(/private|forged/);
});

it("counts a welcome timeout once per attempt without reporting a failed POST", async () => {
  vi.mocked(ConnectionManager.prototype.waitForWelcome).mockRejectedValue(new Error("welcome_timeout"));
  submitText();
  await advance(100);
  expect(AgentforceClient.prototype.sendMessage).not.toHaveBeenCalled();
  expect(failures().map((event) => event.errMessage)).toEqual(["send_timeout", "send_timeout"]);
});
