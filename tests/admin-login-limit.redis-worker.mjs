import { consumeAdminLoginAttempt } from "../lib/admin-login-limit.ts";

process.on("message", async (message) => {
  let checks = 0;
  const results = await Promise.all(message.attempts.map((attempt) => consumeAdminLoginAttempt({
    submittedEmail: attempt.email,
    submittedPassword: attempt.password,
    headers: attempt.headers,
    env: process.env,
    verify: async (submitted) => {
      checks += 1;
      if (attempt.holdMs) {
        process.send({ id: message.id, reserved: true });
        await new Promise((resolve) => setTimeout(resolve, attempt.holdMs));
      }
      return submitted === message.password;
    },
    timingPad: async () => {
      checks += 1;
    },
  })));
  process.send({ id: message.id, results, checks });
});
