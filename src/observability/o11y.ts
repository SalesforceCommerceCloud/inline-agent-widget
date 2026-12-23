import { version } from "../../package.json";
import { createQuestion } from "./question";
import { createSessionTelemetry } from "./session";

const IS_PRODUCTION_BUILD = import.meta.env.MODE === "production";
const TELEMETRY_ENV = IS_PRODUCTION_BUILD ? "production" : "staging";

interface ResolvedTelemetryConfig {
  apiKey: string;
  endpoint: string;
}

const resolveTelemetryConfig = (): ResolvedTelemetryConfig | null => {
  if (import.meta.env.VITE_O11Y_ENABLED !== "true") return null;

  const apiKey = import.meta.env.VITE_O11Y_API_KEY?.trim();
  const endpoint = import.meta.env.VITE_O11Y_ENDPOINT?.trim();

  if (!apiKey || !endpoint) return null;

  // Cookie snapshots alone can miss an opt-out followed by opt-in between checks.
  try {
    if (typeof window === "undefined" || typeof window.cookieStore?.addEventListener !== "function") return null;
  } catch {
    return null;
  }

  return { apiKey, endpoint };
};

const O11Y_SDK_GLOBAL = "InlineAgentO11ySdk";
const O11Y_SDK_FILE = "o11y-sdk.umd.js";

// currentScript is only available while the UMD bundle is executing.
const widgetScript =
  typeof document !== "undefined"
    ? (document.currentScript as HTMLScriptElement | null)
    : null;

// The SDK's protobuf codecs use Function() during initialization.
const canEval = (): boolean => {
  try {
    new Function("");
    return true;
  } catch {
    return false;
  }
};

type O11ySdk = typeof import("./o11y-sdk");

