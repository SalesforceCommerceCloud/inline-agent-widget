import { useEffect, useRef } from "react";
import type { WidgetTelemetry } from "./o11y";

export function useSuggestionTelemetry(
  telemetry: WidgetTelemetry,
  kind: "starter" | "followup",
  count: number,
  group: readonly unknown[],
) {
  const listRef = useRef<HTMLUListElement>(null);
  const shown = useRef<{ telemetry: WidgetTelemetry; group: readonly unknown[] } | null>(null);

  useEffect(() => {
    const list = listRef.current;
    if (!telemetry.enabled || !list || !count || typeof IntersectionObserver === "undefined") return;

    // Attribute updates can recreate the same opener strings. Follow-ups are
    // objects from a particular answer, so a new answer gets a new impression.
    const previous = shown.current;
    if (
      previous?.telemetry === telemetry &&
      previous.group.length === group.length &&
      group.every((item, i) => item === previous.group[i])
    ) return;

    let active = true;
    let observer: IntersectionObserver;
    const stop = () => {
      if (!active) return;
      active = false;
      try {
        observer.disconnect();
      } catch {
        // Ignore teardown failures from host-provided observers.
      }
    };

    try {
      observer = new IntersectionObserver((entries) => {
        if (!active || !entries.some((entry) => entry.isIntersecting)) return;
        stop();
        shown.current = { telemetry, group };
        telemetry.interaction("suggestions_shown", { kind, count });
      });
      observer.observe(list);
    } catch {
      // A blocked observer must not affect the pills or their click handlers.
      return;
    }
    return stop;
  }, [telemetry, kind, count, group]);

  function clicked(index: number) {
    telemetry.interaction("suggestion_clicked", { kind, count, position: index + 1 });
  }

  return { listRef, clicked };
}
