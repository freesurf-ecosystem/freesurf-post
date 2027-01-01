import { Platform } from "react-native";
import { supabase } from "./supabase";

// Terms version recorded on acceptance. Keep in sync with the web dashboard.
export const TERMS_VERSION = "2026.09.17";

export type OnboardingState = {
  terms: boolean;   // Terms & Privacy accepted (blocking)
  digest: boolean;  // FeedFree Digest decision recorded (accepted or declined)
};

export function onboardingComplete(s: OnboardingState): boolean {
  return s.terms && s.digest;
}

// Reads the user's own consents rows (RLS: auth.uid() = user_id) and derives
// which of the two onboarding prompts have been answered.
export async function loadOnboardingState(userId: string): Promise<OnboardingState> {
  const state: OnboardingState = { terms: false, digest: false };
  try {
    const { data, error } = await supabase.from("consents").select("type").eq("user_id", userId);
    if (error) { console.error("[onboarding] load failed:", error.message); return state; }
    for (const row of data || []) {
      if (row.type === "terms") state.terms = true;
      else if (row.type === "onboarding_digest") state.digest = true;
    }
  } catch (e: any) {
    console.error("[onboarding] load threw:", e?.message || e);
  }
  return state;
}

export async function recordConsent(userId: string, type: string, version: string): Promise<void> {
  const { error } = await supabase.from("consents").insert({ user_id: userId, type, version });
  if (error) throw error;
}

// FeedFree Digest — same edge function the web login uses.
// "sent" = they still need to confirm by email, "confirmed" = already on the list, "failed" = no email went out.
export type DigestSignup = "sent" | "confirmed" | "failed";

export async function subscribeDigest(email: string): Promise<DigestSignup> {
  try {
    const { data, error } = await supabase.functions.invoke("feedfree-create-signup", {
      body: { email, topics: [] },
    });
    if (error || !data?.ok) { console.warn("[onboarding] digest signup failed"); return "failed"; }
    return data.status === "confirmed_existing" ? "confirmed" : "sent";
  } catch (e: any) {
    console.warn("[onboarding] digest signup threw:", e?.message || e);
    return "failed";
  }
}

// "How did you find us?" Adds to monthly counts only; the server keeps no per-account answer.
// Best-effort: never blocks getting into the app.
export async function recordSignupSource(answer: string): Promise<void> {
  try {
    const { error } = await supabase.rpc("record_post_signup_source", {
      p_answer: answer || null,
      p_referrer: `${Platform.OS}-app`, // tells app sign-ups apart from website ones
      p_ref: null,
      p_landing: null,
    });
    if (error) console.warn("[onboarding] signup source not saved:", error.message);
  } catch (e: any) {
    console.warn("[onboarding] signup source threw:", e?.message || e);
  }
}
