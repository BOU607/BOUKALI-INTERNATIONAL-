import { randomUUID } from "crypto";
import type { NextAuthOptions } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import { encode, type JWT } from "next-auth/jwt";
import { compare } from "bcryptjs";
import { verifyAdminPassword } from "./admin-password";
import { consumeAdminLoginAttempt } from "./admin-login-limit";
import { consumeAdminSecondFactor, administratorEpochAllowed, readAdminMfaSnapshot } from "./admin-totp";
import { readAdminCredentialVersion } from "./admin-credential";
import { getSellerByEmail, getSellerById } from "./sellers-persist";
import { authorizeToken } from "./session-access";
import { encodeCappedSession } from "./session-cookie";
import { assessSession, limitsForRole, nowSeconds, sessionEnforced, type SessionRole } from "./session-policy";
import { accountKey, registerSession, revokeSession } from "./session-registry";

export const authOptions: NextAuthOptions = {
  secret: process.env.NEXTAUTH_SECRET,
  providers: [
    CredentialsProvider({
      id: "admin",
      name: "Admin",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
        code: { label: "Authenticator code", type: "text" },
      },
      async authorize(credentials, req) {
        const email = process.env.ADMIN_EMAIL?.trim();
        const issued: { current: { generation: number | null; amr: "pwd" | "pwd+otp" | "pwd+recovery" } | null } = { current: null };
        const accepted = await consumeAdminLoginAttempt({
          submittedEmail: credentials?.email,
          submittedPassword: credentials?.password,
          headers: req?.headers,
          env: process.env,
          verify: async (password, env) => {
            const snapshot = await readAdminMfaSnapshot(env);
            if (snapshot.unavailable) return false;
            return verifyAdminPassword(password, env);
          },
          finish: async () => {
            const result = await consumeAdminSecondFactor(credentials?.code);
            if (!result.ok) return false;
            issued.current = { generation: result.generation, amr: result.amr };
            return true;
          },
        });
        if (!accepted || !email || !issued.current) return null;
        return {
          id: "1",
          email,
          name: "Admin",
          role: "admin" as const,
          mfaEpoch: issued.current.generation ?? undefined,
          amr: issued.current.amr,
        };
      },
    }),
    CredentialsProvider({
      id: "seller",
      name: "Seller",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        const inputEmail = credentials?.email?.trim().toLowerCase() ?? "";
        const inputPassword = (credentials?.password ?? "").trim();
        if (!inputEmail || !inputPassword) return null;
        const seller = await getSellerByEmail(inputEmail);
        if (!seller || seller.status !== "approved") return null;
        const ok = await compare(inputPassword, seller.passwordHash);
        if (!ok) return null;
        return { id: seller.id, email: seller.email, name: seller.name, role: "seller" as const };
      },
    }),
  ],
  session: { strategy: "jwt", maxAge: configuredSessionMaxAge() },
  jwt: {
    async encode(params) {
      if (!sessionEnforced(process.env)) return encode(params);
      return encodeCappedSession(params, process.env);
    },
  },
  pages: { signIn: "/admin/login", error: "/admin/login" },
  events: {
    async signOut(message) {
      if (!sessionEnforced(process.env)) return;
      const sid = "token" in message ? message.token?.sid : undefined;
      if (typeof sid !== "string" || !sid) return;
      await revokeSession(sid);
    },
  },
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.role = user.role;
        if (user.role === "admin") {
          token.mfaEpoch = user.mfaEpoch;
          token.amr = user.amr;
          if (!(await administratorEpochAllowed(token))) throw new Error("SessionExpired");
        }
        if (sessionEnforced(process.env)) {
          const role = sessionRole(user.role);
          const id = user.id?.trim();
          if (!role || !id) throw new Error("SessionExpired");
          const now = nowSeconds();
          const sid = randomUUID();
          token.sid = sid;
          token.loginAt = now;
          token.lastActive = now;
          token.role = role;
          token.id = id;
          const limits = limitsForRole(role, process.env);
          const credentialVersion = role === "admin" ? await readAdminCredentialVersion() : null;
          if (role === "admin" && !credentialVersion) throw new Error("SessionExpired");
          const registered = await registerSession({
            sid,
            accountId: accountKey(role, id),
            role,
            loginAt: now,
            expiresAt: now + limits.absoluteSeconds,
            revokedAt: 0,
            credentialVersion,
          });
          if (role === "seller") {
            const seller = await getSellerById(id);
            if (!seller || seller.status !== "approved") {
              await revokeSession(registered.sid).catch(() => undefined);
              throw new Error("SessionExpired");
            }
          }
          if (role === "admin") {
            const latest = await readAdminCredentialVersion();
            if (latest !== credentialVersion) {
              await revokeSession(registered.sid).catch(() => undefined);
              throw new Error("SessionExpired");
            }
          }
        }
        return token;
      }
      if (token.role === "admin" && !(await administratorEpochAllowed(token))) throw new Error("SessionExpired");
      if (!sessionEnforced(process.env)) return token;
      const verdict = assessSession(claimsFrom(token), nowSeconds(), process.env);
      if (!verdict.ok) throw new Error("SessionExpired");
      const access = await authorizeToken(token);
      if (!access.ok) throw new Error("SessionExpired");
      return token;
    },
    session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.role = token.role as "admin" | "seller";
      }
      return session;
    },
  },
};

function claimsFrom(token: JWT) {
  return { role: token.role, loginAt: token.loginAt, lastActive: token.lastActive };
}

function sessionRole(role: string | undefined): SessionRole | null {
  return role === "admin" || role === "seller" ? role : null;
}

function configuredSessionMaxAge(): number {
  if (!sessionEnforced(process.env)) return 24 * 60 * 60;
  const admin = limitsForRole("admin", process.env).absoluteSeconds;
  const seller = limitsForRole("seller", process.env).absoluteSeconds;
  return Math.max(admin, seller);
}
