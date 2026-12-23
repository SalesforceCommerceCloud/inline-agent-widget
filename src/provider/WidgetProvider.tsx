import { useCallback, useEffect, useMemo, useReducer, useRef, type ReactNode } from "react";
import { createWidgetTelemetry, type QuestionSource } from "../observability/o11y";
import type { QuestionAttempt } from "../observability/question";
import { AgentforceClient } from "../sdk";
import { AgentforceApiError, AgentforceNetworkError } from "../sdk/errors";
import { ConnectionManager } from "./connection-manager";
import { WidgetContext } from "./context";
import type { SessionPersistence } from "./ensure-connected";
import { initialWidgetState, widgetReducer } from "./reducer";
import { buildSessionKey, clearSession, loadSession, saveSession } from "./session-store";
import type { WidgetConfig } from "./types";
import {
  buildPdpInlineContext,
  buildPlpInlineContext,
  buildSrpInlineContext,
  resolveProductId,
} from "./product-context";
import { createCaptchaTokenProvider } from "./recaptcha";
import { classifyMessage, shouldAppendStreamingToken } from "./welcome-tracker";

function isMessageTooLong(err: unknown): boolean {
  return (
    err instanceof AgentforceApiError &&
    err.statusCode === 400 &&
    typeof err.responseBody === "string" &&
    err.responseBody.includes("maximum length")
  );
}

function isWelcomeTimeout(err: unknown): boolean {
  return err instanceof Error && err.message === "welcome_timeout";
}

function toUserMessage(err: unknown): string {
  if (isMessageTooLong(err)) return "Message exceeds the maximum length of 4,000 characters.";
  if (isWelcomeTimeout(err)) return "Taking longer than expected to connect. Try again.";
  if (err instanceof AgentforceNetworkError) return "Unable to reach the server. Please try again.";
  return "Something went wrong. Please try again.";
}

import type { SessionContextVariable } from "../sdk";

interface PageContextSnapshot {
  productIdParam?: string;
  productIdPattern?: string;
  pageType?: "pdp" | "plp" | "srp";
  categoryId?: string;
  categoryName?: string;
  searchQuery?: string;
  mode?: string;
}

function resolveInlineContext(
  snapshot: PageContextSnapshot,
): SessionContextVariable[] | undefined {
  const pageType = snapshot.pageType ?? "pdp";
  switch (pageType) {
    case "plp": {
      const categoryValue = snapshot.categoryId?.trim();
      if (!categoryValue) return undefined;
      const category: { id: string; name?: string } = { id: categoryValue };
      if (snapshot.categoryName) category.name = snapshot.categoryName;
      return buildPlpInlineContext(category, {
        suggestionRouting: snapshot.mode === "hybrid",
      });
    }
    case "srp": {
      const query = snapshot.searchQuery?.trim();
      return query
        ? buildSrpInlineContext(query, {
            suggestionRouting: snapshot.mode === "hybrid",
          })
        : undefined;
    }
    case "pdp":
    default: {
      const productId =
        typeof window !== "undefined"
          ? resolveProductId(window.location, snapshot)
          : null;
      return productId
        ? buildPdpInlineContext(productId, {
            suggestionRouting: snapshot.mode === "hybrid",
          })
        : undefined;
    }
  }
}

/** Buffered pre-echo Chatbot entry: we don't yet know the echo cutoff,
 *  so we stash the message content + its server timestamp and replay
 *  them through the classifier once user_echo lands. */
interface BufferedMessage {
  role: string;
  content: string;
  timestamp: string;
}

