import { GroupSettings, PunishmentAction, UserRole } from '../types/guardian';

const DURATION_RE = /^(\d{1,4})([smhdw])$/i;
const MULTIPLIERS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'()]+|\b(?:t\.me|telegram\.me|telegram\.dog)\/[^\s<>"'()]+/gi;
const MENTION_RE = /(?:@[a-zA-Z0-9_]{4,}|tg:\/\/user\?id=\d+)/gi;
const PROMO_PATTERNS = [
  /\b(free\s+crypto|guaranteed\s+profit|airdrop\s+live|dm\s+me\s+for|100x\s+signal)\b/i,
  /\b(earn\s+\$\d+|passive\s+income|double\s+your\s+(btc|eth|usdt))\b/i,
];
const SUSPICIOUS_PATTERNS = [/(.)\1{9,}/];
const URL_SHORTENERS = new Set(['bit.ly', 'tinyurl.com', 'is.gd', 'shorturl.at', 'rb.gy', 'cutt.ly']);
const SUSPICIOUS_TLDS = ['.zip', '.mov', '.tk', '.ml', '.ga', '.cf', '.gq', '.xyz'];

export function parseDuration(token: string): number | null {
  const match = DURATION_RE.exec(token.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return amount * MULTIPLIERS[unit];
}

export function formatDuration(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export function isPrivilegedRole(role: UserRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function extractDomain(rawUrl: string): string {
  try {
    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const host = new URL(normalized).hostname.toLowerCase().replace(/\.$/, '');
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return '';
  }
}

export function isDomainWhitelisted(domain: string, allowedDomains: string[]): boolean {
  const clean = domain.toLowerCase().replace(/\.$/, '');
  return allowedDomains.some((raw) => {
    const entry = raw.trim().toLowerCase().replace(/^\.+/, '');
    return clean === entry || clean.endsWith(`.${entry}`);
  });
}

export function inspectLinks(
  text: string,
  allowedDomains: string[],
  isTrusted = false
): { blocked: boolean; domain?: string; reason?: string } {
  if (isTrusted || !text) return { blocked: false };
  const matches = text.match(URL_RE);
  if (!matches) return { blocked: false };

  for (const raw of matches) {
    const domain = extractDomain(raw);
    if (!domain) continue;
    if (isDomainWhitelisted(domain, allowedDomains)) continue;

    if (domain === 't.me' || domain === 'telegram.me' || domain === 'telegram.dog') {
      if (raw.includes('+') || raw.toLowerCase().includes('joinchat')) {
        return { blocked: true, domain, reason: 'Unauthorized Telegram invite link' };
      }
      return { blocked: true, domain, reason: 'Unauthorized Telegram link' };
    }
    if (URL_SHORTENERS.has(domain)) {
      return { blocked: true, domain, reason: `Blocked URL shortener (${domain})` };
    }
    if (SUSPICIOUS_TLDS.some((tld) => domain.endsWith(tld))) {
      return { blocked: true, domain, reason: `Suspicious TLD detected (${domain})` };
    }
    return { blocked: true, domain, reason: `Unapproved external link (${domain})` };
  }
  return { blocked: false };
}

export function matchWordFilter(
  text: string,
  filters: { word: string; action: PunishmentAction }[]
): { matched: boolean; word?: string; action?: PunishmentAction } {
  if (!text || filters.length === 0) return { matched: false };
  const lower = text.toLowerCase();
  for (const entry of filters) {
    const phrase = entry.word.trim().toLowerCase();
    if (!phrase) continue;
    if (phrase.includes(' ')) {
      if (lower.includes(phrase)) {
        return { matched: true, word: entry.word, action: entry.action };
      }
    } else {
      const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'i');
      if (re.test(lower)) {
        return { matched: true, word: entry.word, action: entry.action };
      }
    }
  }
  return { matched: false };
}

export function normalizeSpamText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function inspectSpam(
  text: string,
  history: { text: string; ts: number }[],
  repeatThreshold: number,
  maxMentions: number,
  nowMs: number,
  windowSec = 120
): { flagged: boolean; rule?: string; reason?: string } {
  if (!text) return { flagged: false };
  const mentions = text.match(MENTION_RE) || [];
  if (mentions.length > maxMentions) {
    return {
      flagged: true,
      rule: 'excessive_mentions',
      reason: `Excessive mentions (${mentions.length} > ${maxMentions})`,
    };
  }
  for (const re of PROMO_PATTERNS) {
    if (re.test(text)) {
      return {
        flagged: true,
        rule: 'promo_pattern',
        reason: 'Repetitive or unsolicited promotional phrasing',
      };
    }
  }
  for (const re of SUSPICIOUS_PATTERNS) {
    if (re.test(text)) {
      return {
        flagged: true,
        rule: 'suspicious_pattern',
        reason: 'Suspicious character repetition pattern',
      };
    }
  }
  const normalized = normalizeSpamText(text);
  const cutoff = nowMs - windowSec * 1000;
  const repeatCount =
    history.filter((h) => h.ts >= cutoff && normalizeSpamText(h.text) === normalized).length + 1;
  if (repeatCount >= repeatThreshold) {
    return {
      flagged: true,
      rule: 'repeated_message',
      reason: `Repeated identical message (${repeatCount}x in ${windowSec}s)`,
    };
  }
  return { flagged: false };
}

export function checkFloodWindow(
  timestamps: number[],
  limit: number,
  windowSec: number,
  nowMs: number
): { exceeded: boolean; count: number; updated: number[] } {
  const cutoff = nowMs - windowSec * 1000;
  const updated = [...timestamps.filter((t) => t > cutoff), nowMs];
  return {
    exceeded: updated.length > limit,
    count: updated.length,
    updated,
  };
}

export function checkRaidWindow(
  joinTimestamps: number[],
  threshold: number,
  windowSec: number,
  nowMs: number
): { triggered: boolean; count: number; updated: number[] } {
  const cutoff = nowMs - windowSec * 1000;
  const updated = [...joinTimestamps.filter((t) => t > cutoff), nowMs];
  return {
    triggered: updated.length >= threshold,
    count: updated.length,
    updated,
  };
}

export function determineWarningEscalation(
  activeCount: number,
  settings: Pick<GroupSettings, 'warnThreshold' | 'warnOverflowAction' | 'muteDurationMinutes'>
): { action: PunishmentAction; durationSec: number | null } {
  if (activeCount < settings.warnThreshold) {
    return { action: 'warn', durationSec: null };
  }
  return {
    action: settings.warnOverflowAction,
    durationSec: settings.warnOverflowAction === 'mute' ? settings.muteDurationMinutes * 60 : null,
  };
}

export function renderTemplate(
  template: string,
  username: string,
  firstName: string,
  userId: number,
  groupName: string
): string {
  const display = username ? `@${username}` : firstName;
  return template
    .replaceAll('{username}', display)
    .replaceAll('{first_name}', firstName)
    .replaceAll('{group_name}', groupName)
    .replaceAll('{user_id}', String(userId));
}

// Non-Latin Unicode scripts (covers Devanagari, Arabic, Cyrillic, CJK, Hangul, Thai, Hebrew, Greek, Tamil, Telugu, Bengali, etc.)
const NON_LATIN_SCRIPT_RE =
  /[\u0370-\u03FF\u0400-\u052F\u0590-\u06FF\u0750-\u077F\u0900-\u0D7F\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u9FFF\uAC00-\uD7AF]/;

// Latin diacritics commonly used in non-English European/Vietnamese/Turkish text
const NON_ENGLISH_LATIN_RE =
  /[àáâãäåçèéêëìíîïñòóôõöøùúûüýÿāăąćčďđēĕėęěğģīĭįıķĺļľłńņňōŏőœŕŗřśŝşšţťūŭůűųźżžßđơư]/i;

// Common romanized non-English words / phrases (including mixed English + native language chat)
const NON_ENGLISH_ROMANIZED_RE =
  /\b(kaise|kaisa|kaisi|kya|bhai|yaar|nahi|nhi|haan|accha|achha|mera|meri|tera|teri|tum|aap|bahut|samajh|karo|karna|chalo|abhi|kidhar|kahan|kyun|kyu|thik|theek|mujhe|tumhe|wala|wali|bhi|sirf|arre|arey|paisa|paisay|dost|namaste|shukriya|hola|como\s+estas|gracias|por\s+favor|amigo|buenos\s+dias|buenas\s+noches|que\s+pasa|muchas|bonjour|bonsoir|merci|salut|pourquoi|comment\s+ca\s+va|oui|non|hallo|danke|bitte|guten\s+tag|wie\s+gehts|obrigado|obrigada|tudo\s+bem|valeu|ciao|grazie|prego|per\s+favore|privet|spasibo|poka|davai|horosho|habibi|wallah|inshallah|mashallah|salam|shukran|marhaba|terima\s+kasih|selamat|apa\s+kabar|merhaba|tesekkur|lutfen|naber|kamusta|salamat|mahal|sawadee|xin\s+chao|cam\s+on|konnichiwa|arigato|sayonara|annyeong|gamsahabnida|ni\s+hao|xie\s+xie|wo\s+ai\s+ni)\b/i;

export function inspectEnglishOnly(text: string): { isNonEnglish: boolean; reason?: string } {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/')) {
    return { isNonEnglish: false };
  }
  // Ignore pure URLs, mentions, numbers, or punctuation
  const stripped = trimmed
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/@[a-zA-Z0-9_]+/g, '')
    .replace(/[\d\s\p{P}\p{S}]+/gu, '');
  if (!stripped) {
    return { isNonEnglish: false };
  }

  if (NON_LATIN_SCRIPT_RE.test(trimmed)) {
    return { isNonEnglish: true, reason: 'non_latin_script' };
  }
  if (NON_ENGLISH_LATIN_RE.test(trimmed)) {
    return { isNonEnglish: true, reason: 'non_english_diacritic' };
  }
  if (NON_ENGLISH_ROMANIZED_RE.test(trimmed)) {
    return { isNonEnglish: true, reason: 'mixed_or_romanized_language' };
  }
  return { isNonEnglish: false };
}

