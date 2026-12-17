export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const http = await import(/* webpackIgnore: true */ "http");
  const { installConfidentialResponseGuard } = await import("@/lib/confidential-response-guard");
  installConfidentialResponseGuard(http.ServerResponse);
}
