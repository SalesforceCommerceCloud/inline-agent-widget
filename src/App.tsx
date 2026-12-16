import { useCallback, useEffect, useRef } from "react";
import { WidgetProvider } from "./provider/WidgetProvider";
import { InputBar } from "./components/InputBar";
import { QuestionPills } from "./components/QuestionPills";
import { Response } from "./components/Response";
import { SparkleIcon } from "./components/icons";
import { useWidget } from "./provider/context";
import { ShopperAgentShim } from "./ShopperAgentShim";
import type { WidgetConfig } from "./provider/types";

export function App({
  config,
  hostElement,
  conversationIdRef,
}: {
  config: WidgetConfig;
  hostElement?: HTMLElement;
  conversationIdRef?: { current: string | null };
}) {
  if (config.mode === "shopper-agent") {
    return <ShopperAgentShim config={config} hostElement={hostElement} />;
  }

  return (
    <WidgetProvider config={config} hostElement={hostElement} conversationIdRef={conversationIdRef}>
      <WidgetShell />
    </WidgetProvider>
  );
}

function WidgetShell() {
  const { warmUp, config } = useWidget();
  const widgetRef = useRef<HTMLDivElement>(null);
  const warmedRef = useRef(false);

  const triggerWarmUp = useCallback(() => {
    if (warmedRef.current) return;
    warmedRef.current = true;
    warmUp();
  }, [warmUp]);

  const preWarm = config.preWarm ?? false;

  // Reset the once-flag when connection-defining config changes so a new
  // client/manager gets pre-warmed after an attribute swap.
  useEffect(() => {
    warmedRef.current = false;
  }, [config.scrt2Url, config.orgId, config.esDeveloperName]);

  // Viewport trigger: IntersectionObserver at 50% threshold.
  useEffect(() => {
    if (!preWarm) return;
    const el = widgetRef.current;
    if (!el || warmedRef.current) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        // Guard ratio directly: `threshold` only controls which crossings fire,
        // not the initial entry — it can be `isIntersecting:true` with ratio < 0.5.
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          triggerWarmUp();
          observer.disconnect();
        }
      },
      { threshold: 0.5 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [preWarm, triggerWarmUp]);

  return (
    <div className="widget" ref={widgetRef}>
      <header className="widget-header">
        <div className="widget-header-brand">
          <span className="header-icon-wrap">
            <SparkleIcon />
          </span>
          <h2 className="widget-header-title">{config.headerTitle ?? "Ask Assistant"}</h2>
        </div>
        <span className="widget-badge">New</span>
      </header>
      <InputBar />
      <Response />
      <QuestionPills />
    </div>
  );
}
