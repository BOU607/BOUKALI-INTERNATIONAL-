import { applyConfidentialCacheHeaders, isConfidentialRequest } from "./confidential-cache";
import { isSessionCookieName } from "./session-cookie";
import { backgroundSessionRequest, sessionEnforced } from "./session-policy";

type ResponsePrototype = {
  setHeader(name: string, value: HeaderValue): unknown;
  appendHeader?(name: string, value: string | readonly string[]): unknown;
  removeHeader?(name: string): unknown;
  writeHead(...args: unknown[]): unknown;
  end(...args: unknown[]): unknown;
  headersSent?: boolean;
  req?: { url?: string; method?: string; headers?: Record<string, string | string[] | undefined> };
  getHeader(name: string): HeaderValue | undefined;
};

type HeaderValue = string | number | readonly string[];

type GuardedResponse = ResponsePrototype;

const installed = Symbol.for("miaha.confidential-response-guard");

/**
 * Next.js replaces Vary while rendering and, in development, replaces Cache-Control
 * with its own no-store value. Reapply the application headers after those writes.
 */
export function installConfidentialResponseGuard(ServerResponse: { prototype: ResponsePrototype }): void {
  const prototype = ServerResponse.prototype as ResponsePrototype & { [installed]?: true };
  if (prototype[installed]) return;
  prototype[installed] = true;

  const originalSetHeader = prototype.setHeader;
  const originalAppendHeader = prototype.appendHeader;
  const originalWriteHead = prototype.writeHead;
  const originalEnd = prototype.end;

  prototype.setHeader = function setConfidentialHeader(this: GuardedResponse, name: string, value: HeaderValue) {
    const filtered = filterBackgroundSessionCookies(this, name, value);
    if (filtered === undefined) {
      this.removeHeader?.("set-cookie");
      reapply(this, originalSetHeader);
      return undefined;
    }
    const result = originalSetHeader.call(this, name, filtered);
    reapply(this, originalSetHeader);
    return result;
  };

  if (typeof originalAppendHeader === "function") {
    prototype.appendHeader = function appendConfidentialHeader(this: GuardedResponse, name: string, value: string | readonly string[]) {
      if (name.toLowerCase() === "set-cookie" && backgroundResponse(this) && [value].flat().every((cookie) => sessionCookieHeader(String(cookie)))) {
        return undefined;
      }
      const result = originalAppendHeader.call(this, name, value);
      reapply(this, originalSetHeader);
      return result;
    };
  }

  prototype.writeHead = function writeConfidentialHead(this: GuardedResponse, ...args: unknown[]) {
    stripBackgroundSessionCookies(this, originalSetHeader);
    const result = originalWriteHead.apply(this, args);
    reapply(this, originalSetHeader);
    return result;
  };

  prototype.end = function endConfidentialResponse(this: GuardedResponse, ...args: unknown[]) {
    stripBackgroundSessionCookies(this, originalSetHeader);
    reapply(this, originalSetHeader);
    return originalEnd.apply(this, args);
  };
}

function headerValue(headers: Record<string, string | string[] | undefined> | undefined, name: string): string | null {
  if (!headers) return null;
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(", ");
  return value ?? null;
}

function backgroundResponse(res: GuardedResponse): boolean {
  if (!sessionEnforced(process.env)) return false;
  const request = res.req;
  if (!request) return false;
  return backgroundSessionRequest({
    url: request.url,
    method: request.method,
    headers: { get: (name) => headerValue(request.headers, name) },
  });
}

function sessionCookieHeader(value: string): boolean {
  return isSessionCookieName(value.split("=", 1)[0]?.trim() ?? "", process.env);
}

function filterBackgroundSessionCookies(res: GuardedResponse, name: string, value: HeaderValue): HeaderValue | undefined {
  if (!backgroundResponse(res) || name.toLowerCase() !== "set-cookie") return value;
  const list = (Array.isArray(value) ? value : [value]).map(String).filter((cookie) => !sessionCookieHeader(cookie));
  return list.length === 0 ? undefined : list;
}

function stripBackgroundSessionCookies(res: GuardedResponse, setHeader: ResponsePrototype["setHeader"]): void {
  if (res.headersSent || !backgroundResponse(res)) return;
  const current = res.getHeader("set-cookie");
  if (current === undefined) return;
  const kept = (Array.isArray(current) ? current : [current]).map(String).filter((cookie) => !sessionCookieHeader(cookie));
  if (kept.length === 0) res.removeHeader?.("set-cookie");
  else setHeader.call(res, "set-cookie", kept);
}

function reapply(res: GuardedResponse, setHeader: ResponsePrototype["setHeader"]): void {
  if (res.headersSent) return;
  const request = res.req;
  if (!isConfidentialRequest(request?.url, request?.method)) return;
  const headers = {
    get(name: string) {
      const current = res.getHeader(name);
      if (Array.isArray(current)) return current.join(", ");
      return current === undefined ? null : String(current);
    },
    set(name: string, value: string) {
      setHeader.call(res, name, value);
    },
  };
  applyConfidentialCacheHeaders(headers);
}
