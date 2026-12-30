// Calling Meta's Graph API. No database here.
import { chunk } from "../../db";
import type { Platform } from "../rules";

const VERSION = "v27.0";
const GRAPH_URL = `https://graph.facebook.com/${VERSION}`;
export const DIALOG_URL = `https://www.facebook.com/${VERSION}/dialog/oauth`;
const TIMEOUT_MS = 120_000;
const TOKEN_REJECTED = 190;
// "Unknown error" and "service unavailable": the call may still have gone through.
const UNCLEAR_CODES = new Set([1, 2]);

/** `unclear` means Meta gave no usable answer, so the call may have gone through. */
export class MetaError extends Error {
  constructor(
    readonly kind: "signed_out" | "refused" | "unclear",
    message: string,
  ) {
    super(message);
  }
}

export type Params = Record<string, string>;
type GraphError = { message?: string; error_user_msg?: string; code?: number };
/** An account to call as. */
export type Target = { platform: Platform; external_id: string; name: string; token: string };

function errorFrom(error: GraphError): MetaError {
  const message = error.error_user_msg || error.message || "Meta refused the request";
  if (error.code === TOKEN_REJECTED) return new MetaError("signed_out", message);
  return new MetaError(UNCLEAR_CODES.has(error.code ?? 0) ? "unclear" : "refused", message);
}

export async function call<T>(method: "GET" | "POST", path: string, params: Params): Promise<T> {
  const query = new URLSearchParams(params);
  let data: T & { error?: GraphError };
  try {
    const response = await fetch(method === "GET" ? `${GRAPH_URL}${path}?${query}` : `${GRAPH_URL}${path}`, {
      method,
      body: method === "POST" ? query : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = (await response.json()) as T & { error?: GraphError };
  } catch {
    throw new MetaError("unclear", "Meta didn't answer");
  }
  if (data?.error) throw errorFrom(data.error);
  return data;
}

export const get = <T>(target: Target, path: string, params: Params = {}) => call<T>("GET", path, { ...params, access_token: target.token });
export const post = <T>(target: Target, path: string, params: Params) => call<T>("POST", path, { ...params, access_token: target.token });

/** Many reads in one request, answered in order; one that Meta refuses comes back null. */
export async function getMany<T>(target: Target, reads: { path: string; params: Params }[]): Promise<(T | null)[]> {
  const out: (T | null)[] = [];
  for (const part of chunk(reads, 50)) {
    const replies = await post<({ code: number; body: string } | null)[]>(target, "/", {
      batch: JSON.stringify(part.map(({ path, params }) => ({ method: "GET", relative_url: `${path}?${new URLSearchParams(params)}` }))),
      include_headers: "false",
    });
    for (const reply of replies) {
      const data = reply ? (JSON.parse(reply.body) as T & { error?: GraphError }) : null;
      if (data?.error?.code === TOKEN_REJECTED) throw errorFrom(data.error);
      if (data?.error) console.warn("[social] Meta refused a read", data.error.message);
      out.push(data && !data.error ? data : null);
    }
  }
  return out;
}

/** Runs a step before the one that publishes: if it gets no answer, nothing has gone out. */
export async function preparing<T>(step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (error) {
    if (error instanceof MetaError && error.kind === "unclear") throw new MetaError("refused", `${error.message}. Nothing was posted`);
    throw error;
  }
}
