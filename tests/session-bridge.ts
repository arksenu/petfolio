import type { User } from "../drizzle/schema";

type Listener = () => void;

export const authListeners = new Set<Listener>();

export let bearerToken: string | null = null;

export let authUser: {
  id: number;
  openId: string;
  name: string | null;
  email: string | null;
  loginMethod: string | null;
  lastSignedIn: Date;
} | null = null;

export function setClientSession(user: User | null, token: string | null) {
  authUser = user
    ? {
        id: user.id,
        openId: user.openId,
        name: user.name,
        email: user.email,
        loginMethod: user.loginMethod,
        lastSignedIn: user.lastSignedIn,
      }
    : null;
  bearerToken = token;
  for (const listener of authListeners) listener();
}

export async function cloudCallerFor(user: {
  openId: string;
  name: string | null;
}) {
  const { sdk } = await import("../server/_core/sdk");
  const { appRouter } = await import("../server/routers");
  const previous = bearerToken;
  bearerToken = await sdk.createSessionToken(user.openId, {
    name: user.name ?? user.openId,
  });
  try {
    const ctx = await callerContext();
    return appRouter.createCaller(ctx);
  } finally {
    bearerToken = previous;
  }
}

export async function callerContext() {
  const { createContext } = await import("../server/_core/context");
  if (!bearerToken) {
    throw new Error("No session");
  }
  return createContext({
    req: {
      headers: { authorization: `Bearer ${bearerToken}` },
      protocol: "https",
      hostname: "localhost",
    } as never,
    res: {
      clearCookie() {},
      cookie() {},
    } as never,
  });
}