export interface SummaryInputMessage {
  id: number;
  senderName: string;
  senderRole: string;
  text: string;
  timestamp: number;
  deleted?: boolean;
  isService?: boolean;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'from', 'they', 'them', 'what', 'when', 'where',
  'how', 'why', 'can', 'will', 'just', 'about', 'into', 'like', 'does', 'did', 'here',
  'there', 'all', 'any', 'our', 'out', 'use', 'using', 'very', 'more', 'some', 'yes',
  'yeah', 'hey', 'hello', 'guys', 'one', 'two', 'also', 'please', 'thanks', 'good',
  'everyone', 'really', 'well', 'been', 'being', 'keep', 'keeps', 'would', 'could',
  'should', 'then', 'than', 'only', 'check', 'got', 'get', 'make', 'sure', 'still',
  'going', 'back', 'even', 'much', 'need', 'know', 'said', 'think',
]);

const NOISE_MSG_RE = /^(ok|okay|k|lol|lmao|haha|yes|yeah|yep|no|nope|hi|hey|yo|sup|gn|gm|ty|thx|thanks|nice|cool|true|same|idk|brb|\W+)$/i;

function extractKeywords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
  return new Set(words);
}

function titleCase(word: string): string {
  if (/^(arm64|cpu|ram|api|bot|vps|ssh|sql|url|vpn|hp|tg|id)$/i.test(word)) {
    return word.toUpperCase();
  }
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function shortenClause(text: string, maxLen = 92): string {
  const cleaned = text
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 3).replace(/\s+\S*$/, '') + '...';
}

