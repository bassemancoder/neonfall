/// <reference types="vite/client" />

/** Short git SHA of the build, replaced at compile time. */
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly NEONFALL_E2E_CONTROL: boolean;
  readonly VITE_AUTH_SERVER_URL?: string;
  /** Base URL of the room server. Falls back to localhost during development. */
  readonly VITE_SERVER_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
