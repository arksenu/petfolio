type AuthOpener = (...args: unknown[]) => Promise<{ type: string; url?: string }>;

function opener(): AuthOpener {
  const g = globalThis as { __openAuthSessionAsync?: AuthOpener };
  return (
    g.__openAuthSessionAsync ??
    (async () => ({ type: "cancel" }))
  );
}

export async function openAuthSessionAsync(...args: unknown[]) {
  return opener()(...args);
}

export function dismissAuthSession() {}

export function maybeCompleteAuthSession() {
  return { type: "success" };
}

export function openBrowserAsync() {
  return Promise.resolve({ type: "cancel" });
}

export function dismissBrowser() {}