function pickTopicTitle(cluster: SummaryInputMessage[]): string {
  const freq = new Map<string, number>();
  for (const m of cluster) {
    for (const kw of extractKeywords(m.text)) {
      freq.set(kw, (freq.get(kw) ?? 0) + 1);
    }
  }
  const top = Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 3)
    .map(([w]) => titleCase(w));
  return top.length > 0 ? top.join(' ') : 'Group Discussion';
}

function describeCluster(cluster: SummaryInputMessage[]): string {
  const first = cluster[0];
  const opener = shortenClause(first.text, 85);
  const openerVerb = first.text.includes('?') ? 'asked about' : 'brought up';

  if (cluster.length === 1) {
    return `**${first.senderName}** ${openerVerb} "${opener}."`;
  }

  const others = Array.from(
    new Set(cluster.slice(1).map((m) => m.senderName).filter((n) => n !== first.senderName))
  );
  const last = cluster[cluster.length - 1];
  const followUp = shortenClause(last.text, 85);

  if (others.length === 0) {
    return `**${first.senderName}** ${openerVerb} "${opener}" and added that "${followUp}."`;
  }

  const responder = others[0];
  const replyVerb = last.text.includes('?') ? 'asked' : 'noted';
  const extraCount = others.length - 1;
  const tail = extraCount > 0 ? ` (${extraCount} other joined in)` : '';
  return `**${first.senderName}** ${openerVerb} "${opener}." **${responder}** ${replyVerb} "${followUp}."${tail}`;
}

