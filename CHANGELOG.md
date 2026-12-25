# Changelog

The release version comes from `package.json`. Keep the newest dated entry first.

## 0.5.7 — 2026-12-23

- Add optional Falcon telemetry for inline widget sessions, connections, suggestions, questions, replies, and failures. Telemetry is disabled by default and tags events with `surface=inline` when enabled.

## 0.5.6 — 2026-12-15

- Add reCAPTCHA v3 support for SCRT2 access-token requests. When `recaptchaSiteKey` is configured (or `recaptcha-site-key` attribute on the custom element), the widget lazy-loads Google reCAPTCHA, obtains a fresh token per request, and includes it as `captchaToken` in the access-token body. Required when the Embedded Service Deployment has reCAPTCHA verification enabled.

## 0.5.5 — 2026-12-10

- Add `suggestion_routing` flag to PLP and SRP inline context in hybrid mode, matching existing PDP hybrid behavior.

## 0.5.4 — 2026-12-03

- Align PLP context payload with cimulate PR #16940: change from `categoryId: { name, value }` to `category: { id, name? }` in both inline context and handoff event data.

## 0.5.3 — 2026-11-24

- Add SRP pills test and update demo page to show all three widget variants (PDP, PLP, SRP) with seeded URL params for local testing.

## 0.5.2 — 2026-11-19

- Render category description in shopper-agent mode (PLP) above question pills.

## 0.5.1 — 2026-11-19

- Add `category-description` attribute and `categoryDescription` config field for rendering category description text above question pills on PLP pages.

## 0.5.0 — 2026-11-19

- Add `search-questions` attribute and `srpQuestions` config field for rendering static opener pills on SRP pages, separate from `category-questions` used on PLP.

## 0.4.0 — 2026-11-17

- Add PLP and SRP page type support for commerce_agent_context in both inline and handoff modes.
- Send category name in handoff event detail for SRP-based context.

## 0.3.0 — 2026-11-13

- Unify hybrid mode shopper-agent redirect with shopper-agent mode, replacing direct Cimulate DOM manipulation with the shared handoff CustomEvent.
- Accept both old (inline_pdp/main_agent) and new (inline/shopper-agent) answerable_by values from BYON.

## 0.2.1 — 2026-11-11

- Require a dated changelog entry matching the package version before CDN publication.
- Run CDN validation on every pull request so the required check can complete for documentation-only changes without requiring a release version bump.

## 0.2.0 — 2026-11-11

- Send commerce_agent_context as StructuredValue instead of TextValue.

## 0.1.0 — 2026-11-11

- Publish the first versioned inline widget UMD through GitHub OIDC/WIF to the Cimulate CDN, with create-only uploads and public SHA-256 verification.
