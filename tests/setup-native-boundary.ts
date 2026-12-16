/**
 * Platform boundaries the app talks to through Expo native modules.
 * The JS wrappers (expo-secure-store, expo-linking) stay real; only the
 * native module objects those wrappers call are in-memory.
 */
const secureStore = new Map<string, string>();

const boundary = {
  secureStore,
  launchUrl: null as string | null,
  openedUrls: [] as string[],
};

(globalThis as unknown as { __petfolioTestBoundary: typeof boundary }).__petfolioTestBoundary =
  boundary;

const memoryStorage = new Map<string, string>();
const localStorage = {
  getItem(key: string) {
    return memoryStorage.has(key) ? memoryStorage.get(key)! : null;
  },
  setItem(key: string, value: string) {
    memoryStorage.set(key, String(value));
  },
  removeItem(key: string) {
    memoryStorage.delete(key);
  },
  clear() {
    memoryStorage.clear();
  },
  key(index: number) {
    return Array.from(memoryStorage.keys())[index] ?? null;
  },
  get length() {
    return memoryStorage.size;
  },
};

Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { localStorage },
});
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: localStorage,
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

(globalThis as unknown as { expo: unknown }).expo = {
  modules: {
    ExpoSecureStore: {
      AFTER_FIRST_UNLOCK: 0,
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
      ALWAYS: 2,
      WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 3,
      ALWAYS_THIS_DEVICE_ONLY: 4,
      WHEN_UNLOCKED: 5,
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
      async setValueWithKeyAsync(value: string, key: string) {
        secureStore.set(key, value);
      },
      async getValueWithKeyAsync(key: string) {
        return secureStore.get(key) ?? null;
      },
      async deleteValueWithKeyAsync(key: string) {
        secureStore.delete(key);
      },
      setValueWithKeySync(value: string, key: string) {
        secureStore.set(key, value);
      },
      getValueWithKeySync(key: string) {
        return secureStore.get(key) ?? null;
      },
      canUseBiometricAuthentication() {
        return false;
      },
    },
    ExponentConstants: {
      executionEnvironment: "bare",
      appOwnership: null,
      manifest: {
        name: "Petfolio",
        slug: "petfolio",
        scheme: "manus20260126013713",
      },
    },
    ExpoLinking: {
      getLinkingURL() {
        return boundary.launchUrl;
      },
      addListener() {
        return { remove() {} };
      },
      removeListeners() {},
    },
  },
};

export {};
