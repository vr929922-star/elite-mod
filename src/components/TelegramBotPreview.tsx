import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCheck,
  EyeOff,
  MoreVertical,
  Reply,
  Search,
  Send,
  Shield,
  Terminal,
  Users,
  X,
} from 'lucide-react';
import { BOT_COMMANDS } from '../data/botCommands';
import { DEFAULT_GROUPS, SIM_USERS } from '../data/defaultGroups';
import {
  buildChatSummary,
  checkFloodWindow,
  checkRaidWindow,
  determineWarningEscalation,
  formatDuration,
  inspectLinks,
  inspectSpam,
  isPrivilegedRole,
  matchWordFilter,
  parseDuration,
  renderTemplate,
} from '../engine/moderationEngine';
import {
  ActiveRestriction,
  CaptchaSession,
  ChatMessage,
  DailyGiveawayConfig,
  GiveawayEvent,
  GroupSettings,
  ModerationLogEntry,
  PunishmentAction,
  WarningRecord,
} from '../types/guardian';

const STAR_GIFT_PRESETS: Record<string, { label: string; cost: number }> = {
  heart: { label: '❤️ Heart (15⭐)', cost: 15 },
  teddy: { label: '🧸 Teddy (15⭐)', cost: 15 },
  giftbox: { label: '🎁 Gift Box (25⭐)', cost: 25 },
  rose: { label: '🌹 Rose (25⭐)', cost: 25 },
  cake: { label: '🎂 Cake (50⭐)', cost: 50 },
  bouquet: { label: '💐 Bouquet (50⭐)', cost: 50 },
  rocket: { label: '🚀 Rocket (50⭐)', cost: 50 },
  champagne: { label: '🍾 Champagne (50⭐)', cost: 50 },
  trophy: { label: '🏆 Trophy (100⭐)', cost: 100 },
  ring: { label: '💍 Ring (100⭐)', cost: 100 },
  diamond: { label: '💎 Diamond (100⭐)', cost: 100 },
};

function resolveGiftSpec(raw: string): { label: string; cost: number; error?: string } {
  const token = raw.trim().toLowerCase();
  if (STAR_GIFT_PRESETS[token]) return STAR_GIFT_PRESETS[token];
  if (/^\d+$/.test(token)) {
    const cost = Number(token);
    if (cost < 1 || cost > 100) {
      return { label: '', cost, error: 'Gifts must cost between **1 and 100 Stars**.' };
    }
    return { label: `${cost}⭐ Star Gift`, cost };
  }
  return { label: `${raw.trim() || 'Teddy'} (15⭐)`, cost: 15 };
}
import { downloadGuardianZip } from '../utils/exportZip';

const BOT_ID = 777000111;
const BOT_OWNER_ID = SIM_USERS[0].id;
const BOT_NAME = 'Elite Moderation';
const BOT_USERNAME = 'elitemoderationbot';
const EVENT_BANNER_URL = '/src/assets/images/elite_event_banner_1798362949438.jpg';
const START_BANNER_URL = '/assets/aistudio/group_chat_banner_9b12dcb9.mp4';
const BOT_DM_ID = 999000111;
const LOG_CHANNEL_CHAT_ID = -1002190044112;
const STORAGE_KEY = 'tg_guardian_groups_v1';

