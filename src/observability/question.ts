import type { FailureReporter, InteractionReporter, QuestionOutcome, QuestionSource } from "./o11y";
import { now } from "./session";

// Match the main widget's deadline without cancelling the inline request.
const SEND_COMPLETION_TIMEOUT_MS = 10_000;

export type QuestionAttempt = ReturnType<typeof createQuestion>;

export function createQuestion(report: InteractionReporter, failure: FailureReporter, source?: QuestionSource) {
  let questionId: string;

  function attemptIds() {
    try {
      questionId ??= crypto.randomUUID();
      return { questionId, attemptId: crypto.randomUUID() };
    } catch {
      // Reply timing can still be reported without question identifiers.
      return undefined;
    }
  }

  // An automatic retry keeps the shopper's question but starts a new clock.
  function startAttempt() {
    try {
      const submittedAt = now();
      const ids = attemptIds();
      let sentAt: number | undefined;
      let delivery: "pending" | "acknowledged" | "closed" = "pending";
      let outcome: QuestionOutcome | undefined;
      let messageId: string | undefined;
      let echoed = false;
      let firstTokenAt: number | undefined;
      let interrupted = false;
      let replyRole: string | undefined;
      const timer = setTimeout(() => finish("timeout"), SEND_COMPLETION_TIMEOUT_MS);

      function finish(result: QuestionOutcome, error?: unknown) {
        // A timeout settles the outcome, but the POST may still succeed before exit.
        if (delivery === "pending" && (result === "exited" || result === "error")) delivery = "closed";
        if (outcome) return;
        outcome = result;
        clearTimeout(timer);
        // Handshake failures and SDK events are reported at their source.
        if (result === "timeout") failure("send_timeout");
        if (result === "error" && sentAt !== undefined && error !== undefined) failure("send_failed", error);
        if (!ids) return;
        report("question_outcome", {
          ...ids,
          outcome,
          sent: delivery === "acknowledged" || result === "answered",
          elapsedMs: Math.round(now() - submittedAt),
          ...(interrupted && { interrupted: true }),
        });
      }

      return {
        retry: startAttempt,
        finish,
        sending(id: string) {
          messageId = id;
          sentAt = now();
        },
        sent(productIdSent: boolean) {
          if (!ids || sentAt === undefined || delivery !== "pending") return;
          delivery = "acknowledged";
          const acknowledgedAt = now();
          report("question_sent", {
            ...ids,
            sendMs: Math.round(acknowledgedAt - submittedAt),
            networkMs: Math.round(acknowledgedAt - sentAt),
            productIdSent,
            source,
          });
          if (replyRole === "Agent") finish("human_handoff");
        },
        echo(id: string) {
          echoed = id === messageId;
        },
        token() {
          if (echoed) firstTokenAt ??= now();
        },
        reconnecting() {
          if (firstTokenAt !== undefined) interrupted = true;
        },
        reply(role: string) {
          // The UI's echo cutoff can still belong to the previous question.
          if (!echoed || sentAt === undefined || replyRole !== undefined) return;
          if (outcome && outcome !== "timeout") return;
          replyRole = role;
          if (role === "Agent") {
            if (delivery === "acknowledged") finish("human_handoff");
            return;
          }

          report("agent_replied", {
            responseMs: Math.round(now() - sentAt),
            firstTokenMs: firstTokenAt === undefined ? null : Math.round(firstTokenAt - sentAt),
            streamed: firstTokenAt !== undefined,
            ...(ids && {
              ...ids,
              preSendMs: Math.round(sentAt - submittedAt),
              late: outcome === "timeout",
            }),
          });
          finish("answered");
        },
      };
    } catch {
      // A telemetry failure must not block the send or its retry.
      return undefined;
    }
  }

  return startAttempt();
}
