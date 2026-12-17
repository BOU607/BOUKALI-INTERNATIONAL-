import "next-auth";

declare module "next-auth" {
  interface User {
    id?: string;
    role?: "admin" | "seller";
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
  }
}