function formatCountdown(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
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

function buildLiveEventText(ev: GiveawayEvent, nowMs: number): string {
  const remaining = Math.max(0, Math.ceil((ev.endsAt - nowMs) / 1000));
  if (ev.mode === 'race') {
    const racers = Object.values(ev.raceCounts || {}).sort((a, b) => b.count - a.count).slice(0, 5);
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

interface RichMessage extends ChatMessage {
  isService?: boolean;
  ephemeral?: boolean;
  visibleToUserId?: number;
}

const GIVEAWAY_DM_COMMANDS = new Set([
  '/pickgc',
  '/giveaway',
  '/endgiveaway',
  '/daily',
  '/airdrop',
  '/sendgifts',
]);

interface DailyWizardState {
  groupId: number;
  groupTitle: string;
  step: 'winners' | 'gift' | 'comment' | 'comment_text' | 'deposit';
  topN: number;
  giftLabel: string;
  giftCost: number;
  comment: string;
}

interface SendGiftsWizardState {
  step: 'recipients' | 'count' | 'gift' | 'comment' | 'comment_text' | 'targets' | 'ready';
  recipientsCount: number;
  giftsEach: number;
  giftLabel: string;
  giftCost: number;
  comment: string;
  targets: string[];
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function renderFormattedLine(line: string, keyPrefix: string) {
  // Safe formatting for **bold** and `code` tokens without raw HTML injection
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
      { label: 'Moderation', callbackData: 'help:mod' },
      { label: 'Anti-Spam', callbackData: 'help:spam' },
    ],
    [
      { label: 'Anti-Link', callbackData: 'help:link' },
      { label: 'Word Filters', callbackData: 'help:filters' },
    ],
    [
      { label: 'Anti-Raid & CAPTCHA', callbackData: 'help:raid' },
      { label: 'Warnings', callbackData: 'help:warns' },
    ],
    [
      { label: 'Summary', callbackData: 'help:summary' },
    ],
  ];
}

function SettingsButtons(g: GroupSettings): InlineBtn[][] {
  return [
    [
      {
        label: `Anti-Link: ${g.antiLinkEnabled ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:antiLinkEnabled`,
      },
      {
        label: `Anti-Flood: ${g.antiFloodEnabled ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:antiFloodEnabled`,
      },
    ],
    [
      {
        label: `Anti-Spam: ${g.antiSpamEnabled ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:antiSpamEnabled`,
      },
      {
        label: `Anti-Raid: ${g.antiRaidEnabled ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:antiRaidEnabled`,
      },
    ],
    [
      {
        label: `CAPTCHA: ${g.captchaEnabled ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:captchaEnabled`,
      },
      {
        label: `Chat Lock: ${g.chatLocked ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:chatLocked`,
      },
    ],
  ];
}

export default function TelegramBotPreview() {
  const [groups, setGroups] = useState<GroupSettings[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((g: Partial<GroupSettings>, idx: number) => ({
            ...(DEFAULT_GROUPS[idx] ?? DEFAULT_GROUPS[0]),
            ...g,
            summaryCooldownSec: g.summaryCooldownSec ?? 60,
          }));
        }
      }
    } catch {
      // ignore corrupted storage
    }
    return DEFAULT_GROUPS;
  });

  const [activeChatId, setActiveChatId] = useState<ChatId>(groups[0].groupId);
  const [mobileShowChat, setMobileShowChat] = useState(true);
  const [chatSearch, setChatSearch] = useState('');
  const [senderId, setSenderId] = useState<number>(SIM_USERS[0].id);
  const [replyToId, setReplyToId] = useState<number | null>(null);
  const [inputText, setInputText] = useState('');
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);

  const [warnings, setWarnings] = useState<WarningRecord[]>([]);
  const [restrictions, setRestrictions] = useState<ActiveRestriction[]>([]);
  const [captchas, setCaptchas] = useState<CaptchaSession[]>([]);
  const [logs, setLogs] = useState<ModerationLogEntry[]>([]);
  const [giveaways, setGiveaways] = useState<GiveawayEvent[]>([]);
  const [starVaults, setStarVaults] = useState<Record<number, number>>({});
  const [dailyGiveaways, setDailyGiveaways] = useState<Record<number, DailyGiveawayConfig | null>>({});
  const [selectedGiveawayGroupId, setSelectedGiveawayGroupId] = useState<number | null>(null);
  const [dailyWizard, setDailyWizard] = useState<DailyWizardState | null>(null);
  const [sendGiftsWizard, setSendGiftsWizard] = useState<SendGiftsWizardState | null>(null);

  const dailyCountsRef = useRef<Map<number, Map<number, { username: string; firstName: string; count: number }>>>(
    new Map([
      [
        DEFAULT_GROUPS[0].groupId,
        new Map([
          [SIM_USERS[3].id, { username: SIM_USERS[3].username, firstName: SIM_USERS[3].firstName, count: 42 }],
          [SIM_USERS[1].id, { username: SIM_USERS[1].username, firstName: SIM_USERS[1].firstName, count: 31 }],
          [SIM_USERS[2].id, { username: SIM_USERS[2].username, firstName: SIM_USERS[2].firstName, count: 19 }],
          [SIM_USERS[0].id, { username: SIM_USERS[0].username, firstName: SIM_USERS[0].firstName, count: 14 }],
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
  const floodMapRef = useRef<Map<string, number[]>>(new Map());
  const spamHistoryRef = useRef<Map<string, { text: string; ts: number }[]>>(new Map());
  const raidJoinsRef = useRef<Map<number, number[]>>(new Map());
  const lastSeenRef = useRef<Map<string, number>>(
    new Map([
      [`${DEFAULT_GROUPS[0].groupId}:${SIM_USERS[0].id}`, Date.now() - 210000],
      [`${DEFAULT_GROUPS[0].groupId}:${SIM_USERS[3].id}`, Date.now() - 160000],
      [`${DEFAULT_GROUPS[1].groupId}:${SIM_USERS[0].id}`, Date.now() - 180000],
    ])
  );
  const summaryCooldownRef = useRef<
    Map<number, { postedAt: number; msgId: number }>
  >(new Map());
  const nextIdRef = useRef(20);
  const logIdRef = useRef(1);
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
        text:
          `**${BOT_NAME}** (\`@${BOT_USERNAME}\`)\n` +
          'Strict, deterministic Telegram group moderation bot. No AI moderation — admins and owners are exempt from all restrictions.\n\n' +
          'Owners can manage connected groups with `/dashboard` and run hold-the-lead giveaway events with `/giveaway 2m 300 stars`.',
        timestamp: now - 300000,
        inlineButtons: [
          [
            { label: 'Owner Dashboard', callbackData: 'owner:dash' },
            { label: 'Help & Commands', callbackData: 'help:index' },
          ],
          [
            { label: 'Export Bot Source (.zip)', callbackData: 'export:zip' },
            { label: 'Open Main Group', callbackData: `nav:${DEFAULT_GROUPS[0].groupId}` },
          ],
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
        text: `${BOT_NAME} (@${BOT_USERNAME}) joined as Administrator (Delete, Restrict, Ban, Invite)`,
        timestamp: now - 240000,
      },
      {
        id: 3,
        groupId: DEFAULT_GROUPS[0].groupId,
        senderId: SIM_USERS[3].id,
        senderName: SIM_USERS[3].firstName,
        senderUsername: SIM_USERS[3].username,
        senderRole: SIM_USERS[3].role,
        text: 'Hey everyone — does systemd auto-restart the bot after an Oracle ARM64 reboot?',
        timestamp: now - 160000,
      },
      {
        id: 4,
        groupId: DEFAULT_GROUPS[0].groupId,
        senderId: SIM_USERS[1].id,
        senderName: SIM_USERS[1].firstName,
        senderUsername: SIM_USERS[1].username,
        senderRole: SIM_USERS[1].role,
        replyToId: 3,
        text: 'Yes, `systemctl enable tg-guardian` keeps it up 24/7 with `Restart=always`.',
        timestamp: now - 120000,
      },
      {
        id: 5,
        groupId: DEFAULT_GROUPS[0].groupId,
        senderId: SIM_USERS[4].id,
        senderName: SIM_USERS[4].firstName,
        senderUsername: SIM_USERS[4].username,
        senderRole: SIM_USERS[4].role,
        text: 'Check out my channel for cheap servers.',
        timestamp: now - 85000,
      },
      {
        id: 6,
        groupId: DEFAULT_GROUPS[1].groupId,
        senderId: BOT_ID,
        senderName: BOT_NAME,
        senderUsername: BOT_USERNAME,
        senderRole: 'bot',
        isService: true,
        text: `${BOT_NAME} active · Warn limit: 2 · Raid threshold: 4 joins / 10s`,
        timestamp: now - 200000,
      },
      {
        id: 7,
        groupId: DEFAULT_GROUPS[1].groupId,
        senderId: SIM_USERS[2].id,
        senderName: SIM_USERS[2].firstName,
        senderUsername: SIM_USERS[2].username,
        senderRole: SIM_USERS[2].role,
        text: 'Advisory posted on https://github.com/org/repo — domain is whitelisted.',
        timestamp: now - 90000,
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
  const isLogChannel = activeChatId === LOG_CHANNEL_CHAT_ID;
  const activeSender = SIM_USERS.find((u) => u.id === senderId) ?? SIM_USERS[0];

  const visibleMessages = useMemo(() => {
    if (isLogChannel) {
      return logs.map<RichMessage>((entry) => ({
        id: 100000 + entry.id,
        groupId: LOG_CHANNEL_CHAT_ID,
        senderId: BOT_ID,
        senderName: `${BOT_NAME} Logs`,
        senderUsername: BOT_USERNAME,
        senderRole: 'bot',
        timestamp: entry.timestamp,
        text:
          `**${BOT_NAME.toUpperCase()} — ${entry.action.toUpperCase()}**\n` +
          `**User ID:** \`${entry.userId}\`\n` +
          `**Username:** ${entry.username ? `@${entry.username}` : 'N/A'}\n` +
          `**Group ID:** \`${entry.groupId}\`\n` +
          `**Admin:** ${entry.adminLabel} (\`${entry.adminId}\`)\n` +
          `**Reason:** ${entry.reason}\n` +
          `**Time:** \`${new Date(entry.timestamp).toISOString().replace('T', ' ').slice(0, 19)} UTC\``,
      }));
    }
    return messages.filter(
      (m) =>
        m.groupId === activeChatId &&
        (m.visibleToUserId === undefined || m.visibleToUserId === activeSender.id)
    );
  }, [isLogChannel, logs, messages, activeChatId, activeSender.id]);

  const replyTargetMsg = !isLogChannel
    ? visibleMessages.find((m) => m.id === replyToId) ?? null
    : null;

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
      if (chatId === LOG_CHANNEL_CHAT_ID) {
        const lastLog = logs[logs.length - 1];
        return lastLog
          ? { text: `${lastLog.action.toUpperCase()}: ${lastLog.reason}`, ts: lastLog.timestamp }
          : { text: 'Moderation events appear here automatically', ts: Date.now() - 280000 };
      }
      const list = messages.filter((m) => m.groupId === chatId);
      const last = list[list.length - 1];
      if (!last) return { text: 'No messages yet', ts: Date.now() };
      return {
        text: last.deleted ? `Message deleted by ${BOT_NAME}` : last.text.replace(/\*\*|`/g, '').split('\n')[0],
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
      {
        id: LOG_CHANNEL_CHAT_ID,
        title: `${BOT_NAME} Logs`,
        subtitle: `${logs.length} events`,
        type: 'channel' as const,
        ...getLast(LOG_CHANNEL_CHAT_ID),
      },
    ];

    const q = chatSearch.trim().toLowerCase();
    return q ? items.filter((i) => i.title.toLowerCase().includes(q) || i.text.toLowerCase().includes(q)) : items;
  }, [groups, logs, messages, chatSearch]);

  const updateGroup = (groupId: number, patch: Partial<GroupSettings>) => {
    setGroups((prev) => prev.map((g) => (g.groupId === groupId ? { ...g, ...patch } : g)));
  };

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
    opts?: { ephemeral?: boolean; visibleToUserId?: number }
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
    });
  };

  const formatGroupDisplay = (g?: GroupSettings | null) => {
    if (!g) return '**Group**';
    return g.groupUsername ? `@${g.groupUsername} (**${g.groupTitle}**)` : `**${g.groupTitle}** (\`${g.groupId}\`)`;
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
      '**Choose a connected group/channel** to manage giveaways & Stars:',
      replyTo,
      buildGroupPickerButtons()
    );
  };

  // Live 1-second countdown ticker for active King-of-the-Hill giveaway events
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
            const winnerLine = ev.leaderUsername
              ? `🏆 **Winner:** @${ev.leaderUsername}`
              : '🏁 **Ended:** No winner (no messages sent)';
            return {
              ...m,
              text:
                `🏁 **Event ENDED!**\n` +
                `──────────────────\n` +
                `🎁 **Prize:** ${ev.prize}\n` +
                `${winnerLine}`,
              inlineButtons: undefined,
            };
          }
          return { ...m, text: buildLiveEventText(ev, now) };
        })
      );

      for (const ev of finished) {
        if (ev.leaderUsername) {
          emitLog(
            ev.groupId,
            'giveaway_winner',
            ev.leaderId ?? 0,
            ev.leaderUsername,
            BOT_ID,
            BOT_NAME,
            `Won "${ev.prize}" (held lead for ${formatCountdown(ev.holdDurationSec)})`
          );
          botReply(
            ev.groupId,
            `🏆 **Event Ended!**\n\n@${ev.leaderUsername} held the lead for **${formatCountdown(ev.holdDurationSec)}** and won **${ev.prize}**!`
          );
        } else {
          botReply(ev.groupId, `🏁 **Event Ended!** No messages were received for **${ev.prize}**.`);
        }
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [giveaways]);

  const buildOwnerDashboardText = (sourceGroups: GroupSettings[] = groups) => {
    const totalMembers = sourceGroups.reduce((s, g) => s + g.memberCount, 0);
    const activeEventsCount = giveaways.filter((e) => e.active).length;
    const rows = sourceGroups.map((g, idx) => {
      const liveEv = giveaways.some((e) => e.groupId === g.groupId && e.active);
      const flags = [
        g.antiLinkEnabled ? 'Link' : null,
        g.captchaEnabled ? 'CAPTCHA' : null,
        g.antiRaidEnabled ? 'Raid' : null,
        g.chatLocked ? 'LOCKED' : null,
        liveEv ? 'EVENT LIVE' : null,
      ]
        .filter(Boolean)
        .join(' · ');
      return (
        `${idx + 1}. **${g.groupTitle}** (\`${g.groupId}\`)\n` +
        `   Members: **${g.memberCount}** · Active: ${flags || 'Default'}`
      );
    });
    return (
      `🛡 **Owner Dashboard — @${BOT_USERNAME}**\n` +
      `Total Groups: **${sourceGroups.length}** · Members: **${totalMembers.toLocaleString()}** · Live Events: **${activeEventsCount}**\n\n` +
      rows.join('\n\n')
    );
  };

  const buildOwnerTabText = (
    tab: 'groups' | 'people' | 'logs' | 'payments',
    sourceGroups: GroupSettings[] = groups
  ) => {
    if (tab === 'people') {
      const lines = SIM_USERS.map(
        (u, idx) => `${idx + 1}. **${u.firstName}** (@${u.username}) · ID \`${u.id}\``
      );
      return `👤 **Owner Dashboard — People**\nTotal Seen: **${SIM_USERS.length}**\n\n${lines.join('\n')}`;
    }
    if (tab === 'logs') {
      const recent = logs.slice(0, 8);
      if (recent.length === 0) {
        return `📋 **Owner Dashboard — Logs**\n\nNo moderation actions logged yet.`;
      }
      const lines = recent.map(
        (l, idx) => `${idx + 1}. **${l.action.toUpperCase()}** · Target \`${l.userId}\` by ${l.adminLabel}\n   • ${l.reason}`
      );
      return `📋 **Owner Dashboard — Logs**\nLatest **${recent.length}** action(s)\n\n${lines.join('\n')}`;
    }
    if (tab === 'payments') {
      const totalVault = sourceGroups.reduce((s, g) => s + (starVaults[g.groupId] || 0), 0);
      return (
        `💰 **Owner Dashboard — Payments**\n` +
        `Vault Balances: **${totalVault}⭐** · Fee Rule: **10% from 100⭐**\n\n` +
        `• Tracked types: \`sendgifts\`, \`airdrop\`, \`daily_deposit\`\n` +
        `• All paid/refunded Stars orders and active airdrop drop links appear here in the live bot.`
      );
    }
    return buildOwnerDashboardText(sourceGroups);
  };

  const buildOwnerDashboardButtons = (
    sourceGroups: GroupSettings[] = groups,
    activeTab: 'groups' | 'people' | 'logs' | 'payments' = 'groups'
  ): InlineBtn[][] => {
    const lbl = (k: 'groups' | 'people' | 'logs' | 'payments', t: string) =>
      activeTab === k ? `• ${t} •` : t;
    const rows: InlineBtn[][] = [
      [
        { label: lbl('groups', '🛡 Groups'), callbackData: 'ownertab:groups' },
        { label: lbl('people', '👤 People'), callbackData: 'ownertab:people' },
      ],
      [
        { label: lbl('logs', '📋 Logs'), callbackData: 'ownertab:logs' },
        { label: lbl('payments', '💰 Payments'), callbackData: 'ownertab:payments' },
      ],
    ];
    if (activeTab === 'groups') {
      for (const g of sourceGroups) {
        rows.push([
          { label: `Open: ${g.groupTitle.split(' ')[0]}`, callbackData: `nav:${g.groupId}` },
          {
            label: g.chatLocked ? 'Unlock GC' : 'Lock GC',
            callbackData: `ownercfg:${g.groupId}:chatLocked`,
          },
        ]);
      }
    }
    return rows;
  };

  const emitLog = (
    groupId: number,
    action: string,
    targetUserId: number,
    targetUsername: string | null,
    adminId: number,
    adminLabel: string,
    reason: string
  ) => {
    setLogs((prev) => [
      ...prev,
      {
        id: logIdRef.current++,
        groupId,
        userId: targetUserId,
        username: targetUsername,
        action,
        reason,
        adminId,
        adminLabel,
        timestamp: Date.now(),
      },
    ]);
  };

  const getActiveWarnings = (groupId: number, userId: number) => {
    const now = Date.now();
    return warnings.filter((w) => w.groupId === groupId && w.userId === userId && w.expiresAt > now);
  };

  const markDeleted = (msgId: number, reason: string) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, deleted: true, deletedReason: reason } : m))
    );
  };

  const applyRestriction = (
    groupId: number,
    userId: number,
    action: PunishmentAction,
    reason: string,
    durationSec?: number | null
  ) => {
    if (action === 'mute' || action === 'ban') {
      const until = durationSec ? Date.now() + durationSec * 1000 : null;
      setRestrictions((prev) => [
        ...prev.filter((r) => !(r.groupId === groupId && r.userId === userId)),
        { groupId, userId, type: action, reason, until },
      ]);
    }
  };

  const isUserRestricted = (groupId: number, userId: number) => {
    const now = Date.now();
    return restrictions.find(
      (r) => r.groupId === groupId && r.userId === userId && (r.until === null || r.until > now)
    );
  };

  const handleInlineClick = async (callbackData: string, msgId: number) => {
    if (callbackData === 'export:zip') {
      await downloadGuardianZip(groups);
      botReply(activeChatId, 'Downloaded `tg_guardian_fadehost.zip` (extract at server root, set `BOT_TOKEN` in `.env`, startup file: `bot.py`).');
      return;
    }

    if (callbackData === 'owner:dash') {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.');
        return;
      }
      botReply(activeChatId, buildOwnerTabText('groups'), undefined, buildOwnerDashboardButtons(groups, 'groups'));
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
        botReply(activeChatId, `In Telegram, this button opens \`https://t.me/${BOT_USERNAME}?startgroup=true\` to add the bot to your group.`);
        return;
      }
      if (action === 'sendgifts' || action === 'airdrop' || action === 'giveaway' || action === 'daily' || action === 'pickgc') {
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
      const tab = callbackData.split(':')[1] as 'groups' | 'people' | 'logs' | 'payments';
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

    if (callbackData.startsWith('ownercfg:')) {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Bot owner only.');
        return;
      }
      const [, gidStr, field] = callbackData.split(':');
      const gid = Number(gidStr);
      const targetGroup = groups.find((g) => g.groupId === gid);
      if (!targetGroup || field !== 'chatLocked') return;
      const nextVal = !targetGroup.chatLocked;
      const updatedGroups = groups.map((g) =>
        g.groupId === gid ? { ...g, chatLocked: nextVal } : g
      );
      updateGroup(gid, { chatLocked: nextVal });
      emitLog(
        gid,
        nextVal ? 'lock' : 'unlock',
        gid,
        targetGroup.groupUsername,
        activeSender.id,
        `@${activeSender.username}`,
        `Owner dashboard toggled chatLocked → ${nextVal ? 'ON' : 'OFF'}`
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: buildOwnerDashboardText(updatedGroups),
                inlineButtons: buildOwnerDashboardButtons(updatedGroups),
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
      setGiveaways((prev) => prev.map((item) => (item.id === evId ? { ...item, active: false } : item)));
      setMessages((prev) =>
        prev.map((m) =>
          m.id === ev.bannerMsgId
            ? {
                ...m,
                text: `🏁 **Event Cancelled** by group owner.\n🎁 **Prize:** ${ev.prize}`,
                inlineButtons: undefined,
              }
            : m
        )
      );
      emitLog(ev.groupId, 'giveaway_end', ev.groupId, null, activeSender.id, `@${activeSender.username}`, `Ended giveaway "${ev.prize}"`);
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
                text: '**Choose a group** to manage giveaways & Stars privately:',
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
      const panel = renderStarVaultPanel(gid);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: `Selected ${formatGroupDisplay(grp)} for giveaways.\n\n${panel.text}`,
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
          `**@${BOT_USERNAME} Command Modules**\nSelect a category below to inspect commands:` +
          (isBotDm
            ? '\n\n**Star Gifts & Giveaways (DM)**\n`/sendgifts` `/pickgc` `/giveaway` `/daily` `/airdrop` `/endgiveaway` `/cancel`'
            : ''),
        mod:
          '**Moderation (Admins)**\n' +
          '• `/ban [reason]` — Permanently ban replied user\n' +
          '• `/unban <user_id>` — Revoke ban by numeric ID\n' +
          '• `/mute [10m|2h] [reason]` — Restrict messaging\n' +
          '• `/unmute` — Lift restriction\n' +
          '• `/kick [reason]` — Remove user from group\n' +
          '• `/purge` — Bulk delete from replied message',
        spam:
          '**Anti-Spam & Anti-Flood**\n' +
          '• `/antispam on|off` — Repeated hashes, promos, mentions\n' +
          '• `/antiflood on|off` — Redis sliding-window rate limit\n' +
          'Admins are exempt automatically.',
        link:
          '**Anti-Link Protection**\n' +
          '• `/antilink on|off` — Blocks external URLs, `t.me/+` invites, and URL shorteners.\n' +
          'Whitelisted domains remain allowed per group.',
        filters:
          '**Word Filters**\n' +
          '• `/filters list` — View active banned phrases\n' +
          '• `/filters add <word> [delete|warn|mute|ban]`\n' +
          '• `/filters remove <word>` — Remove filter',
        raid:
          '**Anti-Raid & CAPTCHA**\n' +
          '• `/antiraid on|off` — Auto-locks group on join spikes\n' +
          '• `/captcha on|off` — Private ephemeral button verification\n' +
          '• `/lock` / `/unlock` — Emergency admin chat lock',
        warns:
          '**Warning System**\n' +
          '• `/warn [@user|id] [reason]` / `/dwarn [reason]` — Auto-bans when 3 warns reached\n' +
          '• `/setwarns <1-20>` — Group owner sets warn limit (e.g. `/setwarns 3` or `/setwarns 6`)\n' +
          '• `/warns [@user|id]` — Check how many active warns a member has\n' +
          '• `/resetwarns [@user|id]` — Clear user warnings',
        summary:
          '**Chat Summary**\n' +
          '• `/summary` — Recaps messages from when you were last online until now.\n' +
          'Flood protection shares one summary if multiple members request it within the cooldown window.',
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

    if (callbackData.startsWith('cfg:')) {
      const [, gidStr, field] = callbackData.split(':');
      const gid = Number(gidStr);
      if (!isPrivilegedRole(activeSender.role)) {
        botReply(gid, `Permission denied for @${activeSender.username}. Only administrators can change settings.`);
        return;
      }
      const targetGroup = groups.find((g) => g.groupId === gid);
      if (!targetGroup) return;
      const key = field as keyof GroupSettings;
      const nextVal = !Boolean(targetGroup[key]);
      const updatedGroup = { ...targetGroup, [key]: nextVal } as GroupSettings;
      updateGroup(gid, { [key]: nextVal } as Partial<GroupSettings>);
      emitLog(
        gid,
        'config_change',
        activeSender.id,
        activeSender.username,
        activeSender.id,
        `@${activeSender.username}`,
        `${String(field)} → ${nextVal ? 'ON' : 'OFF'}`
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: formatSettingsText(updatedGroup),
                inlineButtons: SettingsButtons(updatedGroup),
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('captcha:')) {
      const token = callbackData.split(':').pop() ?? '';
      const session = captchas.find((c) => c.token === token);
      if (!session || session.status !== 'pending') {
        botReply(activeChatId, 'Verification challenge already used or expired.', undefined, undefined, undefined, {
          ephemeral: true,
          visibleToUserId: activeSender.id,
        });
        return;
      }
      setCaptchas((prev) =>
        prev.map((c) => (c.id === session.id ? { ...c, status: 'verified' } : c))
      );
      setRestrictions((prev) =>
        prev.filter((r) => !(r.groupId === session.groupId && r.userId === session.userId))
      );
      emitLog(
        session.groupId,
        'captcha_verified',
        session.userId,
        session.username,
        session.userId,
        `@${session.username}`,
        'Verified via ephemeral button CAPTCHA'
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: `✅ **Verified!** You can now chat in this group.`,
                inlineButtons: undefined,
                ephemeral: true,
                visibleToUserId: session.userId,
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('unban:')) {
      const [, gidStr, uidStr] = callbackData.split(':');
      if (!isPrivilegedRole(activeSender.role)) {
        botReply(Number(gidStr), 'Administrator permissions required.');
        return;
      }
      const gid = Number(gidStr);
      const uid = Number(uidStr);
      setRestrictions((prev) => prev.filter((r) => !(r.groupId === gid && r.userId === uid)));
      emitLog(gid, 'unban', uid, null, activeSender.id, `@${activeSender.username}`, 'Quick unban button');
      botReply(gid, `Unbanned user \`${uid}\` (by @${activeSender.username}).`);
      return;
    }

    if (callbackData.startsWith('unmute:')) {
      const [, gidStr, uidStr] = callbackData.split(':');
      if (!isPrivilegedRole(activeSender.role)) {
        botReply(Number(gidStr), 'Administrator permissions required.');
        return;
      }
      const gid = Number(gidStr);
      const uid = Number(uidStr);
      setRestrictions((prev) => prev.filter((r) => !(r.groupId === gid && r.userId === uid)));
      emitLog(gid, 'unmute', uid, null, activeSender.id, `@${activeSender.username}`, 'Quick unmute button');
      botReply(gid, `Unmuted user \`${uid}\` (by @${activeSender.username}).`);
      return;
    }

    if (callbackData.startsWith('rmwarn:')) {
      const [, warnIdStr, gidStr, uidStr] = callbackData.split(':');
      const gid = Number(gidStr);
      if (!isPrivilegedRole(activeSender.role)) {
        botReply(gid, 'Administrator permissions required.');
        return;
      }
      const warnId = Number(warnIdStr);
      const uid = Number(uidStr);
      const warnThreshold = groups.find((g) => g.groupId === gid)?.warnThreshold ?? activeGroup?.warnThreshold ?? 3;
      const remaining = getActiveWarnings(gid, uid).filter((w) => w.id !== warnId).length;
      setWarnings((prev) => prev.filter((w) => w.id !== warnId));
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: `✅ Warning removed by @${activeSender.username} (active warnings: **${remaining}/${warnThreshold}**).`,
                inlineButtons: undefined,
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('starspay:')) {
      const [, gidStr, amtStr] = callbackData.split(':');
      const gid = Number(gidStr);
      const amount = Number(amtStr);
      if (activeSender.role !== 'owner') {
        botReply(gid, 'Only the **group owner** can deposit Stars into the giveaway vault.');
        return;
      }
      const nextBal = (starVaults[gid] ?? 0) + amount;
      setStarVaults((prev) => ({ ...prev, [gid]: nextBal }));
      emitLog(gid, 'stars_deposit', activeSender.id, activeSender.username, activeSender.id, `@${activeSender.username}`, `Deposited ${amount} Stars (vault: ${nextBal})`);
      const grpTitle = groups.find((g) => g.groupId === gid)?.groupTitle ?? 'Group';
      if (dailyWizard && dailyWizard.groupId === gid && dailyWizard.step === 'deposit') {
        const dep = buildDepositStep(dailyWizard, nextBal);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  text: `⭐ **Deposited ${amount} Stars!**\n\n${dep.text}`,
                  inlineButtons: dep.buttons,
                }
              : m
          )
        );
        return;
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: `⭐ **Stars Received!**\nAdded **${amount} Stars** to **${grpTitle}**'s vault.\n💰 **Stored Balance:** **${nextBal} Stars**`,
                inlineButtons: [[{ label: 'Open Star Vault', callbackData: `vault:open:${gid}` }]],
              }
            : m
        )
      );
      return;
    }

    if (callbackData.startsWith('sd:')) {
      if (!isBotDm) return;
      const [, action, gidStr, arg] = callbackData.split(':');
      if (action === 'cancel') {
        setDailyWizard(null);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId ? { ...m, text: 'Daily giveaway setup cancelled.', inlineButtons: undefined } : m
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
              giftLabel: '🧸 Teddy (15⭐)',
              giftCost: 15,
              comment: '',
            };

      const editMsg = (text: string, buttons?: InlineBtn[][]) =>
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, text, inlineButtons: buttons } : m)));

      if (action === 'begin') {
        setSendGiftsWizard(null);
        const next: DailyWizardState = { ...wiz, step: 'winners' };
        setDailyWizard(next);
        editMsg(
          `🎁 **Step 1/4 — Winners** (${grpTitle})\nHow many **top chatters** should win today's 1-day giveaway?\n_Tap a button below or type any number from 1 to 20._`,
          buildWinnersButtons(gid)
        );
        return;
      }

      if (action === 'win') {
        const topN = Math.max(1, Math.min(20, Number(arg || 5)));
        const next: DailyWizardState = { ...wiz, topN, step: 'gift' };
        setDailyWizard(next);
        editMsg(
          `🎁 **Step 2/4 — Select Gift** (${grpTitle})\n**Winners:** Top **${topN}** chatters\n\nChoose any gift up to **100 Stars** below, or type a Star amount (1–100):`,
          buildGiftsButtons(gid)
        );
        return;
      }

      if (action === 'step_gift') {
        const next: DailyWizardState = { ...wiz, step: 'gift' };
        setDailyWizard(next);
        editMsg(
          `🎁 **Step 2/4 — Select Gift** (${grpTitle})\n**Winners:** Top **${wiz.topN}** chatters\n\nChoose any gift up to **100 Stars** below, or type a Star amount (1–100):`,
          buildGiftsButtons(gid)
        );
        return;
      }

      if (action === 'gift') {
        const gift = resolveGiftSpec(arg ?? 'teddy');
        if (gift.error) {
          botReply(BOT_DM_ID, gift.error);
          return;
        }
        const next: DailyWizardState = { ...wiz, giftLabel: gift.label, giftCost: gift.cost, step: 'comment' };
        setDailyWizard(next);
        editMsg(
          `💬 **Step 3/4 — Gift Comment** (${grpTitle})\n**Winners:** Top **${wiz.topN}** · **Gift:** ${gift.label}\n\nWould you like to include a custom message with each delivered gift?`,
          buildCommentButtons(gid)
        );
        return;
      }

      if (action === 'step_cmt') {
        const next: DailyWizardState = { ...wiz, step: 'comment' };
        setDailyWizard(next);
        editMsg(
          `💬 **Step 3/4 — Gift Comment** (${grpTitle})\n**Winners:** Top **${wiz.topN}** · **Gift:** ${wiz.giftLabel}\n\nWould you like to include a custom message with each delivered gift?`,
          buildCommentButtons(gid)
        );
        return;
      }

      if (action === 'cmt') {
        if (arg === 'yes') {
          setDailyWizard({ ...wiz, step: 'comment_text' });
          editMsg(
            '✍️ Type your **custom gift comment** message now (it will be attached to every delivered gift):',
            [
              [{ label: 'Not Required', callbackData: `sd:cmt:${gid}:no` }],
              [{ label: 'Cancel', callbackData: 'sd:cancel' }],
            ]
          );
          return;
        }
        const next: DailyWizardState = { ...wiz, comment: '', step: 'deposit' };
        setDailyWizard(next);
        const dep = buildDepositStep(next, starVaults[gid] ?? 0);
        editMsg(dep.text, dep.buttons);
        return;
      }

      if (action === 'review') {
        const next: DailyWizardState = { ...wiz, step: 'deposit' };
        setDailyWizard(next);
        const dep = buildDepositStep(next, starVaults[gid] ?? 0);
        editMsg(dep.text, dep.buttons);
        return;
      }

      if (action === 'confirm') {
        const bal = starVaults[gid] ?? 0;
        const required = wiz.topN * wiz.giftCost;
        if (bal < required) {
          const dep = buildDepositStep(wiz, bal);
          editMsg(dep.text, dep.buttons);
          return;
        }
        const todayKey = new Date().toISOString().slice(0, 10);
        const cfg: DailyGiveawayConfig = {
          groupId: gid,
          enabled: true,
          topN: wiz.topN,
          giftLabel: wiz.giftLabel,
          giftCostStars: wiz.giftCost,
          comment: wiz.comment,
          configuredBy: activeSender.id,
          lastPayoutDay: `r:${todayKey}`,
        };
        setDailyGiveaways((prev) => ({ ...prev, [gid]: cfg }));
        setDailyWizard(null);
        emitLog(gid, 'daily_giveaway_set', gid, groups.find((g) => g.groupId === gid)?.groupUsername ?? null, activeSender.id, `@${activeSender.username}`, `1-day GW: Top ${wiz.topN} · ${wiz.giftLabel} · ${wiz.comment ? `"${wiz.comment}"` : 'no comment'}`);
        const panel = renderStarVaultPanel(gid, cfg);
        editMsg(
          `🚀 **1-Day Giveaway Launched!**\nIt will deliver at the end of today and **stop automatically** until you run \`/daily\` again.\n\n${panel.text}`,
          panel.buttons
        );
        return;
      }
    }

    if (callbackData.startsWith('vault:')) {
      const [, action, gidStr, arg] = callbackData.split(':');
      const gid = Number(gidStr);
      if (activeSender.role !== 'owner') {
        botReply(gid, 'Only the **group owner** can manage the giveaway star vault.');
        return;
      }
      const replyChat = isBotDm ? BOT_DM_ID : gid;
      if (action === 'open') {
        const panel = renderStarVaultPanel(gid);
        botReply(replyChat, panel.text, undefined, panel.buttons);
        return;
      }
      if (action === 'fund') {
        const amt = Math.max(1, Number(arg || 100));
        botReply(
          replyChat,
          `⭐ **Telegram Stars Invoice (XTR)**\n` +
            `Deposit **${amt} Stars** into **@${BOT_USERNAME}** giveaway vault for **${groups.find((g) => g.groupId === gid)?.groupTitle ?? 'Group'}**.\n` +
            `Only the group owner can spend stored Stars on daily gifts.`,
          undefined,
          [[{ label: `Pay ${amt} ⭐`, callbackData: `starspay:${gid}:${amt}` }]]
        );
        return;
      }
      if (action === 'payout') {
        runDailyPayout(gid);
      }
      return;
    }

    if (callbackData.startsWith('sg:')) {
      if (!isBotDm) return;
      const parts = callbackData.split(':');
      const action = parts[1];
      const arg = parts[2];
      const editSgMsg = (text: string, buttons?: InlineBtn[][]) =>
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, text, inlineButtons: buttons } : m)));

      if (action === 'cancel') {
        setSendGiftsWizard(null);
        editSgMsg('Gift sending cancelled.');
        return;
      }

      const wiz: SendGiftsWizardState = sendGiftsWizard ?? {
        step: 'recipients',
        recipientsCount: 1,
        giftsEach: 1,
        giftLabel: '🧸 Teddy (15⭐)',
        giftCost: 15,
        comment: '',
        targets: [],
      };

      if (action === 'step_rec') {
        setSendGiftsWizard({ ...wiz, step: 'recipients' });
        editSgMsg(
          '🎁 **Send Telegram Star Gifts** (Up to 100⭐ per gift)\n\n**Step 1/6 — How Many Recipients?** (1 to 100)\n_Tap a number below or type any number from 1 to 100:_',
          buildSgRecipientsButtons()
        );
        return;
      }

      if (action === 'rec') {
        const count = Math.max(1, Math.min(100, Number(arg || 1)));
        setSendGiftsWizard({ ...wiz, recipientsCount: count, step: 'count' });
        editSgMsg(
          `🎁 **Step 2/6 — Gifts per Recipient**\n\n• **Recipients:** ${count}\nHow many gifts should each recipient get? (Tap or type 1–20)`,
          buildSgCountButtons()
        );
        return;
      }

      if (action === 'step_cnt') {
        setSendGiftsWizard({ ...wiz, step: 'count' });
        editSgMsg(
          `🎁 **Step 2/6 — Gifts per Recipient**\n\n• **Recipients:** ${wiz.recipientsCount}\nHow many gifts should each recipient get? (Tap or type 1–20)`,
          buildSgCountButtons()
        );
        return;
      }

      if (action === 'cnt' || action === 'step_gift') {
        const cnt = action === 'cnt' ? Math.max(1, Math.min(20, Number(arg || 1))) : wiz.giftsEach;
        setSendGiftsWizard({ ...wiz, giftsEach: cnt, step: 'gift' });
        editSgMsg(
          `🎁 **Step 3/6 — Choose Star Gift**\n\n• **Recipients:** ${wiz.recipientsCount} · **Gifts Each:** ${cnt}\n\nSelect a gift below (up to **100⭐**) or type a custom Star amount (1–100):`,
          buildSgGiftButtons()
        );
        return;
      }

      if (action === 'gift') {
        const gift = resolveGiftSpec(arg ?? 'teddy');
        if (gift.error) {
          botReply(BOT_DM_ID, gift.error);
          return;
        }
        const next: SendGiftsWizardState = { ...wiz, giftLabel: gift.label, giftCost: gift.cost, step: 'targets' };
        setSendGiftsWizard(next);
        const prompt = buildSgTargetsPrompt(next);
        editSgMsg(prompt.text, prompt.buttons);
        return;
      }

      if (action === 'step_targets') {
        const next: SendGiftsWizardState = { ...wiz, step: 'targets' };
        setSendGiftsWizard(next);
        const prompt = buildSgTargetsPrompt(next);
        editSgMsg(prompt.text, prompt.buttons);
        return;
      }

      if (action === 'step_cmt') {
        const next: SendGiftsWizardState = { ...wiz, step: 'comment' };
        setSendGiftsWizard(next);
        const prompt = buildSgCommentPrompt(next);
        editSgMsg(prompt.text, prompt.buttons);
        return;
      }

      if (action === 'cmt') {
        if (arg === 'yes') {
          setSendGiftsWizard({ ...wiz, step: 'comment_text' });
          editSgMsg(
            '✍️ Send your **gift comment** now (max 128 chars, attached to each gift):',
            [[{ label: 'Not Required', callbackData: 'sg:cmt:no' }], [{ label: 'Cancel', callbackData: 'sg:cancel' }]]
          );
          return;
        }
        const next: SendGiftsWizardState = { ...wiz, comment: '', step: 'ready' };
        setSendGiftsWizard(next);
        const prompt = buildSgPaymentPrompt(next);
        editSgMsg(prompt.text, prompt.buttons);
        return;
      }

      if (action === 'dispatch') {
        if (wiz.targets.length === 0) {
          botReply(BOT_DM_ID, 'Please enter recipient `@usernames` or user IDs first.');
          return;
        }
        const totalDelivered = wiz.targets.length * wiz.giftsEach;
        const subtotalStars = totalDelivered * wiz.giftCost;
        const feeStars = subtotalStars >= 100 ? Math.floor((subtotalStars * 10) / 100) : 0;
        const totalStars = subtotalStars + feeStars;
        setSendGiftsWizard(null);
        editSgMsg(
          `🎉 **Star Gift Delivery Complete** (${totalStars}⭐${feeStars > 0 ? ` incl. ${feeStars}⭐ fee` : ''})\n\n` +
            `**Gift:** ${wiz.giftLabel} · **Delivered:** ${totalDelivered}/${totalDelivered}\n` +
            `**Delivered to:**\n` +
            wiz.targets.map((t) => `• ${t} × ${wiz.giftsEach}`).join('\n')
        );
        return;
      }
    }
  };

  const buildSgRecipientsButtons = (): InlineBtn[][] => [
    [
      { label: '1', callbackData: 'sg:rec:1' },
      { label: '2', callbackData: 'sg:rec:2' },
      { label: '3', callbackData: 'sg:rec:3' },
      { label: '5', callbackData: 'sg:rec:5' },
      { label: '10', callbackData: 'sg:rec:10' },
    ],
    [
      { label: '25', callbackData: 'sg:rec:25' },
      { label: '50', callbackData: 'sg:rec:50' },
      { label: '100', callbackData: 'sg:rec:100' },
    ],
    [{ label: 'Cancel', callbackData: 'sg:cancel' }],
  ];

  const buildSgCountButtons = (): InlineBtn[][] => [
    [
      { label: '1 Gift', callbackData: 'sg:cnt:1' },
      { label: '2 Gifts', callbackData: 'sg:cnt:2' },
      { label: '3 Gifts', callbackData: 'sg:cnt:3' },
      { label: '5 Gifts', callbackData: 'sg:cnt:5' },
    ],
    [
      { label: '« Back', callbackData: 'sg:step_rec' },
      { label: 'Cancel', callbackData: 'sg:cancel' },
    ],
  ];

  const buildSgGiftButtons = (): InlineBtn[][] => {
    const entries = Object.entries(STAR_GIFT_PRESETS);
    const rows: InlineBtn[][] = [];
    for (let i = 0; i < entries.length; i += 2) {
      rows.push(
        entries.slice(i, i + 2).map(([key, val]) => ({
          label: val.label,
          callbackData: `sg:gift:${key}`,
        }))
      );
    }
    rows.push([
      { label: '« Back', callbackData: 'sg:step_cnt' },
      { label: 'Cancel', callbackData: 'sg:cancel' },
    ]);
    return rows;
  };

  const buildSgTargetsPrompt = (wiz: SendGiftsWizardState) => ({
    text:
      `👤 **Step 4/6 — Recipients (Anyone in Telegram)**\n\n` +
      `• **Gift:** ${wiz.giftLabel}\n` +
      `• **Recipients Planned:** ${wiz.recipientsCount} · **Gifts Each:** ${wiz.giftsEach}\n\n` +
      `Pick any Telegram user, forward a message, share a contact, or send **@usernames** / numeric **user IDs** (e.g. \`@alice @bob 123456789\`):`,
    buttons: [
      [{ label: '« Back', callbackData: 'sg:step_gift' }],
      [{ label: 'Cancel', callbackData: 'sg:cancel' }],
    ] as InlineBtn[][],
  });

  const buildSgCommentPrompt = (wiz: SendGiftsWizardState) => ({
    text:
      `💬 **Step 5/6 — Gift Comment**\n\n` +
      `• **Recipients (${wiz.targets.length}):** ${wiz.targets.slice(0, 6).join(', ')}\n` +
      `• **Gift:** ${wiz.giftLabel} × ${wiz.giftsEach} each\n\n` +
      `Would you like to include a comment with each gift?`,
    buttons: [
      [
        { label: '💬 Add Comment', callbackData: 'sg:cmt:yes' },
        { label: 'Not Required', callbackData: 'sg:cmt:no' },
      ],
      [
        { label: '« Edit Recipients', callbackData: 'sg:step_targets' },
        { label: 'Cancel', callbackData: 'sg:cancel' },
      ],
    ] as InlineBtn[][],
  });

  const buildSgPaymentPrompt = (wiz: SendGiftsWizardState) => {
    const subtotalStars = wiz.targets.length * wiz.giftsEach * wiz.giftCost;
    const feeStars = subtotalStars >= 100 ? Math.floor((subtotalStars * 10) / 100) : 0;
    const totalStars = subtotalStars + feeStars;
    const cmtLine = wiz.comment ? `\`${wiz.comment}\`` : '_Not required (no comment)_';
    const feeLine =
      feeStars > 0
        ? `• **Service Fee (10%):** +${feeStars} ⭐\n`
        : `• **Service Fee:** 0 ⭐ (free under 100⭐)\n`;
    return {
      text:
        `⭐ **Step 6/6 — Stars Required & Payment**\n\n` +
        `• **Gift:** ${wiz.giftLabel} (${wiz.giftCost}⭐ each)\n` +
        `• **Recipients (${wiz.targets.length}):** ${wiz.targets.join(', ')}\n` +
        `• **Gifts Each:** ${wiz.giftsEach} (Total gifts: ${wiz.targets.length * wiz.giftsEach})\n` +
        `• **Comment:** ${cmtLine}\n` +
        `• **Gifts Cost:** ${subtotalStars} ⭐\n` +
        feeLine +
        `• **Total Required:** **${totalStars} Telegram Stars**\n\n` +
        `_Tap below to pay ${totalStars}⭐ via Telegram Stars and deliver your gifts automatically._`,
      buttons: [
        [{ label: `💳 Pay ${totalStars} ⭐ & Send Gifts`, callbackData: 'sg:dispatch' }],
        [
          { label: '« Edit Comment', callbackData: 'sg:step_cmt' },
          { label: 'Cancel', callbackData: 'sg:cancel' },
        ],
      ] as InlineBtn[][],
    };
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
    const entries = Object.entries(STAR_GIFT_PRESETS);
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
      { label: '💬 Comment', callbackData: `sd:cmt:${gid}:yes` },
      { label: 'Not Required', callbackData: `sd:cmt:${gid}:no` },
    ],
    [
      { label: '« Back', callbackData: `sd:step_gift:${gid}` },
      { label: 'Cancel', callbackData: 'sd:cancel' },
    ],
  ];

  const buildDepositStep = (wiz: DailyWizardState, balance: number) => {
    const required = wiz.topN * wiz.giftCost;
    const shortfall = Math.max(0, required - balance);
    const commentDisplay = wiz.comment ? `\`${wiz.comment}\`` : '_(none — normal gift)_';
    const statusLine =
      shortfall > 0
        ? `⚠️ **Deposit needed:** **${shortfall} Stars** to launch this 1-day giveaway.`
        : `✅ **Vault balance covers this giveaway!** Ready to launch for today.`;
    const primaryRow: InlineBtn[] =
      shortfall > 0
        ? [
            { label: `💳 Deposit ${shortfall} ⭐`, callbackData: `vault:fund:${wiz.groupId}:${shortfall}` },
            { label: '🔄 Refresh', callbackData: `sd:review:${wiz.groupId}` },
          ]
        : [{ label: '🚀 Start 1-Day Giveaway', callbackData: `sd:confirm:${wiz.groupId}` }];
    return {
      text:
        `⭐ **Step 4/4 — Star Balance Deposit**\n` +
        `**Group:** ${wiz.groupTitle}\n` +
        `**Winners:** Top **${wiz.topN}** chatters\n` +
        `**Gift:** ${wiz.giftLabel} _(max 100⭐)_\n` +
        `**Comment:** ${commentDisplay}\n` +
        `**Duration:** **1 day only** _(stops automatically after payout)_\n\n` +
        `**Required Balance:** **${required} Stars** (${wiz.topN} × ${wiz.giftCost}⭐)\n` +
        `**Current Vault:** **${balance} Stars**\n` +
        statusLine,
      buttons: [
        primaryRow,
        [
          { label: '« Back', callbackData: `sd:step_cmt:${wiz.groupId}` },
          { label: 'Cancel', callbackData: 'sd:cancel' },
        ],
      ] as InlineBtn[][],
    };
  };

  const renderStarVaultPanel = (gid: number, overrideCfg?: DailyGiveawayConfig | null) => {
    const grp = groups.find((g) => g.groupId === gid) ?? null;
    const grpDisplay = formatGroupDisplay(grp);
    const balance = starVaults[gid] ?? 0;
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
        : 'No clean chat messages recorded today yet.';
    const commentDisplay = cfg?.comment ? `\`${cfg.comment}\`` : '_(none — normal gift)_';
    const dailyLine = cfg && cfg.enabled
      ? `**Status:** Active today _(1-day run — auto-stops after payout)_\n**Prize:** Top **${cfg.topN}** (1–20) · ${cfg.giftLabel}\n**Comment:** ${commentDisplay}\n**Required:** **${cfg.topN * cfg.giftCostStars} Stars**`
      : '**Status:** Inactive _(run `/daily` to launch a 1-day giveaway)_';
    return {
      text:
        `⭐ **Star Vault & Daily Gifts**\n` +
        `**Connected:** ${grpDisplay}\n` +
        `💰 **Stored Balance:** **${balance} Stars**\n` +
        `${dailyLine}\n\n` +
        `**Today's Top Chatters:**\n${leaderLines}`,
      buttons: [
        [{ label: '🚀 Start 1-Day Giveaway', callbackData: `sd:begin:${gid}` }],
        [
          { label: '+100 ⭐ Deposit', callbackData: `vault:fund:${gid}:100` },
          { label: '🏁 End This Giveaway', callbackData: `vault:payout:${gid}` },
        ],
        [{ label: '🔄 Switch Group', callbackData: 'gvswitch' }],
      ] as InlineBtn[][],
    };
  };

  const recordDailyChatCount = (gid: number, user: { id: number; username: string; firstName: string }) => {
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
      botReply(replyChat, 'No active 1-day giveaway. Run `/daily` first.');
      return;
    }
    const gMap = dailyCountsRef.current.get(gid);
    const ranked = gMap
      ? Array.from(gMap.entries())
          .sort((a, b) => b[1].count - a[1].count)
          .slice(0, cfg.topN)
      : [];
    if (ranked.length === 0) {
      botReply(replyChat, 'No eligible chatters recorded today.');
      return;
    }
    let remaining = starVaults[gid] ?? 0;
    const delivered: string[] = [];
    let skipped = 0;
    for (const [uid, info] of ranked) {
      if (remaining < cfg.giftCostStars) {
        skipped++;
        continue;
      }
      remaining -= cfg.giftCostStars;
      delivered.push(`${delivered.length + 1}. @${info.username} (${info.count} msgs) → **${cfg.giftLabel}**`);
      emitLog(gid, 'gift_delivered', uid, info.username, BOT_ID, BOT_NAME, cfg.comment ? `Delivered ${cfg.giftLabel} · "${cfg.comment}"` : `Delivered ${cfg.giftLabel} (no comment)`);
    }
    setStarVaults((prev) => ({ ...prev, [gid]: remaining }));
    const todayKey = new Date().toISOString().slice(0, 10);
    // Automatically stop after this 1-day run until the owner starts another via /daily
    setDailyGiveaways((prev) => ({
      ...prev,
      [gid]: { ...cfg, enabled: false, lastPayoutDay: todayKey },
    }));
    dailyCountsRef.current.set(gid, new Map());

    if (delivered.length === 0) {
      botReply(
        replyChat,
        `Not enough stored Stars in the vault (**${remaining}⭐** left, need **${cfg.giftCostStars}⭐** per gift). Run \`/daily\` to deposit & start again.\n🏁 _This 1-day giveaway has ended._`
      );
      return;
    }
    const commentBlock = cfg.comment ? `\n\n💬 _"${cfg.comment}"_` : '';
    const footer = skipped > 0 ? `\n\n_(${skipped} winner(s) skipped due to low Star balance)_` : '';
    const announcement =
      `🎁 **Daily Giveaway Delivered!**\n` +
      `Top **${delivered.length}** chatter(s) received **${cfg.giftLabel}**\n\n` +
      `${delivered.join('\n')}${commentBlock}\n` +
      `💰 Remaining vault: **${remaining} Stars**${footer}\n` +
      `🏁 _This 1-day giveaway has ended automatically. Run \`/daily\` to host another._`;
    botReply(gid, announcement);
    if (replyChat !== gid) {
      botReply(replyChat, announcement);
    }
  };

  const formatSettingsText = (g: GroupSettings) =>
    `**Settings — ${g.groupTitle}**\n` +
    `Group ID: \`${g.groupId}\`\n` +
    `• Anti-Link: **${g.antiLinkEnabled ? 'ON' : 'OFF'}** (${g.antiLinkAction})\n` +
    `• Anti-Flood: **${g.antiFloodEnabled ? 'ON' : 'OFF'}** (${g.antiFloodLimit}/${g.antiFloodWindowSec}s)\n` +
    `• Anti-Spam: **${g.antiSpamEnabled ? 'ON' : 'OFF'}** (repeat ${g.antiSpamRepeatThreshold})\n` +
    `• Anti-Raid: **${g.antiRaidEnabled ? 'ON' : 'OFF'}** (${g.antiRaidJoinThreshold}/${g.antiRaidWindowSec}s)\n` +
    `• CAPTCHA: **${g.captchaEnabled ? 'ON' : 'OFF'}** (${g.captchaTimeoutSec}s)\n` +
    `• Summary Cooldown: **${g.summaryCooldownSec}s**\n` +
    `• Warnings: **${g.warnThreshold}** → \`${g.warnOverflowAction}\`\n` +
    `• Log Channel: \`${g.logChannelId}\``;

  const executeCommand = (raw: string, userMsgId: number) => {
    const [cmdRaw, ...restParts] = raw.trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase().split('@')[0];
    const argText = restParts.join(' ');
    const isAdmin = isPrivilegedRole(activeSender.role);

    if (cmd === '/start') {
      const rows: InlineBtn[][] = [
        [
          { label: '🎁 Send Gifts', callbackData: 'start:sendgifts' },
          { label: '📢 Airdrop Link', callbackData: 'start:airdrop' },
        ],
        [
          { label: '🚀 Live Giveaway', callbackData: 'start:giveaway' },
          { label: '⭐ Daily Giveaway', callbackData: 'start:daily' },
        ],
        [
          { label: '📌 Pick Group', callbackData: 'start:pickgc' },
          { label: '💬 Commands', callbackData: 'start:help' },
        ],
        [{ label: '🛡 Add to a Group', callbackData: 'start:addgroup' }],
      ];
      if (activeSender.id === BOT_OWNER_ID) {
        rows.push([{ label: '👑 Owner Dashboard', callbackData: 'owner:dash' }]);
      }
      botReply(
        activeChatId,
        `**Welcome to Elite Moderation**\n` +
          `Everything in one place for your group chat\n\n` +
          `⭐ **Star Gifts** · 🎁 **Giveaways** · 🛡 **Moderation**\n` +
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
        botReply(activeChatId, 'Access denied. Only the bot owner can view the admin dashboard.', userMsgId);
        return;
      }
      botReply(activeChatId, buildOwnerDashboardText(), userMsgId, buildOwnerDashboardButtons());
      return;
    }

    if (cmd === '/cancel') {
      const hadWizard = Boolean(sendGiftsWizard || dailyWizard);
      setSendGiftsWizard(null);
      setDailyWizard(null);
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
        `**@${BOT_USERNAME} Command Modules**\nSelect a category below to inspect commands:` +
          (isBotDm
            ? '\n\n**Star Gifts & Giveaways (DM)**\n`/sendgifts` `/pickgc` `/giveaway` `/daily` `/airdrop` `/endgiveaway` `/cancel`'
            : ''),
        userMsgId,
        HelpButtons()
      );
      return;
    }

    if (cmd === '/sendgifts') {
      if (!isBotDm) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === userMsgId ? { ...m, deleted: true, deletedReason: 'Moved to private DM' } : m
          )
        );
        botReply(
          activeChatId,
          '🔒 `/sendgifts` works in **my DM** so your payment stays private.\nTap below to continue.',
          undefined,
          [[{ label: 'Open Bot DM to Send Gifts', callbackData: 'nav:dm' }]],
          undefined,
          { ephemeral: true, visibleToUserId: activeSender.id }
        );
        return;
      }
      setDailyWizard(null);
      setSendGiftsWizard({
        step: 'recipients',
        recipientsCount: 1,
        giftsEach: 1,
        giftLabel: '🧸 Teddy (15⭐)',
        giftCost: 15,
        comment: '',
        targets: [],
      });
      botReply(
        BOT_DM_ID,
        '🎁 **Send Telegram Star Gifts** (Up to 100⭐ per gift)\n\n**Step 1/6 — How Many Recipients?** (1 to 100)\n_Tap a number below or type any number from 1 to 100:_',
        userMsgId,
        buildSgRecipientsButtons()
      );
      return;
    }

    // All giveaway & Star Vault commands work strictly in Bot DM with GC picker first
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
          `🔒 Giveaway & Star Vault commands work **only in my DM** so nobody else can see them.\nOpen **@${BOT_USERNAME}** DM and select your group first.`,
          undefined,
          [[{ label: 'Open Bot DM', callbackData: 'nav:dm' }]],
          undefined,
          { ephemeral: true, visibleToUserId: activeSender.id }
        );
        return;
      }

      if (activeSender.role !== 'owner') {
        botReply(BOT_DM_ID, 'Only a **group owner** can manage giveaways.', userMsgId);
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
          botReply(BOT_DM_ID, `A giveaway event (**${existing.prize}**) is already live in **${targetGroup.groupTitle}**. Use \`/endgiveaway\` first.`, userMsgId);
          return;
        }
        const parsedDur = restParts[0] ? parseDuration(restParts[0]) : 120;
        const holdSec = parsedDur && parsedDur >= 10 && parsedDur <= 3600 ? parsedDur : 120;
        const prize = (parsedDur ? restParts.slice(1).join(' ') : restParts.join(' ')).trim() || '300 stars';
        const now = Date.now();
        const evId = `ev_${now}`;
        const draft: GiveawayEvent = {
          id: evId,
          groupId: targetGroup.groupId,
          prize,
          holdDurationSec: holdSec,
          endsAt: now + holdSec * 1000,
          leaderId: null,
          leaderUsername: null,
          startedBy: activeSender.id,
          bannerMsgId: 0,
          active: true,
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
          `🚀 Live giveaway started in **${targetGroup.groupTitle}**!\n🎁 **Prize:** ${prize}\n⏱ **Hold timer:** ${formatCountdown(holdSec)}`,
          userMsgId,
          [[{ label: 'End Event', callbackData: `evend:${evId}` }, { label: 'Open Group', callbackData: `nav:${targetGroup.groupId}` }]]
        );
        emitLog(
          targetGroup.groupId,
          'giveaway_start',
          targetGroup.groupId,
          targetGroup.groupUsername,
          activeSender.id,
          `@${activeSender.username}`,
          `Started "${prize}" (hold ${formatCountdown(holdSec)})`
        );
        return;
      }

      if (cmd === '/endgiveaway') {
        const ev = giveaways.find((item) => item.groupId === targetGroup.groupId && item.active);
        if (!ev) {
          botReply(BOT_DM_ID, `No active giveaway event in **${targetGroup.groupTitle}**.`, userMsgId);
          return;
        }
        setGiveaways((prev) => prev.map((item) => (item.id === ev.id ? { ...item, active: false } : item)));
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.bannerMsgId
              ? {
                  ...m,
                  text: `🏁 **Event Cancelled** by group owner.\n🎁 **Prize:** ${ev.prize}`,
                  inlineButtons: undefined,
                }
              : m
          )
        );
        botReply(BOT_DM_ID, `Cancelled giveaway in **${targetGroup.groupTitle}**.`, userMsgId);
        emitLog(targetGroup.groupId, 'giveaway_end', targetGroup.groupId, targetGroup.groupUsername, activeSender.id, `@${activeSender.username}`, `Cancelled "${ev.prize}"`);
        return;
      }

      if (cmd === '/daily') {
        const panel = renderStarVaultPanel(targetGroup.groupId);
        botReply(BOT_DM_ID, panel.text, userMsgId, panel.buttons);
        return;
      }

      if (cmd === '/airdrop') {
        botReply(
          BOT_DM_ID,
          `🎁 **Gift Airdrop — Promo Drop Link**\n` +
            `Create a shareable link (\`t.me/${BOT_USERNAME}?start=drop_...\`). The first N unique users who tap **Start** receive a gift automatically!\n\n` +
            `• Fee rule: **0⭐** under 100⭐ · **10%** from 100⭐\n` +
            `• Works in the live bot via \`/airdrop\` or inside \`/giveaway\`.`,
          userMsgId
        );
        return;
      }
    }

    if (!activeGroup) {
      botReply(activeChatId, 'Run group moderation commands inside **Linux ARM64 Builders** or **Security Research Desk**.', userMsgId);
      return;
    }

    const resolveTarget = (): {
      user: { id: number; username: string; firstName: string; role: 'owner' | 'admin' | 'trusted' | 'member' } | null;
      tail: string;
    } => {
      if (replyTargetMsg) {
        const found = SIM_USERS.find((u) => u.id === replyTargetMsg.senderId) ?? {
          id: replyTargetMsg.senderId,
          username: replyTargetMsg.senderUsername,
          firstName: replyTargetMsg.senderName,
          role: replyTargetMsg.senderRole === 'bot' ? ('admin' as const) : replyTargetMsg.senderRole,
        };
        return { user: found, tail: argText };
      }
      const tok = restParts[0];
      if (!tok) return { user: null, tail: '' };
      const tail = restParts.slice(1).join(' ');
      if (tok.startsWith('@') && tok.length > 1) {
        const uname = tok.slice(1).toLowerCase();
        const found = SIM_USERS.find((u) => u.username.toLowerCase() === uname);
        if (found) return { user: found, tail };
        const msgMatch = messages.find((m) => m.senderUsername.toLowerCase() === uname);
        if (msgMatch) {
          return {
            user: {
              id: msgMatch.senderId,
              username: msgMatch.senderUsername,
              firstName: msgMatch.senderName,
              role: msgMatch.senderRole === 'bot' ? 'admin' : msgMatch.senderRole,
            },
            tail,
          };
        }
        return { user: null, tail };
      }
      if (/^\d+$/.test(tok)) {
        const uid = Number(tok);
        const found = SIM_USERS.find((u) => u.id === uid) ?? {
          id: uid,
          username: '',
          firstName: `User ${uid}`,
          role: 'member' as const,
        };
        return { user: found, tail };
      }
      return { user: null, tail: argText };
    };

    const { user: targetUser, tail: resolvedTail } = resolveTarget();
    const formatMention = (u: { id: number; username: string; firstName: string }) =>
      u.username ? `@${u.username}` : `[${u.firstName}](tg://user?id=${u.id})`;

    const adminAutoReply = (text: string, buttons?: InlineBtn[][]) => {
      const replyId = botReply(activeGroup.groupId, text, userMsgId, buttons);
      window.setTimeout(() => {
        markDeleted(userMsgId, 'Auto-deleted after 2m');
        markDeleted(replyId, 'Auto-deleted after 2m');
      }, 120_000);
      return replyId;
    };

    const requireAdmin = () => {
      if (!isAdmin) {
        botReply(activeGroup.groupId, 'Administrator permissions required.', userMsgId);
        return false;
      }
      return true;
    };

    switch (cmd) {
      case '/id': {
        const subject = targetUser ?? activeSender;
        botReply(
          activeGroup.groupId,
          `**Chat ID:** \`${activeGroup.groupId}\`\n**User ID:** \`${subject.id}\``,
          userMsgId
        );
        return;
      }

      case '/info': {
        const subject = targetUser ?? activeSender;
        const count = getActiveWarnings(activeGroup.groupId, subject.id).length;
        botReply(
          activeGroup.groupId,
          `**User Information**\n` +
            `**Name:** ${subject.firstName}\n` +
            `**Username:** @${subject.username}\n` +
            `**ID:** \`${subject.id}\`\n` +
            `**Role:** ${subject.role}\n` +
            `**Warnings:** ${count}/${activeGroup.warnThreshold}`,
          userMsgId
        );
        return;
      }

      case '/admins': {
        const list = SIM_USERS.filter((u) => isPrivilegedRole(u.role))
          .map((u) => `• @${u.username} — ${u.role === 'owner' ? 'Owner' : 'Admin'}`)
          .join('\n');
        botReply(activeGroup.groupId, `**Group Administrators**\n${list}`, userMsgId);
        return;
      }

      case '/rules':
        botReply(
          activeGroup.groupId,
          `**Rules — ${activeGroup.groupTitle}**\n${activeGroup.rulesText}`,
          userMsgId
        );
        return;

      case '/summary': {
        const now = Date.now();
        const cooldownMs = (activeGroup.summaryCooldownSec || 60) * 1000;
        const recent = summaryCooldownRef.current.get(activeGroup.groupId);
        if (recent && now - recent.postedAt < cooldownMs) {
          const remainingSec = Math.ceil((cooldownMs - (now - recent.postedAt)) / 1000);
          botReply(
            activeGroup.groupId,
            `A summary was already posted recently. Check above to avoid flooding (\`${remainingSec}s\` cooldown).`,
            recent.msgId
          );
          return;
        }

        const userKey = `${activeGroup.groupId}:${activeSender.id}`;
        const prevSeen = lastSeenRef.current.get(userKey);
        const groupMsgs = messages.filter((m) => m.groupId === activeGroup.groupId && m.id !== userMsgId);
        const fallbackSince = groupMsgs.length > 0 ? groupMsgs[0].timestamp - 1000 : now - 3600000;
        const sinceTs = prevSeen ?? fallbackSince;

        const summaryText = buildChatSummary(groupMsgs, sinceTs, now);
        const replyId = botReply(activeGroup.groupId, summaryText, userMsgId);
        summaryCooldownRef.current.set(activeGroup.groupId, { postedAt: now, msgId: replyId });
        lastSeenRef.current.set(userKey, now);
        return;
      }

      case '/report': {
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a message before running `/report [reason]`.', userMsgId);
          return;
        }
        const reason = argText || 'Reported by group member';
        emitLog(
          activeGroup.groupId,
          'report',
          targetUser.id,
          targetUser.username,
          activeSender.id,
          `@${activeSender.username}`,
          reason
        );
        botReply(activeGroup.groupId, `Reported @${targetUser.username} to **${BOT_NAME} Logs**.`, userMsgId);
        return;
      }

      case '/settings':
        if (!requireAdmin()) return;
        botReply(
          activeGroup.groupId,
          formatSettingsText(activeGroup),
          userMsgId,
          SettingsButtons(activeGroup)
        );
        return;

      case '/antilink':
      case '/antiflood':
      case '/antispam':
      case '/antiraid':
      case '/captcha': {
        if (!requireAdmin()) return;
        const val = restParts[0]?.toLowerCase();
        if (val !== 'on' && val !== 'off') {
          adminAutoReply(`Usage: \`${cmd} on|off\``);
          return;
        }
        const map: Record<string, keyof GroupSettings> = {
          '/antilink': 'antiLinkEnabled',
          '/antiflood': 'antiFloodEnabled',
          '/antispam': 'antiSpamEnabled',
          '/antiraid': 'antiRaidEnabled',
          '/captcha': 'captchaEnabled',
        };
        const field = map[cmd];
        updateGroup(activeGroup.groupId, { [field]: val === 'on' } as Partial<GroupSettings>);
        emitLog(
          activeGroup.groupId,
          'config_change',
          activeSender.id,
          activeSender.username,
          activeSender.id,
          `@${activeSender.username}`,
          `${cmd} → ${val.toUpperCase()}`
        );
        adminAutoReply(`${cmd.slice(1)} set to **${val.toUpperCase()}**.`);
        return;
      }

      case '/lock':
        if (!requireAdmin()) return;
        updateGroup(activeGroup.groupId, { chatLocked: true });
        emitLog(activeGroup.groupId, 'lock', activeGroup.groupId, activeGroup.groupUsername, activeSender.id, `@${activeSender.username}`, 'Chat locked');
        botReply(activeGroup.groupId, 'Group chat locked. Only administrators may send messages.', userMsgId);
        return;

      case '/unlock':
        if (!requireAdmin()) return;
        updateGroup(activeGroup.groupId, { chatLocked: false, lockdownActive: false, lockdownUntil: null });
        emitLog(activeGroup.groupId, 'unlock', activeGroup.groupId, activeGroup.groupUsername, activeSender.id, `@${activeSender.username}`, 'Chat unlocked');
        botReply(activeGroup.groupId, 'Group chat unlocked and any raid lockdown cleared.', userMsgId);
        return;

      case '/filters': {
        const sub = restParts[0]?.toLowerCase();
        if (!sub || sub === 'list') {
          if (activeGroup.wordFilters.length === 0) {
            botReply(activeGroup.groupId, 'No word filters configured for this group.', userMsgId);
            return;
          }
          botReply(
            activeGroup.groupId,
            `**Word Filters (${activeGroup.wordFilters.length})**\n` +
              activeGroup.wordFilters.map((f) => `• \`${f.word}\` → ${f.action}`).join('\n'),
            userMsgId
          );
          return;
        }
        if (!requireAdmin()) return;
        if (sub === 'add' && restParts[1]) {
          const actionRaw = (restParts[2] || 'delete').toLowerCase() as PunishmentAction;
          const action: PunishmentAction = ['delete', 'warn', 'mute', 'kick', 'ban'].includes(actionRaw)
            ? actionRaw
            : 'delete';
          const word = restParts[1].toLowerCase();
          updateGroup(activeGroup.groupId, {
            wordFilters: [
              ...activeGroup.wordFilters.filter((f) => f.word !== word),
              { word, action },
            ],
          });
          emitLog(activeGroup.groupId, 'filter_add', activeSender.id, activeSender.username, activeSender.id, `@${activeSender.username}`, `Added "${word}" (${action})`);
          botReply(activeGroup.groupId, `Added filter \`${word}\` → **${action}**.`, userMsgId);
          return;
        }
        if (sub === 'remove' && restParts[1]) {
          const word = restParts[1].toLowerCase();
          updateGroup(activeGroup.groupId, {
            wordFilters: activeGroup.wordFilters.filter((f) => f.word !== word),
          });
          botReply(activeGroup.groupId, `Removed filter \`${word}\`.`, userMsgId);
          return;
        }
        botReply(activeGroup.groupId, 'Usage: `/filters list | add <word> [action] | remove <word>`', userMsgId);
        return;
      }

      case '/setwarns': {
        if (activeSender.role !== 'owner') {
          botReply(activeGroup.groupId, 'Only the **group owner** can change the warning limit.', userMsgId);
          return;
        }
        const rawNum = restParts[0];
        const parsedLimit = rawNum && /^\d+$/.test(rawNum) ? Number(rawNum) : NaN;
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 20) {
          botReply(activeGroup.groupId, 'Usage: `/setwarns <1-20>` (e.g. `/setwarns 3` or `/setwarns 6`)', userMsgId);
          return;
        }
        updateGroup(activeGroup.groupId, { warnThreshold: parsedLimit, warnOverflowAction: 'ban' });
        emitLog(
          activeGroup.groupId,
          'setwarns',
          activeGroup.groupId,
          activeGroup.groupUsername,
          activeSender.id,
          `@${activeSender.username}`,
          `Set warn limit to ${parsedLimit} (auto-ban)`
        );
        botReply(
          activeGroup.groupId,
          `Warning limit set to **${parsedLimit}**. Users will be **banned** on warning **${parsedLimit}/${parsedLimit}**.`,
          userMsgId
        );
        return;
      }

      case '/warn':
      case '/dwarn': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to a member or pass `@user` / `user_id` (e.g. `/warn @user reason`).');
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          adminAutoReply('Cannot warn a group administrator.');
          return;
        }
        if (cmd === '/dwarn' && replyTargetMsg) {
          markDeleted(replyTargetMsg.id, 'Deleted via /dwarn');
        }
        const mention = formatMention(targetUser);
        const alreadyBanned = restrictions.some(
          (r) => r.groupId === activeGroup.groupId && r.userId === targetUser.id && r.type === 'ban'
        );
        if (alreadyBanned) {
          adminAutoReply(`🚫 ${mention} is already banned from this group.`);
          return;
        }
        const reason = resolvedTail || 'No reason provided';
        const reasonBlock = resolvedTail ? `\n**Reason:**\n${resolvedTail}` : '';
        const warnId = Date.now() + Math.floor(Math.random() * 1000);
        const nextCount = getActiveWarnings(activeGroup.groupId, targetUser.id).length + 1;
        setWarnings((prev) => [
          ...prev,
          {
            id: warnId,
            groupId: activeGroup.groupId,
            userId: targetUser.id,
            reason,
            issuedBy: activeSender.id,
            issuedAt: Date.now(),
            expiresAt: Date.now() + activeGroup.warnExpiryHours * 3600 * 1000,
          },
        ]);
        const esc = determineWarningEscalation(nextCount, activeGroup);
        applyRestriction(activeGroup.groupId, targetUser.id, esc.action, reason, esc.durationSec);
        if (esc.action === 'ban') {
          setWarnings((prev) =>
            prev.filter((w) => !(w.groupId === activeGroup.groupId && w.userId === targetUser.id))
          );
        }
        emitLog(
          activeGroup.groupId,
          esc.action,
          targetUser.id,
          targetUser.username || null,
          activeSender.id,
          `@${activeSender.username}`,
          `Warning ${nextCount}/${activeGroup.warnThreshold}: ${reason}`
        );
        const btn: InlineBtn[][] | undefined =
          esc.action === 'mute'
            ? [[{ label: 'Unmute User', callbackData: `unmute:${activeGroup.groupId}:${targetUser.id}` }]]
            : esc.action === 'ban'
            ? undefined
            : [[{ label: 'Remove warn (admin only)', callbackData: `rmwarn:${warnId}:${activeGroup.groupId}:${targetUser.id}` }]];
        adminAutoReply(
          esc.action === 'ban'
            ? `🚫 User ${mention} reached **${nextCount}/${activeGroup.warnThreshold}** warnings and has been **banned**.${reasonBlock}`
            : esc.action === 'mute'
            ? `🔇 User ${mention} reached **${nextCount}/${activeGroup.warnThreshold}** warnings and has been **muted**.${reasonBlock}`
            : `User ${mention} has **${nextCount}/${activeGroup.warnThreshold}** warnings; be careful!${reasonBlock}`,
          btn
        );
        return;
      }

      case '/warns': {
        const subject = targetUser ?? activeSender;
        const mention = formatMention(subject);
        const list = getActiveWarnings(activeGroup.groupId, subject.id);
        const msgText =
          list.length === 0
            ? `${mention} has **0/${activeGroup.warnThreshold}** active warnings.`
            : `**Active Warnings — ${mention} (${list.length}/${activeGroup.warnThreshold})**\n` +
              list.map((w, i) => `${i + 1}. ${w.reason}`).join('\n');
        if (isAdmin) adminAutoReply(msgText);
        else botReply(activeGroup.groupId, msgText, userMsgId);
        return;
      }

      case '/resetwarns': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to a member or specify `@user` / `user_id` to reset warnings.');
          return;
        }
        const count = getActiveWarnings(activeGroup.groupId, targetUser.id).length;
        setWarnings((prev) =>
          prev.filter((w) => !(w.groupId === activeGroup.groupId && w.userId === targetUser.id))
        );
        emitLog(activeGroup.groupId, 'resetwarns', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, `Cleared ${count} warning(s)`);
        adminAutoReply(`Cleared **${count}** active warning(s) for ${formatMention(targetUser)}.`);
        return;
      }

      case '/mute':
      case '/dmute': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to a member or pass `@user` / `user_id` (e.g. `/mute @user 10m reason`).');
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          adminAutoReply('Cannot mute an administrator.');
          return;
        }
        if (cmd === '/dmute' && replyTargetMsg) {
          markDeleted(replyTargetMsg.id, 'Deleted via /dmute');
        }
        const tailWords = resolvedTail ? resolvedTail.split(/\s+/) : [];
        const parsed = tailWords[0] ? parseDuration(tailWords[0]) : null;
        const durationSec = parsed ?? activeGroup.muteDurationMinutes * 60;
        const reason = (parsed ? tailWords.slice(1).join(' ') : resolvedTail) || 'Manual mute';
        applyRestriction(activeGroup.groupId, targetUser.id, 'mute', reason, durationSec);
        emitLog(activeGroup.groupId, 'mute', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, `${reason} (${formatDuration(durationSec)})`);
        adminAutoReply(
          `🔇 Muted ${formatMention(targetUser)} for **${formatDuration(durationSec)}**.\nReason: ${reason}`,
          [[{ label: 'Unmute User', callbackData: `unmute:${activeGroup.groupId}:${targetUser.id}` }]]
        );
        return;
      }

      case '/unmute': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to a member or specify `@user` / `user_id` to unmute.');
          return;
        }
        setRestrictions((prev) =>
          prev.filter((r) => !(r.groupId === activeGroup.groupId && r.userId === targetUser.id && r.type === 'mute'))
        );
        emitLog(activeGroup.groupId, 'unmute', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, 'Mute lifted');
        adminAutoReply(`🔊 Unmuted ${formatMention(targetUser)}.`);
        return;
      }

      case '/ban':
      case '/dban': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply(`Reply to a member or pass \`@user\` / \`user_id\` to ban.`);
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          adminAutoReply('Cannot ban an administrator.');
          return;
        }
        if (cmd === '/dban' && replyTargetMsg) {
          markDeleted(replyTargetMsg.id, 'Deleted via /dban');
        }
        const reason = resolvedTail || 'No reason provided';
        const reasonBlock = resolvedTail ? `\n**Reason:**\n${resolvedTail}` : '';
        applyRestriction(activeGroup.groupId, targetUser.id, 'ban', reason, null);
        setWarnings((prev) =>
          prev.filter((w) => !(w.groupId === activeGroup.groupId && w.userId === targetUser.id))
        );
        emitLog(activeGroup.groupId, 'ban', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, reason);
        adminAutoReply(`🚫 Banned ${formatMention(targetUser)}.${reasonBlock}`);
        return;
      }

      case '/unban': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Usage: `/unban <@user|user_id>`');
          return;
        }
        setRestrictions((prev) =>
          prev.filter((r) => !(r.groupId === activeGroup.groupId && r.userId === targetUser.id && r.type === 'ban'))
        );
        emitLog(activeGroup.groupId, 'unban', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, 'Ban revoked');
        adminAutoReply(`✅ Unbanned ${formatMention(targetUser)}.`);
        return;
      }

      case '/kick': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to a member or specify `@user` / `user_id` to kick.');
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          adminAutoReply('Cannot kick an administrator.');
          return;
        }
        const kickReasonBlock = resolvedTail ? `\n**Reason:**\n${resolvedTail}` : '';
        emitLog(activeGroup.groupId, 'kick', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, resolvedTail || 'No reason provided');
        adminAutoReply(`👢 Kicked ${formatMention(targetUser)}.${kickReasonBlock}`);
        return;
      }

      case '/promote': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to a member or specify `@user` / `user_id` (e.g. `/promote @user Moderator`).');
          return;
        }
        if (targetUser.role === 'owner') {
          adminAutoReply('Cannot promote the group owner.');
          return;
        }
        const title = resolvedTail ? resolvedTail.trim().slice(0, 16) : '';
        const titleNote = title ? `\n**Title:** ${title}` : '';
        emitLog(activeGroup.groupId, 'promote', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, title ? `Title: ${title}` : 'Promoted to admin');
        botReply(activeGroup.groupId, `👑 ${formatMention(targetUser)} has been promoted by @${activeSender.username}!${titleNote}`, userMsgId);
        return;
      }

      case '/demote': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          adminAutoReply('Reply to an admin or specify `@user` / `user_id` (e.g. `/demote @user`).');
          return;
        }
        if (targetUser.role === 'owner') {
          adminAutoReply('Cannot demote the group owner.');
          return;
        }
        if (targetUser.role !== 'admin') {
          adminAutoReply(`${formatMention(targetUser)} is not an administrator.`);
          return;
        }
        const reasonText = resolvedTail ? resolvedTail.trim() : '';
        const reasonBlock = reasonText ? `\n**Reason:**\n${reasonText}` : '';
        emitLog(activeGroup.groupId, 'demote', targetUser.id, targetUser.username || null, activeSender.id, `@${activeSender.username}`, reasonText || 'Demoted from admin');
        botReply(activeGroup.groupId, `👤 ${formatMention(targetUser)} has been demoted by @${activeSender.username}!${reasonBlock}`, userMsgId);
        return;
      }

      case '/purge': {
        if (!requireAdmin()) return;
        if (!replyToId) {
          botReply(activeGroup.groupId, 'Reply to the oldest message to purge.', userMsgId);
          return;
        }
        let purged = 0;
        setMessages((prev) =>
          prev.map((m) => {
            if (m.groupId === activeGroup.groupId && m.id >= replyToId && m.id <= userMsgId) {
              purged++;
              return { ...m, deleted: true, deletedReason: 'Purged by administrator' };
            }
            return m;
          })
        );
        emitLog(activeGroup.groupId, 'purge', activeGroup.groupId, activeGroup.groupUsername, activeSender.id, `@${activeSender.username}`, `Purged ${purged} message(s)`);
        botReply(activeGroup.groupId, `Purged **${purged}** message(s).`);
        setReplyToId(null);
        return;
      }

      default:
        botReply(activeGroup.groupId, `Unknown command \`${cmd}\`. Run \`/help\` for available commands.`, userMsgId);
    }
  };

  const sendMessage = (text: string, overrideSenderId?: number) => {
    const trimmed = text.trim();
    if (!trimmed || isLogChannel) return;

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

    if (isBotDm && sendGiftsWizard) {
      if (sendGiftsWizard.step === 'recipients') {
        const n = Number(trimmed);
        if (!/^\d+$/.test(trimmed) || n < 1 || n > 100) {
          botReply(BOT_DM_ID, 'Enter a valid number of recipients between 1 and 100.', msgId);
          return;
        }
        setSendGiftsWizard({ ...sendGiftsWizard, recipientsCount: n, step: 'count' });
        botReply(
          BOT_DM_ID,
          `🎁 **Step 2/6 — Gifts per Recipient**\n\n• **Recipients:** ${n}\nHow many gifts should each recipient get? (Tap or type 1–20)`,
          msgId,
          buildSgCountButtons()
        );
        return;
      }
      if (sendGiftsWizard.step === 'count') {
        const cnt = Number(trimmed);
        if (!/^\d+$/.test(trimmed) || cnt < 1 || cnt > 20) {
          botReply(BOT_DM_ID, 'Enter a valid number of gifts per recipient between 1 and 20.', msgId);
          return;
        }
        setSendGiftsWizard({ ...sendGiftsWizard, giftsEach: cnt, step: 'gift' });
        botReply(
          BOT_DM_ID,
          `🎁 **Step 3/6 — Choose Star Gift**\n\n• **Recipients:** ${sendGiftsWizard.recipientsCount} · **Gifts Each:** ${cnt}\n\nSelect a gift below (up to **100⭐**) or type a custom Star amount (1–100):`,
          msgId,
          buildSgGiftButtons()
        );
        return;
      }
      if (sendGiftsWizard.step === 'gift') {
        const gift = resolveGiftSpec(trimmed);
        if (gift.error) {
          botReply(BOT_DM_ID, gift.error, msgId);
          return;
        }
        const next: SendGiftsWizardState = {
          ...sendGiftsWizard,
          giftLabel: gift.label,
          giftCost: gift.cost,
          step: 'targets',
        };
        setSendGiftsWizard(next);
        const prompt = buildSgTargetsPrompt(next);
        botReply(BOT_DM_ID, prompt.text, msgId, prompt.buttons);
        return;
      }
      if (sendGiftsWizard.step === 'targets') {
        const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
        const valid = tokens.filter((t) => /^@[a-zA-Z0-9_]{3,64}$/.test(t) || /^\d+$/.test(t));
        const bad = tokens.filter((t) => !valid.includes(t));
        if (bad.length > 0 || valid.length === 0) {
          botReply(
            BOT_DM_ID,
            `⚠️ Could not resolve: ${bad.join(', ') || trimmed}\n\nSend valid \`@usernames\` or numeric user IDs.`,
            msgId
          );
          return;
        }
        const next: SendGiftsWizardState = {
          ...sendGiftsWizard,
          targets: valid,
          recipientsCount: valid.length,
          step: 'comment',
        };
        setSendGiftsWizard(next);
        const prompt = buildSgCommentPrompt(next);
        botReply(BOT_DM_ID, prompt.text, msgId, prompt.buttons);
        return;
      }
      if (sendGiftsWizard.step === 'comment_text') {
        const comment = ['none', 'no', '-'].includes(trimmed.toLowerCase()) ? '' : trimmed.slice(0, 128);
        const next: SendGiftsWizardState = { ...sendGiftsWizard, comment, step: 'ready' };
        setSendGiftsWizard(next);
        const prompt = buildSgPaymentPrompt(next);
        botReply(BOT_DM_ID, prompt.text, msgId, prompt.buttons);
        return;
      }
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
          `🎁 **Step 2/4 — Select Gift** (${dailyWizard.groupTitle})\n**Winners:** Top **${n}** chatters\n\nChoose any gift up to **100 Stars** below, or type a Star amount (1–100):`,
          msgId,
          buildGiftsButtons(dailyWizard.groupId)
        );
        return;
      }
      if (dailyWizard.step === 'gift') {
        const gift = resolveGiftSpec(trimmed);
        if (gift.error) {
          botReply(BOT_DM_ID, gift.error, msgId);
          return;
        }
        const next: DailyWizardState = { ...dailyWizard, giftLabel: gift.label, giftCost: gift.cost, step: 'comment' };
        setDailyWizard(next);
        botReply(
          BOT_DM_ID,
          `💬 **Step 3/4 — Gift Comment** (${dailyWizard.groupTitle})\n**Winners:** Top **${dailyWizard.topN}** · **Gift:** ${gift.label}\n\nWould you like to include a custom message with each delivered gift?`,
          msgId,
          buildCommentButtons(dailyWizard.groupId)
        );
        return;
      }
      if (dailyWizard.step === 'comment_text') {
        const comment = ['none', 'no', '-'].includes(trimmed.toLowerCase()) ? '' : trimmed;
        const next: DailyWizardState = { ...dailyWizard, comment, step: 'deposit' };
        setDailyWizard(next);
        const dep = buildDepositStep(next, starVaults[dailyWizard.groupId] ?? 0);
        botReply(BOT_DM_ID, dep.text, msgId, dep.buttons);
        return;
      }
    }

    if (!activeGroup) {
      return;
    }

    // Check active King-of-the-Hill giveaway event (admins/owners also allowed to chat freely)
    const liveEvent = giveaways.find((ev) => ev.groupId === activeGroup.groupId && ev.active);
    const updateGiveawayLead = () => {
      if (!liveEvent) return;
      const now = Date.now();
      if (liveEvent.mode === 'race') {
        const counts = { ...(liveEvent.raceCounts || {}) };
        const cur = counts[sender.id] || { username: sender.username, firstName: sender.firstName, count: 0 };
        counts[sender.id] = { ...cur, count: cur.count + 1 };
        const updatedEv: GiveawayEvent = { ...liveEvent, raceCounts: counts };
        setGiveaways((prev) => prev.map((ev) => (ev.id === liveEvent.id ? updatedEv : ev)));
        setMessages((prev) =>
          prev.map((m) => (m.id === liveEvent.bannerMsgId ? { ...m, text: buildLiveEventText(updatedEv, now) } : m))
        );
        return;
      }

      // Mode "still"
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
        prev.map((m) => (m.id === liveEvent.bannerMsgId ? { ...m, text: buildLiveEventText(updatedEv, now) } : m))
      );
      const alertText = prevLeader
        ? `⏱ @${prevLeader} **lost the lead!**\n\n@${sender.username} has taken the top spot!\n\n🏴 Event ends in: **${formatCountdownLong(liveEvent.holdDurationSec)}**`
        : `⏱ @${sender.username} **took the first lead!**\n\n🏴 Event ends in: **${formatCountdownLong(liveEvent.holdDurationSec)}**`;
      botReply(activeGroup.groupId, alertText);
    };

    // ALL moderation restrictions are strictly bypassed for admins and owners
    // Admins and owners are strictly EXCLUDED from giveaway races and lead tracking
    if (isPrivilegedRole(sender.role)) {
      return;
    }

    const restriction = isUserRestricted(activeGroup.groupId, sender.id);
    if (restriction) {
      markDeleted(msgId, `User is ${restriction.type}d`);
      return;
    }

    if (activeGroup.chatLocked) {
      markDeleted(msgId, 'Chat locked');
      emitLog(activeGroup.groupId, 'delete', sender.id, sender.username, BOT_ID, BOT_NAME, 'Blocked while locked');
      return;
    }

    const now = Date.now();
    const key = `${activeGroup.groupId}:${sender.id}`;

    // Track user activity timestamp for /summary offline-to-online window
    lastSeenRef.current.set(key, now);

    if (activeGroup.antiFloodEnabled) {
      const current = floodMapRef.current.get(key) ?? [];
      const flood = checkFloodWindow(current, activeGroup.antiFloodLimit, activeGroup.antiFloodWindowSec, now);
      floodMapRef.current.set(key, flood.updated);
      if (flood.exceeded) {
        markDeleted(msgId, `Anti-Flood (${flood.count}/${activeGroup.antiFloodLimit})`);
        applyRestriction(activeGroup.groupId, sender.id, activeGroup.antiFloodAction, 'Flood trigger', activeGroup.muteDurationMinutes * 60);
        emitLog(activeGroup.groupId, 'antiflood_' + activeGroup.antiFloodAction, sender.id, sender.username, BOT_ID, BOT_NAME, `${flood.count} msgs in ${activeGroup.antiFloodWindowSec}s`);
        botReply(
          activeGroup.groupId,
          `Auto-mod deleted flood from @${sender.username} (**${flood.count}** msgs in ${activeGroup.antiFloodWindowSec}s) · Action: **${activeGroup.antiFloodAction.toUpperCase()}**.`,
          undefined,
          activeGroup.antiFloodAction === 'mute'
            ? [[{ label: 'Unmute User', callbackData: `unmute:${activeGroup.groupId}:${sender.id}` }]]
            : undefined
        );
        return;
      }
    }

    if (activeGroup.antiLinkEnabled) {
      const link = inspectLinks(trimmed, activeGroup.allowedDomains, sender.role === 'trusted');
      if (link.blocked) {
        markDeleted(msgId, link.reason || 'Blocked link');
        applyRestriction(activeGroup.groupId, sender.id, activeGroup.antiLinkAction, link.reason || 'Blocked link', activeGroup.muteDurationMinutes * 60);
        emitLog(activeGroup.groupId, 'antilink_' + activeGroup.antiLinkAction, sender.id, sender.username, BOT_ID, BOT_NAME, link.reason || 'Blocked URL');
        botReply(
          activeGroup.groupId,
          `Deleted message from @${sender.username}: ${link.reason} · Action: **${activeGroup.antiLinkAction.toUpperCase()}**.`
        );
        return;
      }
    }

    const filter = matchWordFilter(trimmed, activeGroup.wordFilters);
    if (filter.matched && filter.action) {
      markDeleted(msgId, `Word filter "${filter.word}"`);
      applyRestriction(activeGroup.groupId, sender.id, filter.action, `Filter: ${filter.word}`, activeGroup.muteDurationMinutes * 60);
      emitLog(activeGroup.groupId, 'filter_' + filter.action, sender.id, sender.username, BOT_ID, BOT_NAME, `Matched "${filter.word}"`);
      botReply(
        activeGroup.groupId,
        `Word filter matched (\`${filter.word}\`) for @${sender.username} · Action: **${filter.action.toUpperCase()}**.`
      );
      return;
    }

    if (activeGroup.antiSpamEnabled) {
      const hist = spamHistoryRef.current.get(key) ?? [];
      const spam = inspectSpam(trimmed, hist, activeGroup.antiSpamRepeatThreshold, activeGroup.antiSpamMaxMentions, now);
      spamHistoryRef.current.set(key, [...hist.slice(-10), { text: trimmed, ts: now }]);
      if (spam.flagged) {
        markDeleted(msgId, spam.reason || 'Anti-Spam');
        applyRestriction(activeGroup.groupId, sender.id, activeGroup.antiSpamAction, spam.reason || 'Anti-Spam', activeGroup.muteDurationMinutes * 60);
        emitLog(activeGroup.groupId, 'antispam_' + activeGroup.antiSpamAction, sender.id, sender.username, BOT_ID, BOT_NAME, spam.reason || 'Spam rule');
        botReply(
          activeGroup.groupId,
          `Anti-Spam removed message from @${sender.username}: ${spam.reason} · Action: **${activeGroup.antiSpamAction.toUpperCase()}**.`
        );
        return;
      }
    }

    // Clean message from non-admin member counts toward daily leaderboard & steals giveaway lead
    recordDailyChatCount(activeGroup.groupId, sender);
    updateGiveawayLead();
  };

  const triggerMemberJoin = (g: GroupSettings) => {
    if (g.antiRaidEnabled) {
      const current = raidJoinsRef.current.get(g.groupId) ?? [];
      const raid = checkRaidWindow(current, g.antiRaidJoinThreshold, g.antiRaidWindowSec, Date.now());
      raidJoinsRef.current.set(g.groupId, raid.updated);
      if (raid.triggered) {
        updateGroup(g.groupId, { lockdownActive: true, lockdownUntil: Date.now() + g.antiRaidLockdownMinutes * 60 * 1000, captchaEnabled: true });
        emitLog(g.groupId, 'antiraid_lockdown', g.groupId, g.groupUsername, BOT_ID, BOT_NAME, `${raid.count} joins in ${g.antiRaidWindowSec}s`);
        botReply(
          g.groupId,
          `**ANTI-RAID LOCKDOWN**\n${raid.count} joins detected within ${g.antiRaidWindowSec}s. New joins locked for ${g.antiRaidLockdownMinutes}m. Run \`/unlock\` to lift early.`
        );
        return;
      }
    }

    const joiner = SIM_USERS[3];
    const newId = joiner.id;
    const handle = joiner.username;
    const welcome = renderTemplate(g.welcomeMessage, joiner.firstName, handle, newId, g.groupTitle);
    if (g.captchaEnabled) {
      const token = Math.random().toString(36).slice(2, 10);
      setCaptchas((prev) => [
        ...prev,
        {
          id: token,
          groupId: g.groupId,
          userId: newId,
          username: handle,
          token,
          createdAt: Date.now(),
          expiresAt: Date.now() + g.captchaTimeoutSec * 1000,
          status: 'pending',
        },
      ]);
      // Switch active viewer to the joiner so they immediately see the private ephemeral CAPTCHA
      setSenderId(joiner.id);
      botReply(
        g.groupId,
        `${welcome}\nClick below within **${g.captchaTimeoutSec}s** to verify and unlock messaging.`,
        undefined,
        [[{ label: 'Click to Verify', callbackData: `captcha:${g.groupId}:${token}` }]],
        undefined,
        { ephemeral: true, visibleToUserId: newId }
      );
    } else {
      botReply(g.groupId, welcome);
    }
  };

  const triggerEvent = (
    kind:
      | 'join'
      | 'link'
      | 'flood'
      | 'word'
      | 'raid'
      | 'summary'
      | 'giveaway'
      | 'daily'
  ) => {
    setShowMoreMenu(false);
    if (!activeGroup) return;
    if (kind === 'join') triggerMemberJoin(activeGroup);
    if (kind === 'link') sendMessage('Join free channel t.me/+ScamGroup99', SIM_USERS[4].id);
    if (kind === 'word') sendMessage('Claim FREE CRYPTO airdrop right now', SIM_USERS[4].id);
    if (kind === 'summary') sendMessage('/summary', activeSender.id);
    if (kind === 'giveaway') sendMessage('/giveaway 2m 300 stars', BOT_OWNER_ID);
    if (kind === 'daily') sendMessage('/daily', BOT_OWNER_ID);
    if (kind === 'flood') {
      for (let i = 1; i <= activeGroup.antiFloodLimit + 1; i++) {
        sendMessage(`spam burst ${i}`, SIM_USERS[4].id);
      }
    }
    if (kind === 'raid') {
      for (let i = 0; i < activeGroup.antiRaidJoinThreshold; i++) {
        triggerMemberJoin(activeGroup);
      }
    }
  };

  const currentChatTitle = isBotDm
    ? BOT_NAME
    : isLogChannel
    ? `${BOT_NAME} Logs`
    : activeGroup?.groupTitle ?? BOT_NAME;

  const currentChatSubtitle = isBotDm
    ? 'bot'
    : isLogChannel
    ? `${logs.length} moderation events`
    : activeGroup
    ? `${activeGroup.memberCount} members${activeGroup.chatLocked ? ' · locked' : ''}`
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
            <Shield className="w-4 h-4 text-white" />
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
                    chat.type === 'bot'
                      ? 'bg-[#dc2626] text-white'
                      : chat.type === 'channel'
                      ? 'bg-[#18181b] border border-[#dc2626]/60 text-[#ef4444]'
                      : 'bg-[#27272a] text-white'
                  }`}
                >
                  {chat.type === 'bot' ? (
                    <Shield className="w-5 h-5" />
                  ) : chat.type === 'channel' ? (
                    <Terminal className="w-5 h-5" />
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
                isBotDm
                  ? 'bg-[#dc2626] text-white'
                  : isLogChannel
                  ? 'bg-[#18181b] border border-[#dc2626]/60 text-[#ef4444]'
                  : 'bg-[#27272a] text-white'
              }`}
            >
              {isBotDm ? (
                <Shield className="w-4 h-4" />
              ) : isLogChannel ? (
                <Terminal className="w-4 h-4" />
              ) : (
                <Users className="w-4 h-4" />
              )}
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
                aria-label="Group actions"
              >
                <MoreVertical className="w-5 h-5" />
              </button>

              {showMoreMenu && (
                <div className="absolute right-0 mt-1 w-56 bg-[#141418] border border-[#27272a] py-1 z-30">
                  <button
                    onClick={() => triggerEvent('join')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate member join (CAPTCHA)
                  </button>
                  <button
                    onClick={() => triggerEvent('link')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate invite link spam
                  </button>
                  <button
                    onClick={() => triggerEvent('word')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate banned word filter
                  </button>
                  <button
                    onClick={() => triggerEvent('flood')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate flood burst
                  </button>
                  <button
                    onClick={() => triggerEvent('raid')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate raid wave
                  </button>
                  <button
                    onClick={() => triggerEvent('summary')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Run /summary (offline recap)
                  </button>
                  <button
                    onClick={() => triggerEvent('giveaway')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Start giveaway event (2m · 300 stars)
                  </button>
                  <button
                    onClick={() => triggerEvent('daily')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Open /daily Giveaway & Balance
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
            {visibleMessages.length === 0 && isLogChannel && (
              <div className="mx-auto w-fit px-4 py-2 rounded-full bg-[#18181b] text-xs text-[#a1a1aa]">
                Moderation actions from groups will be logged here automatically.
              </div>
            )}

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
              const isSelf = !isBot && msg.senderId === activeSender.id && !isLogChannel;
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
                    {!isSelf && !isLogChannel && (
                      <div
                        className={`w-8 h-8 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold ${
                          isBot
                            ? 'bg-[#dc2626] text-white'
                            : 'bg-[#27272a] text-[#e4e4e7]'
                        }`}
                      >
                        {isBot ? <Shield className="w-4 h-4" /> : msg.senderName[0]}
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
                        {!isSelf && !isLogChannel && (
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
                                <span className="text-[11px] text-[#71717a]">
                                  {msg.senderRole}
                                </span>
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
                              {quoted.deleted ? 'Deleted message' : quoted.text.replace(/\*\*|`/g, '').split('\n')[0]}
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
                                className="w-full h-44 object-cover"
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
                            Message deleted — {msg.deletedReason}
                          </p>
                        ) : (
                          <MessageText text={msg.text} />
                        )}

                        <div className="mt-1 flex items-center justify-end gap-1 text-[10.5px] text-[#71717a] tabular-nums">
                          <span>{formatClock(msg.timestamp)}</span>
                          {isSelf && <CheckCheck className="w-3.5 h-3.5 text-[#ef4444]" />}
                        </div>
                      </div>

                      {/* Telegram Inline Keyboard Buttons */}
                      {msg.inlineButtons && !msg.deleted && (
                        <div className="space-y-1">
                          {msg.inlineButtons.map((row, rIdx) => (
                            <div
                              key={rIdx}
                              className="grid gap-1"
                              style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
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

                    {!isLogChannel && !isBot && (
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
        {!isLogChannel ? (
          <div className="bg-[#0e0e11] border-t border-[#27272a] px-3 sm:px-6 py-2.5 shrink-0 relative">
            <div className="max-w-[780px] mx-auto relative">
              {/* Slash Command Popup */}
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
                      <span className="font-mono text-xs text-[#ef4444] shrink-0">
                        {cmd.command}
                      </span>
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
        ) : (
          <div className="h-12 bg-[#0e0e11] border-t border-[#27272a] flex items-center justify-center text-xs text-[#71717a] shrink-0">
            Read-only moderation log channel
          </div>
        )}
      </main>
    </div>
  );
}
