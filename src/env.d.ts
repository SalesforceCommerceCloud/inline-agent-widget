/// <reference types="vite/client" />

declare module "*.css?inline" {
  const css: string;
  export default css;
}

interface ImportMetaEnv {
  readonly VITE_O11Y_ENABLED?: string;
  readonly VITE_O11Y_API_KEY?: string;
  readonly VITE_O11Y_ENDPOINT?: string;
}
