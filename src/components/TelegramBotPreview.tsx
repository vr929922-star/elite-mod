import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCheck,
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
  inspectEnglishOnly,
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
  GiveawayEvent,
  GroupSettings,
  ModerationLogEntry,
  PunishmentAction,
  WarningRecord,
} from '../types/guardian';
import { downloadGuardianZip } from '../utils/exportZip';

const BOT_ID = 777000111;
const BOT_OWNER_ID = SIM_USERS[0].id;
const BOT_NAME = 'Elite Moderation';
const BOT_USERNAME = 'elitemoderationbot';
const EVENT_BANNER_URL = '/src/assets/images/elite_event_banner_1798362949438.jpg';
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
  const leaderLine = ev.leaderUsername
    ? `👑 **Leader:** @${ev.leaderUsername} · **${formatCountdown(remaining)}** left`
    : `👑 **Leader:** Waiting for first message... · **${formatCountdown(remaining)}** left`;
  return (
    `🎉 **Event is LIVE!**\n` +
    `──────────────────\n` +
    `🎁 **Prize:** ${ev.prize}\n` +
    `⏱ **Hold the lead for:** ${formatCountdown(ev.holdDurationSec)}\n` +
    `⭐ **1 message =** Take the lead\n` +
    `${leaderLine}\n` +
    `──────────────────\n` +
    `Jump into the chat and take the top spot!`
  );
}

type ChatId = number;

interface InlineBtn {
  label: string;
  callbackData: string;
}

