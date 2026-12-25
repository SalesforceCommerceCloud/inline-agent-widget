import type { InteractionReporter } from "./o11y";

export function now() {
  try {
    return performance.now();
  } catch {
    return NaN; // Non-finite measurements are omitted by the reporter.
  }
}

const evaluatedAt = now();

function scriptFetchMs(script: HTMLScriptElement | null) {
  try {
    if (!script?.src) return null;
    const entry = performance.getEntriesByName(script.src, "resource").at(-1) as PerformanceResourceTiming | undefined;
    return entry ? Math.round(entry.responseEnd - entry.startTime) : null;
  } catch {
    return null;
  }
}

export function createSessionTelemetry(report: InteractionReporter, script: HTMLScriptElement | null) {
  const mountedAt = now();
  let started = false;
  let ended = false;
  let handshakeAt: number | null = null;
  let recoveryAt: number | null = null;
  let attempts = 0;
  let lastMessageAt: number | null = null;

  return {
    get started() { return started; },

    connecting() {
      handshakeAt = now();
      recoveryAt = null;
    },

    reconnecting(attempt: number) {
      recoveryAt ??= now();
      attempts = attempt;
    },

    connected() {
      if (ended || (started && handshakeAt === null && recoveryAt === null)) return;
      const at = now();
      if (!started) {
        started = true;
        report("session_started", {
          evalAtMs: Math.round(evaluatedAt),
          mountMs: Math.round(mountedAt - evaluatedAt),
          readyMs: Math.round(at - evaluatedAt),
          scriptFetchMs: scriptFetchMs(script),
        });
      }
      if (recoveryAt !== null) {
        report("reconnect_succeeded", { recoverMs: Math.round(at - recoveryAt), attempts });
      } else {
        report("connect_succeeded", { connectMs: handshakeAt === null ? null : Math.round(at - handshakeAt) });
      }
      handshakeAt = recoveryAt = null;
    },

    message(timestamp: string | number) {
      // SCRT2 can send ISO dates or epoch milliseconds. Replays may arrive out of order.
      if (typeof timestamp !== "number" && typeof timestamp !== "string") return;
      const at = typeof timestamp === "number" || /^\d+$/.test(timestamp)
        ? Number(timestamp)
        : Date.parse(timestamp);
      if (Number.isFinite(at)) lastMessageAt = Math.max(lastMessageAt ?? at, at);
    },

    end(reason: "navigated_away" | "unmounted") {
      if (!started || ended) return;
      ended = true;
      report("session_ended", {
        reason,
        durationMs: Math.round(now() - mountedAt),
        idleMs: lastMessageAt === null ? null : Math.max(0, Date.now() - lastMessageAt),
      });
    },
  };
}
