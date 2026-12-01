import React, { useState, useEffect, useCallback } from "react";
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet,
  ScrollView, Alert, ActivityIndicator, Image, Pressable, Modal,
  KeyboardAvoidingView, Platform,
} from "react-native";
import { useNavigation, useRoute, useFocusEffect } from "@react-navigation/native";
import type { RouteProp } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as ImagePicker from "expo-image-picker";
import { ImagePlus, X, Users, Check, ChevronLeft, ChevronRight } from "lucide-react-native";
import type { RootStackParamList } from "../App";
import { useTheme } from "../lib/theme";
import { useAppLanguage } from "../lib/useAppLanguage";
import { FloatingMenuButton } from "../components/Menu";
import { listTeams, listAccounts, publishPost, schedulePost, saveDraft, uploadMedia, type Team, type PlatformTargets, type Account } from "../lib/api";

type Nav = NativeStackNavigationProp<RootStackParamList>;
type ComposeRoute = RouteProp<RootStackParamList, "Compose">;

const PLATFORMS = [
  { key: "bluesky", name: "Bluesky" },
  { key: "x", name: "X" },
  { key: "linkedin", name: "LinkedIn" },
  { key: "facebook", name: "Facebook" },
  { key: "instagram", name: "Instagram" },
  { key: "threads", name: "Threads" },
  { key: "tiktok", name: "TikTok" },
  { key: "youtube", name: "YouTube" },
  { key: "pinterest", name: "Pinterest" },
  { key: "slack", name: "Slack" },
  { key: "discord", name: "Discord" },
  { key: "reddit", name: "Reddit", soon: true },
  { key: "google_business", name: "Google Business", soon: true },
];

const CHANNEL_PLATFORMS = new Set(["linkedin", "facebook", "youtube"]);

// Platforms that support an AI-generated disclosure label (matches the web app).
const AI_DISCLOSURE_PLATFORMS = new Set(["x", "tiktok", "instagram", "pinterest"]);

const TARGETS: Record<string, { labelKey: string; placeholder: string }> = {
  discord: { labelKey: "discord_channel", placeholder: "e.g. 123456789012345678" },
  slack: { labelKey: "slack_channel", placeholder: "e.g. C0123ABCDEF" },
  pinterest: { labelKey: "pinterest_board", placeholder: "e.g. My Board" },
  reddit: { labelKey: "subreddit", placeholder: "e.g. r/example" },
};

const CHAR_LIMIT = 5000;
const MAX_MEDIA = 10;

// Platforms with strict character limits for a single post (used for the
// character counter and pre-post warnings). Omitted platforms fall back to
// the global CHAR_LIMIT above.
const CHAR_LIMITS: Record<string, number> = {
  bluesky: 300,
  threads: 500,
  x: 280,
  instagram: 2200,
  linkedin: 3000,
  tiktok: 2200,
};

function platformName(key: string): string {
  return PLATFORMS.find((p) => p.key === key)?.name || key;
}

const TIMEZONES = [
  "UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Anchorage", "America/Phoenix", "Pacific/Honolulu", "Europe/London", "Europe/Paris",
  "Europe/Berlin", "Europe/Madrid", "Europe/Rome", "Europe/Amsterdam", "Europe/Stockholm",
  "Europe/Warsaw", "Europe/Istanbul", "Europe/Moscow", "Asia/Dubai", "Asia/Karachi",
  "Asia/Kolkata", "Asia/Bangkok", "Asia/Singapore", "Asia/Hong_Kong", "Asia/Shanghai",
  "Asia/Tokyo", "Asia/Seoul", "Australia/Sydney", "Australia/Melbourne", "Pacific/Auckland",
  "Africa/Cairo", "Africa/Johannesburg", "America/Sao_Paulo", "America/Mexico_City",
  "America/Toronto", "America/Vancouver",
];

function defaultTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function tzOffsetMs(date: Date, tz: string): number {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(date).map((x) => [x.type, x.value])
    );
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second) - date.getTime();
  } catch { return 0; }
}

function wallClockToUTC(wallStr: string, tz: string): Date {
  const target = new Date(`${wallStr}:00Z`);
  let d = target;
  for (let i = 0; i < 3; i++) d = new Date(target.getTime() - tzOffsetMs(d, tz));
  return d;
}

