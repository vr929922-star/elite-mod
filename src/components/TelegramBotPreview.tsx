import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCheck,
  EyeOff,
  Gift,
  MoreVertical,
  Reply,
  Search,
  Send,
  Users,
  X,
} from 'lucide-react';
import { BOT_COMMANDS } from '../data/botCommands';
import { DEFAULT_GROUPS, SIM_USERS } from '../data/defaultGroups';
import {
  ChatMessage,
  DailyGiveawayConfig,
  GiveawayEvent,
  GroupSettings,
  UserRole,
} from '../types/guardian';
import { downloadGuardianZip } from '../utils/exportZip';

const DURATION_RE = /^(\d{1,4})([smhdw])$/i;
const MULTIPLIERS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

function parseDuration(token: string): number | null {
  const match = DURATION_RE.exec(token.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return amount * MULTIPLIERS[unit];
}

function isPrivilegedRole(role: UserRole): boolean {
  return role === 'owner' || role === 'admin';
}

const PRIZE_PRESETS: Record<string, { label: string }> = {
  teddy: { label: '🧸 Teddy Gift' },
  heart: { label: '❤️ Heart Gift' },
  giftbox: { label: '🎁 Gift Box' },
  rose: { label: '🌹 Rose Gift' },
  cake: { label: '🎂 Cake Gift' },
  rocket: { label: '🚀 Rocket Gift' },
  trophy: { label: '🏆 Trophy Prize' },
  diamond: { label: '💎 Diamond Prize' },
};

function resolvePrizeSpec(raw: string): { label: string } {
  const token = raw.trim().toLowerCase();
  if (PRIZE_PRESETS[token]) return PRIZE_PRESETS[token];
  return { label: raw.trim() || '🎁 Mystery Prize' };
}

const BOT_ID = 777000111;
const BOT_OWNER_ID = SIM_USERS[0].id;
const BOT_NAME = 'Elite Giveaways';
const BOT_USERNAME = 'elitemoderationbot';
const EVENT_BANNER_URL = '/src/assets/images/elite_event_banner_1798362949438.jpg';
const START_BANNER_URL = '/assets/aistudio/giftbot_opening_f66f0a52.mp4';
const BOT_DM_ID = 999000111;
const STORAGE_KEY = 'tg_guardian_groups_v2';
const DAILY_RACE_DURATION_MS = 86_400_000;

function formatCountdown(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  if (s >= 3600) {
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    return `${hrs}h ${mins}m`;
  }
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

function formatCountdownLong(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m} min ${rem} sec`;
}

function parseAirdropDuration(raw: string): number | null {
  const tok = raw.trim();
  if (!tok) return null;
  let sec: number | null;
  if (/^\d+$/.test(tok)) {
    sec = Number(tok) * 60;
  } else {
    sec = parseDuration(tok);
  }
  if (sec === null || sec < 30 || sec > 7 * 86400) return null;
  return sec;
}

function formatAirdropDuration(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  if (sec >= 86400) {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
  }
  if (sec >= 3600) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  if (sec >= 60 && sec % 60 === 0) {
    return `${sec / 60} min`;
  }
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const r = sec % 60;
    return `${m}m ${r}s`;
  }
  return `${sec}s`;
}

function extractGiftEmoji(giftLabel: string): string {
  const first = giftLabel.trim().split(/\s+/)[0] ?? '';
  if (first && /[^\x00-\x7F]/.test(first)) return first;
  return '🎁';
}

function buildLiveEventText(ev: GiveawayEvent, nowMs: number): string {
  const remaining = Math.max(0, Math.ceil((ev.endsAt - nowMs) / 1000));
  if (ev.mode === 'race') {
    const racers = Object.values(ev.raceCounts || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    const standings =
      racers.length > 0
        ? racers
            .map(
              (r, i) =>
                `${i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`} @${r.username || r.firstName} — **${r.count}** msgs`
            )
            .join('\n')
        : '_Waiting for first messages in the race..._';
    return (
      `🏁 **Chat Race LIVE!**\n` +
      `──────────────────\n` +
      `🎁 **Prize:** ${ev.prize}\n` +
      `⏱ **Ends in:** **${formatCountdown(remaining)}** (Total: ${formatCountdown(ev.holdDurationSec)})\n` +
      `💬 **Objective:** Send the most messages before timer expires!\n\n` +
      `**🏆 Current Standings:**\n${standings}\n` +
      `──────────────────\n` +
      `_Admins & owners excluded. Start chatting to climb the leaderboard!_`
    );
  }

  const leaderLine = ev.leaderUsername
    ? `👑 **Leader:** @${ev.leaderUsername} · **${formatCountdown(remaining)}** left`
    : `👑 **Leader:** Waiting for first message... · **${formatCountdown(remaining)}** left`;
  return (
    `⏳ **Staying Still LIVE!**\n` +
    `──────────────────\n` +
    `🎁 **Prize:** ${ev.prize}\n` +
    `⏱ **Hold the lead for:** ${formatCountdown(ev.holdDurationSec)}\n` +
    `⭐ **1 message =** Take the lead\n` +
    `${leaderLine}\n` +
    `──────────────────\n` +
    `_Admins & owners excluded. Hold without interruption to win!_`
  );
}

type ChatId = number;

interface InlineBtn {
  label: string;
  callbackData: string;
}

type PreviewCardData =
  | {
      kind: 'rank';
      groupTag: string;
      firstName: string;
      username?: string;
      rank: number | null;
      messagesSent: number;
      totalMembers: number;
    }
  | {
      kind: 'dailyrace_empty';
      groupTag: string;
    }
  | {
      kind: 'top10';
      variant: 'dailyrace' | 'leaderboard';
      groupTag: string;
      bannerTitle: string;
      bannerBadge: string;
      highlightTopN: number;
      entries: { firstName: string; username?: string; count: number }[];
      emptyText: string;
    };

interface RichMessage extends ChatMessage {
  isService?: boolean;
  ephemeral?: boolean;
  visibleToUserId?: number;
  cardPreview?: PreviewCardData;
}

const GIVEAWAY_DM_COMMANDS = new Set([
  '/pickgc',
  '/giveaway',
  '/endgiveaway',
  '/daily',
  '/airdrop',
  '/endairdrop',
]);

interface DailyWizardState {
  groupId: number;
  groupTitle: string;
  step: 'winners' | 'gift' | 'comment' | 'comment_text' | 'review';
  topN: number;
  giftLabel: string;
  comment: string;
}

interface AirdropDraft {
  code: string;
  creatorId: number;
  hostName: string;
  durationSec: number;
  endsAt: number;
  totalGifts: number;
  giftLabel: string;
  mustJoinChat: string | null;
  extraMustJoinChats?: string[];
  bonusChannels?: string[];
  broadcastEnabled: boolean;
  cardMsgId?: number;
  cardMsgIds?: Record<number, number>;
  lastCardUpdateAt: number;
  entrants: { id: number; username: string; firstName: string }[];
  status: 'active' | 'finalized';
}

interface AirdropWizardState {
  step:
    | 'slots'
    | 'duration'
    | 'dur_custom'
    | 'gift'
    | 'host'
    | 'required_chat'
    | 'extra_required_chat'
    | 'bonus_channel'
    | 'ready';
  totalSlots: number;
  durationSec: number;
  giftLabel: string;
  hostName: string;
  mustJoinChat: string | null;
  extraMustJoinChats: string[];
  bonusChannels: string[];
}

interface BroadcastWizardState {
  step: 'compose' | 'confirm';
  preview: string;
}

const MAX_JOIN_GATES = 5;
const MAX_BONUS_CHANNELS = 2;
const MAX_POST_TARGETS = 5;

function extractChatHandles(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of raw.split(/[\s,;]+/)) {
    const clean = tok.trim();
    if (!clean) continue;
    let handle: string | null = null;
    if (/^(?:https?:\/\/)?t\.me\//i.test(clean)) {
      const slug = clean.split(/t\.me\//i)[1]?.split('?')[0]?.replace(/^\/+|\/+$/g, '') || '';
      if (slug && !slug.startsWith('+') && !slug.startsWith('joinchat') && !slug.includes('/')) {
        handle = `@${slug}`;
      }
    } else if (clean.startsWith('@') && clean.length > 1) {
      handle = clean;
    } else if (/^-?\d+$/.test(clean)) {
      handle = clean;
    }
    if (!handle) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(handle);
  }
  return out;
}

function buildAirdropCardText(drop: AirdropDraft, nowMs: number): string {
  const remSec = Math.max(0, Math.ceil((drop.endsAt - nowMs) / 1000));
  const timeLeft = remSec <= 0 ? 'Ending now' : formatAirdropDuration(remSec);
  const allChats = [
    ...(drop.mustJoinChat ? [drop.mustJoinChat] : []),
    ...(drop.extraMustJoinChats ?? []),
  ].slice(0, MAX_JOIN_GATES);
  const condBlock =
    allChats.length > 0
      ? allChats.map((ch) => `• Must be a member of ${ch}`).join('\n')
      : '• Open to everyone';
  const prizeDisplay =
    drop.totalGifts > 1 ? `${drop.totalGifts}× ${drop.giftLabel}` : drop.giftLabel;

  const reqKeys = new Set(allChats.map((c) => c.toLowerCase()));
  const bonusLines: string[] = [];
  if (drop.bonusChannels && drop.bonusChannels.length > 0) {
    for (const bCh of drop.bonusChannels.filter((b) => !reqKeys.has(b.toLowerCase())).slice(0, MAX_BONUS_CHANNELS)) {
      const label = bCh.startsWith('@') || /^-?\d+$/.test(bCh) ? bCh : `@${bCh}`;
      bonusLines.push(`• +1 entry: Join ${label}`);
    }
  }
  const bonusBlock = bonusLines.length > 0 ? `\n\n**Bonus Entries:**\n${bonusLines.join('\n')}` : '';

  return (
    `**🎉 ${prizeDisplay} 🎉**\n\n` +
    `**Hosted By:** ${drop.hostName}\n\n` +
    `**Giveaway Conditions:**\n` +
    `${condBlock}` +
    `${bonusBlock}\n\n` +
    `**Entries:** ${drop.entrants.length}\n\n` +
    `**Giveaway ends in:** ${timeLeft}\n\n` +
    `Click the button below to enter the giveaway 👇`
  );
}

function formatEndedItemName(giftLabel: string, count: number): string {
  const clean =
    giftLabel
      .replace(/\([^)]*⭐[^)]*\)/g, '')
      .replace(/^[^\w]+/, '')
      .replace(/^\d+\s*⭐\s*/, '')
      .trim()
      .toUpperCase() || 'GIFT';
  if (count === 1) return `1 ${clean}`;
  return clean.endsWith("'S") ? `${count} ${clean}` : `${count} ${clean}'S`;
}

function buildAirdropEndedText(drop: AirdropDraft): string {
  const itemTitle = formatEndedItemName(drop.giftLabel, drop.totalGifts);
  const winners = drop.entrants.slice(0, drop.totalGifts);
  const winnersLine =
    winners.length > 0
      ? winners.map((w) => (w.username ? `@${w.username}` : w.firstName)).join(', ')
      : '_No eligible entries_';
  return (
    `Giveaway for **${itemTitle}** Ended!\n` +
    `**Hosted By:** ${drop.hostName}\n` +
    `**Entries:** ${drop.entrants.length}\n` +
    `**Winners:** ${winnersLine}`
  );
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatRaceTimeLeft(endsAt: number, nowMs: number): string {
  const remSec = Math.max(0, Math.floor((endsAt - nowMs) / 1000));
  if (remSec === 0) return 'Ending now';
  const hrs = Math.floor(remSec / 3600);
  const mins = Math.floor((remSec % 3600) / 60);
  return hrs > 0 ? `${hrs}h ${mins}m left` : `${Math.max(1, mins)}m left`;
}

function renderFormattedLine(line: string, keyPrefix: string) {
  const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <span key={keyPrefix}>
      {tokens.map((tok, i) => {
        if (tok.startsWith('**') && tok.endsWith('**')) {
          return (
            <strong key={i} className="font-semibold text-white">
              {tok.slice(2, -2)}
            </strong>
          );
        }
        if (tok.startsWith('`') && tok.endsWith('`')) {
          return (
            <code
              key={i}
              className="px-1 py-0.5 bg-[#09090b] text-[#f4f4f5] font-mono text-[12px]"
            >
              {tok.slice(1, -1)}
            </code>
          );
        }
        return <span key={i}>{tok}</span>;
      })}
    </span>
  );
}

function MessageText({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <div className="space-y-0.5 text-[13.5px] leading-[1.48] text-[#ececef] break-words">
      {lines.map((line, idx) => (
        <p key={idx} className={line === '' ? 'h-1.5' : ''}>
          {renderFormattedLine(line, String(idx))}
        </p>
      ))}
    </div>
  );
}

function HelpButtons(): InlineBtn[][] {
  return [
    [
      { label: '🏆 24h Daily Race', callbackData: 'help:daily' },
      { label: '🎉 Timed Giveaway', callbackData: 'help:airdrop' },
    ],
    [
      { label: '⏳ Hold Still & Race', callbackData: 'help:giveaway' },
      { label: '📊 Group PNG Cards', callbackData: 'help:cards' },
    ],
  ];
}

