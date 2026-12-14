// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCaptchaTokenProvider } from "../../src/provider/recaptcha";

type RecaptchaWindow = Window & {
  grecaptcha?: {
    ready: (cb: () => void) => void;
    render: (container: HTMLElement, opts: { sitekey: string; size: string }) => number;
    execute: (clientId: number, opts: { action: string }) => Promise<string>;
  };
  __inlineAgentRecaptchaV3?: Promise<unknown>;
};

let appendedScripts: HTMLScriptElement[];

beforeEach(() => {
  appendedScripts = [];
  // Intercept script injection so we can trigger onload manually.
  vi.spyOn(document.head, "appendChild").mockImplementation((node) => {
    if (node instanceof HTMLScriptElement) appendedScripts.push(node);
    return node;
  });
  vi.spyOn(document.body, "appendChild").mockImplementation((node) => node);
});

afterEach(() => {
  vi.restoreAllMocks();
  const page = window as RecaptchaWindow;
  delete page.grecaptcha;
  delete page.__inlineAgentRecaptchaV3;
});

function installFakeRecaptcha(token = "fake-token") {
  const page = window as RecaptchaWindow;
  page.grecaptcha = {
    ready: (cb) => cb(),
    render: vi.fn(() => 42),
    execute: vi.fn(() => Promise.resolve(token)),
  };
}

describe("createCaptchaTokenProvider", () => {
  it("returns undefined when siteKey is not provided", () => {
    expect(createCaptchaTokenProvider()).toBeUndefined();
    expect(createCaptchaTokenProvider("")).toBeUndefined();
    expect(createCaptchaTokenProvider("  ")).toBeUndefined();
  });

  it("returns a function when a valid siteKey is provided", () => {
    const provider = createCaptchaTokenProvider("test-site-key");
    expect(typeof provider).toBe("function");
  });

  it("loads the reCAPTCHA script and returns a token", async () => {
    const provider = createCaptchaTokenProvider("test-site-key")!;

    // Simulate the script loading and grecaptcha becoming available.
    installFakeRecaptcha("my-captcha-token");
    const promise = provider();
    // Trigger the onload for the injected script.
    appendedScripts[0]?.onload?.(new Event("load"));

    const token = await promise;
    expect(token).toBe("my-captcha-token");

    const page = window as RecaptchaWindow;
    expect(page.grecaptcha!.render).toHaveBeenCalledWith(
      expect.any(HTMLDivElement),
      { sitekey: "test-site-key", size: "invisible" },
    );
    expect(page.grecaptcha!.execute).toHaveBeenCalledWith(42, {
      action: "messaging_connect",
    });
  });

  it("reuses the same render client on subsequent calls", async () => {
    installFakeRecaptcha("token-1");
    const page = window as RecaptchaWindow;

    const provider = createCaptchaTokenProvider("reuse-key")!;

    // First call: triggers render.
    const p1 = provider();
    appendedScripts[0]?.onload?.(new Event("load"));
    await p1;
    expect(page.grecaptcha!.render).toHaveBeenCalledTimes(1);

    // Second call: reuses existing client, no second render.
    (page.grecaptcha!.execute as ReturnType<typeof vi.fn>).mockResolvedValueOnce("token-2");
    const token2 = await provider();
    expect(token2).toBe("token-2");
    expect(page.grecaptcha!.render).toHaveBeenCalledTimes(1);
  });

  it("rejects when the reCAPTCHA script fails to load", async () => {
    const provider = createCaptchaTokenProvider("fail-key")!;
    const promise = provider();
    appendedScripts[0]?.onerror?.(new Event("error"));

    await expect(promise).rejects.toThrow(/could not load/i);
  });

  it("rejects when reCAPTCHA is unavailable after script loads", async () => {
    const provider = createCaptchaTokenProvider("bad-api-key")!;
    // Script loads, but grecaptcha is not set.
    const promise = provider();
    appendedScripts[0]?.onload?.(new Event("load"));

    await expect(promise).rejects.toThrow(/unavailable/i);
  });
});
