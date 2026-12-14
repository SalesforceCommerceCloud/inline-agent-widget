import { renderInto, type RenderHandle } from "./render";
import { parsePdpQuestions } from "./provider/pdp-questions";
import type { WidgetConfig } from "./provider/types";

const TAG_NAME = "inline-agent-widget";

const OBSERVED = [
  "scrt2-url",
  "org-id",
  "es-developer-name",
  "capabilities-version",
  "placeholder",
  "header-title",
  "product-id-param",
  "product-id-pattern",
  "pdp-questions",
  "product-name",
  "enable-logging",
  "persist-session",
  "pre-warm",
  "mode",
  "page-type",
  "category-id",
  "category-name",
  "category-questions",
  "category-description",
  "search-questions",
  "search-query",
  "recaptcha-site-key",
] as const;

function readMode(value: string | undefined): WidgetConfig["mode"] {
  if (value === "shopper-agent" || value === "hybrid" || value === "inline") {
    return value;
  }
  return undefined;
}

function readPageType(value: string | undefined): WidgetConfig["pageType"] {
  if (value === "pdp" || value === "plp" || value === "srp") {
    return value;
  }
  return undefined;
}

function readConfig(el: HTMLElement): WidgetConfig {
  const attr = (name: string) => el.getAttribute(name)?.trim() || undefined;
  return {
    scrt2Url: attr("scrt2-url") ?? "",
    orgId: attr("org-id") ?? "",
    esDeveloperName: attr("es-developer-name") ?? "",
    capabilitiesVersion: attr("capabilities-version"),
    placeholder: attr("placeholder"),
    headerTitle: attr("header-title"),
    productIdParam: attr("product-id-param"),
    productIdPattern: attr("product-id-pattern"),
    pdpQuestions: parsePdpQuestions(attr("pdp-questions")),
    productName: attr("product-name"),
    enableLogging: el.hasAttribute("enable-logging"),
    persistSession: el.hasAttribute("persist-session"),
    preWarm: el.hasAttribute("pre-warm"),
    mode: readMode(attr("mode")),
    pageType: readPageType(attr("page-type")),
    categoryId: attr("category-id"),
    categoryName: attr("category-name"),
    categoryDescription: attr("category-description"),
    categoryQuestions: parsePdpQuestions(attr("category-questions")),
    searchQuery: attr("search-query"),
    srpQuestions: parsePdpQuestions(attr("search-questions")),
    recaptchaSiteKey: attr("recaptcha-site-key"),
  };
}


/**
 * <inline-agent-widget> custom element. Renders the chat UI inside an open
 * shadow root so host-page CSS can't bleed in and the widget's CSS can't leak
 * out. Connection config is read from attributes.
 */
export class InlineAgentWidgetElement extends HTMLElement {
  static get observedAttributes(): readonly string[] {
    return OBSERVED;
  }

  private handle: RenderHandle | null = null;

  /** The active SCRT2 conversation ID, or null before the first message is sent. */
  get conversationId(): string | null {
    return this.handle?.conversationId ?? null;
  }

  connectedCallback(): void {
    if (this.handle) return; // guard against double-mount

    const shadow = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    this.handle = renderInto(shadow, readConfig(this), this);
  }

  attributeChangedCallback(): void {
    // Ignore changes until connected (and thus rendered once).
    if (!this.handle) return;
    this.handle.update(readConfig(this));
  }

  disconnectedCallback(): void {
    this.handle?.unmount();
    this.handle = null;
  }
}

/**
 * Register the <inline-agent-widget> custom element. Safe to call multiple
 * times — a duplicate registration is ignored.
 */
export function defineElement(tagName: string = TAG_NAME): void {
  if (typeof customElements === "undefined") return;
  if (customElements.get(tagName)) return;
  customElements.define(tagName, InlineAgentWidgetElement);
}
