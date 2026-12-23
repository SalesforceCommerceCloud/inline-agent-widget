import { vi } from "vitest";

export function installMockTelemetry() {
  const cookieStore = new EventTarget();
  vi.stubGlobal("cookieStore", cookieStore);
  const log = vi.fn();
  const upload = vi.fn();
  const sdk = {
    registerInstrumentedApp: vi.fn(() => ({
      disableBuffering: vi.fn(),
      registerLogCollector: vi.fn(),
      log,
    })),
    CoreCollector: class { upload = upload; },
    interactionEventSchema: "interaction",
    failureEventSchema: "failure",
  };
  vi.stubEnv("VITE_O11Y_ENABLED", "true");
  vi.stubEnv("VITE_O11Y_API_KEY", "test-key");
  vi.stubEnv("VITE_O11Y_ENDPOINT", "https://example.test/telemetry");
  vi.stubGlobal("InlineAgentO11ySdk", sdk);
  return { sdk, log, upload, cookieStore };
}
