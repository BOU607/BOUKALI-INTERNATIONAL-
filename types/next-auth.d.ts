import "next-auth";

declare module "next-auth" {
  interface User {
    id?: string;
    role?: "admin" | "seller";
    /** Authenticator generation copied into the JWT. It is not a secret. */
    mfaEpoch?: number;
    /** How the administrator proved the second factor. It is not copied to the browser session. */
    amr?: "pwd" | "pwd+otp" | "pwd+recovery";
  }
  interface Session {
    user: User;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id?: string;
    role?: "admin" | "seller";
    /** Original sign-in time in unix seconds. Session refreshes must not change it. */
    loginAt?: number;
    /** Last protected page or API request, in unix seconds. Background session reads do not change it. */
    lastActive?: number;
    /** Server registry id. Not a credential. */
    sid?: string;
    /** Authenticator generation required after MFA activation. Absent on password-only tokens. */
    mfaEpoch?: number;
    /** Second factor used at sign-in. Seller tokens do not have this claim. */
    amr?: "pwd" | "pwd+otp" | "pwd+recovery";
  }
}
