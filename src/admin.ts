import type { Env } from "./types";

export function requireAdmin(request: Request, env: Pick<Env, "ADMIN_TOKEN">): boolean {
  // Without a configured token the expected header would be "Bearer undefined"
  // (or "Bearer "), which anyone can send. Fail closed instead.
  const token = env.ADMIN_TOKEN;
  if (typeof token !== "string" || !token.trim()) return false;
  const auth = request.headers.get("authorization") ?? "";
  return auth === `Bearer ${token}`;
}
