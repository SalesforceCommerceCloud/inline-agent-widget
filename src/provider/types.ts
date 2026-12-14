import type { Dispatch } from "react";

/**
 * Connection config for the widget. The anonymous SCRT2 / MIAW path uses only
 * the non-secret public identifiers (`scrt2Url`/`orgId`/`esDeveloperName`) — the
 * same values Salesforce's own embedded messaging snippet uses — so there is
 * nothing confidential to ship to the browser.
 */
export interface WidgetConfig {
  /** SCRT2 instance base URL, e.g. "https://xyz.salesforce-scrt.com". */
  scrt2Url: string;
  /** Salesforce Organization ID. */
  orgId: string;
  /** Embedded Service developer name. */
  esDeveloperName: string;
  /** SCRT2 capabilities version for the access-token request. */
  capabilitiesVersion?: string;
  /** Placeholder text for the message input. */
  placeholder?: string;

  /** Header title displayed at the top of the widget. Defaults to "Ask Assistant". */
  headerTitle?: string;

  /**
   * PDP interaction mode. `inline` (default) runs the widget's own SCRT2
   * session and answers inside the widget. `shopper-agent` paints a
   * non-conversational shim (pills + input) and dispatches an
   * `inline-agent-widget:handoff` CustomEvent on the host element when the
   * shopper clicks a pill or submits — SCRT2 is never contacted. The host
   * storefront listens for the event and opens its main Shopper Agent drawer.
   * `hybrid` is reserved for future per-pill routing; for now it falls back
   * to `inline`.
   */
  mode?: "inline" | "shopper-agent" | "hybrid";

  /**
   * Storefront page type the widget is placed on. Determines which context
   * is included in handoff events and which pill source is used.
   * - `"pdp"` (default) — product detail page
   * - `"plp"` — product listing / category page
   * - `"srp"` — search results page
   */
  pageType?: "pdp" | "plp" | "srp";

  /** Category ID for PLP pages (e.g. "mens-clothing-jackets"). */
  categoryId?: string;

  /** Category display name for PLP pages (e.g. "Men's Jackets"). */
  categoryName?: string;

  /** Category description for PLP pages, shown above the question pills. */
  categoryDescription?: string;

  /**
   * Pre-generated opener questions for a category page, analogous to
   * `pdpQuestions` for PDP. Stored on the category object's custom attribute
   * (`c_categoryQuestions`) and passed through by the storefront.
   */
  categoryQuestions?: string[];

  /** Search query string for SRP pages (e.g. "waterproof jackets"). */
  searchQuery?: string;

  /** Static opener questions for SRP pages, rendered as tappable pills. */
  srpQuestions?: string[];

  /**
   * Current PDP product name, used to template the InputBar placeholder as
   * `"Ask me anything about <productName>"`. When unset, the InputBar falls
   * back to `placeholder` (or the generic default). Sourced from SCAPI's
   * `name` field on the Shopper Products response; the PWA Kit / SFRA shim
   * passes it through on PDP mount and updates it on variant / SPA nav.
   * The widget does not read product data itself — it only renders what the
   * host passes.
   */
  productName?: string;

  /**
   * PDP product-context (never shown to the user). The widget derives the
   * current product id from the page URL and attaches the agent's `pdp_inline`
   * external variables to each SCRT2 Send Message request. Shopper text is sent
   * unchanged.
   *
   * `productIdParam` reads a URL query-string parameter (e.g. `"pid"` for the
   * SFRA `Product-Show` controller). `productIdPattern` is a regex matched
   * against the URL path whose first capture group is the id (e.g.
   * `"/product/([^/?#]+)"` for PWA Kit path routes); it is used when
   * `productIdParam` is absent or does not match. If neither resolves an id, the
   * message is sent without PDP context. See `provider/product-context.ts`.
   */
  productIdParam?: string;
  productIdPattern?: string;

  /**
   * Opener questions to render as tappable pills above the input. When set, the
   * widget shows the pills until the shopper asks their first question (typed
   * or by pill click); tapping a pill sends it exactly as if it were typed.
   * On SPA navigation between PDPs the reducer resets the conversation, which
   * naturally re-shows the pills for the new product's list.
   */
  pdpQuestions?: string[];

  /** Pre-warm the SCRT2 handshake when the widget is visible on screen. */
  preWarm?: boolean;

  /**
   * Google reCAPTCHA v3 site key. When set, the widget loads the reCAPTCHA
   * script and obtains a fresh token for each SCRT2 access-token request.
   * Required when the Embedded Service Deployment has reCAPTCHA verification
   * enabled. When omitted, no captchaToken is sent.
   */
  recaptchaSiteKey?: string;