export function WidgetProvider({
  config,
  children,
  hostElement,
  conversationIdRef,
}: {
  config: WidgetConfig;
  children: ReactNode;
  hostElement?: HTMLElement;
  conversationIdRef?: { current: string | null };
}) {
  const [state, dispatch] = useReducer(widgetReducer, initialWidgetState);
  const clientRef = useRef<AgentforceClient | null>(null);
  // FSM for the SCRT2 handshake lifecycle (NOT_STARTED → TRANSPORT_CONNECTING
  // → CONVERSATION_READY → READY, plus FAILED). Owns the single-flight
  // connect promise and the welcome gate — provider never touches those
  // directly.
  const managerRef = useRef<ConnectionManager | null>(null);
  // Server-authoritative cutoff: the EndUser echo's transcriptedTimestamp.
  // Any Chatbot entry with ts <= cutoff is the pre-POST welcome; strictly
  // after is the answer. Null until the first echo lands. Reset wherever a
  // fresh handshake is about to run.
  const echoCutoffRef = useRef<string | null>(null);
  // Chatbot entries that arrived before the echo cutoff was known. Replayed
  // through the classifier once echoCutoffRef is set. On a restored session
  // we pre-mark the cutoff as a sentinel ("beginning of time") so replayed
  // historical entries render as answers rather than being buffered.
  const pendingChatbotBufferRef = useRef<BufferedMessage[]>([]);
  // Latest-callback refs so the ConnectionManager (constructed in the
  // client-mount effect) can call through them without having to re-register
  // when the useCallback identities below change on re-render.
  const onHandshakeStartRef = useRef<(() => void) | null>(null);
  const onConversationCreatedRef = useRef<(() => void) | null>(null);

  const {
    scrt2Url,
    orgId,
    esDeveloperName,
    capabilitiesVersion,
    enableLogging,
    persistSession,
    recaptchaSiteKey,
    productIdParam,
    productIdPattern,
    pdpQuestions,
  } = config;

  const telemetry = useMemo(() => createWidgetTelemetry({
    orgId,
    esDeveloperName,
    getIdentity: () => clientRef.current,
  }), [orgId, esDeveloperName]);
  const { session } = telemetry;
  // The inline UI shows one question at a time. Keep the last attempt for late replies.
  const activeAttempt = useRef<QuestionAttempt>(undefined);
  const exitQuestion = useCallback(() => {
    activeAttempt.current?.finish("exited");
    activeAttempt.current = undefined;
  }, []);

  useEffect(() => {
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      exitQuestion();
      session.end("navigated_away");
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      exitQuestion();
      session.end("unmounted");
    };
  }, [session, exitQuestion]);

  const openerQuestions = (() => {
    switch (config.pageType) {
      case "plp": return config.categoryQuestions ?? [];
      case "srp": return config.srpQuestions ?? [];
      default: return pdpQuestions ?? [];
    }
  })();

  const openerQuestionsKey = JSON.stringify(openerQuestions);
  useEffect(() => {
    dispatch({ type: "SET_PDP_QUESTIONS", questions: openerQuestions });
  }, [openerQuestionsKey]);

  // Page-context config held in a ref so the dependency-stable sendMessage
  // callback (deps: []) reads the latest values without being recreated.
  const pageContextRef = useRef({
    productIdParam, productIdPattern,
    pageType: config.pageType, categoryId: config.categoryId,
    categoryName: config.categoryName,
    searchQuery: config.searchQuery, mode: config.mode,
  });
  useEffect(() => {
    pageContextRef.current = {
      productIdParam, productIdPattern,
      pageType: config.pageType, categoryId: config.categoryId,
      categoryName: config.categoryName,
      searchQuery: config.searchQuery, mode: config.mode,
    };
  }, [productIdParam, productIdPattern, config.pageType, config.categoryId, config.categoryName, config.searchQuery, config.mode]);

  // Clear stale question/answer when the user navigates between PDPs via SPA
  // routing. SPA frameworks use pushState/replaceState (no popstate event) and
  // the browser fires popstate on back/forward, so we listen for all three.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let lastProductId = resolveProductId(window.location, { productIdParam, productIdPattern });

    const checkProductChange = () => {
      const currentId = resolveProductId(window.location, { productIdParam, productIdPattern });
      if (currentId !== lastProductId) {
        lastProductId = currentId;
        // Drop the previous PDP's echo anchor + buffered pre-echo entries so a
        // late-arriving Chatbot message from PDP A can't classify against PDP A's
        // cutoff and render as an answer on PDP B.
        echoCutoffRef.current = null;
        pendingChatbotBufferRef.current = [];
        exitQuestion();
        dispatch({ type: "RESET_CONVERSATION" });
      }
    };

    const origPushState = history.pushState.bind(history);
    const origReplaceState = history.replaceState.bind(history);
    history.pushState = (...args) => { origPushState(...args); checkProductChange(); };
    history.replaceState = (...args) => { origReplaceState(...args); checkProductChange(); };
    window.addEventListener("popstate", checkProductChange);

    return () => {
      history.pushState = origPushState;
      history.replaceState = origReplaceState;
      window.removeEventListener("popstate", checkProductChange);
    };
  }, [productIdParam, productIdPattern, exitQuestion]);

  // Create the client and register handlers whenever a connection-defining
  // attribute changes. In practice these are set once, before mount. NOTE: we
  // deliberately do NOT connect here — no token is fetched and no stream opens
  // until the user sends their first message (see sendMessage). Constructing the
  // client does no network, so this stays cheap.
  useEffect(() => {
    // Missing config is surfaced by render.tsx; here we simply don't build a
    // client (the sendMessage no-ops).
    if (!scrt2Url || !orgId || !esDeveloperName) return;

    const client = new AgentforceClient({
      baseURL: scrt2Url,
      orgId,
      esDeveloperName,
      getCaptchaToken: createCaptchaTokenProvider(recaptchaSiteKey),
      options: {
        capabilitiesVersion,
        enableLogging,
      },
    });
    clientRef.current = client;
    // Fresh client: no echo observed yet, buffer empty.
    echoCutoffRef.current = null;
    pendingChatbotBufferRef.current = [];

    // Build the session-persistence adapter (or null when the feature is off).
    const sessionKey = buildSessionKey(orgId, esDeveloperName);
    const persistence: SessionPersistence | null = persistSession
      ? {
          async tryRestore() {
            let rejectReason = "";
            const stored = loadSession(sessionKey, undefined, (reason) => {
              rejectReason = reason;
            });
            if (!stored) {
              if (enableLogging) {
                // eslint-disable-next-line no-console
                console.log(
                  `[Agentforce] persist: no restorable session (reason: ${rejectReason}) — ` +
                    `starting a fresh handshake`,
                );
              }
              return false;
            }
            try {
              await client.restore({
                accessToken: stored.accessToken,
                conversationId: stored.conversationId,
                lastEventId: stored.lastEventId,
              });
              // Bot already joined in the prior session — flip the welcome
              // gate so the next send doesn't wait. Leave echoCutoffRef null
              // so historical replays stay buffered until the shopper's own
              // user_echo establishes a real cutoff; prevents a stale answer
              // from rendering under a newly-posted question.
              managerRef.current?.notifyBotJoined();
              return true;
            } catch (err) {
              if (clientRef.current === client) telemetry.failure("session_recovery_failed", err);
              if (enableLogging) {
                // eslint-disable-next-line no-console
                console.warn(
                  `[Agentforce] persist: restore failed ` +
                    `(${err instanceof Error ? err.message : String(err)}) — ` +
                    `clearing stored session, starting a fresh handshake`,
                );
              }
              clearSession(sessionKey);
              return false;
            }
          },
          save() {
            const { accessToken, conversationId, lastEventId } = client;
            if (!accessToken || !conversationId) return;
            saveSession(sessionKey, { accessToken, conversationId, lastEventId });
          },
        }
      : null;
    if (!persistence) clearSession(sessionKey);

    // Construct the FSM. onHandshakeStart (status: "connecting", UI-liveness
    // timer) and onConversationCreated (mirror the id to the host ref) are
    // defined further down as useCallbacks; we route them through the ref so
    // this effect doesn't need to re-run when they change identity.
    let recoveringExpiredSession = false;
    const manager = new ConnectionManager({
      client,
      persistence: persistence ?? undefined,
      onHandshakeStart: () => {
        session.connecting();
        onHandshakeStartRef.current?.();
      },
      onConversationCreated: () => onConversationCreatedRef.current?.(),
      // Warm-up and send may share a handshake. Only its state transition is unique.
      onStateChange: (_, next, error) => {
        if (clientRef.current !== client || next === "TRANSPORT_CONNECTING") return;
        if (next === "FAILED") {
          telemetry.failure(recoveringExpiredSession ? "session_recovery_failed" : "connect_failed", error);
        }
        recoveringExpiredSession = false;
      },
    });
    managerRef.current = manager;

    // Register handlers now so no events are missed once we do connect.
    client.on("connected", () => {
      dispatch({ type: "SET_STATUS", status: "connected" });
      session.connected();
    });
    client.on("disconnected", () => dispatch({ type: "SET_STATUS", status: "disconnected" }));
    client.on("reconnecting", ({ attempt }) => {
      dispatch({ type: "SET_STATUS", status: "reconnecting" });
      session.reconnecting(attempt);
      activeAttempt.current?.reconnecting();
    });
    client.on("typing_started", () => {
      // Only surface typing dots once the shopper has engaged (echo observed).
      // Pre-echo typing is the agent composing the welcome, which we hide.
      if (echoCutoffRef.current !== null) dispatch({ type: "SET_AGENT_TYPING", typing: true });
    });
    client.on("typing_stopped", () => {
      if (echoCutoffRef.current !== null) dispatch({ type: "SET_AGENT_TYPING", typing: false });
    });
    // Streaming tokens: once the echo lands, SCRT2 delivers entries in server
    // order over the SSE stream, so any subsequent streaming token belongs to
    // the answer. Pre-echo tokens are the welcome being streamed — ignore.
    // Behavior lives in welcome-tracker.ts (pure, unit-tested).
    client.on("streaming_token", (e) => {
      if (!shouldAppendStreamingToken({ echoTimestamp: echoCutoffRef.current })) return;
      dispatch({ type: "APPEND_STREAMING_TOKEN", token: e.token });
      activeAttempt.current?.token();
    });
    client.on("user_echo", (e) => {
      // Server-authoritative cutoff for welcome-vs-answer. Set it, then drain
      // anything we buffered pre-echo through the same classifier.
      echoCutoffRef.current = e.timestamp;
      session.message(e.timestamp);
      activeAttempt.current?.echo(e.messageId);

      const buffered = pendingChatbotBufferRef.current;
      pendingChatbotBufferRef.current = [];
      for (const m of buffered) {
        const verdict = classifyMessage(m.timestamp, { echoTimestamp: e.timestamp });
        if (verdict.action === "render-answer") {
          dispatch({ type: "SET_ANSWER", content: m.content });
          session.message(m.timestamp);
          activeAttempt.current?.reply(m.role);
        }
        // drop-welcome and (unreachable here) buffer: do nothing.
      }
    });
    client.on("message", (e) => {
      // First Chatbot entry on the stream = bot has joined (welcome). The
      // manager flips the gate, drains any waiting send, and transitions
      // CONVERSATION_READY → READY. Subsequent fires are no-ops.
      manager.notifyBotJoined();
      // EndUser echoes come through user_echo now; this handler sees only
      // Chatbot (Agent / Supervisor / Chatbot role) entries.
      if (echoCutoffRef.current === null) {
        pendingChatbotBufferRef.current.push({ content: e.content, timestamp: e.timestamp, role: e.sender.role });
        return;
      }
      const verdict = classifyMessage(e.timestamp, { echoTimestamp: echoCutoffRef.current });
      if (verdict.action === "render-answer") {
        dispatch({ type: "SET_ANSWER", content: e.content });
        session.message(e.timestamp);
        activeAttempt.current?.reply(e.sender.role);
      }
      // drop-welcome: ignore. buffer: not reachable (cutoff is set).
    });
    client.on("session_ready", (e) => {
      if (hostElement) {
        hostElement.dispatchEvent(
          new CustomEvent("iaw:session-ready", {
            detail: {
              conversationId: e.conversationId,
              messagingSessionId: e.messagingSessionId,
            },
            bubbles: true,
            composed: true,
          }),
        );
      }
    });
    client.on("error", (e) => {
      if (e.recoverable === false) activeAttempt.current?.finish("error");
      if (e.code === "SESSION_EXPIRED") {
        clearSession(sessionKey);
        echoCutoffRef.current = null;
        pendingChatbotBufferRef.current = [];
        manager.reset();
        recoveringExpiredSession = true;
        dispatch({ type: "SET_ANSWER", content: "" });
        dispatch({ type: "SET_STATUS", status: "idle" });
        dispatch({ type: "SET_ERROR", error: null });
        return;
      }
      telemetry.failure("sdk_error", e);
      if (e.recoverable === false) {
        clearSession(sessionKey);
        dispatch({ type: "SET_ERROR", error: "Something went wrong. Please try again." });
      } else if (enableLogging) {
        // eslint-disable-next-line no-console
        console.warn(`[Agentforce] recoverable error (${e.code}) — SDK will retry silently`);
      }
    });

    return () => {
      exitQuestion();
      client.off();
      if (conversationIdRef) conversationIdRef.current = null;
      manager.dispose();
      // Capture BEFORE endConversation() nulls it. NOTE: on a full (non-SPA)
      // page navigation this cleanup does NOT run — the JS context is destroyed
      // — so a persisted session correctly survives to the next page.
      const hadConversation = client.conversationId != null;
      void client.endConversation();
      client.disconnect();
      if (hadConversation) clearSession(sessionKey);
      if (clientRef.current === client) clientRef.current = null;
      if (managerRef.current === manager) managerRef.current = null;
    };
  }, [scrt2Url, orgId, esDeveloperName, capabilitiesVersion, enableLogging, persistSession, recaptchaSiteKey, session, telemetry, exitQuestion]);

  // Warm up the session (token → SSE → conversation) ahead of the first send —
  // called when the user starts typing, so the network latency is hidden behind
  // their typing time. Idempotent and non-blocking.
  const onHandshakeStart = useCallback(() => {
    dispatch({ type: "SET_STATUS", status: "connecting" });
  }, []);

  const onConversationCreated = useCallback(() => {
    const id = clientRef.current?.conversationId ?? null;
    if (conversationIdRef) conversationIdRef.current = id;
  }, [conversationIdRef]);

  useEffect(() => { onHandshakeStartRef.current = onHandshakeStart; }, [onHandshakeStart]);
  useEffect(() => { onConversationCreatedRef.current = onConversationCreated; }, [onConversationCreated]);

  const warmUp = useCallback(() => {
    const manager = managerRef.current;
    if (!manager) return;
    manager.connect().catch(() => {
      // Swallowed — the send path retries on its own.
    });
  }, []);

  const sendMessage = useCallback(async (text: string, source?: QuestionSource): Promise<boolean> => {
    const client = clientRef.current;
    const manager = managerRef.current;
    const trimmed = text.trim();
    if (!client || !manager || !trimmed) return false;

    if (trimmed.length > 4000) {
      dispatch({ type: "SET_ERROR", error: "Message exceeds the maximum length of 4,000 characters." });
      return false;
    }

    exitQuestion();
    let attempt = telemetry.startQuestion(source);
    activeAttempt.current = attempt;
    dispatch({ type: "ASK_QUESTION", question: trimmed });
    // Show typing on send INTENT so the UI acknowledges the click even while
    // the handshake is warming up. Hides naturally once streaming starts
    // (Response.tsx: showTyping = agentTyping && !showStreaming). Cleared on
    // every error-return path below.
    dispatch({ type: "SET_AGENT_TYPING", typing: true });

    // Build commerce_agent_context based on the page the widget is on.
    // The agent resets these external variables after every turn, so context
    // must be attached to every applicable message.
    const page = pageContextRef.current;
    const contextVars = resolveInlineContext(page);
    const productIdSent = (page.pageType ?? "pdp") === "pdp" && !!contextVars?.length;

    // SCRT2 only forwards commerce_agent_context after the bot joins; posting
    // earlier means SCRT2 falls back to the Flow handler and drops the
    // variables (W-24659747). The manager's welcome gate holds us until the
    // first Chatbot SSE entry.
    const connectAndSend = async (): Promise<void> => {
      await manager.connect();
      if (clientRef.current !== client) throw new Error("unmounted");
      await manager.waitForWelcome(6000);
      if (clientRef.current !== client) throw new Error("unmounted");
      const messageId = crypto.randomUUID();
      attempt?.sending(messageId);
      await client.sendMessage(trimmed, contextVars, messageId);
    };

    try {
      await connectAndSend();
    } catch (firstErr) {
      attempt?.finish(isWelcomeTimeout(firstErr) ? "timeout" : "error", firstErr);
      if (isMessageTooLong(firstErr)) {
        dispatch({ type: "SET_AGENT_TYPING", typing: false });
        dispatch({ type: "SET_ERROR", error: toUserMessage(firstErr), restoreLastQuestion: true });
        return false;
      }

      if (enableLogging) {
        // eslint-disable-next-line no-console
        console.warn("[Agentforce] first attempt failed, retrying with fresh session:", firstErr);
      }
      const sessionKey = buildSessionKey(orgId, esDeveloperName);
      // End the SDK's conversation BEFORE resetting the FSM. ensureConnected()
      // keys readiness on client.conversationId; leaving it set means the
      // retry's connect() short-circuits and waits on the same missing welcome.
      try {
        await client.endConversation();
      } catch {
        // ignore — we're about to disconnect anyway
      }
      client.disconnect();
      clearSession(sessionKey);
      echoCutoffRef.current = null;
      pendingChatbotBufferRef.current = [];
      manager.reset();
      if (clientRef.current !== client) return false;

      if (attempt && activeAttempt.current === attempt) {
        attempt = attempt.retry();
        activeAttempt.current = attempt;
      }
      try {
        await connectAndSend();
      } catch (retryErr) {
        attempt?.finish(isWelcomeTimeout(retryErr) ? "timeout" : "error", retryErr);
        if (enableLogging) {
          // eslint-disable-next-line no-console
          console.error("[Agentforce] retry also failed:", retryErr);
        }
        dispatch({ type: "SET_AGENT_TYPING", typing: false });
        dispatch({ type: "SET_ERROR", error: toUserMessage(retryErr), restoreLastQuestion: true });
        dispatch({ type: "SET_STATUS", status: "disconnected" });
        return false;
      }
    }

    if (clientRef.current !== client) return false;

    attempt?.sent(productIdSent);
    manager.persistSave();
    return true;
  }, [enableLogging, orgId, esDeveloperName, telemetry, exitQuestion]);

  const value = useMemo(
    () => ({ state, dispatch, sendMessage, warmUp, config, telemetry }),
    [state, sendMessage, warmUp, config, telemetry],
  );

  return <WidgetContext.Provider value={value}>{children}</WidgetContext.Provider>;
}
