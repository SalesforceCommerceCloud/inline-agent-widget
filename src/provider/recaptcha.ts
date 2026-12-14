interface RecaptchaApi {
  ready: (callback: () => void) => void;
  render: (container: HTMLElement, options: { sitekey: string; size: "invisible" }) => number;
  execute: (clientId: number, options: { action: string }) => PromiseLike<string>;
}

type RecaptchaWindow = Window & {
  grecaptcha?: Partial<RecaptchaApi>;
  __inlineAgentRecaptchaV3?: Promise<RecaptchaApi>;
};

const TIMEOUT_MS = 10_000;
const clients = new Map<string, number>();

function withTimeout<T>(operation: PromiseLike<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), TIMEOUT_MS);
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

function loadRecaptcha(): Promise<RecaptchaApi> {
  const page: RecaptchaWindow = window;
  if (page.__inlineAgentRecaptchaV3) return page.__inlineAgentRecaptchaV3;

  const script = document.createElement("script");
  script.src = "https://www.google.com/recaptcha/api.js?render=explicit";
  script.async = true;

  const loaded = new Promise<RecaptchaApi>((resolve, reject) => {
    const ready = () => {
      const api = page.grecaptcha;
      if (typeof api?.ready !== "function") {
        reject(new Error("reCAPTCHA is unavailable"));
        return;
      }
      api.ready(() => {
        if (typeof api.render === "function" && typeof api.execute === "function") {
          resolve(api as RecaptchaApi);
        } else {
          reject(new Error("reCAPTCHA is unavailable"));
        }
      });
    };

    if (page.grecaptcha?.ready && page.grecaptcha.render && page.grecaptcha.execute) {
      ready();
    } else {
      script.onload = ready;
      script.onerror = () => reject(new Error("The reCAPTCHA script could not load"));
      document.head.appendChild(script);
    }
  });

  page.__inlineAgentRecaptchaV3 = withTimeout(loaded, "reCAPTCHA did not load in time").catch(
    (err) => {
      script.remove();
      delete page.__inlineAgentRecaptchaV3;
      throw err;
    },
  );
  return page.__inlineAgentRecaptchaV3;
}

export function createCaptchaTokenProvider(
  siteKey?: string,
): (() => Promise<string>) | undefined {
  const key = siteKey?.trim();
  if (!key) return undefined;

  return async () => {
    const api = await loadRecaptcha();
    let clientId = clients.get(key);
    if (clientId === undefined) {
      const container = document.createElement("div");
      document.body.appendChild(container);
      try {
        clientId = api.render(container, { sitekey: key, size: "invisible" });
        clients.set(key, clientId);
      } catch (err) {
        container.remove();
        throw err;
      }
    }
    return withTimeout(
      api.execute(clientId, { action: "messaging_connect" }),
      "reCAPTCHA verification timed out",
    );
  };
}