export function buildChatSummary(
  messages: SummaryInputMessage[],
  sinceTs: number,
  untilTs: number
): string {
  const relevant = messages.filter(
    (m) =>
      !m.isService &&
      !m.deleted &&
      m.senderRole !== 'bot' &&
      !m.text.trim().startsWith('/') &&
      !NOISE_MSG_RE.test(m.text.trim()) &&
      m.timestamp > sinceTs &&
      m.timestamp <= untilTs
  );

  if (relevant.length === 0) {
    return 'Nothing notable came up while you were offline.';
  }

  // Group related messages into compact topic clusters (keyword overlap or close reply window)
  const clusters: { items: SummaryInputMessage[]; keywords: Set<string>; lastTs: number }[] = [];

  for (const msg of relevant) {
    const kws = extractKeywords(msg.text);
    let bestIdx = -1;
    let bestScore = 0;

    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      let overlap = 0;
      for (const kw of kws) {
        if (c.keywords.has(kw)) overlap++;
      }
      const closeInTime = msg.timestamp - c.lastTs <= 75_000 && kws.size > 0;
      const score = overlap > 0 ? overlap + 1 : closeInTime ? 1 : 0;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0 && clusters[bestIdx].items.length < 6) {
      clusters[bestIdx].items.push(msg);
      clusters[bestIdx].lastTs = msg.timestamp;
      for (const kw of kws) clusters[bestIdx].keywords.add(kw);
    } else {
      clusters.push({ items: [msg], keywords: new Set(kws), lastTs: msg.timestamp });
    }
  }

  // Prioritize multi-message discussions as main 📌 topics (max 2–3), put single leftovers under Other Topics
  const sorted = [...clusters].sort((a, b) => b.items.length - a.items.length);
  const mainTopics = sorted.filter((c) => c.items.length >= 2).slice(0, 2);
  const remaining = sorted.filter((c) => !mainTopics.includes(c));

  // If everything was single messages, promote the top 1–2 as compact topics so output stays crisp
  if (mainTopics.length === 0 && remaining.length > 0) {
    mainTopics.push(...remaining.splice(0, Math.min(2, remaining.length)));
  }

  const sections: string[] = [];

  for (const topic of mainTopics) {
    const title = pickTopicTitle(topic.items);
    sections.push(`📌 **${title}**\n${describeCluster(topic.items)}`);
  }

  const otherBullets = remaining.slice(0, 3).map((c) => {
    const msg = c.items[0];
    return `• **${msg.senderName}** mentioned "${shortenClause(msg.text, 68)}."`;
  });

  if (otherBullets.length > 0) {
    sections.push(`📌 **Other Topics**\n${otherBullets.join('\n')}`);
  }

  return sections.join('\n\n');
}

