/**
 * Enforced document policy for the production server.
 * A fresh nonce is created per request with Web Crypto's CSPRNG.
 * Development keeps unsafe-eval because the Next.js dev server needs it.
 */

export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function sharedDirectives(): string[] {
  return [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: https: blob:",
    "connect-src 'self' https://api.stripe.com https://*.stripe.com",
    "frame-src https://js.stripe.com https://hooks.stripe.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
}

/** Production script-src: nonce and strict-dynamic, without unsafe-inline or unsafe-eval. */
export function contentSecurityPolicy(nonce: string): string {
  return [
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    ...sharedDirectives(),
  ].join("; ");
}

/** Next.js development still compiles with eval. This policy is not used by next start. */
export function developmentContentSecurityPolicy(): string {
  return [
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    ...sharedDirectives(),
  ].join("; ");
}