function maskDate(v: string): string {
  const d = v.replace(/\D/g, "").slice(0, 8);
  if (d.length <= 4) return d;
  if (d.length <= 6) return `${d.slice(0, 4)}-${d.slice(4)}`;
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`;
}

function maskTime12(v: string): string {
  const t = v.replace(/\D/g, "").slice(0, 4);
  if (t.length <= 1) return t;
  const two = Number(t.slice(0, 2));
  if (t.length === 2) return two > 12 ? `${t.slice(0, 1)}:${t.slice(1)}` : t;
  if (t.length === 3) return two > 12 ? `${t.slice(0, 1)}:${t.slice(1)}` : `${t.slice(0, 2)}:${t.slice(2)}`;
  return two > 12 ? `${t.slice(0, 1)}:${t.slice(1, 3)}` : `${t.slice(0, 2)}:${t.slice(2)}`;
}

function to12h(t24: string): string {
  const [h, m] = t24.split(":").map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")}`;
}

function to24h(t12: string, ampm: string): string {
  const [h, m] = t12.split(":").map(Number);
  let hh = (h || 0) % 12;
  if (ampm === "PM") hh += 12;
  return `${String(hh).padStart(2, "0")}:${String(m || 0).padStart(2, "0")}`;
}

function nowInTz(tz: string): { date: string; time: string } {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date()).map((x) => [x.type, x.value])
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  } catch {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}:${p(d.getMinutes())}` };
  }
}

function roundUp5Min(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const total = h * 60 + m;
  const next = Math.ceil((total + 1) / 5) * 5;
  const nh = Math.floor(next / 60) % 24, nm = next % 60;
  return `${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}`;
}

function hasLink(text: string): boolean {
  if (!text) return false;
  return /(https?:\/\/\S+|www\.\S+|\w+\.\w+)/i.test(text);
}

type MediaItem = { uri: string; name: string; mime: string; kind: "image" | "video"; uploadId?: string };

export default function ComposeScreen() {
  const { colors } = useTheme();
  const { T } = useAppLanguage();
  const insets = useSafeAreaInsets();
  const nav = useNavigation<Nav>();
  const route = useRoute<ComposeRoute>();

  const [text, setText] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set(["bluesky"]));
  const [teams, setTeams] = useState<Team[]>([]);
  const [teamId, setTeamId] = useState<string>("");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [scheduleDate, setScheduleDate] = useState("");
  const [time12, setTime12] = useState("");
  const [ampm, setAmpm] = useState("AM");
  const [scheduleTouched, setScheduleTouched] = useState(false);
  const [targetPlatform, setTargetPlatform] = useState("");
  const [targetValue, setTargetValue] = useState("");
  const [selectedTz, setSelectedTz] = useState("UTC");
  const [tzOpen, setTzOpen] = useState(false);
  const [aiGenerated, setAiGenerated] = useState(false);
  const [firstComment, setFirstComment] = useState("");

  function prefillSchedule(tz: string) {
    const now = nowInTz(tz);
    const t24 = roundUp5Min(now.time);
    setScheduleDate(now.date);
    setTime12(to12h(t24));
    setAmpm(Number(t24.split(":")[0]) >= 12 ? "PM" : "AM");
    setScheduleTouched(false);
  }

  useEffect(() => {
    AsyncStorage.getItem("freesurf-post-tz")
      .then((saved) => {
        const tz = TIMEZONES.includes(saved as string) ? (saved as string) : defaultTz();
        setSelectedTz(tz);
        prefillSchedule(tz);
      })
      .catch(() => { prefillSchedule(defaultTz()); });
  }, []);

  useEffect(() => {
    AsyncStorage.setItem("freesurf-post-tz", selectedTz).catch(() => {});
  }, [selectedTz]);

  useFocusEffect(useCallback(() => { loadTeams(); }, []));

  useEffect(() => {
    const p = route.params;
    if (p?.draftText) {
      setText(p.draftText);
      if (p.draftPlatforms?.length) setSelected(new Set(p.draftPlatforms));
    }
  }, [route.params]);

  useEffect(() => {
    const needTarget = Array.from(selected).find((p) => TARGETS[p]);
    setTargetPlatform(needTarget || "");
    if (!needTarget) setTargetValue("");
  }, [selected]);

  useEffect(() => {
    if (teamId) loadAccounts();
  }, [teamId]);

  useEffect(() => {
    if (!accountsLoaded) return;
    const connected = new Set(accounts.map((a) => a.platform));
    setSelected((prev) => {
      const next = new Set([...prev].filter((p) => connected.has(p)));
      return next.size === prev.size ? prev : next;
    });
  }, [accounts, accountsLoaded]);

  async function loadTeams() {
    try {
      const t = await listTeams();
      setTeams(t);
      if (t.length) {
        const active = t.find((x) => x.id === teamId) || t.find((x) => x.is_active) || t[0];
        setTeamId(active.id);
      }
    } catch {}
  }

  async function loadAccounts() {
    try { setAccounts(await listAccounts(teamId || undefined)); }
    catch { setAccounts([]); }
    finally { setAccountsLoaded(true); }
  }

  function accountLabel(key: string): string {
    const acc = accounts.find((a) => a.platform === key);
    if (!acc) return "";
    // For page-based platforms (Facebook/LinkedIn/YouTube) show the human page
    // name chosen in Accounts instead of the raw account id/handle.
    if (CHANNEL_PLATFORMS.has(key)) {
      const ch = (acc.channels || []).find(
        (c: any) => c.id === acc.selectedChannelId || c.externalId === acc.selectedChannelId
      );
      if (ch?.name) return ch.name;
    }
    return acc.handle ? `@${acc.handle}` : (acc.label || "");
  }

  function isConnected(key: string): boolean {
    return accounts.some((a) => a.platform === key);
  }

  function toggle(p: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(p) ? next.delete(p) : next.add(p);
      return next;
    });
  }

  function targets(): PlatformTargets {
    return targetPlatform && targetValue.trim() ? { [targetPlatform]: targetValue.trim() } : {};
  }

  function platformOptions(): Record<string, Record<string, unknown>> | undefined {
    if (!aiGenerated) return undefined;
    const opts: Record<string, Record<string, unknown>> = {};
    for (const p of selected) {
      if (AI_DISCLOSURE_PLATFORMS.has(p)) opts[p] = { isAiGenerated: true };
    }
    return Object.keys(opts).length ? opts : undefined;
  }

  async function pickMedia() {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: true,
      selectionLimit: MAX_MEDIA - media.length,
      quality: 0.9,
    });
    if (res.canceled) return;
    const items: MediaItem[] = res.assets.map((a) => ({
      uri: a.uri,
      name: a.fileName || `image-${Date.now()}.jpg`,
      mime: a.mimeType || "image/jpeg",
      kind: (a.type === "video" ? "video" : "image") as MediaItem["kind"],
    }));
    setMedia((prev) => [...prev, ...items].slice(0, MAX_MEDIA));
  }

  function removeMedia(idx: number) {
    setMedia((prev) => prev.filter((_, i) => i !== idx));
  }

  function moveMedia(idx: number, dir: -1 | 1) {
    setMedia((prev) => {
      const next = [...prev];
      const target = idx + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  }

  function buildScheduledAt(): string | null {
    const date = scheduleDate.trim(), time = to24h(time12, ampm).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { Alert.alert(T.error_title, T.enter_date); return null; }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { Alert.alert(T.error_title, T.enter_valid_time); return null; }
    const dt = wallClockToUTC(`${date}T${time}`, selectedTz);
    if (Number.isNaN(dt.getTime())) { Alert.alert(T.error_title, T.invalid_datetime); return null; }
    if (dt.getTime() <= Date.now()) { Alert.alert(T.error_title, T.past_time); return null; }
    return dt.toISOString();
  }

  async function post() {
    if (!text.trim() && media.length === 0) return;
    if (selected.size === 0) { Alert.alert(T.error_title, T.select_platform); return; }
    setLoading(true);
    try {
      // Upload any attached media first (scoped to the selected team), then send
      // the ordered upload refs so the server can build carousels.
      const refs: { uploadId: string; kind: "image" | "video"; mime: string }[] = [];
      for (const m of media) {
        const uploadId = m.uploadId || await uploadMedia(m.uri, m.name, m.mime, teamId || undefined);
        refs.push({ uploadId, kind: m.kind, mime: m.mime });
      }
      const mediaUrls = refs.map((r) => r.uploadId);

      const willSchedule = !!(scheduleDate.trim() && scheduleTime.trim());
      const body = { platforms: Array.from(selected), text: text.trim(), teamId: teamId || undefined, mediaUrls: mediaUrls.length ? mediaUrls : undefined, media: refs.length ? refs : undefined, platformTargets: targets(), platformOptions: platformOptions(), firstComment: firstComment.trim() || undefined };

      if (willSchedule) {
        const scheduledAt = buildScheduledAt();
        if (!scheduledAt) return;
        await schedulePost({ ...body, scheduledAt } as any);
        Alert.alert(T.scheduled_bang, `${T.post_scheduled_for} ${new Date(scheduledAt).toLocaleString()}.`);
      } else {
        const result = await publishPost(body as any);
        const results = result?.results || [];
        const ok = results.filter((r: any) => r.success).length;
        const failed = results.length - ok;
        const msg = failed
          ? T.posted_partial.replace("{{ok}}", String(ok)).replace("{{failed}}", String(failed))
          : T.posted_ok.replace("{{count}}", String(ok));
        Alert.alert(T.posted, msg);
      }
      reset();
    } catch (e: any) {
      Alert.alert(T.error_title, e?.message || T.request_failed);
    } finally {
      setLoading(false);
    }
  }

  function reset() {
    setText("");
    setSelected(new Set(["bluesky"]));
    setTargetValue("");
    setMedia([]);
    setAiGenerated(false);
    setFirstComment("");
    prefillSchedule(selectedTz);
  }

  async function saveCurrentDraft() {
    if (!text.trim()) { Alert.alert(T.draft, T.add_content_draft); return; }
    try {
      await saveDraft(text.trim(), Array.from(selected));
      Alert.alert(T.saved, T.draft_saved);
    } catch (e: any) {
      Alert.alert(T.error_title, e?.message || T.could_not_save_draft);
    }
  }

  const len = text.length;
  const canPost = len > 0 || media.length > 0;
  const mediaWarnings = (() => {
    const warnings: string[] = [];
    const count = media.length;
    const videos = media.filter((m) => m.kind === "video").length;
    const images = count - videos;
    const has = (key: string) => selected.has(key);
    const fill = (tpl: string, vars: Record<string, string | number>) =>
      Object.entries(vars).reduce(
        (s, [k, v]) => s.replace(new RegExp(`\\{\\{${k}\\}\\}`, "g"), String(v)),
        tpl
      );
    if (count) {
      const names = has("x") && has("bluesky") ? "X + Bluesky" : has("x") ? "X" : has("bluesky") ? "Bluesky" : "";
      if (names && count > 4) warnings.push(fill(T.warn_limit, { names, count }));
      else if (names && videos > 1) warnings.push(fill(T.warn_one_video, { names, count: videos }));
      if (has("instagram") && count > 10) warnings.push(T.warn_instagram);
      if (has("tiktok")) {
        if (count > 10) warnings.push(T.warn_tiktok_photos);
        if (videos > 1) warnings.push(T.warn_tiktok_one_video);
        if (images > 0 && videos > 0) warnings.push(T.warn_tiktok_no_mix);
        if (videos === 0 && media.some((m) => m.mime && !/^image\/(jpe?g|webp)$/i.test(m.mime))) {
          warnings.push(T.warn_tiktok_formats);
        }
      }
      if (has("facebook")) {
        if (count > 10) warnings.push(T.warn_facebook_photos);
        if (videos > 1) warnings.push(T.warn_facebook_one_video);
        if (images > 0 && videos > 0) warnings.push(T.warn_facebook_no_mix);
      }
      if (has("threads")) {
        if (count > 10) warnings.push(T.warn_threads_photos);
        if (videos > 1) warnings.push(T.warn_threads_one_video);
        if (images > 0 && videos > 0) warnings.push(T.warn_threads_no_mix);
      }
      if (has("pinterest") && count > 1) warnings.push(T.warn_pinterest_one);
      if (has("youtube") && count > 1) warnings.push(T.warn_youtube_one);
    }
    if (!text.trim()) {
      const required = ["linkedin", "youtube", "reddit", "google_business"]
        .filter((p) => selected.has(p))
        .map((p) => (p === "google_business" ? "Google Business" : p.charAt(0).toUpperCase() + p.slice(1)));
      if (required.length) warnings.push(fill(T.warn_require_text, { names: required.join(", ") }));
    }
    for (const p of selected) {
      const limit = CHAR_LIMITS[p];
      if (limit && len > limit) {
        warnings.push(fill(T.warn_chars, { names: platformName(p), limit, count: len }));
      }
    }
    return warnings;
  })();
  const activeCharLimits = Array.from(selected)
    .map((p) => CHAR_LIMITS[p])
    .filter((n): n is number => typeof n === "number");
  const charLimit = activeCharLimits.length ? Math.min(...activeCharLimits) : CHAR_LIMIT;
  const needTarget = Array.from(selected).find((p) => TARGETS[p]);
  const scheduleTime = to24h(time12, ampm);
  const willSchedule = scheduleTouched && !!(scheduleDate.trim() && scheduleTime.trim());

  return (
    <View style={[styles.screen, { backgroundColor: colors.bg }]}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} style={styles.screen}>
        <ScrollView style={styles.container} contentContainerStyle={[styles.content, { paddingTop: insets.top + 16 }]}
          keyboardShouldPersistTaps="handled">
        <Text style={[styles.label, { color: colors.textMuted }]}>{T.team}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.teamRow}>
          {teams.length === 0 && <Text style={{ color: colors.textMuted, fontSize: 13 }}>{T.no_teams_yet}</Text>}
          {teams.map((t) => (
            <TouchableOpacity key={t.id} style={[styles.teamChip, { borderColor: colors.border, backgroundColor: colors.surface }, teamId === t.id && { borderColor: colors.brand, backgroundColor: colors.brandSoft }]}
              onPress={() => setTeamId(t.id)}>
              <Text style={[styles.teamChipText, { color: teamId === t.id ? colors.brand : colors.textSecondary }]}>{t.label}</Text>
              {t.is_active && <Text style={[styles.activeBadge, { color: colors.textMuted }]}>{T.default_label}</Text>}
            </TouchableOpacity>
          ))}
        </ScrollView>

        <TextInput style={[styles.textarea, { backgroundColor: colors.surface, borderColor: colors.border, color: colors.text }]}
          placeholder={T.what_s_on_your_mind} placeholderTextColor={colors.textMuted} value={text} onChangeText={setText}
          multiline maxLength={CHAR_LIMIT} textAlignVertical="top" />

        {hasLink(text) && (
          <View style={[styles.linkWarning, { borderColor: colors.warning, backgroundColor: "rgba(217,119,6,0.12)" }]}>
            <Text style={[styles.linkWarningText, { color: colors.warning }]}>{T.contains_link_warning}</Text>
          </View>
        )}

        <Text style={[styles.label, { color: colors.textMuted }]}>{T.first_comment}</Text>
        <TextInput style={[styles.firstCommentInput, { backgroundColor: colors.surface, borderColor: colors.border, color: colors.text }]}
          placeholder={T.posted_right_after} placeholderTextColor={colors.textMuted}
          value={firstComment} onChangeText={setFirstComment} multiline maxLength={10000} textAlignVertical="top" />

        <Text style={[styles.label, { color: colors.textMuted }]}>{T.media}</Text>
        <View style={styles.mediaRow}>
          {media.map((m, i) => (
            <View key={m.uri + i} style={[styles.mediaThumbWrap, { borderColor: colors.border }]}>
              <Image source={{ uri: m.uri }} style={styles.mediaThumb} />
              <Pressable style={styles.mediaRemove} onPress={() => removeMedia(i)} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
                <X size={14} color="#fff" />
              </Pressable>
              {media.length > 1 && (
                <View style={styles.mediaMoveRow}>
                  <Pressable style={[styles.mediaMove, i === 0 && styles.mediaMoveDisabled]} onPress={() => moveMedia(i, -1)} disabled={i === 0}>
                    <ChevronLeft size={14} color="#fff" />
                  </Pressable>
                  <Pressable style={[styles.mediaMove, i === media.length - 1 && styles.mediaMoveDisabled]} onPress={() => moveMedia(i, 1)} disabled={i === media.length - 1}>
                    <ChevronRight size={14} color="#fff" />
                  </Pressable>
                </View>
              )}
            </View>
          ))}
          {media.length < MAX_MEDIA && (
            <TouchableOpacity style={[styles.addMedia, { borderColor: colors.border, backgroundColor: colors.surface }]} onPress={pickMedia}>
              <ImagePlus size={20} color={colors.brand} />
              <Text style={[styles.addMediaText, { color: colors.brand }]}>{T.add_media}</Text>
            </TouchableOpacity>
          )}
        </View>

        {mediaWarnings.length > 0 && (
          <View style={[styles.linkWarning, { borderColor: colors.warning, backgroundColor: "rgba(217,119,6,0.12)", flexDirection: "column", alignItems: "flex-start", gap: 4 }]}>
            {mediaWarnings.map((warning, i) => (
              <Text key={i} style={[styles.linkWarningText, { color: colors.warning }]}>{warning}</Text>
            ))}
          </View>
        )}

        {teamId && accountsLoaded && accounts.length === 0 && (
          <TouchableOpacity style={[styles.connectBanner, { borderColor: colors.brand, backgroundColor: colors.brandSoft }]}
            onPress={() => nav.navigate("Accounts")}>
            <Users size={16} color={colors.brand} />
            <Text style={[styles.connectBannerText, { color: colors.brand }]}>{T.no_accounts_connected}</Text>
          </TouchableOpacity>
        )}

        <Text style={[styles.platformsHint, { color: colors.textMuted }]}>{T.go_to_accounts}</Text>

        <View style={styles.chips}>
          {PLATFORMS.map((p) => {
            const on = selected.has(p.key);
            const label = accountLabel(p.key);
            const soon = !!p.soon;
            const disconnected = accountsLoaded && !isConnected(p.key);
            const disabled = soon || disconnected;
            return (
              <TouchableOpacity key={p.key} style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.surface }, on && !disabled && { borderColor: colors.brand, backgroundColor: colors.brandSoft }, disabled && styles.chipDisabled]}
                onPress={() => { if (!disabled) toggle(p.key); }} disabled={disabled}>
                {label ? <View style={[styles.connectedDot, { backgroundColor: colors.success }]} /> : null}
                <Text style={[styles.chipText, { color: colors.textSecondary }, on && !disabled && { color: colors.brand }, disabled && { color: colors.textMuted }]}>
                  {p.name}{soon ? ` · ${T.soon}` : ""}{label ? ` · ${label}` : ""}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <Text style={[styles.postingTo, { color: colors.textSecondary }]}>
          {selected.size > 0
            ? `${T.posting_to} ${PLATFORMS.filter((p) => selected.has(p.key)).map((p) => p.name).join(", ")}`
            : T.no_platforms_selected}
        </Text>

        {Array.from(selected).some((p) => AI_DISCLOSURE_PLATFORMS.has(p)) && (
          <TouchableOpacity style={styles.disclosureRow} onPress={() => setAiGenerated((v) => !v)}>
            <View style={[styles.disclosureCheck, { borderColor: colors.border }, aiGenerated && { backgroundColor: colors.brand, borderColor: colors.brand }]}>
              {aiGenerated && <Check size={14} color="#fff" />}
            </View>
            <Text style={[styles.disclosureText, { color: colors.textSecondary }]}>{T.ai_generated}</Text>
          </TouchableOpacity>
        )}

        {needTarget && (
          <View style={styles.targetRow}>
            <Text style={[styles.label, { color: colors.textMuted }]}>{(T as any)[TARGETS[needTarget].labelKey]}</Text>
            <TextInput style={[styles.targetInput, { backgroundColor: colors.surface, borderColor: colors.border, color: colors.text }]}
              placeholder={TARGETS[needTarget].placeholder} placeholderTextColor={colors.textMuted}
              value={targetValue} onChangeText={setTargetValue} autoCapitalize="none" />
          </View>
        )}

        <View style={[styles.scheduleCard, { borderTopColor: colors.border, borderBottomColor: colors.border }]}>
          <View style={styles.scheduleHeader}>
            <Text style={[styles.scheduleTitle, { color: colors.text }]}>{T.schedule_optional}</Text>
            <TouchableOpacity onPress={saveCurrentDraft}>
              <Text style={[styles.draftLink, { color: colors.brand }]}>{T.save_draft}</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.scheduleInputs}>
            <TextInput style={[styles.scheduleField, { backgroundColor: colors.surface, borderColor: colors.border, color: colors.text }]}
              placeholder="YYYY-MM-DD" placeholderTextColor={colors.textMuted} value={scheduleDate}
              onChangeText={(v) => { setScheduleTouched(true); setScheduleDate(maskDate(v)); }} onFocus={() => { if (!scheduleDate.trim()) prefillSchedule(selectedTz); }}
              autoCapitalize="none" keyboardType="number-pad" />
            <View style={styles.timeGroup}>
              <TextInput style={[styles.scheduleField, styles.timeField, { backgroundColor: colors.surface, borderColor: colors.border, color: colors.text }]}
                placeholder="3:05" placeholderTextColor={colors.textMuted} value={time12}
                onChangeText={(v) => { setScheduleTouched(true); setTime12(maskTime12(v)); }} onFocus={() => { if (!time12.trim()) prefillSchedule(selectedTz); }}
                autoCapitalize="none" keyboardType="number-pad" />
              <View style={styles.ampmGroup}>
                {(["AM", "PM"] as const).map((m) => (
                  <TouchableOpacity key={m} style={[styles.ampmBtn, { borderColor: colors.border }, ampm === m && { backgroundColor: colors.brandSoft, borderColor: colors.brand }]}
                    onPress={() => { setScheduleTouched(true); setAmpm(m); }}>
                    <Text style={[styles.ampmText, { color: ampm === m ? colors.brand : colors.textSecondary }]}>{m}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          </View>
          {willSchedule && (
            <Text style={[styles.schedulePreview, { color: colors.textSecondary }]}>
              {T.posts_at} {new Date(wallClockToUTC(`${scheduleDate}T${scheduleTime}`, selectedTz)).toLocaleString()} ({selectedTz.replace(/_/g, " ")})
            </Text>
          )}
          <TouchableOpacity style={[styles.tzButton, { borderColor: colors.border, backgroundColor: colors.surface }]} onPress={() => setTzOpen(true)}>
            <Text style={[styles.tzLabel, { color: colors.textMuted }]}>{T.time_zone}</Text>
            <Text style={[styles.tzValue, { color: colors.brand }]}>{selectedTz.replace(/_/g, " ")}</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity style={[styles.btn, { backgroundColor: colors.brand }, (!canPost || loading) && { opacity: 0.5 }]}
          onPress={post} disabled={!canPost || loading}>
          {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{willSchedule ? T.schedule : T.post_action}</Text>}
        </TouchableOpacity>
        <Text style={[styles.charCount, { color: len > charLimit ? colors.warning : colors.textMuted }]}>{len} / {charLimit}</Text>
        </ScrollView>
      </KeyboardAvoidingView>

      <Modal visible={tzOpen} transparent animationType="fade" onRequestClose={() => setTzOpen(false)}>
        <View style={styles.tzBackdrop}>
          <View style={[styles.tzCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[styles.tzCardTitle, { color: colors.text }]}>{T.time_zone}</Text>
            <ScrollView style={{ maxHeight: 380 }}>
              {TIMEZONES.map((tz) => (
                <TouchableOpacity key={tz} style={[styles.tzOption, selectedTz === tz && { backgroundColor: colors.brandSoft }]}
                  onPress={() => { setSelectedTz(tz); if (!scheduleTouched) prefillSchedule(tz); setTzOpen(false); }}>
                  <Text style={[styles.tzOptionText, { color: selectedTz === tz ? colors.brand : colors.textSecondary }]}>{tz.replace(/_/g, " ")}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <FloatingMenuButton />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  container: { flex: 1 },
  content: { padding: 16, paddingBottom: 240 },
  label: { fontSize: 12, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 6 },
  teamRow: { gap: 8, marginBottom: 16 },
  teamChip: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, borderWidth: 1.5 },
  teamChipText: { fontSize: 13, fontWeight: "500" },
  activeBadge: { fontSize: 10, fontWeight: "600", textTransform: "uppercase" },
  textarea: { borderWidth: 1, borderRadius: 12, padding: 16, fontSize: 16, minHeight: 150, marginBottom: 16 },
  firstCommentInput: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 14, minHeight: 56, marginBottom: 16 },  connectBanner: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 16 },
  connectBannerText: { flex: 1, fontSize: 13, fontWeight: "600" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 16 },
  platformsHint: { fontSize: 12, marginBottom: 8 },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, borderWidth: 1.5 },
  chipDisabled: { opacity: 0.45 },
  chipText: { fontSize: 13, fontWeight: "500" },
  connectedDot: { width: 7, height: 7, borderRadius: 4 },
  postingTo: { fontSize: 13, marginTop: -8, marginBottom: 16 },
  disclosureRow: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 16 },
  disclosureCheck: { width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  disclosureText: { fontSize: 14, fontWeight: "500" },
  linkWarning: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 10, padding: 12, marginBottom: 16 },
  linkWarningText: { fontSize: 13, fontWeight: "500" },
  targetRow: { marginBottom: 16 },
  targetInput: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 14 },
  scheduleCard: { borderTopWidth: 1, borderBottomWidth: 1, paddingVertical: 14, marginBottom: 20 },
  scheduleHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  scheduleTitle: { fontSize: 14, fontWeight: "600" },
  draftLink: { fontSize: 14, fontWeight: "600" },
  scheduleInputs: { flexDirection: "row", gap: 8, marginTop: 12 },
  scheduleField: { flex: 1, borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 14 },
  timeGroup: { flex: 1, flexDirection: "row", gap: 6 },
  timeField: { flex: 1 },
  ampmGroup: { flexDirection: "row", borderRadius: 10, borderWidth: 1, borderColor: "transparent", overflow: "hidden" },
  ampmBtn: { paddingHorizontal: 10, paddingVertical: 12, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  ampmText: { fontSize: 12, fontWeight: "600" },
  schedulePreview: { fontSize: 12, marginTop: 8 },
  tzButton: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, marginTop: 10 },
  tzLabel: { fontSize: 13 },
  tzValue: { fontSize: 14, fontWeight: "600" },
  tzBackdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "center", padding: 28 },
  tzCard: { borderRadius: 16, padding: 20, borderWidth: 1 },
  tzCardTitle: { fontSize: 17, fontWeight: "700", marginBottom: 12 },
  tzOption: { paddingVertical: 10, borderRadius: 8, paddingHorizontal: 10 },
  tzOptionText: { fontSize: 14, fontWeight: "500" },
  mediaRow: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginBottom: 16 },
  mediaThumbWrap: { position: "relative", borderWidth: 1, borderRadius: 10, overflow: "hidden" },
  mediaThumb: { width: 68, height: 68 },
  mediaRemove: { position: "absolute", top: 4, right: 4, backgroundColor: "rgba(0,0,0,0.6)", borderRadius: 10, padding: 3 },
  mediaMoveRow: { position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", justifyContent: "space-between", backgroundColor: "rgba(0,0,0,0.45)" },
  mediaMove: { paddingVertical: 2, paddingHorizontal: 4 },
  mediaMoveDisabled: { opacity: 0.3 },
  addMedia: { width: 68, height: 68, borderRadius: 10, borderWidth: 1, borderStyle: "dashed", alignItems: "center", justifyContent: "center", gap: 2 },
  addMediaText: { fontSize: 11, fontWeight: "600" },
  btn: { borderRadius: 10, padding: 15, alignItems: "center", marginBottom: 12 },
  btnText: { color: "#fff", fontSize: 16, fontWeight: "600" },
  charCount: { fontSize: 13, textAlign: "center" },
});