interface RichMessage extends ChatMessage {
  isService?: boolean;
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
      { label: 'English-Only', callbackData: 'help:english' },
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
        label: `English-Only: ${g.englishOnlyEnabled ? 'ON' : 'OFF'}`,
        callbackData: `cfg:${g.groupId}:englishOnlyEnabled`,
      },
    ],
    [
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
            englishOnlyEnabled: g.englishOnlyEnabled ?? true,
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
  const englishNoticeRef = useRef<Map<number, number>>(new Map());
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
    return messages.filter((m) => m.groupId === activeChatId);
  }, [isLogChannel, logs, messages, activeChatId]);

  const replyTargetMsg = !isLogChannel
    ? visibleMessages.find((m) => m.id === replyToId) ?? null
    : null;

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [visibleMessages.length, activeChatId]);

  const slashSuggestions = useMemo(() => {
    if (!inputText.startsWith('/')) return [];
    const typed = inputText.split(' ')[0].toLowerCase();
    return BOT_COMMANDS.filter((c) => c.command.startsWith(typed)).slice(0, 8);
  }, [inputText]);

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
    imageUrl?: string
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
    });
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
        g.englishOnlyEnabled ? 'EN' : null,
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

  const buildOwnerDashboardButtons = (sourceGroups: GroupSettings[] = groups): InlineBtn[][] =>
    sourceGroups.map((g) => [
      { label: `Open: ${g.groupTitle.split(' ')[0]}`, callbackData: `nav:${g.groupId}` },
      {
        label: g.chatLocked ? 'Unlock GC' : 'Lock GC',
        callbackData: `ownercfg:${g.groupId}:chatLocked`,
      },
    ]);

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
      botReply(activeChatId, buildOwnerDashboardText(), undefined, buildOwnerDashboardButtons());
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

    if (callbackData.startsWith('help:')) {
      const topic = callbackData.split(':')[1];
      const map: Record<string, string> = {
        index:
          `**@${BOT_USERNAME} Command Modules**\nSelect a category below to inspect commands:`,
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
          '• `/captcha on|off` — Toggle inline button verification\n' +
          '• `/lock` / `/unlock` — Emergency admin chat lock',
        warns:
          '**Warning System**\n' +
          '• `/warn [reason]` — Warnings auto-ban when limit is reached (default 3)\n' +
          '• `/setwarns <1-20>` — Group owner sets warn limit (e.g. `/setwarns 3` or `/setwarns 6`)\n' +
          '• `/warnings` — View active warnings\n' +
          '• `/resetwarns` — Clear user warnings',
        summary:
          '**Chat Summary**\n' +
          '• `/summary` — Recaps messages from when you were last online until now.\n' +
          'Flood protection shares one summary if multiple members request it within the cooldown window.',
        english:
          '**English-Only Enforcement**\n' +
          '• `/englishonly on|off` — Deletes non-English messages (including mixed English + other languages).\n' +
          'Removes text without mentioning the user, posting only: `⚠️ Warn: Speak english only.`',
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
      const token = callbackData.split(':')[1];
      const session = captchas.find((c) => c.token === token);
      if (!session || session.status !== 'pending') {
        botReply(activeChatId, 'Verification challenge already used or expired.');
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
        'Verified via inline button CAPTCHA'
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                text: `Verified **@${session.username}**. Messaging permissions restored.`,
                inlineButtons: undefined,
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
    `• English-Only: **${g.englishOnlyEnabled ? 'ON' : 'OFF'}**\n` +
    `• Summary Cooldown: **${g.summaryCooldownSec}s**\n` +
    `• Warnings: **${g.warnThreshold}** → \`${g.warnOverflowAction}\`\n` +
    `• Log Channel: \`${g.logChannelId}\``;

  const executeCommand = (raw: string, userMsgId: number) => {
    const [cmdRaw, ...restParts] = raw.trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase().split('@')[0];
    const argText = restParts.join(' ');
    const isAdmin = isPrivilegedRole(activeSender.role);

    if (cmd === '/start') {
      botReply(
        activeChatId,
        `**${BOT_NAME}** (\`@${BOT_USERNAME}\`)\n` +
          'Deterministic multi-group moderation bot.\n\n' +
          'Use `/help` to browse commands, `/settings` inside a group to configure protection, or `/dashboard` (bot owner only) to view all connected groups.',
        userMsgId,
        [
          [
            { label: 'Owner Dashboard', callbackData: 'owner:dash' },
            { label: 'Help & Commands', callbackData: 'help:index' },
          ],
          [
            { label: 'Export Bot Source (.zip)', callbackData: 'export:zip' },
          ],
        ]
      );
      return;
    }

    if (cmd === '/dashboard' || cmd === '/groups') {
      if (activeSender.id !== BOT_OWNER_ID) {
        botReply(activeChatId, 'Access denied. Only the bot owner can view the admin dashboard.', userMsgId);
        return;
      }
      botReply(activeChatId, buildOwnerDashboardText(), userMsgId, buildOwnerDashboardButtons());
      return;
    }

    if (cmd === '/help') {
      botReply(
        activeChatId,
        `**@${BOT_USERNAME} Command Modules**\nSelect a category below to inspect commands:`,
        userMsgId,
        HelpButtons()
      );
      return;
    }

    if (!activeGroup) {
      botReply(activeChatId, 'Run group moderation commands inside **Linux ARM64 Builders** or **Security Research Desk**.', userMsgId);
      return;
    }

    if (cmd === '/giveaway' || cmd === '/event') {
      if (activeSender.role !== 'owner') {
        botReply(activeGroup.groupId, 'Only the **group owner** can start a giveaway event.', userMsgId);
        return;
      }
      const existing = giveaways.find((e) => e.groupId === activeGroup.groupId && e.active);
      if (existing) {
        botReply(activeGroup.groupId, `A giveaway event (**${existing.prize}**) is already live. Use \`/endgiveaway\` first.`, userMsgId);
        return;
      }
      const parsedDur = restParts[0] ? parseDuration(restParts[0]) : 120;
      const holdSec = parsedDur && parsedDur >= 10 && parsedDur <= 3600 ? parsedDur : 120;
      const prize = (parsedDur ? restParts.slice(1).join(' ') : restParts.join(' ')).trim() || '300 stars';
      const now = Date.now();
      const evId = `ev_${now}`;
      const draft: GiveawayEvent = {
        id: evId,
        groupId: activeGroup.groupId,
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
        activeGroup.groupId,
        buildLiveEventText(draft, now),
        undefined,
        [[{ label: 'End Event (Owner)', callbackData: `evend:${evId}` }]],
        EVENT_BANNER_URL
      );
      setGiveaways((prev) => [...prev, { ...draft, bannerMsgId: bannerId }]);
      emitLog(
        activeGroup.groupId,
        'giveaway_start',
        activeGroup.groupId,
        activeGroup.groupUsername,
        activeSender.id,
        `@${activeSender.username}`,
        `Started "${prize}" (hold ${formatCountdown(holdSec)})`
      );
      return;
    }

    if (cmd === '/endgiveaway') {
      if (activeSender.role !== 'owner') {
        botReply(activeGroup.groupId, 'Only the **group owner** can end a giveaway event.', userMsgId);
        return;
      }
      const ev = giveaways.find((item) => item.groupId === activeGroup.groupId && item.active);
      if (!ev) {
        botReply(activeGroup.groupId, 'No active giveaway event in this group.', userMsgId);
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
      emitLog(activeGroup.groupId, 'giveaway_end', activeGroup.groupId, activeGroup.groupUsername, activeSender.id, `@${activeSender.username}`, `Cancelled "${ev.prize}"`);
      return;
    }

    const targetUser = replyTargetMsg
      ? SIM_USERS.find((u) => u.id === replyTargetMsg.senderId) ?? {
          id: replyTargetMsg.senderId,
          username: replyTargetMsg.senderUsername,
          firstName: replyTargetMsg.senderName,
          role: replyTargetMsg.senderRole === 'bot' ? ('admin' as const) : replyTargetMsg.senderRole,
        }
      : null;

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
      case '/captcha':
      case '/englishonly': {
        if (!requireAdmin()) return;
        const val = restParts[0]?.toLowerCase();
        if (val !== 'on' && val !== 'off') {
          botReply(activeGroup.groupId, `Usage: \`${cmd} on|off\``, userMsgId);
          return;
        }
        const map: Record<string, keyof GroupSettings> = {
          '/antilink': 'antiLinkEnabled',
          '/antiflood': 'antiFloodEnabled',
          '/antispam': 'antiSpamEnabled',
          '/antiraid': 'antiRaidEnabled',
          '/captcha': 'captchaEnabled',
          '/englishonly': 'englishOnlyEnabled',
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
        botReply(activeGroup.groupId, `${cmd.slice(1)} set to **${val.toUpperCase()}**.`, userMsgId);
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

      case '/warn': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a member message first, then send `/warn [reason]`.', userMsgId);
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          botReply(activeGroup.groupId, 'Cannot warn a group administrator.', userMsgId);
          return;
        }
        const reason = argText || 'No reason provided';
        const nextCount = getActiveWarnings(activeGroup.groupId, targetUser.id).length + 1;
        setWarnings((prev) => [
          ...prev,
          {
            id: Date.now() + Math.floor(Math.random() * 1000),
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
        emitLog(
          activeGroup.groupId,
          esc.action,
          targetUser.id,
          targetUser.username,
          activeSender.id,
          `@${activeSender.username}`,
          `Warning ${nextCount}/${activeGroup.warnThreshold}: ${reason}`
        );
        const btn: InlineBtn[][] | undefined =
          esc.action === 'mute'
            ? [[{ label: 'Unmute User', callbackData: `unmute:${activeGroup.groupId}:${targetUser.id}` }]]
            : esc.action === 'ban'
            ? [[{ label: 'Unban User', callbackData: `unban:${activeGroup.groupId}:${targetUser.id}` }]]
            : undefined;
        botReply(
          activeGroup.groupId,
          `User @${targetUser.username} warned (**${nextCount}/${activeGroup.warnThreshold}**).\n` +
            `Reason: ${reason}\n` +
            `Action: **${esc.action.toUpperCase()}**${esc.durationSec ? ` (${formatDuration(esc.durationSec)})` : ''}`,
          userMsgId,
          btn
        );
        return;
      }

      case '/warnings': {
        const subject = targetUser ?? activeSender;
        const list = getActiveWarnings(activeGroup.groupId, subject.id);
        if (list.length === 0) {
          botReply(activeGroup.groupId, `@${subject.username} has **0** active warnings.`, userMsgId);
          return;
        }
        botReply(
          activeGroup.groupId,
          `**Active Warnings — @${subject.username} (${list.length}/${activeGroup.warnThreshold})**\n` +
            list.map((w, i) => `${i + 1}. ${w.reason}`).join('\n'),
          userMsgId
        );
        return;
      }

      case '/resetwarns': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a member to reset warnings.', userMsgId);
          return;
        }
        const count = getActiveWarnings(activeGroup.groupId, targetUser.id).length;
        setWarnings((prev) =>
          prev.filter((w) => !(w.groupId === activeGroup.groupId && w.userId === targetUser.id))
        );
        emitLog(activeGroup.groupId, 'resetwarns', targetUser.id, targetUser.username, activeSender.id, `@${activeSender.username}`, `Cleared ${count} warning(s)`);
        botReply(activeGroup.groupId, `Cleared **${count}** active warning(s) for @${targetUser.username}.`, userMsgId);
        return;
      }

      case '/mute': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a member message to run `/mute [10m|2h] [reason]`.', userMsgId);
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          botReply(activeGroup.groupId, 'Cannot mute an administrator.', userMsgId);
          return;
        }
        const parsed = restParts[0] ? parseDuration(restParts[0]) : null;
        const durationSec = parsed ?? activeGroup.muteDurationMinutes * 60;
        const reason = (parsed ? restParts.slice(1).join(' ') : argText) || 'Manual mute';
        applyRestriction(activeGroup.groupId, targetUser.id, 'mute', reason, durationSec);
        emitLog(activeGroup.groupId, 'mute', targetUser.id, targetUser.username, activeSender.id, `@${activeSender.username}`, `${reason} (${formatDuration(durationSec)})`);
        botReply(
          activeGroup.groupId,
          `Muted @${targetUser.username} for **${formatDuration(durationSec)}**.\nReason: ${reason}`,
          userMsgId,
          [[{ label: 'Unmute User', callbackData: `unmute:${activeGroup.groupId}:${targetUser.id}` }]]
        );
        return;
      }

      case '/unmute': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a member to unmute them.', userMsgId);
          return;
        }
        setRestrictions((prev) =>
          prev.filter((r) => !(r.groupId === activeGroup.groupId && r.userId === targetUser.id && r.type === 'mute'))
        );
        emitLog(activeGroup.groupId, 'unmute', targetUser.id, targetUser.username, activeSender.id, `@${activeSender.username}`, 'Mute lifted');
        botReply(activeGroup.groupId, `Unmuted @${targetUser.username}.`, userMsgId);
        return;
      }

      case '/ban': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a member message to run `/ban [reason]`.', userMsgId);
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          botReply(activeGroup.groupId, 'Cannot ban an administrator.', userMsgId);
          return;
        }
        const reason = argText || 'Manual ban';
        applyRestriction(activeGroup.groupId, targetUser.id, 'ban', reason, null);
        emitLog(activeGroup.groupId, 'ban', targetUser.id, targetUser.username, activeSender.id, `@${activeSender.username}`, reason);
        botReply(
          activeGroup.groupId,
          `Banned @${targetUser.username}.\nReason: ${reason}`,
          userMsgId,
          [[{ label: 'Unban User', callbackData: `unban:${activeGroup.groupId}:${targetUser.id}` }]]
        );
        return;
      }

      case '/unban': {
        if (!requireAdmin()) return;
        const rawId = restParts[0];
        if (!rawId || !/^\d+$/.test(rawId)) {
          botReply(activeGroup.groupId, 'Usage: `/unban <user_id>`', userMsgId);
          return;
        }
        const uid = Number(rawId);
        setRestrictions((prev) =>
          prev.filter((r) => !(r.groupId === activeGroup.groupId && r.userId === uid && r.type === 'ban'))
        );
        emitLog(activeGroup.groupId, 'unban', uid, null, activeSender.id, `@${activeSender.username}`, 'Ban revoked');
        botReply(activeGroup.groupId, `Unbanned user ID \`${uid}\`.`, userMsgId);
        return;
      }

      case '/kick': {
        if (!requireAdmin()) return;
        if (!targetUser) {
          botReply(activeGroup.groupId, 'Reply to a member message to kick them.', userMsgId);
          return;
        }
        if (isPrivilegedRole(targetUser.role)) {
          botReply(activeGroup.groupId, 'Cannot kick an administrator.', userMsgId);
          return;
        }
        emitLog(activeGroup.groupId, 'kick', targetUser.id, targetUser.username, activeSender.id, `@${activeSender.username}`, argText || 'Manual kick');
        botReply(activeGroup.groupId, `Kicked @${targetUser.username}.`, userMsgId);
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

    if (!activeGroup) {
      return;
    }

    // Check active King-of-the-Hill giveaway event (admins/owners also allowed to chat freely)
    const liveEvent = giveaways.find((ev) => ev.groupId === activeGroup.groupId && ev.active);
    const updateGiveawayLead = () => {
      if (!liveEvent) return;
      if (liveEvent.leaderId === sender.id) return;
      const now = Date.now();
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
    if (isPrivilegedRole(sender.role)) {
      updateGiveawayLead();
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

    // English-only enforcement: delete silently without mention, record warn, ban at limit
    if (activeGroup.englishOnlyEnabled) {
      const langCheck = inspectEnglishOnly(trimmed);
      if (langCheck.isNonEnglish) {
        markDeleted(msgId, 'Non-English text removed');
        const nextCount = getActiveWarnings(activeGroup.groupId, sender.id).length + 1;
        setWarnings((prev) => [
          ...prev,
          {
            id: Date.now() + Math.floor(Math.random() * 1000),
            groupId: activeGroup.groupId,
            userId: sender.id,
            reason: 'Speak english only',
            issuedBy: BOT_ID,
            issuedAt: now,
            expiresAt: now + activeGroup.warnExpiryHours * 3600 * 1000,
          },
        ]);
        const esc = determineWarningEscalation(nextCount, activeGroup);
        if (esc.action !== 'warn') {
          applyRestriction(activeGroup.groupId, sender.id, esc.action, 'Warn limit reached (English-only)', esc.durationSec);
        }
        emitLog(
          activeGroup.groupId,
          esc.action === 'warn' ? 'english_only_warn' : esc.action,
          sender.id,
          sender.username,
          BOT_ID,
          BOT_NAME,
          `Warning ${nextCount}/${activeGroup.warnThreshold}: non-English (${langCheck.reason})`
        );
        const lastNotice = englishNoticeRef.current.get(activeGroup.groupId) ?? 0;
        if (now - lastNotice > 4000) {
          englishNoticeRef.current.set(activeGroup.groupId, now);
          botReply(activeGroup.groupId, '⚠️ Warn: Speak english only.');
        }
        return;
      }
    }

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

    // Clean message from non-admin member takes the active giveaway lead
    updateGiveawayLead();
  };

  const triggerMemberJoin = (g: GroupSettings) => {
    const newId = 900000 + Math.floor(Math.random() * 9999);
    const handle = `member_${String(newId).slice(-3)}`;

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

    const welcome = renderTemplate(g.welcomeMessage, handle, handle, newId, g.groupTitle);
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
      botReply(
        g.groupId,
        `${welcome}\nPlease verify within **${g.captchaTimeoutSec}s** to unlock messaging.`,
        undefined,
        [[{ label: 'Verify Human Access', callbackData: `captcha:${token}` }]]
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
      | 'non_english'
      | 'mixed_english'
      | 'summary'
      | 'giveaway'
  ) => {
    setShowMoreMenu(false);
    if (!activeGroup) return;
    if (kind === 'join') triggerMemberJoin(activeGroup);
    if (kind === 'link') sendMessage('Join free channel t.me/+ScamGroup99', SIM_USERS[4].id);
    if (kind === 'word') sendMessage('Claim FREE CRYPTO airdrop right now', SIM_USERS[4].id);
    if (kind === 'non_english') sendMessage('नमस्ते सभी लोग, कैसे हैं?', SIM_USERS[4].id);
    if (kind === 'mixed_english') sendMessage('Hey bhai kaise ho, is this server fast?', SIM_USERS[3].id);
    if (kind === 'summary') sendMessage('/summary', activeSender.id);
    if (kind === 'giveaway') sendMessage('/giveaway 2m 300 stars', BOT_OWNER_ID);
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
                    onClick={() => triggerEvent('non_english')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate non-English text
                  </button>
                  <button
                    onClick={() => triggerEvent('mixed_english')}
                    className="w-full px-4 py-2 text-left text-xs text-[#f4f4f5] hover:bg-[#dc2626] transition-colors cursor-pointer"
                  >
                    Simulate mixed English + native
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
                          <div className="flex items-center gap-2 mb-0.5">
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
                            <img
                              src={msg.imageUrl}
                              alt="Event banner"
                              referrerPolicy="no-referrer"
                              className="w-full h-44 object-cover"
                            />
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
                  {(slashSuggestions.length > 0 ? slashSuggestions : BOT_COMMANDS).map((cmd) => (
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
