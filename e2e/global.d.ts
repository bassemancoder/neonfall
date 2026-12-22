import type { TestHook } from '../packages/web/src/app/testing/testHook';

declare global {
  interface Window {
    __neonfall?: TestHook;
  }
}