export default function TelegramBotPreview() {
  const [groups] = useState<GroupSettings[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((g: Partial<GroupSettings>, idx: number) => ({
            ...(DEFAULT_GROUPS[idx] ?? DEFAULT_GROUPS[0]),
            groupId: g.groupId ?? (DEFAULT_GROUPS[idx] ?? DEFAULT_GROUPS[0]).groupId,
            groupTitle: g.groupTitle ?? (DEFAULT_GROUPS[idx] ?? DEFAULT_GROUPS[0]).groupTitle,
            groupUsername: g.groupUsername ?? (DEFAULT_GROUPS[idx] ?? DEFAULT_GROUPS[0]).groupUsername,
            memberCount: g.memberCount ?? (DEFAULT_GROUPS[idx] ?? DEFAULT_GROUPS[0]).memberCount,
            starBalance: 0,
          }));
        }
      }
    } catch {
      // ignore corrupted storage
    }
    return DEFAULT_GROUPS;
  });

  const [activeChatId, setActiveChatId] = useState<ChatId>(BOT_DM_ID);
  const [mobileShowChat, setMobileShowChat] = useState(true);
  const [chatSearch, setChatSearch] = useState('');
  const [senderId, setSenderId] = useState<number>(SIM_USERS[0].id);
  const [replyToId, setReplyToId] = useState<number | null>(null);
  const [inputText, setInputText] = useState('');
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);

  const [giveaways, setGiveaways] = useState<GiveawayEvent[]>([]);
  const [airdrops, setAirdrops] = useState<AirdropDraft[]>([]);
  const [dailyGiveaways, setDailyGiveaways] = useState<Record<number, DailyGiveawayConfig | null>>({});
  const [selectedGiveawayGroupId, setSelectedGiveawayGroupId] = useState<number | null>(
    DEFAULT_GROUPS[0].groupId
  );
  const [dailyWizard, setDailyWizard] = useState<DailyWizardState | null>(null);
  const [airdropWizard, setAirdropWizard] = useState<AirdropWizardState | null>(null);
  const [broadcastWizard, setBroadcastWizard] = useState<BroadcastWizardState | null>(null);

  const dailyCountsRef = useRef<
    Map<number, Map<number, { username: string; firstName: string; count: number }>>
  >(
    new Map([
      [
        DEFAULT_GROUPS[0].groupId,
        new Map([
          [SIM_USERS[3].id, { username: SIM_USERS[3].username, firstName: SIM_USERS[3].firstName, count: 42 }],
          [SIM_USERS[4].id, { username: SIM_USERS[4].username, firstName: SIM_USERS[4].firstName, count: 29 }],
          [SIM_USERS[2].id, { username: SIM_USERS[2].username, firstName: SIM_USERS[2].firstName, count: 19 }],
        ]),
      ],
      [
        DEFAULT_GROUPS[1].groupId,
        new Map([
          [SIM_USERS[2].id, { username: SIM_USERS[2].username, firstName: SIM_USERS[2].firstName, count: 27 }],
          [SIM_USERS[3].id, { username: SIM_USERS[3].username, firstName: SIM_USERS[3].firstName, count: 12 }],
        ]),
      ],
    ])
  );
  const nextIdRef = useRef(20);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [messages, setMessages] = useState<RichMessage[]>(() => {
    const now = Date.now();
    return [
      {
        id: 1,
        groupId: BOT_DM_ID,
        senderId: BOT_ID,
        senderName: BOT_NAME,
        senderUsername: BOT_USERNAME,
        senderRole: 'bot',
        imageUrl: START_BANNER_URL,
        text:
          `**Welcome to Elite Giveaways**\n` +
          `Everything in one place for 100% free group giveaways & 24h daily races\n\n` +
          `🎉 **Free Giveaways** · 🏆 **24h Daily Races** · ⏳ **Hold Still** · 🏁 **Chat Race**\n` +
          `Sponsored by @comworldwide\n\n` +
          `Please choose an option below`,
        timestamp: now - 300000,
        inlineButtons: [
          [
            { label: '🎉 Host Free Giveaway', callbackData: 'start:airdrop' },
            { label: '🏁 Live Giveaway', callbackData: 'start:giveaway' },
          ],
          [
            { label: '🏆 24h Daily Race', callbackData: 'start:daily' },
            { label: '📌 Pick Group', callbackData: 'start:pickgc' },
          ],
          [
            { label: '💬 Commands', callbackData: 'start:help' },
            { label: '👑 Owner Dashboard', callbackData: 'owner:dash' },
          ],
          [{ label: 'Export Bot (.zip)', callbackData: 'export:zip' }],
        ],
      },
      {
        id: 2,
        groupId: DEFAULT_GROUPS[0].groupId,
        senderId: BOT_ID,
        senderName: BOT_NAME,
        senderUsername: BOT_USERNAME,
        senderRole: 'bot',
        isService: true,
        text: `${BOT_NAME} (@${BOT_USERNAME}) connected — Ready for free 24h Daily Races, Giveaways, Hold Still & Chat Races`,
        timestamp: now - 240000,
      },
      {
        id: 3,
        groupId: DEFAULT_GROUPS[0].groupId,
        senderId: SIM_USERS[3].id,
        senderName: SIM_USERS[3].firstName,
        senderUsername: SIM_USERS[3].username,
        senderRole: SIM_USERS[3].role,
        text: 'Ready for the next 24-hour daily race!',
        timestamp: now - 160000,
      },
      {
        id: 4,
        groupId: DEFAULT_GROUPS[0].groupId,
        senderId: SIM_USERS[4].id,
        senderName: SIM_USERS[4].firstName,
        senderUsername: SIM_USERS[4].username,
        senderRole: SIM_USERS[4].role,
        replyToId: 3,
        text: 'Same here — Hold Still and timed giveaways are super fun too.',
        timestamp: now - 120000,
      },
      {
        id: 5,
        groupId: DEFAULT_GROUPS[1].groupId,
        senderId: BOT_ID,
        senderName: BOT_NAME,
        senderUsername: BOT_USERNAME,
        senderRole: 'bot',
        isService: true,
        text: `${BOT_NAME} connected · Ready for 100% free group giveaways & daily races`,
        timestamp: now - 200000,
      },
    ];
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(groups));
    } catch {
      // ignore storage errors
    }
  }, [groups]);

  const activeGroup = groups.find((g) => g.groupId === activeChatId) ?? null;
  const isBotDm = activeChatId === BOT_DM_ID;
  const activeSender = SIM_USERS.find((u) => u.id === senderId) ?? SIM_USERS[0];

  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (m) =>
          m.groupId === activeChatId &&
          (m.visibleToUserId === undefined || m.visibleToUserId === activeSender.id)
      ),
    [messages, activeChatId, activeSender.id]
  );

  const replyTargetMsg = visibleMessages.find((m) => m.id === replyToId) ?? null;

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, activeChatId]);

  const slashSuggestions = useMemo(() => {
    if (!inputText.startsWith('/')) return [];
    const typed = inputText.split(' ')[0].toLowerCase();
    return BOT_COMMANDS.filter(
      (c) => (isBotDm || !GIVEAWAY_DM_COMMANDS.has(c.command)) && c.command.startsWith(typed)
    ).slice(0, 8);
  }, [inputText, isBotDm]);

  const chatListItems = useMemo(() => {
    const getLast = (chatId: number) => {
      const list = messages.filter((m) => m.groupId === chatId);
      const last = list[list.length - 1];
      if (!last) return { text: 'No messages yet', ts: Date.now() };
      return {
        text: last.deleted ? `Removed by ${BOT_NAME}` : last.text.replace(/\*\*|`/g, '').split('\n')[0],
        ts: last.timestamp,
      };
    };

    const items = [
      {
        id: BOT_DM_ID,
        title: BOT_NAME,
        subtitle: `@${BOT_USERNAME}`,
        type: 'bot' as const,
        ...getLast(BOT_DM_ID),
      },
      ...groups.map((g) => ({
        id: g.groupId,
        title: g.groupTitle,
        subtitle: `${g.memberCount} members`,
        type: 'group' as const,
        ...getLast(g.groupId),
      })),
    ];

    const q = chatSearch.trim().toLowerCase();
    return q
      ? items.filter((i) => i.title.toLowerCase().includes(q) || i.text.toLowerCase().includes(q))
      : items;
  }, [groups, messages, chatSearch]);

  const pushMessage = (msg: Omit<RichMessage, 'id' | 'timestamp'>) => {
    const id = nextIdRef.current++;
    setMessages((prev) => [...prev, { ...msg, id, timestamp: Date.now() }]);
    return id;
  };

  const botReply = (
    chatId: number,
    text: string,
    replyTo?: number,
    inlineButtons?: InlineBtn[][],
    imageUrl?: string,
    opts?: { ephemeral?: boolean; visibleToUserId?: number; cardPreview?: PreviewCardData }
  ) => {
    return pushMessage({
      groupId: chatId,
      senderId: BOT_ID,
      senderName: BOT_NAME,
      senderUsername: BOT_USERNAME,
      senderRole: 'bot',
      text,
      replyToId: replyTo,
      inlineButtons,
      imageUrl,
      ephemeral: opts?.ephemeral,
      visibleToUserId: opts?.visibleToUserId,
      cardPreview: opts?.cardPreview,
    });
  };

  const formatGroupDisplay = (g?: GroupSettings | null) => {
    if (!g) return '**Group**';
    return g.groupUsername
      ? `@${g.groupUsername} (**${g.groupTitle}**)`
      : `**${g.groupTitle}** (\`${g.groupId}\`)`;
  };

  const buildGroupPickerButtons = (): InlineBtn[][] =>
    groups.map((g) => [
      {
        label: g.groupUsername ? `📢 @${g.groupUsername} · ${g.groupTitle}` : `📢 ${g.groupTitle}`,
        callbackData: `gvpick:${g.groupId}`,
      },
    ]);

  const promptDmGroupPicker = (replyTo?: number) => {
    botReply(
      BOT_DM_ID,
      '**Choose a connected group/channel** to manage free giveaways & daily races:',
      replyTo,
      buildGroupPickerButtons()
    );
  };

  // Live 1-second countdown ticker for active Hold Still and Chat Race events
  useEffect(() => {
    const activeEvents = giveaways.filter((ev) => ev.active);
    if (activeEvents.length === 0) return;

    const timer = setInterval(() => {
      const now = Date.now();
      const finished: GiveawayEvent[] = [];

      setGiveaways((prev) =>
        prev.map((ev) => {
          if (!ev.active) return ev;
          if (now >= ev.endsAt) {
            finished.push(ev);
            return { ...ev, active: false };
          }
          return ev;
        })
      );

      setMessages((prev) =>
        prev.map((m) => {
          const ev = activeEvents.find((item) => item.bannerMsgId === m.id);
          if (!ev) return m;
          if (now >= ev.endsAt) {
            if (ev.mode === 'race') {
              const racers = Object.values(ev.raceCounts || {}).sort((a, b) => b.count - a.count);
              const winner = racers[0];
              const winnerLine = winner
                ? `🏆 **Winner:** @${winner.username || winner.firstName} with **${winner.count}** messages!`
                : 'No winner (no messages recorded during race).';
              return {
                ...m,
                text: `🏁 **Chat Race ENDED!**\n──────────────────\n🎁 **Prize:** ${ev.prize}\n${winnerLine}`,
                inlineButtons: undefined,
              };
            }
            const winnerLine = ev.leaderUsername
              ? `🏆 **Winner:** @${ev.leaderUsername}`
              : '🏁 **Ended:** No winner (no messages sent)';
            return {
              ...m,
              text: `🏁 **Staying Still ENDED!**\n──────────────────\n🎁 **Prize:** ${ev.prize}\n${winnerLine}`,
              inlineButtons: undefined,
            };
          }
          return { ...m, text: buildLiveEventText(ev, now) };
        })
      );

      for (const ev of finished) {
        if (ev.mode === 'race') {
          const racers = Object.values(ev.raceCounts || {}).sort((a, b) => b.count - a.count);
          const winner = racers[0];
          if (winner) {
            botReply(
              ev.groupId,
              `🏆 **Chat Race Finished!**\n\nCongratulations @${winner.username || winner.firstName}! You won the race with **${winner.count}** messages and won **${ev.prize}**!`
            );
          } else {
            botReply(
              ev.groupId,
              `🏁 **Chat Race Ended!** No eligible messages were received for **${ev.prize}**.`
            );
          }
        } else if (ev.leaderUsername) {
          botReply(
            ev.groupId,
            `🏆 **Staying Still Ended!**\n\n@${ev.leaderUsername} held the lead for **${formatCountdown(ev.holdDurationSec)}** without interruption and won **${ev.prize}**!`
          );
        } else {
          botReply(
            ev.groupId,
            `🏁 **Event Ended!** No messages were received for **${ev.prize}**.`
          );
        }
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [giveaways]);

  // Live 30-second participant count & remaining time refresh for active airdrops
  useEffect(() => {
    const activeDrops = airdrops.filter((d) => d.status === 'active');
    if (activeDrops.length === 0) return;

    const timer = setInterval(() => {
      const now = Date.now();
      const finished: AirdropDraft[] = [];
      const refreshed: AirdropDraft[] = [];

      setAirdrops((prev) =>
        prev.map((d) => {
          if (d.status !== 'active') return d;
          if (now >= d.endsAt) {
            finished.push(d);
            return { ...d, status: 'finalized' };
          }
          if (now - d.lastCardUpdateAt >= 30_000) {
            const next = { ...d, lastCardUpdateAt: now };
            refreshed.push(next);
            return next;
          }
          return d;
        })
      );

      if (refreshed.length > 0 || finished.length > 0) {
        const hasCardId = (d: AirdropDraft, mid: number) =>
          d.cardMsgId === mid || Object.values(d.cardMsgIds ?? {}).includes(mid);
        setMessages((prev) =>
          prev.map((m) => {
            const doneDrop = finished.find((d) => hasCardId(d, m.id));
            if (doneDrop) {
              return {
                ...m,
                text: buildAirdropEndedText(doneDrop),
                inlineButtons: undefined,
              };
            }
            const updDrop = refreshed.find((d) => hasCardId(d, m.id));
            if (updDrop) {
              return {
                ...m,
                text: buildAirdropCardText(updDrop, now),
              };
            }
            return m;
          })
        );
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [airdrops]);

  const buildOwnerLiveText = () => {
    const activeDaily = groups.filter((g) => dailyGiveaways[g.groupId]?.enabled);
    const activeEvents = giveaways.filter((e) => e.active);
    const activeDrops = airdrops.filter((a) => a.status === 'active');

    const dailyLines =
      activeDaily.length > 0
        ? activeDaily.map((g, i) => {
            const cfg = dailyGiveaways[g.groupId]!;
            return `${i + 1}. **${g.groupTitle}** — Top **${cfg.topN}** · ${cfg.giftLabel} (${formatRaceTimeLeft(cfg.endsAt, Date.now())})`;
          })
        : ['• No 24h daily races active'];

    const evLines =
      activeEvents.length > 0
        ? activeEvents.map((e, i) => {
            const grp = groups.find((g) => g.groupId === e.groupId);
            return `${i + 1}. **${grp?.groupTitle ?? e.groupId}** · ${e.mode === 'race' ? 'Chat Race' : 'Hold Still'} — **${e.prize}**`;
          })
        : ['• No live group events active'];

    const dropLines =
      activeDrops.length > 0
        ? activeDrops.map(
            (d, i) =>
              `${i + 1}. \`${d.code}\` — ${d.giftLabel} × **${d.totalGifts}** winners (${d.entrants.length} entered)`
          )
        : ['• No live raffle airdrops active'];

    return (
      `🎁 **Owner Dashboard — Live Giveaways**\n` +
      `Active Daily: **${activeDaily.length}** · Live Events: **${activeEvents.length}** · Airdrops: **${activeDrops.length}**\n\n` +
      `**⭐ 24h Daily Races**\n${dailyLines.join('\n')}\n\n` +
      `**🏁 Live Group Contests**\n${evLines.join('\n')}\n\n` +
      `**🎲 Timed Airdrops**\n${dropLines.join('\n')}`
    );
  };

  const buildOwnerGroupsText = (sourceGroups: GroupSettings[] = groups) => {
    const rows = sourceGroups.map((g, idx) => {
      const dailyOn = dailyGiveaways[g.groupId]?.enabled;
      const liveEv = giveaways.some((e) => e.groupId === g.groupId && e.active);
      const status = [
        dailyOn ? '24h Daily LIVE' : 'Daily Off',
        liveEv ? 'Event LIVE' : 'No Live Event',
      ].join(' · ');
      return `${idx + 1}. **${g.groupTitle}** (\`${g.groupId}\`)\n   ${status}`;
    });
    return (
      `👥 **Owner Dashboard — Groups**\n` +
      `Total Groups: **${sourceGroups.length}**\n\n` +
      rows.join('\n\n')
    );
  };

  const buildOwnerTabText = (
    tab: 'live' | 'groups' | 'people' | 'history',
    sourceGroups: GroupSettings[] = groups
  ) => {
    if (tab === 'live') return buildOwnerLiveText();
    if (tab === 'people') {
      const lines = SIM_USERS.map(
        (u, idx) => `${idx + 1}. **${u.firstName}** (@${u.username}) · ID \`${u.id}\``
      );
      return `👤 **Owner Dashboard — People**\nTotal Seen: **${SIM_USERS.length}**\n\n${lines.join('\n')}`;
    }
    if (tab === 'history') {
      const recentLines = airdrops.slice(0, 8).map(
        (d, idx) =>
          `${idx + 1}. \`${d.code}\` — **${d.giftLabel}** (${d.status === 'active' ? 'Active' : 'Ended'}) · ${d.entrants.length} entries`
      );
      return (
        `📜 **Owner Dashboard — Giveaway History**\n` +
        `Total Timed Giveaways: **${airdrops.length}**\n\n` +
        (recentLines.length > 0 ? recentLines.join('\n') : '_No timed giveaways created yet._')
      );
    }
    return buildOwnerGroupsText(sourceGroups);
  };

  const buildOwnerDashboardButtons = (
    sourceGroups: GroupSettings[] = groups,
    activeTab: 'live' | 'groups' | 'people' | 'history' = 'live'
  ): InlineBtn[][] => {
    const lbl = (k: 'live' | 'groups' | 'people' | 'history', t: string) =>
      activeTab === k ? `• ${t} •` : t;
    const rows: InlineBtn[][] = [
      [
        { label: lbl('live', '🎁 Live'), callbackData: 'ownertab:live' },
        { label: lbl('groups', '👥 Groups'), callbackData: 'ownertab:groups' },
      ],
      [
        { label: lbl('people', '👤 People'), callbackData: 'ownertab:people' },
        { label: lbl('history', '📜 History'), callbackData: 'ownertab:history' },
      ],
    ];
    if (activeTab === 'groups') {
      rows.push(
        sourceGroups.map((g) => ({
          label: `Open: ${g.groupTitle.split(' ')[0]}`,
          callbackData: `nav:${g.groupId}`,
        }))
      );
    }
    rows.push([{ label: '📣 Broadcast Update', callbackData: 'owner:broadcast' }]);
    return rows;
  };

  const handleInlineClick = async (callbackData: string, msgId: number) => {
    if (callbackData === 'export:zip') {
      await downloadGuardianZip(groups);
      botReply(
        activeChatId,
        'Downloaded `tg_guardian_fadehost.zip` (extract at server root, set `BOT_TOKEN` in `.env`, startup file: `bot.py`).'
      );
      return;
    }

    if (callbackData === 'owner:dash') {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.');
        return;
      }
      botReply(
        activeChatId,
        buildOwnerTabText('live'),
        undefined,
        buildOwnerDashboardButtons(groups, 'live')
      );
      return;
    }

    if (callbackData === 'owner:broadcast') {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.');
        return;
      }
      if (!isBotDm) {
        botReply(
          activeChatId,
          '🔒 `/broadcast` works only in **my DM**. Tap below to open DM.',
          undefined,
          [[{ label: 'Open Bot DM', callbackData: 'nav:dm' }]],
          undefined,
          { ephemeral: true, visibleToUserId: activeSender.id }
        );
        return;
      }
      setDailyWizard(null);
      setAirdropWizard(null);
      setBroadcastWizard({ step: 'compose', preview: '' });
      botReply(
        BOT_DM_ID,
        '📣 **Owner Broadcast**\n\nSend the update message you want to broadcast now (text, link, or announcement), or tap **Cancel**.\n_Tip: You can also run `/broadcast <message>` directly._',
        undefined,
        [[{ label: '❌ Cancel', callbackData: 'owner:bcast:cancel' }]]
      );
      return;
    }

    if (callbackData.startsWith('owner:bcast:')) {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.');
        return;
      }
      if (!isBotDm) return;
      const action = callbackData.split(':')[2];
      const editBcastMsg = (text: string, buttons?: InlineBtn[][]) =>
        setMessages((prev) =>
          prev.map((m) => (m.id === msgId ? { ...m, text, inlineButtons: buttons } : m))
        );

      if (action === 'cancel') {
        setBroadcastWizard(null);
        editBcastMsg('Broadcast cancelled.');
        return;
      }

      if (action === 'recompose') {
        setBroadcastWizard({ step: 'compose', preview: '' });
        editBcastMsg('📣 Send the new message you want to broadcast now:', [
          [{ label: '❌ Cancel', callbackData: 'owner:bcast:cancel' }],
        ]);
        return;
      }

      if (!broadcastWizard || !broadcastWizard.preview) {
        editBcastMsg('Draft expired. Run `/broadcast` again.');
        return;
      }

      if (action === 'users' || action === 'groups' || action === 'both') {
        const preview = broadcastWizard.preview;
        const userTargetCount = Math.max(0, SIM_USERS.length - 1);
        const groupTargetCount = groups.length;
        const targetLabel =
          action === 'users'
            ? 'Bot Users'
            : action === 'groups'
              ? 'Connected Groups'
              : 'Users & Groups';
        const delivered =
          action === 'users'
            ? userTargetCount
            : action === 'groups'
              ? groupTargetCount
              : userTargetCount + groupTargetCount;

        if (action === 'groups' || action === 'both') {
          for (const grp of groups) {
            botReply(grp.groupId, `📣 **Update from @${BOT_USERNAME}**\n\n${preview}`);
          }
        }
        if (action === 'users' || action === 'both') {
          botReply(
            BOT_DM_ID,
            `📬 **Bot User Inbox Copy** _(delivered to ${userTargetCount} users)_\n\n${preview}`
          );
        }

        setBroadcastWizard(null);
        editBcastMsg(
          `✅ **Broadcast Complete** (${targetLabel})\n\n` +
            `• **Targeted:** ${delivered}\n` +
            `• **Delivered:** ${delivered}\n` +
            `• **Failed / Blocked:** 0`
        );
      }
      return;
    }

    if (callbackData.startsWith('start:')) {
      const action = callbackData.split(':')[1];
      if (action === 'close') {
        setMessages((prev) => prev.filter((m) => m.id !== msgId));
        return;
      }
      if (action === 'help') {
        executeCommand('/help', msgId);
        return;
      }
      if (action === 'addgroup') {
        botReply(
          activeChatId,
          `In Telegram, this button opens \`https://t.me/${BOT_USERNAME}?startgroup=true\` to connect a group for free giveaways & daily races.`
        );
        return;
      }
      if (
        action === 'airdrop' ||
        action === 'giveaway' ||
        action === 'daily' ||
        action === 'pickgc'
      ) {
        executeCommand(`/${action}`, msgId);
        return;
      }
      return;
    }

    if (callbackData.startsWith('ownertab:')) {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.');
        return;
      }
      const tab = callbackData.split(':')[1] as 'live' | 'groups' | 'people' | 'history';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: buildOwnerTabText(tab, groups),
                inlineButtons: buildOwnerDashboardButtons(groups, tab),
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('evend:')) {
      const evId = callbackData.split(':')[1];
      const ev = giveaways.find((item) => item.id === evId);
      if (!ev || !ev.active) return;
      if (activeSender.role !== 'owner') {
        botReply(ev.groupId, 'Only the group owner can end a giveaway event.');
        return;
      }
      setGiveaways((prev) =>
        prev.map((item) => (item.id === evId ? { ...item, active: false } : item))
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === ev.bannerMsgId
            ? {
                ...m,
                text: `🏁 **Event Stopped** by group owner.\n🎁 **Prize:** ${ev.prize}`,
                inlineButtons: undefined,
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('nav:')) {
      const targetId = Number(callbackData.split(':')[1]);
      setActiveChatId(targetId);
      setReplyToId(null);
      return;
    }

    if (callbackData === 'gvswitch') {
      if (!isBotDm) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: '**Choose a group** to manage free giveaways & daily races privately:',
                inlineButtons: buildGroupPickerButtons(),
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('gvpick:')) {
      if (!isBotDm) return;
      const gid = Number(callbackData.split(':')[1]);
      if (activeSender.role !== 'owner') {
        botReply(BOT_DM_ID, 'Only the **group owner** can manage giveaways for this group.');
        return;
      }
      setSelectedGiveawayGroupId(gid);
      const grp = groups.find((g) => g.groupId === gid);
      const panel = renderDailyPanel(gid);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: `Selected ${formatGroupDisplay(grp)} for free giveaways.\n\n${panel.text}`,
                inlineButtons: panel.buttons,
              }
            : m
        )
      );
      return;
    }

    if (callbackData === 'nav:dm') {
      setActiveChatId(BOT_DM_ID);
      setReplyToId(null);
      return;
    }

    if (callbackData.startsWith('help:')) {
      const topic = callbackData.split(':')[1];
      const map: Record<string, string> = {
        index:
          `**@${BOT_USERNAME} Free Giveaways & Daily Races**\nSelect a feature below:` +
          (isBotDm
            ? '\n\n`/airdrop` `/endairdrop` `/daily` `/giveaway` `/pickgc` `/endgiveaway` `/cancel`'
            : ''),
        daily:
          '**24-Hour Daily Race (`/daily`)**\n' +
          '• Group owner picks Top 1–20 chatters, prize label, and optional winner note.\n' +
          '• Runs an exact **24-hour** countdown from launch, pins the race banner, and announces winners automatically — **100% free**.\n' +
          '• Group admins and owners are excluded from the leaderboard.',
        airdrop:
          '**Timed Raffle Giveaway (`/airdrop`)**\n' +
          '• Pick custom duration (30s to 7d), custom prize text, custom Host name, and optional Must-Join chat.\n' +
          '• Uses an `"Enter the Giveaway"` Bot DM button, updates entry counts every 30 seconds, and lets you reroll winners.',
        giveaway:
          '**Hold Still & Chat Race (`/giveaway`)**\n' +
          '• `/giveaway 2m 300 stars` — Staying Still (hold the last message timer to win).\n' +
          '• `/giveaway race 2m 300 stars` — Chat Race (most messages before timer ends).\n' +
          '• `/endgiveaway` — Stop the active group event early.',
        cards:
          '**Group PNG Cards (`/dailyrace`, `/leaderboard`, `/rank`)**\n' +
          '• `/dailyrace` — Top 10 Daily Race PNG card (or inactive notice).\n' +
          '• `/leaderboard` — Top 10 most active group chatters.\n' +
          '• `/rank` — Member Rank Card PNG (yours or replied/tagged member).',
      };
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: map[topic] ?? map.index,
                inlineButtons:
                  topic === 'index'
                    ? HelpButtons()
                    : [[{ label: '« Back to Help', callbackData: 'help:index' }]],
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('drop:')) {
      const parts = callbackData.split(':');
      const action = parts[1];
      const arg = parts[2] ?? '';

      const editAdMsg = (text: string, buttons?: InlineBtn[][]) =>
        setMessages((prev) =>
          prev.map((m) => (m.id === msgId ? { ...m, text, inlineButtons: buttons } : m))
        );

      const defaultHost = activeSender.username
        ? `@${activeSender.username}`
        : activeSender.firstName;

      const buildAirdropReviewPayload = (wiz: AirdropWizardState) => {
        const allChats = [
          ...(wiz.mustJoinChat ? [wiz.mustJoinChat] : []),
          ...wiz.extraMustJoinChats,
        ].slice(0, MAX_JOIN_GATES);
        const condLine =
          allChats.length > 0
            ? `${allChats.join(' · ')} (${allChats.length}/${MAX_JOIN_GATES})`
            : 'Open to everyone';
        const gateRow: InlineBtn[] = [];
        if (wiz.mustJoinChat && allChats.length < MAX_JOIN_GATES) {
          gateRow.push({
            label: `✨ Add Join Gate (${allChats.length}/${MAX_JOIN_GATES})`,
            callbackData: 'drop:add_gate',
          });
        }
        if (wiz.extraMustJoinChats.length > 0) {
          gateRow.push({
            label: '🗑 Clear Extra Gates',
            callbackData: 'drop:clr_gates',
          });
        }
        const bChans = wiz.bonusChannels ?? [];
        const bChanLine =
          bChans.length > 0
            ? bChans.map((b) => `+1 entry: ${b}`).join(' · ') + ` (${bChans.length}/${MAX_BONUS_CHANNELS})`
            : 'None (optional — join for +1 entry)';
        const bChanRow: InlineBtn[] = [];
        if (bChans.length < MAX_BONUS_CHANNELS) {
          bChanRow.push({
            label: `✨ Add Bonus Channel (${bChans.length}/${MAX_BONUS_CHANNELS})`,
            callbackData: 'drop:add_bchan',
          });
        }
        if (bChans.length > 0) {
          bChanRow.push({
            label: '🗑 Clear Bonus Channels',
            callbackData: 'drop:clr_bchans',
          });
        }
        const buttons: InlineBtn[][] = [
          [{ label: '✨ Preview Giveaway', callbackData: 'drop:preview' }],
          [{ label: '🚀 Launch Free Giveaway', callbackData: 'drop:launch' }],
          ...(gateRow.length > 0 ? [gateRow] : []),
          ...(bChanRow.length > 0 ? [bChanRow] : []),
          [{ label: '« Edit Gate', callbackData: 'drop:step_req' }, { label: 'Cancel', callbackData: 'drop:cancel' }],
        ];
        return {
          text:
            `🎉 **Free Giveaway — Review & Launch**\n\n` +
            `• **Host:** ${wiz.hostName}\n` +
            `• **Prize:** ${wiz.totalSlots}× ${wiz.giftLabel}\n` +
            `• **Duration:** ${formatAirdropDuration(wiz.durationSec)}\n` +
            `• **Must Join:** ${condLine}\n` +
            `• **Bonus Chans:** ${bChanLine}\n` +
            `• **Cost:** **100% Free (Host delivers)**`,
          buttons,
        };
      };

      const buildPostTargetsMarkup = (code: string, cardMsgIds: Record<number, number>): InlineBtn[][] => {
        const postedIds = new Set(Object.keys(cardMsgIds).map(Number));
        return [
          ...groups.slice(0, MAX_POST_TARGETS).map((g) => [
            {
              label: postedIds.has(g.groupId)
                ? `✅ Posted to ${g.groupTitle} (Open)`
                : `📢 Post to ${g.groupTitle}`,
              callbackData: postedIds.has(g.groupId)
                ? `nav:${g.groupId}`
                : `drop:post:${code}:${g.groupId}`,
            },
          ]),
        ];
      };

      if (action === 'cancel') {
        setAirdropWizard(null);
        editAdMsg('✅ Airdrop setup cancelled.');
        return;
      }

      if (action === 'step_slots') {
        const cur: AirdropWizardState = airdropWizard ?? {
          step: 'slots',
          totalSlots: 10,
          durationSec: 300,
          giftLabel: '🎁 Mystery Prize',
          hostName: defaultHost,
          mustJoinChat: null,
          extraMustJoinChats: [],
          bonusChannels: [],
        };
        setAirdropWizard({ ...cur, step: 'slots' });
        editAdMsg(
          '🎁 **Free Giveaway — Step 1/6: Number of Winners**\n_Tap a number below or type any number from 1 to 100:_',
          [
            [
              { label: '5', callbackData: 'drop:slots:5' },
              { label: '10', callbackData: 'drop:slots:10' },
              { label: '15', callbackData: 'drop:slots:15' },
              { label: '25', callbackData: 'drop:slots:25' },
            ],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }

      if (action === 'slots') {
        const slots = Math.max(1, Math.min(100, Number(arg || 10)));
        const cur: AirdropWizardState = airdropWizard ?? {
          step: 'duration',
          totalSlots: slots,
          durationSec: 300,
          giftLabel: '🎁 Mystery Prize',
          hostName: defaultHost,
          mustJoinChat: null,
          extraMustJoinChats: [],
          bonusChannels: [],
        };
        setAirdropWizard({ ...cur, totalSlots: slots, step: 'duration' });
        editAdMsg(
          `⏳ **Free Giveaway — Step 2/6: Duration**\n• **Winners:** **${slots}**\n\nPick a duration below or tap **⏱ Custom Time** (e.g. \`45s\`, \`20m\`, \`2h\`, \`1d\`):`,
          [
            [
              { label: '2 min', callbackData: 'drop:dur:120' },
              { label: '5 min', callbackData: 'drop:dur:300' },
            ],
            [
              { label: '10 min', callbackData: 'drop:dur:600' },
              { label: '15 min', callbackData: 'drop:dur:900' },
            ],
            [{ label: '⏱ Custom Time', callbackData: 'drop:dur:custom' }],
            [
              { label: '« Back', callbackData: 'drop:step_slots' },
              { label: 'Cancel', callbackData: 'drop:cancel' },
            ],
          ]
        );
        return;
      }

      if (action === 'step_dur') {
        const cur = airdropWizard;
        if (!cur) return;
        setAirdropWizard({ ...cur, step: 'duration' });
        editAdMsg(
          `⏳ **Free Giveaway — Step 2/6: Duration**\n• **Winners:** **${cur.totalSlots}**\n\nPick a duration below or tap **⏱ Custom Time** (e.g. \`45s\`, \`20m\`, \`2h\`, \`1d\`):`,
          [
            [
              { label: '2 min', callbackData: 'drop:dur:120' },
              { label: '5 min', callbackData: 'drop:dur:300' },
            ],
            [
              { label: '10 min', callbackData: 'drop:dur:600' },
              { label: '15 min', callbackData: 'drop:dur:900' },
            ],
            [{ label: '⏱ Custom Time', callbackData: 'drop:dur:custom' }],
            [
              { label: '« Back', callbackData: 'drop:step_slots' },
              { label: 'Cancel', callbackData: 'drop:cancel' },
            ],
          ]
        );
        return;
      }

      if (action === 'dur') {
        const cur = airdropWizard;
        if (!cur) return;
        if (arg === 'custom') {
          setAirdropWizard({ ...cur, step: 'dur_custom' });
          editAdMsg(
            '⏱ **Enter Custom Giveaway Duration**\n\nSend your own duration between **30s** and **7d** (e.g. `45s`, `20m`, `2h`, `1d`, or plain minutes like `25`):',
            [
              [
                { label: '« Back', callbackData: 'drop:step_dur' },
                { label: 'Cancel', callbackData: 'drop:cancel' },
              ],
            ]
          );
          return;
        }
        const durSec = Math.max(30, Math.min(7 * 86400, Number(arg || 300)));
        setAirdropWizard({ ...cur, durationSec: durSec, step: 'gift' });
        editAdMsg(
          `🎁 **Free Giveaway — Step 3/6: Prize**\n• **Winners:** **${cur.totalSlots}** · **Duration:** **${formatAirdropDuration(durSec)}**\n\nType any custom prize text (e.g. \`50 USDT\`, \`Discord Nitro\`, \`VIP Role\`) or tap a quick preset below:`,
          [
            [
              { label: '🧸 Teddy Gift', callbackData: 'drop:gift:teddy' },
              { label: '❤️ Heart Gift', callbackData: 'drop:gift:heart' },
            ],
            [
              { label: '🎁 Gift Box', callbackData: 'drop:gift:giftbox' },
              { label: '💎 Diamond Prize', callbackData: 'drop:gift:diamond' },
            ],
            [
              { label: '« Back', callbackData: 'drop:step_dur' },
              { label: 'Cancel', callbackData: 'drop:cancel' },
            ],
          ]
        );
        return;
      }

      if (action === 'gift') {
        const cur = airdropWizard;
        if (!cur) return;
        const prize = resolvePrizeSpec(arg || 'teddy');
        const hostVal = cur.hostName || defaultHost;
        setAirdropWizard({
          ...cur,
          giftLabel: prize.label,
          hostName: hostVal,
          step: 'host',
        });
        editAdMsg(
          `👤 **Free Giveaway — Step 4/6: Host Name**\n• **Current Host:** \`${hostVal}\`\n\nTap below to keep this name, or type any custom host / brand name:`,
          [
            [{ label: `✅ Use ${hostVal.slice(0, 24)}`, callbackData: 'drop:host:keep' }],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }

      if (action === 'host' || action === 'step_req') {
        const cur = airdropWizard;
        if (!cur) return;
        setAirdropWizard({ ...cur, step: 'required_chat' });
        editAdMsg(
          `📢 **Free Giveaway — Step 5/6: Required Channel(s) / Group(s)**\n• **Host:** ${cur.hostName}\n\nSend **1 or up to ${MAX_JOIN_GATES}** \`@channel\` handles separated by space or new line (e.g. \`@Cwwotc @Comworldwide @comspirit\`), or tap **Skip**:`,
          [
            [{ label: '⏭ Skip (Open to Everyone)', callbackData: 'drop:req:skip' }],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }

      if (action === 'add_gate') {
        const cur = airdropWizard;
        if (!cur) return;
        const count = (cur.mustJoinChat ? 1 : 0) + cur.extraMustJoinChats.length;
        if (count >= MAX_JOIN_GATES) {
          botReply(BOT_DM_ID, `⚠️ Maximum of **${MAX_JOIN_GATES}** join gates reached.`);
          return;
        }
        setAirdropWizard({ ...cur, step: 'extra_required_chat' });
        editAdMsg(
          `✨ **Add Join Gate (${count + 1}/${MAX_JOIN_GATES})**\n\nSend 1 or more \`@channel\` handles (separated by space or new line) to add to the giveaway conditions:`,
          [
            [
              { label: '« Back to Review', callbackData: 'drop:step_ready' },
              { label: 'Cancel', callbackData: 'drop:cancel' },
            ],
          ]
        );
        return;
      }

      if (action === 'clr_gates') {
        const cur = airdropWizard;
        if (!cur) return;
        const next: AirdropWizardState = { ...cur, extraMustJoinChats: [], step: 'ready' };
        setAirdropWizard(next);
        const rev = buildAirdropReviewPayload(next);
        editAdMsg(rev.text, rev.buttons);
        return;
      }

      if (action === 'add_bchan') {
        const cur = airdropWizard;
        if (!cur) return;
        const bChans = cur.bonusChannels ?? [];
        if (bChans.length >= MAX_BONUS_CHANNELS) {
          botReply(BOT_DM_ID, `⚠️ Maximum of **${MAX_BONUS_CHANNELS}** bonus channels reached.`);
          return;
        }
        setAirdropWizard({ ...cur, step: 'bonus_channel' });
        editAdMsg(
          `✨ **Add Bonus Channel (${bChans.length + 1}/${MAX_BONUS_CHANNELS})**\n\nSend 1 or ${MAX_BONUS_CHANNELS} \`@channel\` handles or \`t.me/\` links for channels that grant **+1 bonus entry** to entrants:`,
          [
            [
              { label: '« Back to Review', callbackData: 'drop:step_ready' },
              { label: 'Cancel', callbackData: 'drop:cancel' },
            ],
          ]
        );
        return;
      }

      if (action === 'clr_bchans') {
        const cur = airdropWizard;
        if (!cur) return;
        const next: AirdropWizardState = { ...cur, bonusChannels: [], step: 'ready' };
        setAirdropWizard(next);
        const rev = buildAirdropReviewPayload(next);
        editAdMsg(rev.text, rev.buttons);
        return;
      }

      if (action === 'req' || action === 'step_ready') {
        const cur = airdropWizard;
        if (!cur) return;
        const mustJoin = action === 'req' && arg === 'skip' ? null : cur.mustJoinChat;
        const extras = action === 'req' && arg === 'skip' ? [] : cur.extraMustJoinChats;
        const bChans = cur.bonusChannels ?? [];
        const next: AirdropWizardState = {
          ...cur,
          mustJoinChat: mustJoin,
          extraMustJoinChats: extras,
          bonusChannels: bChans,
          step: 'ready',
        };
        setAirdropWizard(next);
        const rev = buildAirdropReviewPayload(next);
        editAdMsg(rev.text, rev.buttons);
        return;
      }

      if (action === 'preview') {
        const cur = airdropWizard;
        if (!cur) return;
        const now = Date.now();
        const previewDraft: AirdropDraft = {
          code: 'PREVIEW',
          creatorId: activeSender.id,
          hostName: cur.hostName || defaultHost,
          durationSec: cur.durationSec,
          endsAt: now + cur.durationSec * 1000,
          totalGifts: cur.totalSlots,
          giftLabel: cur.giftLabel,
          mustJoinChat: cur.mustJoinChat,
          extraMustJoinChats: cur.extraMustJoinChats,
          bonusChannels: cur.bonusChannels ?? [],
          broadcastEnabled: true,
          lastCardUpdateAt: now,
          entrants: [],
          status: 'active',
        };
        editAdMsg(buildAirdropCardText(previewDraft, now), [
          [{ label: '🎉 Enter the Giveaway', callbackData: 'drop:preview_entry' }],
          [{ label: '🚀 Launch Free Giveaway', callbackData: 'drop:launch' }],
          [
            { label: '« Back to Review', callbackData: 'drop:step_ready' },
            { label: 'Cancel', callbackData: 'drop:cancel' },
          ],
        ]);
        return;
      }

      if (action === 'preview_entry') {
        botReply(
          BOT_DM_ID,
          'ℹ️ **Preview Only** — Tap **🚀 Launch Free Giveaway** above to post this giveaway live.'
        );
        return;
      }

      if (action === 'launch') {
        const cur = airdropWizard;
        if (!cur) return;
        const now = Date.now();
        const code = Math.random().toString(36).slice(2, 8);
        const targetGroupId = selectedGiveawayGroupId ?? groups[0].groupId;
        const draft: AirdropDraft = {
          code,
          creatorId: activeSender.id,
          hostName: cur.hostName || defaultHost,
          durationSec: cur.durationSec,
          endsAt: now + cur.durationSec * 1000,
          totalGifts: cur.totalSlots,
          giftLabel: cur.giftLabel,
          mustJoinChat: cur.mustJoinChat,
          extraMustJoinChats: cur.extraMustJoinChats,
          bonusChannels: cur.bonusChannels ?? [],
          broadcastEnabled: true,
          lastCardUpdateAt: now,
          entrants: [],
          status: 'active',
        };
        const cardText = buildAirdropCardText(draft, now);
        const cardId = botReply(
          targetGroupId,
          cardText,
          undefined,
          [
            [{ label: '🎉 Enter the Giveaway', callbackData: `drop:enter:${code}` }],
            [{ label: '⚡ Draw Now', callbackData: `drop:draw:${code}` }],
          ]
        );
        const cardMsgIds = { [targetGroupId]: cardId };
        draft.cardMsgId = cardId;
        draft.cardMsgIds = cardMsgIds;
        setAirdrops((prev) => [draft, ...prev]);
        setAirdropWizard(null);
        editAdMsg(
          `✅ **Giveaway Live!** Posted to **1/${MAX_POST_TARGETS}** channel/group (**${groups.find((g) => g.groupId === targetGroupId)?.groupTitle ?? 'Group'}**).\n` +
            `You can post this giveaway to up to **${MAX_POST_TARGETS}** channels or groups below — all cards stay synced every **30s**:`,
          buildPostTargetsMarkup(code, cardMsgIds)
        );
        return;
      }

      if (action === 'post') {
        const code = parts[2] ?? '';
        const targetGid = Number(parts[3]);
        const drop = airdrops.find((a) => a.code === code && a.status === 'active');
        if (!drop || !Number.isFinite(targetGid)) return;
        const existingMap = { ...(drop.cardMsgIds ?? {}) };
        if (drop.cardMsgId && !Object.values(existingMap).includes(drop.cardMsgId)) {
          existingMap[selectedGiveawayGroupId ?? groups[0].groupId] = drop.cardMsgId;
        }
        if (existingMap[targetGid]) {
          setActiveChatId(targetGid);
          return;
        }
        if (Object.keys(existingMap).length >= MAX_POST_TARGETS) {
          botReply(BOT_DM_ID, `⚠️ Maximum of **${MAX_POST_TARGETS}/${MAX_POST_TARGETS}** channels/groups reached.`);
          return;
        }
        const now = Date.now();
        const cardId = botReply(
          targetGid,
          buildAirdropCardText(drop, now),
          undefined,
          [
            [{ label: '🎉 Enter the Giveaway', callbackData: `drop:enter:${code}` }],
            [{ label: '⚡ Draw Now', callbackData: `drop:draw:${code}` }],
          ]
        );
        const nextMap = { ...existingMap, [targetGid]: cardId };
        setAirdrops((prev) =>
          prev.map((a) => (a.code === code ? { ...a, cardMsgIds: nextMap } : a))
        );
        const countNow = Object.keys(nextMap).length;
        editAdMsg(
          `✅ **Giveaway Synced!** Posted to **${countNow}/${MAX_POST_TARGETS}** channels/groups.\n` +
            `All posted cards update entries & timers together automatically.`,
          buildPostTargetsMarkup(code, nextMap)
        );
        return;
      }

      if (action === 'demo') {
        const durSec = Math.max(30, Math.min(7 * 86400, Number(arg || 300)));
        const now = Date.now();
        const code = Math.random().toString(36).slice(2, 8);
        const targetGroupId = selectedGiveawayGroupId ?? groups[0].groupId;
        const draft: AirdropDraft = {
          code,
          creatorId: activeSender.id,
          hostName: defaultHost,
          durationSec: durSec,
          endsAt: now + durSec * 1000,
          totalGifts: 15,
          giftLabel: 'NFT GIVEAWAY',
          mustJoinChat: '@Cwwotc',
          extraMustJoinChats: ['@Comworldwide', '@comspirit'],
          broadcastEnabled: true,
          lastCardUpdateAt: now,
          entrants: [
            { id: SIM_USERS[3].id, username: SIM_USERS[3].username, firstName: SIM_USERS[3].firstName },
          ],
          status: 'active',
        };
        const cardText = buildAirdropCardText(draft, now);
        const cardId = botReply(
          targetGroupId,
          cardText,
          undefined,
          [
            [{ label: '🎉 Enter the Giveaway', callbackData: `drop:enter:${code}` }],
            [{ label: '⚡ Draw Now', callbackData: `drop:draw:${code}` }],
          ]
        );
        const cardMsgIds = { [targetGroupId]: cardId };
        setAirdrops((prev) => [{ ...draft, cardMsgId: cardId, cardMsgIds }, ...prev]);
        editAdMsg(
          `✅ **Giveaway Posted!** (\`${formatAirdropDuration(durSec)}\` · **1/${MAX_POST_TARGETS}** posted)\n` +
            `Direct Link: \`t.me/${BOT_USERNAME}?start=drop_${code}\``,
          buildPostTargetsMarkup(code, cardMsgIds)
        );
        return;
      }

      if (action === 'enter' || action === 'join') {
        const drop = airdrops.find((a) => a.code === arg && a.status === 'active');
        if (!drop) {
          botReply(activeChatId, '🏁 This giveaway has already ended.');
          return;
        }
        const already = drop.entrants.some((e) => e.id === activeSender.id);
        const updatedEntrants = already
          ? drop.entrants
          : [
              ...drop.entrants,
              { id: activeSender.id, username: activeSender.username, firstName: activeSender.firstName },
            ];
        const nextDrop: AirdropDraft = { ...drop, entrants: updatedEntrants };
        setAirdrops((prev) => prev.map((a) => (a.code === arg ? nextDrop : a)));
        if (!isBotDm) {
          setActiveChatId(BOT_DM_ID);
          setReplyToId(null);
        }
        const remSec = Math.max(0, Math.ceil((drop.endsAt - Date.now()) / 1000));
        const bChanNote =
          drop.bonusChannels && drop.bonusChannels.length > 0
            ? `\n• **Bonus Channel Entries:** +${drop.bonusChannels.length}/${drop.bonusChannels.length} (verified!) 🎟`
            : '';
        botReply(
          BOT_DM_ID,
          already
            ? `✅ You already entered **${drop.totalGifts}× ${drop.giftLabel}**!${bChanNote}\n• **Total Entries:** ${updatedEntrants.length}\n• **Ends in:** ${formatAirdropDuration(remSec)}`
            : `✅ **You entered the giveaway! Good luck! 🍀**\n\n• **Host:** ${drop.hostName}\n• **Total Entries:** ${updatedEntrants.length} _(card updates every 30s)_${bChanNote}\n• **Ends in:** ${formatAirdropDuration(remSec)}`
        );
        return;
      }

      if (action === 'draw') {
        const drop = airdrops.find((a) => a.code === arg && a.status === 'active');
        if (!drop) return;
        const cardIds = new Set([
          ...(drop.cardMsgId ? [drop.cardMsgId] : []),
          ...Object.values(drop.cardMsgIds ?? {}),
        ]);
        setAirdrops((prev) =>
          prev.map((a) => (a.code === arg ? { ...a, status: 'finalized' } : a))
        );
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId || cardIds.has(m.id)
              ? {
                  ...m,
                  text: buildAirdropEndedText(drop),
                  inlineButtons: undefined,
                }
              : m
          )
        );
        return;
      }
    }

    if (callbackData.startsWith('sd:')) {
      if (!isBotDm) return;
      const [, action, gidStr, arg] = callbackData.split(':');
      if (action === 'cancel') {
        setDailyWizard(null);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? { ...m, text: 'Daily race setup cancelled.', inlineButtons: undefined }
              : m
          )
        );
        return;
      }
      const gid = Number(gidStr);
      if (activeSender.role !== 'owner') {
        botReply(BOT_DM_ID, 'Only the **group owner** can configure this giveaway.');
        return;
      }
      const grpTitle = groups.find((g) => g.groupId === gid)?.groupTitle ?? 'Group';
      const wiz: DailyWizardState =
        dailyWizard && dailyWizard.groupId === gid
          ? dailyWizard
          : {
              groupId: gid,
              groupTitle: grpTitle,
              step: 'winners',
              topN: 5,
              giftLabel: '🎁 Mystery Prize',
              comment: '',
            };

      const editMsg = (text: string, buttons?: InlineBtn[][]) =>
        setMessages((prev) =>
          prev.map((m) => (m.id === msgId ? { ...m, text, inlineButtons: buttons } : m))
        );

      if (action === 'begin') {
        setBroadcastWizard(null);
        const next: DailyWizardState = { ...wiz, step: 'winners' };
        setDailyWizard(next);
        editMsg(
          `🎁 **Step 1/4 — Winners** (${grpTitle})\nHow many **top chatters** should win this 24-hour race?\n_Tap a button below or type any number from 1 to 20._`,
          buildWinnersButtons(gid)
        );
        return;
      }

      if (action === 'win') {
        const topN = Math.max(1, Math.min(20, Number(arg || 5)));
        const next: DailyWizardState = { ...wiz, topN, step: 'gift' };
        setDailyWizard(next);
        editMsg(
          `🎁 **Step 2/4 — Prize** (${grpTitle})\n**Winners:** Top **${topN}** chatters\n\nChoose a preset prize below or type any custom prize text:`,
          buildGiftsButtons(gid)
        );
        return;
      }

      if (action === 'step_gift') {
        const next: DailyWizardState = { ...wiz, step: 'gift' };
        setDailyWizard(next);
        editMsg(
          `🎁 **Step 2/4 — Prize** (${grpTitle})\n**Winners:** Top **${wiz.topN}** chatters\n\nChoose a preset prize below or type any custom prize text:`,
          buildGiftsButtons(gid)
        );
        return;
      }

      if (action === 'gift') {
        const prize = resolvePrizeSpec(arg ?? 'teddy');
        const next: DailyWizardState = {
          ...wiz,
          giftLabel: prize.label,
          step: 'comment',
        };
        setDailyWizard(next);
        editMsg(
          `💬 **Step 3/4 — Winner Note** (${grpTitle})\n**Winners:** Top **${wiz.topN}** · **Prize:** ${prize.label}\n\nWould you like to include a custom note when announcing winners?`,
          buildCommentButtons(gid)
        );
        return;
      }

      if (action === 'step_cmt') {
        const next: DailyWizardState = { ...wiz, step: 'comment' };
        setDailyWizard(next);
        editMsg(
          `💬 **Step 3/4 — Winner Note** (${grpTitle})\n**Winners:** Top **${wiz.topN}** · **Prize:** ${wiz.giftLabel}\n\nWould you like to include a custom note when announcing winners?`,
          buildCommentButtons(gid)
        );
        return;
      }

      if (action === 'cmt') {
        if (arg === 'yes') {
          setDailyWizard({ ...wiz, step: 'comment_text' });
          editMsg(
            '✍️ Type your **custom winner note** now (it will be included in the winner announcement):',
            [
              [{ label: 'Not Required', callbackData: `sd:cmt:${gid}:no` }],
              [{ label: 'Cancel', callbackData: 'sd:cancel' }],
            ]
          );
          return;
        }
        const next: DailyWizardState = { ...wiz, comment: '', step: 'review' };
        setDailyWizard(next);
        const rev = buildDailyReviewStep(next);
        editMsg(rev.text, rev.buttons);
        return;
      }

      if (action === 'review') {
        const next: DailyWizardState = { ...wiz, step: 'review' };
        setDailyWizard(next);
        const rev = buildDailyReviewStep(next);
        editMsg(rev.text, rev.buttons);
        return;
      }

      if (action === 'preview') {
        const now = Date.now();
        const endsAt = now + DAILY_RACE_DURATION_MS;
        editMsg(
          `🏁 **Daily Race Started! (24 Hours)**\n` +
            `📌 _Pinned in group_\n\n` +
            `🎁 **Prize:** **${wiz.giftLabel}** × Top **${wiz.topN}** Chatters\n` +
            `⏳ **Ends:** 24 hours from now (${formatRaceTimeLeft(endsAt, now)})\n` +
            `💬 Keep chatting to climb the leaderboard!\n` +
            `_Admins and owners are excluded._`,
          [
            [{ label: '🚀 Launch Free 24h Race', callbackData: `sd:confirm:${gid}` }],
            [
              { label: '« Back to Review', callbackData: `sd:review:${gid}` },
              { label: 'Cancel', callbackData: 'sd:cancel' },
            ],
          ]
        );
        return;
      }

      if (action === 'confirm') {
        const now = Date.now();
        const endsAt = now + DAILY_RACE_DURATION_MS;
        const raceMarker = `t:${Math.floor(endsAt / 1000)}`;
        const cfg: DailyGiveawayConfig = {
          groupId: gid,
          enabled: true,
          topN: wiz.topN,
          giftLabel: wiz.giftLabel,
          giftCostStars: 0,
          comment: wiz.comment,
          configuredBy: activeSender.id,
          startedAt: now,
          endsAt,
          raceMarker,
        };
        setDailyGiveaways((prev) => ({ ...prev, [gid]: cfg }));
        setDailyWizard(null);

        botReply(
          gid,
          `🏁 **Daily Race Started! (24 Hours)**\n` +
            `📌 _Pinned in group_\n\n` +
            `🎁 **Prize:** **${wiz.giftLabel}** × Top **${wiz.topN}** Chatters\n` +
            `⏳ **Ends:** 24 hours from now (${formatRaceTimeLeft(endsAt, now)})\n` +
            `💬 Keep chatting to climb the leaderboard!\n` +
            `_Admins and owners are excluded._`,
          undefined,
          undefined,
          EVENT_BANNER_URL
        );

        const panel = renderDailyPanel(gid, cfg);
        editMsg(
          `🚀 **24-Hour Daily Race Launched!**\nIt runs for **24 hours** from now and announces winners automatically (100% free).\n\n${panel.text}`,
          panel.buttons
        );
        return;
      }
    }

    if (callbackData.startsWith('vault:')) {
      const [, action, gidStr] = callbackData.split(':');
      const gid = Number(gidStr);
      if (activeSender.role !== 'owner') {
        botReply(gid, 'Only the **group owner** can manage daily races.');
        return;
      }
      const replyChat = isBotDm ? BOT_DM_ID : gid;
      if (action === 'open') {
        const panel = renderDailyPanel(gid);
        botReply(replyChat, panel.text, undefined, panel.buttons);
        return;
      }
      if (action === 'payout') {
        runDailyPayout(gid);
      }
      return;
    }
  };

  const buildWinnersButtons = (gid: number): InlineBtn[][] => [
    [
      { label: 'Top 1', callbackData: `sd:win:${gid}:1` },
      { label: 'Top 2', callbackData: `sd:win:${gid}:2` },
      { label: 'Top 3', callbackData: `sd:win:${gid}:3` },
      { label: 'Top 5', callbackData: `sd:win:${gid}:5` },
    ],
    [
      { label: 'Top 10', callbackData: `sd:win:${gid}:10` },
      { label: 'Top 15', callbackData: `sd:win:${gid}:15` },
      { label: 'Top 20', callbackData: `sd:win:${gid}:20` },
    ],
    [{ label: 'Cancel', callbackData: 'sd:cancel' }],
  ];

  const buildGiftsButtons = (gid: number): InlineBtn[][] => {
    const entries = Object.entries(PRIZE_PRESETS);
    const rows: InlineBtn[][] = [];
    for (let i = 0; i < entries.length; i += 2) {
      rows.push(
        entries.slice(i, i + 2).map(([key, val]) => ({
          label: val.label,
          callbackData: `sd:gift:${gid}:${key}`,
        }))
      );
    }
    rows.push([
      { label: '« Back', callbackData: `sd:begin:${gid}` },
      { label: 'Cancel', callbackData: 'sd:cancel' },
    ]);
    return rows;
  };

  const buildCommentButtons = (gid: number): InlineBtn[][] => [
    [
      { label: '💬 Add Note', callbackData: `sd:cmt:${gid}:yes` },
      { label: 'Not Required', callbackData: `sd:cmt:${gid}:no` },
    ],
    [
      { label: '« Back', callbackData: `sd:step_gift:${gid}` },
      { label: 'Cancel', callbackData: 'sd:cancel' },
    ],
  ];

  const buildDailyReviewStep = (wiz: DailyWizardState) => {
    const commentDisplay = wiz.comment ? `\`${wiz.comment}\`` : '_(none)_';
    return {
      text:
        `🚀 **Step 4/4 — Review & Launch 24h Race**\n` +
        `**Group:** ${wiz.groupTitle}\n` +
        `**Winners:** Top **${wiz.topN}** chatters\n` +
        `**Prize:** ${wiz.giftLabel}\n` +
        `**Note:** ${commentDisplay}\n` +
        `**Duration:** **24 hours** from launch _(auto-announces winners)_\n` +
        `**Cost:** **100% Free (Host delivers)**`,
      buttons: [
        [{ label: '✨ Preview Post', callbackData: `sd:preview:${wiz.groupId}` }],
        [{ label: '🚀 Launch Free 24h Race', callbackData: `sd:confirm:${wiz.groupId}` }],
        [
          { label: '« Back', callbackData: `sd:step_cmt:${wiz.groupId}` },
          { label: 'Cancel', callbackData: 'sd:cancel' },
        ],
      ] as InlineBtn[][],
    };
  };

  const renderDailyPanel = (gid: number, overrideCfg?: DailyGiveawayConfig | null) => {
    const grp = groups.find((g) => g.groupId === gid) ?? null;
    const grpDisplay = formatGroupDisplay(grp);
    const cfg = overrideCfg !== undefined ? overrideCfg : (dailyGiveaways[gid] ?? null);
    const map = dailyCountsRef.current.get(gid);
    const leaders = map
      ? Array.from(map.entries())
          .sort((a, b) => b[1].count - a[1].count)
          .slice(0, 5)
      : [];
    const leaderLines =
      leaders.length > 0
        ? leaders.map(([_, u], idx) => `${idx + 1}. @${u.username} — **${u.count}** msgs`).join('\n')
        : 'No eligible chat messages recorded yet.';
    const commentDisplay = cfg?.comment ? `\`${cfg.comment}\`` : '_(none)_';
    const dailyLine =
      cfg && cfg.enabled
        ? `**Status:** Active 24h Race (${formatRaceTimeLeft(cfg.endsAt, Date.now())})\n**Prize:** Top **${cfg.topN}** (1–20) · ${cfg.giftLabel}\n**Note:** ${commentDisplay}\n**Cost:** **Free (Host delivers)**`
        : '**Status:** Inactive _(tap Start Free 24h Race below)_';
    return {
      text:
        `🏆 **24-Hour Daily Chatter Race**\n` +
        `**Connected:** ${grpDisplay}\n` +
        `${dailyLine}\n\n` +
        `**Current Top Chatters (Admins excluded):**\n${leaderLines}`,
      buttons: [
        [{ label: '🚀 Start Free 24h Race', callbackData: `sd:begin:${gid}` }],
        [
          { label: '🏁 End Active Race', callbackData: `vault:payout:${gid}` },
          { label: '🔄 Switch Group', callbackData: 'gvswitch' },
        ],
      ] as InlineBtn[][],
    };
  };

  const recordDailyChatCount = (
    gid: number,
    user: { id: number; username: string; firstName: string }
  ) => {
    let gMap = dailyCountsRef.current.get(gid);
    if (!gMap) {
      gMap = new Map();
      dailyCountsRef.current.set(gid, gMap);
    }
    const existing = gMap.get(user.id);
    gMap.set(user.id, {
      username: user.username,
      firstName: user.firstName,
      count: (existing?.count ?? 0) + 1,
    });
  };

  const runDailyPayout = (gid: number) => {
    const replyChat = isBotDm ? BOT_DM_ID : gid;
    const cfg = dailyGiveaways[gid];
    if (!cfg || !cfg.enabled) {
      botReply(replyChat, 'No active 24h daily race. Run `/daily` first.');
      return;
    }
    const gMap = dailyCountsRef.current.get(gid);
    const ranked = gMap
      ? Array.from(gMap.entries())
          .sort((a, b) => b[1].count - a[1].count)
          .slice(0, cfg.topN)
      : [];
    setDailyGiveaways((prev) => ({
      ...prev,
      [gid]: { ...cfg, enabled: false },
    }));
    dailyCountsRef.current.set(gid, new Map());

    if (ranked.length === 0) {
      botReply(replyChat, '🏁 **24h Daily Race Ended** — no eligible chatters recorded.');
      return;
    }
    const winners = ranked.map(
      ([, info], idx) => `${idx + 1}. @${info.username} (${info.count} msgs) → **${cfg.giftLabel}**`
    );
    const commentBlock = cfg.comment ? `\n\n💬 _"${cfg.comment}"_` : '';
    const announcement =
      `🏆 **24h Daily Race Ended — Winners!**\n` +
      `Top **${winners.length}** chatter(s) won **${cfg.giftLabel}** _(host delivers)_:\n\n` +
      `${winners.join('\n')}${commentBlock}\n\n` +
      `🏁 _This race has ended. Run \`/daily\` to host another._`;
    botReply(gid, announcement);
    if (replyChat !== gid) {
      botReply(replyChat, announcement);
    }
  };

  const executeCommand = (raw: string, userMsgId: number) => {
    const [cmdRaw, ...restParts] = raw.trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase().split('@')[0];

    if (cmd === '/start') {
      const rows: InlineBtn[][] = [
        [
          { label: '🎉 Host Free Giveaway', callbackData: 'start:airdrop' },
          { label: '🏁 Live Giveaway', callbackData: 'start:giveaway' },
        ],
        [
          { label: '🏆 24h Daily Race', callbackData: 'start:daily' },
          { label: '📌 Pick Group', callbackData: 'start:pickgc' },
        ],
        [{ label: '💬 Commands', callbackData: 'start:help' }],
        [{ label: '➕ Add to a Group', callbackData: 'start:addgroup' }],
      ];
      if (activeSender.id === BOT_OWNER_ID) {
        rows.push([{ label: '👑 Owner Dashboard', callbackData: 'owner:dash' }]);
      }
      botReply(
        activeChatId,
        `**Welcome to Elite Giveaways**\n` +
          `Everything in one place for 100% free group giveaways & 24h daily races\n\n` +
          `🎉 **Free Giveaways** · 🏆 **24h Daily Races** · ⏳ **Hold Still** · 🏁 **Chat Race**\n` +
          `Sponsored by @comworldwide\n\n` +
          `Please choose an option below`,
        userMsgId,
        rows,
        isBotDm ? START_BANNER_URL : undefined
      );
      return;
    }

    if (cmd === '/dashboard') {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(
          activeChatId,
          'Access denied. Only the bot owner can view the admin dashboard.',
          userMsgId
        );
        return;
      }
      botReply(
        activeChatId,
        buildOwnerTabText('live'),
        userMsgId,
        buildOwnerDashboardButtons(groups, 'live')
      );
      return;
    }

    if (cmd === '/broadcast') {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.', userMsgId);
        return;
      }
      if (!isBotDm) {
        botReply(
          activeChatId,
          '🔒 `/broadcast` works only in **my DM**. Tap below to open DM.',
          undefined,
          [[{ label: 'Open Bot DM', callbackData: 'nav:dm' }]],
          undefined,
          { ephemeral: true, visibleToUserId: activeSender.id }
        );
        return;
      }
      setDailyWizard(null);
      setAirdropWizard(null);
      const inlineText = raw.replace(/^\/\S+/, '').trim();
      const draftText = inlineText || (replyTargetMsg ? replyTargetMsg.text : '');
      if (draftText) {
        const userCount = Math.max(0, SIM_USERS.length - 1);
        const groupCount = groups.length;
        setBroadcastWizard({ step: 'confirm', preview: draftText });
        botReply(
          BOT_DM_ID,
          `📣 **Broadcast Ready — Choose Audience**\n\n` +
            `• **Bot Users:** ${userCount}\n` +
            `• **Connected Groups:** ${groupCount}\n` +
            `• **Preview:** \`${draftText.slice(0, 120)}\`\n\n` +
            `_Users who blocked the bot or groups where bot lacks send access are safely skipped._`,
          userMsgId,
          [
            [
              { label: `👤 Bot Users (${userCount})`, callbackData: 'owner:bcast:users' },
              { label: `👥 Groups (${groupCount})`, callbackData: 'owner:bcast:groups' },
            ],
            [
              {
                label: `🌐 Users & Groups (${userCount + groupCount})`,
                callbackData: 'owner:bcast:both',
              },
            ],
            [
              { label: '✏️ Change Message', callbackData: 'owner:bcast:recompose' },
              { label: '❌ Cancel', callbackData: 'owner:bcast:cancel' },
            ],
          ]
        );
        return;
      }
      setBroadcastWizard({ step: 'compose', preview: '' });
      botReply(
        BOT_DM_ID,
        '📣 **Owner Broadcast**\n\nSend the update message you want to broadcast now (text, link, or announcement), or tap **Cancel**.\n_Tip: You can also run `/broadcast <message>` directly._',
        userMsgId,
        [[{ label: '❌ Cancel', callbackData: 'owner:bcast:cancel' }]]
      );
      return;
    }

    if (cmd === '/cancel') {
      const hadWizard = Boolean(dailyWizard || broadcastWizard || airdropWizard);
      setDailyWizard(null);
      setAirdropWizard(null);
      setBroadcastWizard(null);
      if (isBotDm) {
        setMessages((prev) => prev.filter((m) => m.groupId !== BOT_DM_ID));
        botReply(
          BOT_DM_ID,
          hadWizard ? '✅ Cancelled and cleared all messages.' : 'Nothing active to cancel.'
        );
      } else {
        botReply(
          activeChatId,
          hadWizard ? '✅ Cancelled your active bot DM setup.' : 'Nothing active to cancel.',
          userMsgId
        );
      }
      return;
    }

    if (cmd === '/help') {
      botReply(
        activeChatId,
        `**@${BOT_USERNAME} Free Giveaways & Daily Races**\nSelect a feature below:` +
          (isBotDm
            ? '\n\n`/airdrop` `/endairdrop` `/daily` `/giveaway` `/pickgc` `/endgiveaway` `/cancel`'
            : ''),
        userMsgId,
        HelpButtons()
      );
      return;
    }

    if (cmd === '/airdrop') {
      if (!isBotDm) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === userMsgId ? { ...m, deleted: true, deletedReason: 'Moved to private DM' } : m
          )
        );
        botReply(
          activeChatId,
          '🔒 `/airdrop` works in **my DM**. Tap below to create a free timed giveaway.',
          undefined,
          [[{ label: 'Open Bot DM for Giveaway', callbackData: 'nav:dm' }]],
          undefined,
          { ephemeral: true, visibleToUserId: activeSender.id }
        );
        return;
      }
      setDailyWizard(null);
      setBroadcastWizard(null);
      const defaultHost = activeSender.username
        ? `@${activeSender.username}`
        : activeSender.firstName;
      setAirdropWizard({
        step: 'slots',
        totalSlots: 15,
        durationSec: 300,
        giftLabel: '🎁 Mystery Prize',
        hostName: defaultHost,
        mustJoinChat: null,
        extraMustJoinChats: [],
        bonusChannels: [],
      });
      botReply(
        BOT_DM_ID,
        `🎁 **Free Giveaway — Step 1/6: Number of Winners**\n` +
          `Create a 100% free timed giveaway with up to **5 Must-Join chats**, up to **5 posted channels/groups**, and live **30s** participant updates.\n\n` +
          `_Tap a number below, type 1–100, or launch an instant sample:_`,
        userMsgId,
        [
          [
            { label: '5', callbackData: 'drop:slots:5' },
            { label: '10', callbackData: 'drop:slots:10' },
            { label: '15', callbackData: 'drop:slots:15' },
            { label: '25', callbackData: 'drop:slots:25' },
          ],
          [
            { label: '⚡ Instant Sample: 15 Winners (5m)', callbackData: 'drop:demo:300' },
            { label: 'Cancel', callbackData: 'drop:cancel' },
          ],
        ]
      );
      return;
    }

    if (cmd === '/endairdrop') {
      const activeDrop = airdrops.find((a) => a.creatorId === activeSender.id && a.status === 'active');
      if (!activeDrop) {
        botReply(activeChatId, 'No active timed giveaway found.', userMsgId);
        return;
      }
      const cardIds = new Set([
        ...(activeDrop.cardMsgId ? [activeDrop.cardMsgId] : []),
        ...Object.values(activeDrop.cardMsgIds ?? {}),
      ]);
      setAirdrops((prev) =>
        prev.map((a) => (a.code === activeDrop.code ? { ...a, status: 'finalized' } : a))
      );
      setMessages((prev) =>
        prev.map((m) =>
          cardIds.has(m.id)
            ? { ...m, text: buildAirdropEndedText(activeDrop), inlineButtons: undefined }
            : m
        )
      );
      botReply(activeChatId, `✅ Ended giveaway \`${activeDrop.code}\` and updated all posted cards.`, userMsgId);
      return;
    }

    if (GIVEAWAY_DM_COMMANDS.has(cmd)) {
      if (!isBotDm) {
        if (activeSender.role !== 'owner') {
          return;
        }
        setMessages((prev) =>
          prev.map((m) =>
            m.id === userMsgId ? { ...m, deleted: true, deletedReason: 'Moved to private DM' } : m
          )
        );
        botReply(
          activeChatId,
          `🔒 Giveaway & Daily Race setup commands work **only in my DM** so nobody else sees drafts.\nOpen **@${BOT_USERNAME}** DM and select your group first.`,
          undefined,
          [[{ label: 'Open Bot DM', callbackData: 'nav:dm' }]],
          undefined,
          { ephemeral: true, visibleToUserId: activeSender.id }
        );
        return;
      }

      if (activeSender.role !== 'owner') {
        botReply(BOT_DM_ID, 'Only a **group owner** can manage group giveaways.', userMsgId);
        return;
      }

      if (cmd === '/pickgc') {
        promptDmGroupPicker(userMsgId);
        return;
      }

      const targetGroup = selectedGiveawayGroupId
        ? groups.find((g) => g.groupId === selectedGiveawayGroupId) ?? null
        : null;
      if (!targetGroup) {
        promptDmGroupPicker(userMsgId);
        return;
      }

      if (cmd === '/giveaway') {
        const existing = giveaways.find((e) => e.groupId === targetGroup.groupId && e.active);
        if (existing) {
          botReply(
            BOT_DM_ID,
            `A giveaway event (**${existing.prize}**) is already live in **${targetGroup.groupTitle}**. Use \`/endgiveaway\` first.`,
            userMsgId
          );
          return;
        }
        let mode: 'still' | 'race' = 'still';
        const args = [...restParts];
        if (args[0]?.toLowerCase() === 'race') {
          mode = 'race';
          args.shift();
        }
        const parsedDur = args[0] ? parseDuration(args[0]) : 120;
        const holdSec = parsedDur && parsedDur >= 10 && parsedDur <= 3600 ? parsedDur : 120;
        const prize = (parsedDur ? args.slice(1).join(' ') : args.join(' ')).trim() || '300 stars';
        const now = Date.now();
        const evId = `ev_${now}`;
        const draft: GiveawayEvent = {
          id: evId,
          groupId: targetGroup.groupId,
          mode,
          prize,
          holdDurationSec: holdSec,
          endsAt: now + holdSec * 1000,
          leaderId: null,
          leaderUsername: null,
          startedBy: activeSender.id,
          bannerMsgId: 0,
          active: true,
          raceCounts: mode === 'race' ? {} : undefined,
        };
        const bannerId = botReply(
          targetGroup.groupId,
          buildLiveEventText(draft, now),
          undefined,
          [[{ label: 'End Event (Owner)', callbackData: `evend:${evId}` }]],
          EVENT_BANNER_URL
        );
        setGiveaways((prev) => [...prev, { ...draft, bannerMsgId: bannerId }]);
        botReply(
          BOT_DM_ID,
          `🚀 **${mode === 'race' ? 'Chat Race' : 'Staying Still'}** started in **${targetGroup.groupTitle}**!\n🎁 **Prize:** ${prize}\n⏱ **Timer:** ${formatCountdown(holdSec)}`,
          userMsgId,
          [
            [
              { label: 'End Event', callbackData: `evend:${evId}` },
              { label: 'Open Group', callbackData: `nav:${targetGroup.groupId}` },
            ],
          ]
        );
        return;
      }

      if (cmd === '/endgiveaway') {
        const ev = giveaways.find((item) => item.groupId === targetGroup.groupId && item.active);
        if (!ev) {
          botReply(
            BOT_DM_ID,
            `No active giveaway event in **${targetGroup.groupTitle}**.`,
            userMsgId
          );
          return;
        }
        setGiveaways((prev) =>
          prev.map((item) => (item.id === ev.id ? { ...item, active: false } : item))
        );
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.bannerMsgId
              ? {
                  ...m,
                  text: `🏁 **Event Stopped** by group owner.\n🎁 **Prize:** ${ev.prize}`,
                  inlineButtons: undefined,
                }
              : m
          )
        );
        botReply(BOT_DM_ID, `Cancelled giveaway in **${targetGroup.groupTitle}**.`, userMsgId);
        return;
      }

      if (cmd === '/daily') {
        const panel = renderDailyPanel(targetGroup.groupId);
        botReply(BOT_DM_ID, panel.text, userMsgId, panel.buttons);
        return;
      }
    }

    if (cmd === '/dailyrace' || cmd === '/leaderboard' || cmd === '/rank') {
      if (isBotDm || !activeGroup) {
        botReply(activeChatId, `Run \`${cmd}\` inside a group chat where the bot is added.`, userMsgId);
        return;
      }
      const groupTag = activeGroup.groupUsername
        ? `@${activeGroup.groupUsername}`
        : activeGroup.groupTitle;
      const gMap = dailyCountsRef.current.get(activeGroup.groupId);
      const rankedList = gMap
        ? Array.from(gMap.entries())
            .map(([uid, info]) => ({
              uid,
              firstName: info.firstName,
              username: info.username,
              count: info.count,
            }))
            .sort((a, b) => b.count - a.count)
        : [];

      if (cmd === '/dailyrace') {
        const cfg = dailyGiveaways[activeGroup.groupId];
        if (!cfg || !cfg.enabled) {
          botReply(activeChatId, '', userMsgId, undefined, undefined, {
            cardPreview: { kind: 'dailyrace_empty', groupTag },
          });
          return;
        }
        botReply(activeChatId, '', userMsgId, undefined, undefined, {
          cardPreview: {
            kind: 'top10',
            variant: 'dailyrace',
            groupTag,
            bannerTitle: `Prize: ${cfg.giftLabel} · Top ${cfg.topN}`,
            bannerBadge: formatRaceTimeLeft(cfg.endsAt, Date.now()),
            highlightTopN: Math.max(1, Math.min(10, cfg.topN)),
            entries: rankedList.slice(0, 10),
            emptyText: 'Race is active — start chatting to take #1!',
          },
        });
        return;
      }

      if (cmd === '/leaderboard') {
        botReply(activeChatId, '', userMsgId, undefined, undefined, {
          cardPreview: {
            kind: 'top10',
            variant: 'leaderboard',
            groupTag,
            bannerTitle: 'Top 10 Most Active Chatters',
            bannerBadge: `${rankedList.length} ranked`,
            highlightTopN: 3,
            entries: rankedList.slice(0, 10),
            emptyText: 'No group chat activity recorded yet.',
          },
        });
        return;
      }

      // /rank (individual or replied / tagged member)
      let targetUser = activeSender;
      const replied = replyToId ? messages.find((m) => m.id === replyToId) : null;
      if (replied && replied.senderRole !== 'bot') {
        targetUser =
          SIM_USERS.find((u) => u.id === replied.senderId) ?? {
            id: replied.senderId,
            firstName: replied.senderName,
            username: replied.senderUsername ?? '',
            role: replied.senderRole,
          };
      } else if (restParts[0]?.startsWith('@')) {
        const handle = restParts[0].slice(1).toLowerCase();
        const found = SIM_USERS.find((u) => u.username.toLowerCase() === handle);
        if (!found) {
          botReply(activeChatId, 'Could not find that member in this group.', userMsgId);
          return;
        }
        targetUser = found;
      }
      const pos = rankedList.findIndex((r) => r.uid === targetUser.id);
      const count = pos >= 0 ? rankedList[pos].count : 0;
      botReply(activeChatId, '', userMsgId, undefined, undefined, {
        cardPreview: {
          kind: 'rank',
          groupTag,
          firstName: targetUser.firstName,
          username: targetUser.username || undefined,
          rank: pos >= 0 ? pos + 1 : null,
          messagesSent: count,
          totalMembers: rankedList.length,
        },
      });
      return;
    }

    if (cmd === '/id') {
      botReply(
        activeChatId,
        `**Chat ID:** \`${activeChatId}\`\n**User ID:** \`${activeSender.id}\``,
        userMsgId
      );
      return;
    }

    botReply(
      activeChatId,
      `Unknown command \`${cmd}\`. Run \`/help\` for available commands.`,
      userMsgId
    );
  };

  const sendMessage = (text: string, overrideSenderId?: number) => {
    const trimmed = text.trim();
    if (!trimmed) return;

    const sender = SIM_USERS.find((u) => u.id === (overrideSenderId ?? senderId)) ?? activeSender;
    const msgId = pushMessage({
      groupId: activeChatId,
      senderId: sender.id,
      senderName: sender.firstName,
      senderUsername: sender.username,
      senderRole: sender.role,
      text: trimmed,
      replyToId: replyToId ?? undefined,
    });

    setInputText('');
    setShowSlashMenu(false);

    if (trimmed.startsWith('/')) {
      executeCommand(trimmed, msgId);
      setReplyToId(null);
      return;
    }

    if (isBotDm && broadcastWizard && broadcastWizard.step === 'compose' && sender.id === BOT_OWNER_ID) {
      const userCount = Math.max(0, SIM_USERS.length - 1);
      const groupCount = groups.length;
      setBroadcastWizard({ step: 'confirm', preview: trimmed });
      botReply(
        BOT_DM_ID,
        `📣 **Broadcast Ready — Choose Audience**\n\n` +
          `• **Bot Users:** ${userCount}\n` +
          `• **Connected Groups:** ${groupCount}\n` +
          `• **Preview:** \`${trimmed.slice(0, 120)}\`\n\n` +
          `_Users who blocked the bot or groups where bot lacks send access are safely skipped._`,
        msgId,
        [
          [
            { label: `👤 Bot Users (${userCount})`, callbackData: 'owner:bcast:users' },
            { label: `👥 Groups (${groupCount})`, callbackData: 'owner:bcast:groups' },
          ],
          [
            {
              label: `🌐 Users & Groups (${userCount + groupCount})`,
              callbackData: 'owner:bcast:both',
            },
          ],
          [
            { label: '✏️ Change Message', callbackData: 'owner:bcast:recompose' },
            { label: '❌ Cancel', callbackData: 'owner:bcast:cancel' },
          ],
        ]
      );
      return;
    }

    if (isBotDm && dailyWizard) {
      if (dailyWizard.step === 'winners') {
        const n = Number(trimmed);
        if (!/^\d+$/.test(trimmed) || n < 1 || n > 20) {
          botReply(BOT_DM_ID, 'Enter a number between **1 and 20**.', msgId);
          return;
        }
        const next: DailyWizardState = { ...dailyWizard, topN: n, step: 'gift' };
        setDailyWizard(next);
        botReply(
          BOT_DM_ID,
          `🎁 **Step 2/4 — Prize** (${dailyWizard.groupTitle})\n**Winners:** Top **${n}** chatters\n\nChoose a preset prize below or type any custom prize text:`,
          msgId,
          buildGiftsButtons(dailyWizard.groupId)
        );
        return;
      }
      if (dailyWizard.step === 'gift') {
        const prize = resolvePrizeSpec(trimmed);
        const next: DailyWizardState = {
          ...dailyWizard,
          giftLabel: prize.label,
          step: 'comment',
        };
        setDailyWizard(next);
        botReply(
          BOT_DM_ID,
          `💬 **Step 3/4 — Winner Note** (${dailyWizard.groupTitle})\n**Winners:** Top **${dailyWizard.topN}** · **Prize:** ${prize.label}\n\nWould you like to include a custom note when announcing winners?`,
          msgId,
          buildCommentButtons(dailyWizard.groupId)
        );
        return;
      }
      if (dailyWizard.step === 'comment_text') {
        const comment = ['none', 'no', '-'].includes(trimmed.toLowerCase()) ? '' : trimmed;
        const next: DailyWizardState = { ...dailyWizard, comment, step: 'review' };
        setDailyWizard(next);
        const rev = buildDailyReviewStep(next);
        botReply(BOT_DM_ID, rev.text, msgId, rev.buttons);
        return;
      }
    }

    if (isBotDm && airdropWizard) {
      const defaultHost = sender.username ? `@${sender.username}` : sender.firstName;
      if (airdropWizard.step === 'slots') {
        const n = Number(trimmed);
        if (!/^\d+$/.test(trimmed) || n < 1 || n > 100) {
          botReply(BOT_DM_ID, 'Enter a winner count between **1 and 100**.', msgId);
          return;
        }
        setAirdropWizard({ ...airdropWizard, totalSlots: n, step: 'duration' });
        botReply(
          BOT_DM_ID,
          `⏳ **Free Giveaway — Step 2/6: Duration**\n• **Winners:** **${n}**\n\nPick a duration below or tap **⏱ Custom Time** (e.g. \`45s\`, \`20m\`, \`2h\`, \`1d\`):`,
          msgId,
          [
            [
              { label: '2 min', callbackData: 'drop:dur:120' },
              { label: '5 min', callbackData: 'drop:dur:300' },
            ],
            [
              { label: '10 min', callbackData: 'drop:dur:600' },
              { label: '15 min', callbackData: 'drop:dur:900' },
            ],
            [{ label: '⏱ Custom Time', callbackData: 'drop:dur:custom' }],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }
      if (airdropWizard.step === 'duration' || airdropWizard.step === 'dur_custom') {
        const sec = parseAirdropDuration(trimmed);
        if (sec === null) {
          botReply(
            BOT_DM_ID,
            '⚠️ Enter a valid duration between **30s** and **7d** (e.g. `45s`, `20m`, `2h`, `1d`, or plain minutes like `25`).',
            msgId
          );
          return;
        }
        setAirdropWizard({ ...airdropWizard, durationSec: sec, step: 'gift' });
        botReply(
          BOT_DM_ID,
          `🎁 **Free Giveaway — Step 3/6: Prize**\n• **Winners:** **${airdropWizard.totalSlots}** · **Duration:** **${formatAirdropDuration(sec)}**\n\nType any custom prize text (e.g. \`50 USDT\`, \`Discord Nitro\`, \`VIP Role\`) or tap a quick preset:`,
          msgId,
          [
            [
              { label: '🧸 Teddy Gift', callbackData: 'drop:gift:teddy' },
              { label: '❤️ Heart Gift', callbackData: 'drop:gift:heart' },
            ],
            [
              { label: '🎁 Gift Box', callbackData: 'drop:gift:giftbox' },
              { label: '💎 Diamond Prize', callbackData: 'drop:gift:diamond' },
            ],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }
      if (airdropWizard.step === 'gift') {
        const prize = resolvePrizeSpec(trimmed);
        const hostVal = airdropWizard.hostName || defaultHost;
        setAirdropWizard({
          ...airdropWizard,
          giftLabel: prize.label,
          hostName: hostVal,
          step: 'host',
        });
        botReply(
          BOT_DM_ID,
          `👤 **Free Giveaway — Step 4/6: Host Name**\n• **Current Host:** \`${hostVal}\`\n\nTap below to keep this name, or type any custom host / brand name:`,
          msgId,
          [
            [{ label: `✅ Use ${hostVal.slice(0, 24)}`, callbackData: 'drop:host:keep' }],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }
      if (airdropWizard.step === 'host') {
        const nextHost = trimmed.slice(0, 64);
        setAirdropWizard({ ...airdropWizard, hostName: nextHost, step: 'required_chat' });
        botReply(
          BOT_DM_ID,
          `📢 **Free Giveaway — Step 5/6: Required Channel(s) / Group(s)**\n• **Host:** ${nextHost}\n\nSend **1 or up to ${MAX_JOIN_GATES}** \`@channel\` handles separated by space or new line (e.g. \`@Cwwotc @Comworldwide @comspirit\`), or tap **Skip**:`,
          msgId,
          [
            [{ label: '⏭ Skip (Open to Everyone)', callbackData: 'drop:req:skip' }],
            [{ label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }
      if (airdropWizard.step === 'required_chat' || airdropWizard.step === 'extra_required_chat') {
        const isSkip =
          airdropWizard.step === 'required_chat' &&
          ['skip', 'none', 'no'].includes(trimmed.toLowerCase());
        let nextPrimary = airdropWizard.mustJoinChat;
        let nextExtras = [...airdropWizard.extraMustJoinChats];
        if (isSkip) {
          nextPrimary = null;
          nextExtras = [];
        } else {
          const parsed = extractChatHandles(trimmed);
          if (parsed.length === 0) {
            botReply(
              BOT_DM_ID,
              '⚠️ Send 1 or more `@channel` handles separated by space or new line (e.g. `@Cwwotc @Comworldwide`).',
              msgId
            );
            return;
          }
          if (airdropWizard.step === 'required_chat') {
            nextPrimary = parsed[0];
            nextExtras = parsed.slice(1, MAX_JOIN_GATES);
          } else {
            const seen = new Set(
              [...(nextPrimary ? [nextPrimary] : []), ...nextExtras].map((c) => c.toLowerCase())
            );
            for (const cand of parsed) {
              if (1 + nextExtras.length >= MAX_JOIN_GATES) break;
              if (seen.has(cand.toLowerCase())) continue;
              seen.add(cand.toLowerCase());
              if (!nextPrimary) {
                nextPrimary = cand;
              } else {
                nextExtras.push(cand);
              }
            }
          }
        }
        const allChats = [...(nextPrimary ? [nextPrimary] : []), ...nextExtras];
        const reqKeys = new Set(allChats.map((c) => c.toLowerCase()));
        const filteredBChans = (airdropWizard.bonusChannels ?? []).filter(
          (b) => !reqKeys.has(b.toLowerCase())
        );
        const next: AirdropWizardState = {
          ...airdropWizard,
          mustJoinChat: nextPrimary,
          extraMustJoinChats: nextExtras,
          bonusChannels: filteredBChans,
          step: 'ready',
        };
        setAirdropWizard(next);
        const condLine =
          allChats.length > 0
            ? `${allChats.join(' · ')} (${allChats.length}/${MAX_JOIN_GATES})`
            : 'Open to everyone';
        const bChans = filteredBChans;
        const bChanLine =
          bChans.length > 0
            ? bChans.map((b) => `+1 entry: ${b}`).join(' · ') + ` (${bChans.length}/${MAX_BONUS_CHANNELS})`
            : 'None (optional — join for +1 entry)';
        const gateRow: InlineBtn[] = [];
        if (nextPrimary && allChats.length < MAX_JOIN_GATES) {
          gateRow.push({
            label: `✨ Add Join Gate (${allChats.length}/${MAX_JOIN_GATES})`,
            callbackData: 'drop:add_gate',
          });
        }
        if (nextExtras.length > 0) {
          gateRow.push({ label: '🗑 Clear Extra Gates', callbackData: 'drop:clr_gates' });
        }
        const bChanRow: InlineBtn[] = [];
        if (bChans.length < MAX_BONUS_CHANNELS) {
          bChanRow.push({
            label: `✨ Add Bonus Channel (${bChans.length}/${MAX_BONUS_CHANNELS})`,
            callbackData: 'drop:add_bchan',
          });
        }
        if (bChans.length > 0) {
          bChanRow.push({
            label: '🗑 Clear Bonus Channels',
            callbackData: 'drop:clr_bchans',
          });
        }
        botReply(
          BOT_DM_ID,
          `🎉 **Free Giveaway — Review & Launch**\n\n` +
            `• **Host:** ${next.hostName}\n` +
            `• **Prize:** ${next.totalSlots}× ${next.giftLabel}\n` +
            `• **Duration:** ${formatAirdropDuration(next.durationSec)}\n` +
            `• **Must Join:** ${condLine}\n` +
            `• **Bonus Chans:** ${bChanLine}\n` +
            `• **Cost:** **100% Free (Host delivers)**`,
          msgId,
          [
            [{ label: '✨ Preview Giveaway', callbackData: 'drop:preview' }],
            [{ label: '🚀 Launch Free Giveaway', callbackData: 'drop:launch' }],
            ...(gateRow.length > 0 ? [gateRow] : []),
            ...(bChanRow.length > 0 ? [bChanRow] : []),
            [{ label: '« Edit Gate', callbackData: 'drop:step_req' }, { label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }

      if (airdropWizard.step === 'bonus_channel') {
        const parsed = extractChatHandles(trimmed);
        if (parsed.length === 0) {
          botReply(
            BOT_DM_ID,
            '⚠️ Send 1 or 2 `@channel` handles or `t.me/` links for bonus entries (e.g. `@BonusChannel1 @BonusChannel2`).',
            msgId
          );
          return;
        }
        const existingBChans = airdropWizard.bonusChannels ?? [];
        const reqKeys = new Set(
          [
            ...(airdropWizard.mustJoinChat ? [airdropWizard.mustJoinChat] : []),
            ...airdropWizard.extraMustJoinChats,
          ].map((c) => c.toLowerCase())
        );
        const seenBChans = new Set(existingBChans.map((b) => b.toLowerCase()));
        const nextBChans = [...existingBChans];
        const skippedNotes: string[] = [];
        let addedAny = false;
        for (const h of parsed) {
          if (nextBChans.length >= MAX_BONUS_CHANNELS) {
            skippedNotes.push(`ℹ️ Limit of ${MAX_BONUS_CHANNELS} bonus channels reached.`);
            break;
          }
          const key = h.toLowerCase();
          if (reqKeys.has(key)) {
            skippedNotes.push(`ℹ️ ${h} is already a required Must-Join gate.`);
            continue;
          }
          if (seenBChans.has(key)) {
            skippedNotes.push(`ℹ️ ${h} is already added as a bonus channel.`);
            continue;
          }
          seenBChans.add(key);
          nextBChans.push(h);
          addedAny = true;
        }
        if (!addedAny) {
          botReply(
            BOT_DM_ID,
            skippedNotes.join('\n') || '⚠️ Could not add those bonus channels.',
            msgId
          );
          return;
        }
        const next: AirdropWizardState = {
          ...airdropWizard,
          bonusChannels: nextBChans,
          step: 'ready',
        };
        setAirdropWizard(next);
        const allChats = [
          ...(next.mustJoinChat ? [next.mustJoinChat] : []),
          ...next.extraMustJoinChats,
        ];
        const condLine =
          allChats.length > 0
            ? `${allChats.join(' · ')} (${allChats.length}/${MAX_JOIN_GATES})`
            : 'Open to everyone';
        const bChanLine =
          nextBChans.length > 0
            ? nextBChans.map((b) => `+1 entry: ${b}`).join(' · ') + ` (${nextBChans.length}/${MAX_BONUS_CHANNELS})`
            : 'None (optional — join for +1 entry)';

        const gateRow: InlineBtn[] = [];
        if (next.mustJoinChat && allChats.length < MAX_JOIN_GATES) {
          gateRow.push({
            label: `✨ Add Join Gate (${allChats.length}/${MAX_JOIN_GATES})`,
            callbackData: 'drop:add_gate',
          });
        }
        if (next.extraMustJoinChats.length > 0) {
          gateRow.push({ label: '🗑 Clear Extra Gates', callbackData: 'drop:clr_gates' });
        }
        const bChanRow: InlineBtn[] = [];
        if (nextBChans.length < MAX_BONUS_CHANNELS) {
          bChanRow.push({
            label: `✨ Add Bonus Channel (${nextBChans.length}/${MAX_BONUS_CHANNELS})`,
            callbackData: 'drop:add_bchan',
          });
        }
        if (nextBChans.length > 0) {
          bChanRow.push({
            label: '🗑 Clear Bonus Channels',
            callbackData: 'drop:clr_bchans',
          });
        }

        const skipPrefix = skippedNotes.length > 0 ? `${skippedNotes.join('\n')}\n\n` : '';
        botReply(
          BOT_DM_ID,
          `${skipPrefix}🎉 **Free Giveaway — Review & Launch**\n\n` +
            `• **Host:** ${next.hostName}\n` +
            `• **Prize:** ${next.totalSlots}× ${next.giftLabel}\n` +
            `• **Duration:** ${formatAirdropDuration(next.durationSec)}\n` +
            `• **Must Join:** ${condLine}\n` +
            `• **Bonus Chans:** ${bChanLine}\n` +
            `• **Cost:** **100% Free (Host delivers)**`,
          msgId,
          [
            [{ label: '✨ Preview Giveaway', callbackData: 'drop:preview' }],
            [{ label: '🚀 Launch Free Giveaway', callbackData: 'drop:launch' }],
            ...(gateRow.length > 0 ? [gateRow] : []),
            ...(bChanRow.length > 0 ? [bChanRow] : []),
            [{ label: '« Edit Gate', callbackData: 'drop:step_req' }, { label: 'Cancel', callbackData: 'drop:cancel' }],
          ]
        );
        return;
      }
    }

    if (!activeGroup) {
      return;
    }

    // Admins and owners are strictly excluded from daily races and live giveaway contests
    if (isPrivilegedRole(sender.role)) {
      return;
    }

    recordDailyChatCount(activeGroup.groupId, sender);

    const liveEvent = giveaways.find((ev) => ev.groupId === activeGroup.groupId && ev.active);
    if (!liveEvent) return;
    const now = Date.now();
    if (liveEvent.mode === 'race') {
      const counts = { ...(liveEvent.raceCounts || {}) };
      const cur = counts[sender.id] || {
        username: sender.username,
        firstName: sender.firstName,
        count: 0,
      };
      counts[sender.id] = { ...cur, count: cur.count + 1 };
      const updatedEv: GiveawayEvent = { ...liveEvent, raceCounts: counts };
      setGiveaways((prev) => prev.map((ev) => (ev.id === liveEvent.id ? updatedEv : ev)));
      setMessages((prev) =>
        prev.map((m) =>
          m.id === liveEvent.bannerMsgId ? { ...m, text: buildLiveEventText(updatedEv, now) } : m
        )
      );
      return;
    }

    if (liveEvent.leaderId === sender.id) return;
    const prevLeader = liveEvent.leaderUsername;
    const updatedEv: GiveawayEvent = {
      ...liveEvent,
      leaderId: sender.id,
      leaderUsername: sender.username,
      endsAt: now + liveEvent.holdDurationSec * 1000,
    };
    setGiveaways((prev) => prev.map((ev) => (ev.id === liveEvent.id ? updatedEv : ev)));
    setMessages((prev) =>
      prev.map((m) =>
        m.id === liveEvent.bannerMsgId ? { ...m, text: buildLiveEventText(updatedEv, now) } : m
      )
    );
    const alertText = prevLeader
      ? `⏱ @${prevLeader} **lost the lead!**\n\n@${sender.username} has taken the top spot!\n\n🏴 Event ends in: **${formatCountdownLong(liveEvent.holdDurationSec)}**`
      : `⏱ @${sender.username} **took the first lead!**\n\n🏴 Event ends in: **${formatCountdownLong(liveEvent.holdDurationSec)}**`;
    botReply(activeGroup.groupId, alertText);
  };

  const triggerEvent = (
    kind: 'still' | 'race' | 'daily' | 'member_chat' | 'rank' | 'leaderboard' | 'dailyrace'
  ) => {
    setShowMoreMenu(false);
    if (!activeGroup) return;
    if (kind === 'still') {
      setActiveChatId(BOT_DM_ID);
      setSelectedGiveawayGroupId(activeGroup.groupId);
      setTimeout(() => executeCommand('/giveaway 2m 300 stars', Date.now()), 50);
    }
    if (kind === 'race') {
      setActiveChatId(BOT_DM_ID);
      setSelectedGiveawayGroupId(activeGroup.groupId);
      setTimeout(() => executeCommand('/giveaway race 2m 300 stars', Date.now()), 50);
    }
    if (kind === 'daily') {
      setActiveChatId(BOT_DM_ID);
      setSelectedGiveawayGroupId(activeGroup.groupId);
      setTimeout(() => executeCommand('/daily', Date.now()), 50);
    }
    if (kind === 'member_chat') {
      const nextMember = Math.random() > 0.5 ? SIM_USERS[3] : SIM_USERS[4];
      sendMessage('Count me in for the giveaway!', nextMember.id);
    }
    if (kind === 'rank') {
      sendMessage('/rank', SIM_USERS[3].id);
    }
    if (kind === 'leaderboard') {
      sendMessage('/leaderboard');
    }
    if (kind === 'dailyrace') {
      sendMessage('/dailyrace');
    }
  };

  const currentChatTitle = isBotDm ? BOT_NAME : activeGroup?.groupTitle ?? BOT_NAME;

  const currentChatSubtitle = isBotDm
    ? `@${BOT_USERNAME} · Free Giveaways`
    : activeGroup
    ? `${activeGroup.memberCount} members`
    : '';

  return (
    <div className="h-screen w-screen overflow-hidden bg-[#09090b] text-[#f4f4f5] flex">
      {/* Telegram Chat List Sidebar */}
      <aside
        className={`${
          mobileShowChat ? 'hidden md:flex' : 'flex'
        } w-full md:w-[300px] lg:w-[320px] shrink-0 flex-col bg-[#0e0e11] border-r border-[#27272a]`}
      >
        <div className="h-14 px-3 flex items-center gap-2.5 border-b border-[#27272a]">
          <div className="w-8 h-8 rounded-full bg-[#dc2626] flex items-center justify-center shrink-0">
            <Gift className="w-4 h-4 text-white" />
          </div>
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-[#71717a] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={chatSearch}
              onChange={(e) => setChatSearch(e.target.value)}
              placeholder="Search chats"
              className="w-full pl-8 pr-3 py-1.5 rounded-full text-xs bg-[#18181b] text-white placeholder:text-[#71717a] focus:outline-none focus:ring-1 focus:ring-[#dc2626]"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {chatListItems.map((chat) => {
            const active = chat.id === activeChatId;
            return (
              <button
                key={chat.id}
                onClick={() => {
                  setActiveChatId(chat.id);
                  setReplyToId(null);
                  setShowMoreMenu(false);
                  setMobileShowChat(true);
                }}
                className={`w-full px-3 py-2.5 flex items-center gap-3 text-left transition-colors cursor-pointer ${
                  active ? 'bg-[#dc2626]/20' : 'hover:bg-[#18181b]'
                }`}
              >
                <div
                  className={`w-11 h-11 rounded-full shrink-0 flex items-center justify-center ${
                    chat.type === 'bot' ? 'bg-[#dc2626] text-white' : 'bg-[#27272a] text-white'
                  }`}
                >
                  {chat.type === 'bot' ? (
                    <Gift className="w-5 h-5" />
                  ) : (
                    <Users className="w-5 h-5" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[14px] font-medium text-white truncate">
                      {chat.title}
                    </span>
                    <span className="text-[11px] text-[#71717a] tabular-nums shrink-0">
                      {formatClock(chat.ts)}
                    </span>
                  </div>
                  <p className="text-[12.5px] text-[#a1a1aa] truncate mt-0.5">{chat.text}</p>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Main Telegram Chat Pane */}
      <main
        className={`${
          mobileShowChat ? 'flex' : 'hidden md:flex'
        } flex-1 min-w-0 flex-col bg-[#09090b] relative`}
      >
        {/* Chat Top Header */}
        <header className="h-14 px-4 bg-[#0e0e11] border-b border-[#27272a] flex items-center justify-between gap-3 shrink-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setMobileShowChat(false)}
              className="md:hidden text-[#a1a1aa] hover:text-white cursor-pointer"
              aria-label="Back to chats"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div
              className={`w-9 h-9 rounded-full shrink-0 flex items-center justify-center ${
                isBotDm ? 'bg-[#dc2626] text-white' : 'bg-[#27272a] text-white'
              }`}
            >
              {isBotDm ? <Gift className="w-4 h-4" /> : <Users className="w-4 h-4" />}
            </div>
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-white truncate">{currentChatTitle}</p>
              <p className="text-[12px] text-[#a1a1aa] truncate">{currentChatSubtitle}</p>
            </div>
          </div>

          {activeGroup && (
            <div className="relative">
              <button
                onClick={() => setShowMoreMenu((prev) => !prev)}
                className="w-9 h-9 rounded-full flex items-center justify-center text-[#a1a1aa] hover:text-white hover:bg-[#18181b] transition-colors cursor-pointer"
                aria-label="Group giveaway actions"
              >
                <MoreVertical className="w-5 h-5" />
              </button>

              {showMoreMenu && (
                <div className="absolute right-0 mt-1 w-60 bg-[#141418] border border-[#27272a] py-1 z-30">
                  <button
                    onClick={() => triggerEvent('still')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Start Hold Still (2m · 300 stars)
                  </button>
                  <button
                    onClick={() => triggerEvent('race')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Start Chat Race (2m · 300 stars)
                  </button>
                  <button
                    onClick={() => triggerEvent('daily')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Open /daily 24h Race Setup
                  </button>
                  <button
                    onClick={() => triggerEvent('member_chat')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate Member Chat Message
                  </button>
                  <button
                    onClick={() => triggerEvent('dailyrace')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Run /dailyrace (PNG Card)
                  </button>
                  <button
                    onClick={() => triggerEvent('leaderboard')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Run /leaderboard (PNG Card)
                  </button>
                  <button
                    onClick={() => triggerEvent('rank')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Run /rank (Member Rank Card)
                  </button>
                  <div className="my-1 border-t border-[#27272a]" />
                  <button
                    onClick={async () => {
                      setShowMoreMenu(false);
                      await downloadGuardianZip(groups);
                    }}
                    className="w-full px-4 py-2 text-left text-xs text-[#a1a1aa] hover:bg-[#1f1f24] hover:text-white transition-colors cursor-pointer"
                  >
                    Export bot source (.zip)
                  </button>
                  <button
                    onClick={() => {
                      setShowMoreMenu(false);
                      setMessages((prev) => prev.filter((m) => m.groupId !== activeGroup.groupId));
                    }}
                    className="w-full px-4 py-2 text-left text-xs text-[#a1a1aa] hover:bg-[#1f1f24] hover:text-white transition-colors cursor-pointer"
                  >
                    Clear chat history
                  </button>
                </div>
              )}
            </div>
          )}
        </header>

        {/* Message Stream */}
        <div
          className="flex-1 overflow-y-auto px-3 sm:px-6 py-4 space-y-2.5"
          onClick={() => showMoreMenu && setShowMoreMenu(false)}
        >
          <div className="max-w-[780px] mx-auto space-y-2.5">
            {visibleMessages.map((msg) => {
              if (msg.isService) {
                return (
                  <div key={msg.id} className="flex justify-center py-1">
                    <span className="px-3 py-1 rounded-full bg-[#18181b] text-[12px] text-[#a1a1aa]">
                      {msg.text}
                    </span>
                  </div>
                );
              }

              const isBot = msg.senderRole === 'bot';
              const isSelf = !isBot && msg.senderId === activeSender.id;
              const quoted = msg.replyToId
                ? visibleMessages.find((m) => m.id === msg.replyToId)
                : null;

              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isSelf ? 'items-end' : 'items-start'} group`}
                >
                  <div
                    className={`flex items-end gap-2 max-w-[88%] sm:max-w-[75%] ${
                      isSelf ? 'flex-row-reverse' : 'flex-row'
                    }`}
                  >
                    {!isSelf && (
                      <div
                        className={`w-8 h-8 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold ${
                          isBot ? 'bg-[#dc2626] text-white' : 'bg-[#27272a] text-[#e4e4e7]'
                        }`}
                      >
                        {isBot ? <Gift className="w-4 h-4" /> : msg.senderName[0]}
                      </div>
                    )}

                    <div className="min-w-0 space-y-1">
                      <div
                        className={`rounded-2xl px-3.5 py-2 border ${
                          isSelf
                            ? 'bg-[#261214] border-[#7f1d1d]/60 rounded-br-sm'
                            : isBot
                            ? 'bg-[#141418] border-[#27272a] rounded-bl-sm'
                            : 'bg-[#121216] border-[#27272a] rounded-bl-sm'
                        }`}
                      >
                        {!isSelf && (
                          <div className="mb-1 space-y-1">
                            <div className="flex items-center gap-2">
                              <span
                                className={`text-[12.5px] font-semibold ${
                                  msg.senderRole === 'bot'
                                    ? 'text-[#ef4444]'
                                    : isPrivilegedRole(msg.senderRole)
                                    ? 'text-white'
                                    : 'text-[#d4d4d8]'
                                }`}
                              >
                                {msg.senderName}
                              </span>
                              {msg.senderRole !== 'bot' && isPrivilegedRole(msg.senderRole) && (
                                <span className="text-[11px] text-[#71717a]">{msg.senderRole}</span>
                              )}
                            </div>
                            {msg.ephemeral && (
                              <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#173322] text-[#4ade80] text-[11px] font-medium">
                                <EyeOff className="w-3 h-3" />
                                <span>Only visible to you</span>
                              </div>
                            )}
                          </div>
                        )}

                        {quoted && (
                          <div className="mb-1.5 px-2.5 py-1 rounded bg-white/5 text-[12px] truncate max-w-[320px]">
                            <span className="font-medium text-[#ef4444] mr-1.5">
                              {quoted.senderName}
                            </span>
                            <span className="text-[#a1a1aa]">
                              {quoted.deleted
                                ? 'Removed message'
                                : quoted.text.replace(/\*\*|`/g, '').split('\n')[0]}
                            </span>
                          </div>
                        )}

                        {msg.imageUrl && !msg.deleted && (
                          <div className="mb-2 -mx-3.5 -mt-2 overflow-hidden rounded-t-2xl border-b border-[#27272a] bg-[#09090b]">
                            {msg.imageUrl.endsWith('.mp4') ? (
                              <video
                                src={msg.imageUrl}
                                autoPlay
                                loop
                                muted
                                playsInline
                                className="w-full aspect-video object-contain bg-black"
                              />
                            ) : (
                              <img
                                src={msg.imageUrl}
                                alt="Event banner"
                                referrerPolicy="no-referrer"
                                className="w-full h-44 object-cover"
                              />
                            )}
                          </div>
                        )}

                        {msg.deleted ? (
                          <p className="text-[12.5px] italic text-[#71717a]">
                            Message cleared — {msg.deletedReason}
                          </p>
                        ) : msg.cardPreview ? (
                          <div
                            className={`rounded-xl bg-gradient-to-b from-[#1b1b1e] to-[#121214] text-[#111114] border border-[#2a2a2f] ${
                              msg.cardPreview.kind === 'rank'
                                ? 'w-[304px] sm:w-[376px] aspect-[2560/1136] p-2.5 sm:p-3 flex flex-col justify-between'
                                : 'w-full min-w-[280px] sm:w-[376px] p-3'
                            }`}
                          >
                            <div
                              className={`flex items-center justify-between gap-2 ${
                                msg.cardPreview.kind === 'rank' ? 'mb-1' : 'mb-2'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <div
                                  className={`rounded-[6px] overflow-hidden border border-[#e8e2d6]/30 shadow-sm shrink-0 bg-[#1b1b1e] ${
                                    msg.cardPreview.kind === 'rank'
                                      ? 'w-[18px] h-[18px] sm:w-5 sm:h-5'
                                      : 'w-6 h-6'
                                  }`}
                                >
                                  <img
                                    src="/assets/aistudio/giftbot_logo_5b32a279.png"
                                    alt="Elite Giveaways Logo"
                                    className="w-full h-full object-cover scale-[1.46]"
                                  />
                                </div>
                                {msg.cardPreview.kind === 'dailyrace_empty' && (
                                  <div className="text-[12.5px] leading-none truncate">
                                    <span className="font-bold text-[#f7f4ed]">Daily Race </span>
                                    <span className="text-[#8e8e95]">Status</span>
                                  </div>
                                )}
                                {msg.cardPreview.kind === 'top10' && (
                                  <div className="text-[12.5px] leading-none truncate">
                                    <span className="font-bold text-[#f7f4ed]">
                                      {msg.cardPreview.variant === 'dailyrace' ? 'Daily Race ' : 'Group '}
                                    </span>
                                    <span className="text-[#8e8e95]">
                                      {msg.cardPreview.variant === 'dailyrace' ? 'Top 10' : 'Leaderboard'}
                                    </span>
                                  </div>
                                )}
                              </div>
                              <span
                                className={`rounded-full bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white font-semibold truncate max-w-[140px] ${
                                  msg.cardPreview.kind === 'rank'
                                    ? 'px-2.5 py-[2px] text-[9.5px]'
                                    : 'px-2.5 py-0.5 text-[10px]'
                                }`}
                              >
                                {msg.cardPreview.groupTag}
                              </span>
                            </div>

                            {msg.cardPreview.kind === 'rank' && (
                              <div className="flex-1 flex flex-col justify-between gap-1.5 min-h-0">
                                <div className="flex-1 rounded-[12px] bg-[#f7f4ed] border border-[#e8e2d6] px-2.5 sm:px-3 py-1.5 flex items-center justify-between gap-2.5 min-h-0">
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-full bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white font-bold text-sm sm:text-base flex items-center justify-center shrink-0">
                                      {msg.cardPreview.firstName[0]?.toUpperCase() || 'U'}
                                    </div>
                                    <div className="min-w-0">
                                      <p className="text-[13.5px] sm:text-[15px] font-bold text-[#111114] truncate leading-tight">
                                        {msg.cardPreview.firstName}
                                      </p>
                                      <p className="text-[10px] sm:text-[10.5px] text-[#7e7b74] truncate leading-tight">
                                        {msg.cardPreview.username ? `@${msg.cardPreview.username}` : 'Member'}
                                      </p>
                                    </div>
                                  </div>
                                  <div className="w-11 h-11 sm:w-12 sm:h-12 rounded-[10px] bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white flex flex-col items-center justify-center shrink-0">
                                    <span className="text-[8px] text-white/80 font-semibold leading-none">
                                      Rank
                                    </span>
                                    <span className="text-[15px] sm:text-[17px] font-bold leading-tight">
                                      {msg.cardPreview.rank !== null ? `#${msg.cardPreview.rank}` : '#—'}
                                    </span>
                                  </div>
                                </div>

                                <div className="grid grid-cols-2 gap-1.5 shrink-0">
                                  <div className="rounded-[11px] bg-[#f7f4ed] border border-[#e8e2d6] px-2 sm:px-2.5 py-1.5 flex items-center gap-2">
                                    <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-[7px] bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white flex items-center justify-center shrink-0 text-[10px] font-bold">
                                      💬
                                    </div>
                                    <div className="min-w-0">
                                      <p className="text-[8.5px] text-[#7e7b74] leading-tight">Messages Sent</p>
                                      <p className="text-[12px] sm:text-[13px] font-bold text-[#111114] leading-tight">
                                        {msg.cardPreview.messagesSent}{' '}
                                        <span className="text-[9.5px] font-normal text-[#7e7b74]">
                                          {msg.cardPreview.messagesSent === 1 ? 'message' : 'messages'}
                                        </span>
                                      </p>
                                    </div>
                                  </div>
                                  <div className="rounded-[11px] bg-[#f7f4ed] border border-[#e8e2d6] px-2 sm:px-2.5 py-1.5 flex items-center gap-2">
                                    <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-[7px] bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white flex items-center justify-center shrink-0 text-[11px] font-bold">
                                      #
                                    </div>
                                    <div className="min-w-0">
                                      <p className="text-[8.5px] text-[#7e7b74] leading-tight">Standing</p>
                                      <p className="text-[12px] sm:text-[13px] font-bold text-[#111114] leading-tight">
                                        {msg.cardPreview.rank !== null ? `#${msg.cardPreview.rank}` : 'Unranked'}{' '}
                                        <span className="text-[9.5px] font-normal text-[#7e7b74]">
                                          of {msg.cardPreview.totalMembers}
                                        </span>
                                      </p>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            )}

                            {msg.cardPreview.kind === 'dailyrace_empty' && (
                              <div className="rounded-2xl bg-[#f7f4ed] border border-[#e8e2d6] py-7 px-4 flex flex-col items-center text-center gap-2">
                                <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white flex items-center justify-center text-xl">
                                  🏆
                                </div>
                                <p className="text-[16px] font-bold text-[#111114]">
                                  There&apos;s no active daily race
                                </p>
                                <p className="text-[11.5px] text-[#7e7b74]">
                                  Group owners can launch a 24-hour race via /daily in bot DM.
                                </p>
                              </div>
                            )}

                            {msg.cardPreview.kind === 'top10' && (
                              <div className="space-y-2">
                                <div className="rounded-xl bg-[#f7f4ed] border border-[#e8e2d6] px-3 py-2 flex items-center justify-between gap-2">
                                  <span className="text-[12px] font-bold text-[#111114] truncate">
                                    {msg.cardPreview.bannerTitle}
                                  </span>
                                  <span className="px-2 py-0.5 rounded-full bg-[#f5e4e1] text-[#9e141b] text-[10.5px] font-semibold shrink-0">
                                    {msg.cardPreview.bannerBadge}
                                  </span>
                                </div>
                                {msg.cardPreview.entries.length === 0 ? (
                                  <div className="rounded-xl bg-[#f7f4ed] border border-[#e8e2d6] py-6 px-3 text-center text-[12px] font-semibold text-[#7e7b74]">
                                    {msg.cardPreview.emptyText}
                                  </div>
                                ) : (
                                  <div className="space-y-1.5">
                                    {(() => {
                                      const highlightTopN = msg.cardPreview.highlightTopN;
                                      return msg.cardPreview.entries.map((entry, idx) => {
                                        const pos = idx + 1;
                                        const featured = pos <= highlightTopN;
                                        return (
                                        <div
                                          key={`${entry.firstName}-${pos}`}
                                          className="rounded-xl bg-[#f7f4ed] border border-[#e8e2d6] px-2.5 py-1.5 flex items-center justify-between gap-2"
                                        >
                                          <div className="flex items-center gap-2 min-w-0">
                                            <span
                                              className={`w-7 h-5 rounded-md text-[10.5px] font-bold flex items-center justify-center shrink-0 ${
                                                featured
                                                  ? 'bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white'
                                                  : 'bg-[#eae5da] text-[#4a4740]'
                                              }`}
                                            >
                                              #{pos}
                                            </span>
                                            <span className="w-6 h-6 rounded-full bg-gradient-to-br from-[#b61620] to-[#7e0911] text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                                              {entry.firstName[0]?.toUpperCase() || 'U'}
                                            </span>
                                            <div className="min-w-0">
                                              <p className="text-[12px] font-bold text-[#111114] truncate leading-tight">
                                                {entry.firstName}
                                              </p>
                                              {entry.username && (
                                                <p className="text-[10px] text-[#7e7b74] truncate leading-tight">
                                                  @{entry.username}
                                                </p>
                                              )}
                                            </div>
                                          </div>
                                          <span
                                            className={`text-[12px] font-bold shrink-0 ${
                                              featured ? 'text-[#b61620]' : 'text-[#111114]'
                                            }`}
                                          >
                                            {entry.count}{' '}
                                            <span className="text-[10px] font-normal text-[#7e7b74]">
                                              msgs
                                            </span>
                                          </span>
                                        </div>
                                        );
                                      });
                                    })()}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          <MessageText text={msg.text} />
                        )}

                        <div className="mt-1 flex items-center justify-end gap-1 text-[10.5px] text-[#71717a] tabular-nums">
                          <span>{formatClock(msg.timestamp)}</span>
                          {isSelf && <CheckCheck className="w-3.5 h-3.5 text-[#ef4444]" />}
                        </div>
                      </div>

                      {msg.inlineButtons && !msg.deleted && (
                        <div className="space-y-1">
                          {msg.inlineButtons.map((row, rIdx) => (
                            <div
                              key={rIdx}
                              className="grid gap-1"
                              style={{
                                gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))`,
                              }}
                            >
                              {row.map((btn) => (
                                <button
                                  key={btn.callbackData}
                                  onClick={() => handleInlineClick(btn.callbackData, msg.id)}
                                  className="px-3 py-1.5 rounded-lg text-[12.5px] font-medium bg-[#18181b] hover:bg-[#dc2626] border border-[#27272a] hover:border-[#dc2626] text-white transition-colors truncate cursor-pointer"
                                >
                                  {btn.label}
                                </button>
                              ))}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {!isBot && (
                      <button
                        onClick={() => {
                          setReplyToId(msg.id);
                          inputRef.current?.focus();
                        }}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 mb-2 p-1.5 rounded-full text-[#71717a] hover:text-white hover:bg-[#18181b] transition-all cursor-pointer"
                        title={`Reply to ${msg.senderName}`}
                        aria-label={`Reply to ${msg.senderName}`}
                      >
                        <Reply className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            <div ref={chatEndRef} />
          </div>
        </div>

        {/* Composer */}
        <div className="bg-[#0e0e11] border-t border-[#27272a] px-3 sm:px-6 py-2.5 shrink-0 relative">
          <div className="max-w-[780px] mx-auto relative">
            {(showSlashMenu || slashSuggestions.length > 0) && (
              <div className="absolute bottom-full left-0 right-0 mb-2 bg-[#141418] border border-[#27272a] max-h-64 overflow-y-auto z-30">
                {(slashSuggestions.length > 0
                  ? slashSuggestions
                  : BOT_COMMANDS.filter((c) => isBotDm || !GIVEAWAY_DM_COMMANDS.has(c.command))
                ).map((cmd) => (
                  <button
                    key={cmd.command}
                    onClick={() => {
                      setInputText(cmd.command + ' ');
                      setShowSlashMenu(false);
                      inputRef.current?.focus();
                    }}
                    className="w-full px-4 py-2 flex items-center justify-between gap-4 text-left hover:bg-[#1f1f24] transition-colors cursor-pointer"
                  >
                    <span className="font-mono text-xs text-[#ef4444] shrink-0">{cmd.command}</span>
                    <span className="text-xs text-[#a1a1aa] truncate">{cmd.description}</span>
                  </button>
                ))}
              </div>
            )}

            {replyTargetMsg && (
              <div className="mb-2 px-3 py-1.5 rounded-lg bg-[#18181b] flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0 truncate">
                  <span className="text-[#ef4444] font-medium mr-2">
                    Reply to {replyTargetMsg.senderName}:
                  </span>
                  <span className="text-[#a1a1aa]">{replyTargetMsg.text.split('\n')[0]}</span>
                </div>
                <button
                  onClick={() => setReplyToId(null)}
                  className="text-[#71717a] hover:text-white shrink-0 cursor-pointer"
                  aria-label="Cancel reply"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                onClick={() => setShowSlashMenu((prev) => !prev)}
                className="px-2.5 h-10 rounded-full bg-[#18181b] hover:bg-[#27272a] text-xs font-mono text-[#ef4444] transition-colors shrink-0 cursor-pointer"
                title="Bot commands"
              >
                /
              </button>

              <select
                value={senderId}
                onChange={(e) => setSenderId(Number(e.target.value))}
                aria-label="Sender account"
                className="hidden sm:block h-10 px-2.5 rounded-full bg-[#18181b] text-xs text-[#d4d4d8] focus:outline-none focus:ring-1 focus:ring-[#dc2626] shrink-0 cursor-pointer"
              >
                {SIM_USERS.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.firstName} ({u.role})
                  </option>
                ))}
              </select>

              <input
                ref={inputRef}
                type="text"
                value={inputText}
                onChange={(e) => {
                  setInputText(e.target.value);
                  if (showSlashMenu && !e.target.value.startsWith('/')) setShowSlashMenu(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') sendMessage(inputText);
                  if (e.key === 'Escape') setShowSlashMenu(false);
                }}
                placeholder="Write a message or /command..."
                className="flex-1 min-w-0 h-10 px-4 rounded-full bg-[#18181b] text-[13.5px] text-white placeholder:text-[#71717a] focus:outline-none focus:ring-1 focus:ring-[#dc2626]"
              />

              <button
                onClick={() => sendMessage(inputText)}
                className="w-10 h-10 rounded-full bg-[#dc2626] hover:bg-[#ef4444] text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
                aria-label="Send message"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
