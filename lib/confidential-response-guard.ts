import { applyConfidentialCacheHeaders, isConfidentialRequest } from "./confidential-cache";

type ResponsePrototype = {
  setHeader(name: string, value: HeaderValue): unknown;
  appendHeader?(name: string, value: string | readonly string[]): unknown;
  writeHead(...args: unknown[]): unknown;
  end(...args: unknown[]): unknown;
  headersSent?: boolean;
  req?: { url?: string; method?: string };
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
    const result = originalSetHeader.call(this, name, value);
    reapply(this, originalSetHeader);
    return result;
  };

  if (typeof originalAppendHeader === "function") {
    prototype.appendHeader = function appendConfidentialHeader(this: GuardedResponse, name: string, value: string | readonly string[]) {
      const result = originalAppendHeader.call(this, name, value);
      reapply(this, originalSetHeader);
      return result;
    };
  }

  prototype.writeHead = function writeConfidentialHead(this: GuardedResponse, ...args: unknown[]) {
    const result = originalWriteHead.apply(this, args);
    reapply(this, originalSetHeader);
    return result;
  };

  prototype.end = function endConfidentialResponse(this: GuardedResponse, ...args: unknown[]) {
    reapply(this, originalSetHeader);
    return originalEnd.apply(this, args);
  };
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
