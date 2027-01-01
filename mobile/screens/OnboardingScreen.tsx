import React, { useState } from "react";
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Alert, ActivityIndicator, Linking,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { supabase } from "../lib/supabase";
import { useTheme } from "../lib/theme";
import { useAppLanguage } from "../lib/useAppLanguage";
import { TERMS_VERSION, recordConsent, recordSignupSource, subscribeDigest, OnboardingState } from "../lib/onboarding";

import { sourceCopy, sourceOptions } from "../lib/i18n-source";

const TERMS_URL = "https://freesurf.tools/terms";
const PRIVACY_URL = "https://freesurf.tools/privacy";
const AI_URL = "https://freesurf.tools/ai-processing";
const DIGEST_URL = "https://feedfree.tech";

export default function OnboardingScreen({
  initial,
  onDone,
}: {
  initial: OnboardingState;
  onDone: () => void;
}) {
  const { colors } = useTheme();
  const { T, lang } = useAppLanguage();
  const insets = useSafeAreaInsets();
  const [terms, setTerms] = useState(initial.terms);
  const [digest, setDigest] = useState(initial.digest);
  // New accounts only: "How did you find us?" comes before the terms, and is saved with them.
  const [sourceDone, setSourceDone] = useState(initial.terms);
  const [source, setSource] = useState("");
  const [agreeChecked, setAgreeChecked] = useState(false);
  const [loading, setLoading] = useState(false);
  // Set after subscribing: shows the "confirm your email" page before the app opens.
  const [confirmEmail, setConfirmEmail] = useState("");

  const link = (url: string, label: string) => (
    <Text style={{ color: colors.brand, textDecorationLine: "underline" }} onPress={() => Linking.openURL(url)}>{label}</Text>
  );
  const box = (on: boolean) => (
    <Text style={{ color: on ? colors.brand : colors.textMuted, fontWeight: "700", fontSize: 18 }}>{on ? "☑" : "☐"}</Text>
  );

  async function acceptTerms() {
    if (!agreeChecked || loading) return;
    setLoading(true);
    try {
      const { data } = await supabase.auth.getSession();
      const uid = data.session?.user?.id;
      if (!uid) throw new Error("No active session");
      await recordConsent(uid, "terms", TERMS_VERSION);
      recordSignupSource(source);
      setTerms(true);
    } catch (e: any) {
      Alert.alert(T.error_title, e?.message || T.error_message);
    } finally {
      setLoading(false);
    }
  }

  async function finish() {
    if (loading) return;
    setLoading(true);
    try {
      const { data } = await supabase.auth.getSession();
      const uid = data.session?.user?.id;
      const email = data.session?.user?.email || "";
      if (!uid) throw new Error("No active session");

      if (!initial.digest) await recordConsent(uid, "onboarding_digest", digest ? "accepted" : "declined");

      if (digest && email && !initial.digest) {
        if ((await subscribeDigest(email)) === "sent") { setConfirmEmail(email); return; }
      }

      onDone();
    } catch (e: any) {
      Alert.alert(T.error_title, e?.message || T.error_message);
    } finally {
      setLoading(false);
    }
  }

  function remindLater() {
    if (!loading) onDone();
  }

  if (!sourceDone) {
    const copy = sourceCopy[lang] || sourceCopy.en;
    return (
      <ScrollView
        contentContainerStyle={[styles.inner, { backgroundColor: colors.bg, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 40 }]}
      >
        <Text style={[styles.title, { color: colors.text }]}>{copy.title}</Text>
        <Text style={[styles.subtitle, { color: colors.textMuted }]}>{copy.question}</Text>
        <View style={styles.sourceGrid}>
          {sourceOptions(copy).map((o) => (
            <TouchableOpacity
              key={o.value}
              accessibilityRole="button"
              style={[styles.sourceBtn, { backgroundColor: colors.surface, borderColor: colors.border }]}
              onPress={() => { setSource(o.value); setSourceDone(true); }}
            >
              <Text style={{ color: colors.text, fontSize: 14, textAlign: "center" }}>{o.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </ScrollView>
    );
  }

  if (confirmEmail) {
    return (
      <ScrollView
        contentContainerStyle={[styles.inner, { backgroundColor: colors.bg, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 40 }]}
      >
        <Text style={[styles.title, { color: colors.text }]}>{T.confirm_title}</Text>
        <Text style={[styles.subtitle, { color: colors.textMuted }]}>{T.confirm_subtitle}</Text>
        <Text style={[styles.intro, { color: colors.text }]}>{T.confirm_sent.replace("{{email}}", confirmEmail)}</Text>
        <Text style={[styles.hint, { color: colors.textMuted }]}>{T.confirm_hint}</Text>
        <TouchableOpacity style={[styles.btn, { backgroundColor: colors.brand, marginTop: 12 }]} onPress={onDone}>
          <Text style={styles.btnText}>{T.confirm_continue}</Text>
        </TouchableOpacity>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={[styles.inner, { backgroundColor: colors.bg, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 40 }]}
    >
      <Text style={[styles.title, { color: colors.text }]}>{terms ? T.almost_there : T.welcome}</Text>
      <Text style={[styles.subtitle, { color: colors.textMuted }]}>{terms ? T.step2 : T.step1}</Text>

      {!terms ? (
        <>
          <TouchableOpacity onPress={() => setAgreeChecked(!agreeChecked)} style={styles.checkRow}>
            {box(agreeChecked)}
            <Text style={{ color: colors.text, fontSize: 14, flex: 1 }}>
              {T.agree_to_terms} {link(TERMS_URL, T.terms)}, {link(PRIVACY_URL, T.privacy_policy)}, {link(AI_URL, T.ai_processing)}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.btn, { backgroundColor: colors.brand, marginTop: 12, opacity: agreeChecked && !loading ? 1 : 0.5 }]}
            onPress={acceptTerms}
            disabled={!agreeChecked || loading}
          >
            {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{T.accept_terms}</Text>}
          </TouchableOpacity>
        </>
      ) : (
        <>
          <Text style={[styles.intro, { color: colors.text }]}>{T.onboarding_intro}</Text>
          <TouchableOpacity onPress={() => setDigest(!digest)} style={styles.checkRow}>
            {box(digest)}
            <Text style={{ color: colors.text, fontSize: 14, flex: 1 }}>{link(DIGEST_URL, T.subscribe_digest)}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.btn, { backgroundColor: colors.brand, marginTop: 12 }]} onPress={finish} disabled={loading}>
            {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{T.finish}</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={remindLater} disabled={loading}>
            <Text style={[styles.switch, { color: colors.brand }]}>{T.remind_later}</Text>
          </TouchableOpacity>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  inner: { paddingHorizontal: 28, flexGrow: 1, justifyContent: "center" },
  title: { fontSize: 28, fontWeight: "700", textAlign: "center", marginBottom: 6 },
  subtitle: { fontSize: 15, textAlign: "center", marginBottom: 28 },
  intro: { fontSize: 15, lineHeight: 22, marginBottom: 18 },
  hint: { fontSize: 14, lineHeight: 20, marginBottom: 12 },
  checkRow: { flexDirection: "row", gap: 10, alignItems: "flex-start", marginBottom: 16 },
  btn: { borderRadius: 10, padding: 15, alignItems: "center", marginBottom: 16 },
  btnText: { color: "#fff", fontSize: 16, fontWeight: "600" },
  sourceGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 16 },
  sourceBtn: { flexBasis: "47%", flexGrow: 1, borderWidth: 1, borderRadius: 10, paddingVertical: 13, paddingHorizontal: 8, justifyContent: "center" },
  switch: { textAlign: "center", fontSize: 14 },
});