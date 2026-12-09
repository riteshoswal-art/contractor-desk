"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  adminConfigured,
  createSession,
  destroySession,
  passwordMatches,
} from "@/lib/admin-auth";
import { clientIp, createRateLimiter } from "@/lib/http";

const tooManyAttempts = createRateLimiter(5, 10 * 60 * 1000); // 5 per 10 minutes, per address
// Wrong passwords from ALL addresses together (per server instance), so a
// guesser spreading tries over many addresses is still slowed right down.
const tooManyFailures = createRateLimiter(50, 60 * 60 * 1000); // 50 per hour
let loginPausedUntil = 0; // after that many failures, every login waits 15 minutes

export type LoginState = { error: string } | null;

export async function login(
  _previous: LoginState,
  formData: FormData,
): Promise<LoginState> {
  if (!adminConfigured()) {
    return { error: "Admin login is not set up on this server." };
  }
  const requestHeaders = await headers();
  if (Date.now() < loginPausedUntil || tooManyAttempts(clientIp(requestHeaders))) {
    return { error: "Too many attempts. Please wait a few minutes." };
  }

  const password = formData.get("password");
  if (typeof password !== "string" || !passwordMatches(password)) {
    if (tooManyFailures("all-callers")) {
      loginPausedUntil = Date.now() + 15 * 60 * 1000;
      console.error("[admin] login_paused_after_many_failures");
    }
    return { error: "Incorrect password." };
  }
  await createSession();
  redirect("/admin/requests");
}

export async function logout(): Promise<void> {
  await destroySession();
  redirect("/admin/login");
}