  /** Enable SDK debug logging in the console. */
  enableLogging?: boolean;
  /**
   * Persist the anonymous session (token + conversationId) in `localStorage` so
   * a conversation survives page navigation / reload / browser restart within
   * the same browser. Default **false** (a fresh session per page load).
   *
   * Reuse is bounded solely by the token's own JWT `exp` (the server sets it at
   * mint; typically ~hours). SECURITY: the token is anonymous/unauthenticated
   * (blast radius = the messaging conversation only), but `localStorage` is
   * script-readable and shared across tabs + restarts, so a stored session is
   * reusable for the full token lifetime — on a shared/kiosk device a walk-up
   * user could resume the conversation until the token expires. Prefer leaving
   * this off for shared/kiosk devices. See README.
   */
  persistSession?: boolean;
}

export type ConnectionStatus =
  // Mounted with valid config but no session yet — the token/SSE/conversation
  // handshake is deferred until the user sends their first message. The input
  // is usable in this state.
  | "idle"
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

/**
 * A single-answer model: the widget shows the input and, below it, the agent's
 * response to the most recent question. Asking a new question replaces the
 * previous answer — there is no accumulating transcript.
 */
/**
 * A suggestion chip from the agent, optionally tagged with routing metadata.
 *
 * When the BYON response includes an `items` array with `answerable_by`
 * attributes, each suggestion carries the routing target:
 * - `"inline"` — answerable by the PDP inline widget
 * - `"shopper-agent"` — needs the full shopping assistant (catalog search, cart, etc.)
 *
 * When no `answerable_by` is present (non-PDP flows, or older agent versions),
 * the field is `undefined` and the chip is handled inline as before.
 */
export interface SuggestionItem {
  text: string;
  answerable_by?: "inline" | "shopper-agent";
}

export interface WidgetState {
  status: ConnectionStatus;
  /** The current final agent answer, or null before the first reply. */
  answer: string | null;
  /** Live token-by-token preview of the in-flight answer. */
  streamingText: string;
  agentTyping: boolean;
  error: string | null;
  /** The shopper's last question, displayed as a bubble above the answer. */
  lastQuestion: string | null;
  /** Opener question pills for the current product. Empty when unset. */
  pdpQuestions: string[];
  /** Follow-up suggestions from the agent's latest response. Populated by SET_ANSWER,
   * cleared on ASK_QUESTION and RESET_CONVERSATION. */
  followUpSuggestions: SuggestionItem[];
  /**
   * Questions the shopper has already asked in this PDP session. QuestionPills
   * filters these out so the shopper is never shown a pill they already
   * clicked (addresses "stale pill" concern — the answer is already above).
   * Reset on PDP navigation via RESET_CONVERSATION. On every ASK_QUESTION the
   * question text is appended (deduped); the match in QuestionPills is by
   * exact string equality against pdpQuestions, so a typed free-text question
   * has no effect on the pill shelf. Also filters follow-up suggestions.
   */
  askedQuestions: string[];
}

export type WidgetAction =
  | { type: "SET_STATUS"; status: ConnectionStatus }
  // The user asked a new question — clear the previous response and show that
  // the agent is working on the next one.
  | { type: "ASK_QUESTION"; question: string }
  | { type: "APPEND_STREAMING_TOKEN"; token: string }
  // The final, authoritative answer content for the current question.
  | { type: "SET_ANSWER"; content: string }
  | { type: "SET_AGENT_TYPING"; typing: boolean }
  | { type: "SET_ERROR"; error: string | null; restoreLastQuestion?: boolean }
  | { type: "RESET_CONVERSATION" }
  | { type: "SET_PDP_QUESTIONS"; questions: string[] };

export interface WidgetContextValue {
  state: WidgetState;
  dispatch: Dispatch<WidgetAction>;
  /**
   * Send a user message. Dispatches immediately, then awaits the SCRT2 handshake
   * (shared with any in-flight warm-up) before posting — so a send fired before
   * the connection is ready is effectively queued. Resolves `true` if the
   * message was sent, `false` if it was a no-op (blank text / no client) or the
   * handshake/send failed (an error is dispatched in that case).
   */
  sendMessage: (text: string) => Promise<boolean>;
  /** Kick off the SCRT2 handshake in the background. Idempotent and
   *  fire-and-forget — errors are swallowed (the send path retries). */
  warmUp: () => void;
  config: WidgetConfig;
}
