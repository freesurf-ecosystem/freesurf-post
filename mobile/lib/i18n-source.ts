import type { LangCode } from "./i18n";

// Copy for the "How did you find us?" step. Platform names are the same in every language.
type SourceCopy = {
  title: string; question: string; ai: string; referral: string; website: string; other: string;
};

export const sourceCopy: Record<LangCode, SourceCopy> = {
  en: { title: "Welcome", question: "How did you find FreeSurf Post?", ai: "AI assistant", referral: "Someone referred me", website: "Blog or website", other: "Other" },
  es: { title: "Te damos la bienvenida", question: "¿Cómo conociste FreeSurf Post?", ai: "Asistente de IA", referral: "Me lo recomendaron", website: "Blog o sitio web", other: "Otro" },
  fr: { title: "Bienvenue", question: "Comment avez-vous connu FreeSurf Post ?", ai: "Assistant IA", referral: "On me l'a recommandé", website: "Blog ou site web", other: "Autre" },
  hi: { title: "स्वागत है", question: "आपको FreeSurf Post के बारे में कैसे पता चला?", ai: "AI असिस्टेंट", referral: "किसी ने सुझाया", website: "ब्लॉग या वेबसाइट", other: "अन्य" },
  it: { title: "Ti diamo il benvenuto", question: "Come hai conosciuto FreeSurf Post?", ai: "Assistente IA", referral: "Me l'hanno consigliato", website: "Blog o sito web", other: "Altro" },
  pt: { title: "Boas-vindas", question: "Como você conheceu o FreeSurf Post?", ai: "Assistente de IA", referral: "Alguém me indicou", website: "Blog ou site", other: "Outro" },
  ja: { title: "ようこそ", question: "FreeSurf Post をどこで知りましたか？", ai: "AIアシスタント", referral: "人からの紹介", website: "ブログ・ウェブサイト", other: "その他" },
  zh: { title: "欢迎", question: "您是如何知道 FreeSurf Post 的？", ai: "AI 助手", referral: "他人推荐", website: "博客或网站", other: "其他" },
  ar: { title: "مرحبًا", question: "كيف عرفت عن FreeSurf Post؟", ai: "مساعد ذكاء اصطناعي", referral: "أوصى به شخص ما", website: "مدونة أو موقع ويب", other: "أخرى" },
};

// Values must match record_post_signup_source() in supabase/migrations/post_metrics_*.sql
// and the buttons in dashboard/index.html.
export function sourceOptions(c: SourceCopy): { value: string; label: string }[] {
  return [
    { value: "google", label: "Google" },
    { value: "ai_assistant", label: c.ai },
    { value: "reddit", label: "Reddit" },
    { value: "youtube", label: "YouTube" },
    { value: "tiktok", label: "TikTok" },
    { value: "instagram", label: "Instagram" },
    { value: "linkedin", label: "LinkedIn" },
    { value: "x", label: "X" },
    { value: "facebook", label: "Facebook" },
    { value: "referral", label: c.referral },
    { value: "app_store", label: "App Store" },
    { value: "github", label: "GitHub" },
    { value: "website", label: c.website },
    { value: "other", label: c.other },
  ];
}