const loadSdkScript = (): Promise<O11ySdk | null> => {
  if (typeof window === "undefined" || !canEval()) return Promise.resolve(null);
  const sdkGlobal = () =>
    (window as unknown as Record<string, O11ySdk | undefined>)[O11Y_SDK_GLOBAL];

  const loaded = sdkGlobal();
  if (loaded) return Promise.resolve(loaded);
  if (!widgetScript?.src) return Promise.resolve(null);

  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = new URL(O11Y_SDK_FILE, widgetScript.src).href;
    script.async = true;
    script.referrerPolicy = "no-referrer";
    if (widgetScript.nonce) script.nonce = widgetScript.nonce;
    script.onload = () => resolve(sdkGlobal() ?? null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
};

// The SDK does not export its UploadMode enum from o11y/collectors.
const FETCH_BINARY = 0;

function registerCore(sdk: O11ySdk, config: ResolvedTelemetryConfig) {
  const app = sdk.registerInstrumentedApp("cimulate-copilot-widget", {
    isProduction: IS_PRODUCTION_BUILD,
  });
  // Route events to the collector immediately instead of the SDK's app buffer.
  app.disableBuffering();
  const collector = new sdk.CoreCollector(config.endpoint, FETCH_BINARY, undefined, {
    apiKey: config.apiKey,
  });
  let unloading = false;
  collector.uploadOptionsCallback = () => ({ headers: {}, keepalive: unloading, referrerPolicy: "no-referrer" });
  app.registerLogCollector(collector);

  // Keep events out of the SDK's own upload buffer until the final consent check.
  let pending: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async (onUnload: boolean) => {
    clearTimeout(timer);
    timer = undefined;
    const batch = pending;
    pending = [];
    if (!trackingAllowed()) return;
    try {
      unloading = onUnload;
      for (const log of batch) log();
      await collector.upload();
    } catch {
      // Telemetry must not interrupt the widget, including during unload.
    } finally {
      unloading = false;
    }
  };

  function log(failure: boolean, payload: Record<string, unknown>) {
    app.log(failure ? sdk.failureEventSchema : sdk.interactionEventSchema, payload);
  }

  return (write: (record: typeof log) => void, onUnload: boolean) => {
    pending.push(() => write(log));
    if (onUnload) void flush(true);
    else timer ??= setTimeout(() => void flush(false), 50);
  };
}

type Core = ReturnType<typeof registerCore>;
let corePromise: Promise<Core | null> | null = null;

const getCore = (config: ResolvedTelemetryConfig): Promise<Core | null> => {
  // Cache failures too. A blocked download or partial registration should only happen once.
  corePromise ??= loadSdkScript()
    .then((sdk) => sdk ? registerCore(sdk, config) : null)
    .catch(() => null);
  return corePromise;
};

// An opt-in must never revive events queued before the last opt-out.
let consentEpoch = 0;
let observingConsent = false;

function trackingAllowed(): boolean {
  try {
    if (!observingConsent) {
      window.cookieStore.addEventListener("change", ({ changed }) => {
        if (changed.some(({ name, value }) => name === "dw_dnt" && value === "1")) consentEpoch++;
      });
      observingConsent = true;
    }
    if (!/(?:^|;\s*)dw_dnt=1(?:;|$)/.test(document.cookie)) return true;
  } catch {
    // Do not report when the browser blocks access to tracking preferences.
  }
  consentEpoch++;
  return false;
}

function deviceClass() {
  if (!window.matchMedia) return "unknown";
  if (!window.matchMedia("(pointer: coarse)").matches) return "desktop";
  return Math.min(window.screen.width, window.screen.height) < 600 ? "mobile" : "tablet";
}

// These identifiers go into a semicolon-delimited key=value bag.
const validId = (value?: string | null): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

interface TelemetryContext {
  orgId: string;
  esDeveloperName: string;
  getIdentity?: () => {
    conversationId?: string | null;
    messagingSessionId?: string | null;
  } | null;
}

const interactions = [
  "session_started", "session_ended", "connect_succeeded", "reconnect_succeeded",
  "suggestions_shown", "suggestion_clicked", "question_sent", "question_outcome", "agent_replied",
] as const;
const failures = [
  "connect_failed", "send_failed", "send_timeout", "sdk_error", "session_recovery_failed",
] as const;

type Interaction = (typeof interactions)[number];
type Failure = (typeof failures)[number];

// Only pass known measurements, classifications and generated IDs to Falcon.
const measurements = [
  "evalAtMs", "mountMs", "readyMs", "scriptFetchMs", "durationMs", "idleMs", "connectMs",
  "recoverMs", "attempts", "count", "position", "sendMs", "networkMs", "preSendMs",
  "responseMs", "firstTokenMs", "elapsedMs",
] as const;
const flags = ["productIdSent", "sent", "interrupted", "streamed", "late", "recoverable"] as const;
const classifications = {
  errType: ["api", "auth", "network", "unknown"],
  code: ["MAX_RECONNECT", "SSE_ERROR", "unknown"],
  source: ["starter", "followup"],
  kind: ["starter", "followup"],
  reason: ["navigated_away", "unmounted"],
  outcome: ["answered", "human_handoff", "timeout", "error", "exited"],
} as const;

type Details = Partial<Record<(typeof measurements)[number], number | null>
  & Record<(typeof flags)[number], boolean>
  & Record<"questionId" | "attemptId", string>
  & { [K in keyof typeof classifications]: (typeof classifications)[K][number] }>;

export type QuestionOutcome = (typeof classifications.outcome)[number];
export type QuestionSource = (typeof classifications.source)[number];
export type FailureReporter = (kind: Failure, error?: unknown) => void;
export type InteractionReporter = (op: Interaction, details?: Details) => void;

function appendDetails(tags: string[], details: Details) {
  for (const key of measurements) {
    if (Number.isFinite(details[key])) tags.push(`${key}=${details[key]}`);
  }
  for (const key of flags) {
    if (typeof details[key] === "boolean") tags.push(`${key}=${details[key]}`);
  }
  for (const key of Object.keys(classifications) as (keyof typeof classifications)[]) {
    const value = details[key];
    const allowed: readonly string[] = classifications[key];
    if (value && allowed.includes(value)) tags.push(`${key}=${value}`);
  }
  for (const key of ["questionId", "attemptId"] as const) {
    if (validId(details[key])) tags.push(`${key}=${details[key]}`);
  }
}

export function createWidgetTelemetry({ orgId, esDeveloperName, getIdentity }: TelemetryContext) {
  const config = resolveTelemetryConfig();
  const enabled = !!config && validId(orgId) && validId(esDeveloperName);
  let widgetSessionId: string | undefined;
  let startedEpoch: number | undefined;

  function emit(op: Interaction | Failure, details: Details, status?: number) {
    try {
      if (!enabled || !trackingAllowed()) return;
      const failure = failures.some((name) => name === op);
      if (!failure && !interactions.some((name) => name === op)) return;

      // Snapshot identity and time before waiting for the SDK or the next batch.
      widgetSessionId ??= crypto.randomUUID();
      const identity = getIdentity?.();
      const tags = [
        `env=${TELEMETRY_ENV}`, `org=${orgId}`, `esdn=${esDeveloperName}`, `wsid=${widgetSessionId}`,
        "surface=inline", `device=${deviceClass()}`, `widget_version=${version}`,
        `event_id=${crypto.randomUUID()}`, `client_ts=${Date.now()}`,
      ];
      if (validId(identity?.messagingSessionId)) tags.push(`msid=${identity.messagingSessionId}`);
      appendDetails(tags, details);
      const payload = {
        convId: validId(identity?.conversationId) ? identity.conversationId : "",
        method: "sse",
        clientName: "copilot-widget",
        participantType: "EndUser",
        hostUrl: window.location.origin,
        convType: "agentforce",
        jwtClaims: "",
        configDev: tags.join(";"),
        ...(failure
          ? { errMessage: op, errCode: status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0 }
          : { op, feature: "agentforce-messaging" }),
      };
      // Before the first connection there is no session_ended to flush an exit.
      const onUnload = (op === "session_ended" && details.reason === "navigated_away") ||
        (details.outcome === "exited" && !session.started);
      const epoch = consentEpoch;
      void getCore(config).then((enqueue) => {
        if (!enqueue || !trackingAllowed() || epoch !== consentEpoch) return;
        enqueue((log) => {
          if (epoch !== consentEpoch) return;
          // A blocked or discarded start must never leave an orphaned end.
          if (op === "session_ended" && startedEpoch !== epoch) return;
          log(failure, payload);
          if (op === "session_started") startedEpoch = epoch;
        }, onUnload);
      }).catch(() => {});
    } catch {
      // Browser APIs and identity callbacks may be unavailable during teardown.
    }
  }

  // SDK errors can contain shopper text in their message or response body.
  const failure: FailureReporter = (kind, error) => {
    try {
      if (kind === "send_timeout") return emit(kind, {});
      if (kind === "sdk_error") {
        const event = error as { code?: string; recoverable?: boolean } | undefined;
        const code = classifications.code.find((value) => value === event?.code) ?? "unknown";
        return emit(kind, { code, recoverable: event?.recoverable });
      }
      const err = error as { type?: string; statusCode?: number; attemptsMade?: number } | undefined;
      const errType = classifications.errType.find((value) => value === err?.type) ?? "unknown";
      emit(kind, { errType, attempts: err?.attemptsMade }, err?.statusCode);
    } catch {
      // An unreadable error must not replace the original failure.
    }
  };

  const interaction: InteractionReporter = (op, details = {}) => emit(op, details);
  const session = createSessionTelemetry(interaction, widgetScript);
  return {
    enabled,
    session,
    startQuestion(source?: QuestionSource) {
      if (!enabled || !trackingAllowed()) return;
      const epoch = consentEpoch;
      return createQuestion(
        (op, details) => { if (epoch === consentEpoch) interaction(op, details); },
        (kind, error) => { if (epoch === consentEpoch) failure(kind, error); },
        source,
      );
    },
    interaction,
    failure,
  };
}

export type WidgetTelemetry = ReturnType<typeof createWidgetTelemetry>;
