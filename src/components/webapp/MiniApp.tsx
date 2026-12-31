import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronRight,
  Download,
  Flag,
  Gift,
  MessageSquarePlus,
  Plus,
  Terminal,
  Timer,
} from 'lucide-react';
import { DEFAULT_GROUPS } from '../../data/defaultGroups';
import {
  buildSeedGiveaways,
  SEED_GROUPS,
  SEED_PROFILE,
} from '../../data/webappSeed';
import {
  GiveawayMode,
  UserProfileState,
  WebAppGiveaway,
  WebAppTab,
} from '../../types/webapp';
import { renderEligibilityCardDataUrl } from '../../utils/eligibilityCardPng';
import { downloadGuardianZip } from '../../utils/exportZip';
import BotCommandsModal from './BotCommandsModal';
import EligibilityModal from './EligibilityModal';
import FloatingBubbleNav from './FloatingBubbleNav';
import GiveawayPreviewModal from './GiveawayPreviewModal';
import GiveawayWizardSheet from './GiveawayWizardSheet';

interface MiniAppProps {
  onOpenBotSimulator: () => void;
}

const STORAGE_KEY = 'tg_guardian_webapp_state_v2';

function formatTimeLeft(endsAt: number, now: number): string {
  const diff = Math.max(0, Math.floor((endsAt - now) / 1000));
  if (diff <= 0) return 'Ended';
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.ceil(diff / 60)}m left`;
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  return `${h}h ${m}m left`;
}

function getEligibilitySummary(gw: WebAppGiveaway) {
  const joinedReq = gw.requiredChannels.filter((ch) =>
    gw.userJoinedChannels.includes(ch.toLowerCase())
  ).length;
  const reqTotal = gw.requiredChannels.length;
  const channelsReady = reqTotal === 0 || joinedReq >= reqTotal;
  const msgsDone = gw.userMessagesCompleted;
  const msgsReq = gw.minMessages;
  const msgsRemaining = Math.max(0, msgsReq - msgsDone);
  const msgsReady = msgsReq === 0 || msgsDone >= msgsReq;
  const pct =
    msgsReq === 0 ? 100 : Math.min(100, Math.round((msgsDone / msgsReq) * 100));

  const chBonus = gw.bonusChannels.filter((b) =>
    gw.userJoinedBonusChannels.includes(b.handle.toLowerCase())
  ).length;
  const msgBonus = gw.messageBonus.enabled
    ? Math.min(
        gw.messageBonus.maxBonusEntries,
        Math.floor(msgsDone / Math.max(1, gw.messageBonus.messagesPerEntry))
      )
    : 0;
  const invBonus = gw.inviteBonus.enabled
    ? Math.min(gw.inviteBonus.maxBonusEntries, gw.userInvitesCompleted)
    : 0;

  return {
    joinedReq,
    reqTotal,
    channelsReady,
    msgsDone,
    msgsReq,
    msgsRemaining,
    msgsReady,
    pct,
    chBonus,
    msgBonus,
    invBonus,
    totalBonus: chBonus + msgBonus + invBonus,
    eligible: channelsReady && msgsReady,
  };
}

function MiniProgressRing({ pct, size = 44 }: { pct: number; size?: number }) {
  const stroke = 4;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ - (circ * Math.max(0, Math.min(100, pct))) / 100;
  const done = pct >= 100;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="rgba(255,255,255,0.14)"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={done ? '#34e0a1' : '#e11d48'}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[10px] font-mono font-bold text-white tabular-nums">
        {pct}%
      </span>
    </div>
  );
}

export default function MiniApp({ onOpenBotSimulator }: MiniAppProps) {
  const [activeTab, setActiveTab] = useState<WebAppTab>('home');
  const [giveaways, setGiveaways] = useState<WebAppGiveaway[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // fall through to seed data
    }
    return buildSeedGiveaways();
  });
  const [profile, setProfile] = useState<UserProfileState>(SEED_PROFILE);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [gwFilter, setGwFilter] = useState<'active' | 'ended'>('active');
  const [wizardMode, setWizardMode] = useState<GiveawayMode | null>(null);
  const [eligibilityTargetId, setEligibilityTargetId] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{
    giveaway: WebAppGiveaway;
    justLaunched: boolean;
  } | null>(null);
  const [statsSelectedId, setStatsSelectedId] = useState<string | null>(null);
  const [showCommandsModal, setShowCommandsModal] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(giveaways));
    } catch {
      // ignore storage quota errors
    }
  }, [giveaways]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2600);
  };

  const activeGiveaways = useMemo(
    () => giveaways.filter((g) => g.status === 'active'),
    [giveaways]
  );

  const filteredGiveaways = useMemo(
    () =>
      giveaways.filter(
        (g) =>
          g.status === gwFilter &&
          (!selectedGroupId || g.groupId === selectedGroupId)
      ),
    [giveaways, gwFilter, selectedGroupId]
  );

  const statsGiveaway = useMemo(() => {
    const pool = activeGiveaways.length > 0 ? activeGiveaways : giveaways;
    return pool.find((g) => g.id === statsSelectedId) || pool[0] || null;
  }, [activeGiveaways, giveaways, statsSelectedId]);

  const statsSummary = useMemo(
    () => (statsGiveaway ? getEligibilitySummary(statsGiveaway) : null),
    [statsGiveaway]
  );

  const statsPngUrl = useMemo(() => {
    if (!statsGiveaway || !statsSummary) return '';
    return renderEligibilityCardDataUrl({
      userName: profile.firstName,
      userHandle: profile.username,
      groupHandle: statsGiveaway.groupHandle,
      groupTitle: statsGiveaway.groupTitle,
      prizeLabel: statsGiveaway.prize,
      messagesCompleted: statsGiveaway.userMessagesCompleted,
      messagesRequired: statsGiveaway.minMessages,
      joinedRequiredCount: statsSummary.joinedReq,
      totalRequiredCount: statsSummary.reqTotal,
      bonusChannelEntries: statsSummary.chBonus,
      maxBonusChannelEntries: statsGiveaway.bonusChannels.length,
      bonusMessageEntries: statsSummary.msgBonus,
      maxBonusMessageEntries: statsGiveaway.messageBonus.enabled
        ? statsGiveaway.messageBonus.maxBonusEntries
        : 0,
      bonusInviteEntries: statsSummary.invBonus,
      maxBonusInviteEntries: statsGiveaway.inviteBonus.enabled
        ? statsGiveaway.inviteBonus.maxBonusEntries
        : 0,
      avatarInitials: 'EG',
    });
  }, [statsGiveaway, statsSummary, profile.firstName, profile.username]);

  const eligibilityTarget = useMemo(
    () => giveaways.find((g) => g.id === eligibilityTargetId) || null,
    [giveaways, eligibilityTargetId]
  );

  const handleCreateGiveaway = (created: WebAppGiveaway) => {
    setGiveaways((prev) => [created, ...prev]);
    setProfile((prev) => ({ ...prev, hostedCount: prev.hostedCount + 1 }));
    setWizardMode(null);
    setSelectedGroupId(null);
    setGwFilter('active');
    setStatsSelectedId(created.id);
    setActiveTab('giveaways');
    setPreviewTarget({ giveaway: created, justLaunched: true });
    showToast(`${created.prize} launched`);
  };

  const handleSimulateMessage = (id: string, delta = 1) => {
    setGiveaways((prev) =>
      prev.map((g) =>
        g.id === id
          ? { ...g, userMessagesCompleted: g.userMessagesCompleted + delta }
          : g
      )
    );
    setProfile((prev) => ({ ...prev, totalMessages: prev.totalMessages + delta }));
  };

  const handleSimulateInvite = (id: string) => {
    setGiveaways((prev) =>
      prev.map((g) =>
        g.id === id
          ? { ...g, userInvitesCompleted: g.userInvitesCompleted + 1 }
          : g
      )
    );
    setProfile((prev) => ({ ...prev, totalInvites: prev.totalInvites + 1 }));
  };

  const handleToggleAllRequiredChannels = (id: string) => {
    setGiveaways((prev) =>
      prev.map((g) => {
        if (g.id !== id) return g;
        const allLower = g.requiredChannels.map((c) => c.toLowerCase());
        const allJoined = allLower.every((c) => g.userJoinedChannels.includes(c));
        return {
          ...g,
          userJoinedChannels: allJoined ? [] : allLower,
        };
      })
    );
  };

  const handleResetProgress = (id: string) => {
    setGiveaways((prev) =>
      prev.map((g) =>
        g.id === id
          ? {
              ...g,
              userMessagesCompleted: 0,
              userJoinedChannels: [],
              userJoinedBonusChannels: [],
              userInvitesCompleted: 0,
              userEntered: false,
            }
          : g
      )
    );
    showToast('Eligibility progress reset');
  };

  const handleToggleRequiredChannel = (id: string, handle: string) => {
    const key = handle.toLowerCase();
    setGiveaways((prev) =>
      prev.map((g) => {
        if (g.id !== id) return g;
        const has = g.userJoinedChannels.includes(key);
        return {
          ...g,
          userJoinedChannels: has
            ? g.userJoinedChannels.filter((c) => c !== key)
            : [...g.userJoinedChannels, key],
        };
      })
    );
  };

  const handleToggleBonusChannel = (id: string, handle: string) => {
    const key = handle.toLowerCase();
    setGiveaways((prev) =>
      prev.map((g) => {
        if (g.id !== id) return g;
        const has = g.userJoinedBonusChannels.includes(key);
        return {
          ...g,
          userJoinedBonusChannels: has
            ? g.userJoinedBonusChannels.filter((c) => c !== key)
            : [...g.userJoinedBonusChannels, key],
        };
      })
    );
  };

  const handleParticipate = (gw: WebAppGiveaway) => {
    const summary = getEligibilitySummary(gw);
    if (gw.userEntered) {
      setEligibilityTargetId(gw.id);
      return;
    }
    if (!summary.eligible) {
      setEligibilityTargetId(gw.id);
      showToast(
        !summary.channelsReady
          ? 'Join all required channels first'
          : `Send ${summary.msgsRemaining} more message${summary.msgsRemaining === 1 ? '' : 's'} to qualify`
      );
      return;
    }
    setGiveaways((prev) =>
      prev.map((g) =>
        g.id === gw.id
          ? { ...g, userEntered: true, participants: g.participants + 1 }
          : g
      )
    );
    setProfile((prev) => ({ ...prev, joinedCount: prev.joinedCount + 1 }));
    showToast(`Entered ${gw.prize}`);
  };

  const handleDownloadStatsPng = () => {
    if (!statsPngUrl || !statsGiveaway) return;
    const link = document.createElement('a');
    link.href = statsPngUrl;
    link.download = `eligibility-${statsGiveaway.id}.png`;
    link.click();
    showToast('Downloaded eligibility PNG');
  };

  const handleExportBotZip = async () => {
    if (exportingZip) return;
    setExportingZip(true);
    try {
      await downloadGuardianZip(DEFAULT_GROUPS);
      showToast('Bot archive downloaded');
    } catch {
      showToast('Could not generate archive');
    } finally {
      setExportingZip(false);
    }
  };

  return (
    <div className="min-h-screen crimson-canvas text-white pb-28">
      <main className="mx-auto max-w-md md:max-w-lg px-4 pt-6 space-y-4">
        {/* HOME TAB */}
        {activeTab === 'home' && (
          <div className="min-h-[calc(100vh-140px)] flex flex-col justify-between gap-5">
            <div className="space-y-4">
              {/* Centered hero card matching screenshot */}
              <section className="glass-card rounded-[28px] px-6 py-8 flex flex-col items-center text-center">
                <div className="w-[88px] h-[88px] rounded-[22px] bg-[#f7f4ed] overflow-hidden shadow-lg flex items-center justify-center">
                  <img
                    src="/assets/aistudio/giftbot_logo_5b32a279.png"
                    alt="Elite Giveaways"
                    className="w-full h-full object-cover scale-[1.48]"
                  />
                </div>
                <h1 className="mt-5 text-[28px] font-bold tracking-tight text-white">
                  Elite Giveaways
                </h1>
                <p className="mt-1.5 text-[13px] text-white/60">
                  @elitemoderationbot · 100% free giveaways &amp; daily races
                </p>
              </section>

              {/* Three stacked primary mode cards: GIVEAWAY, CHAT RACE, HOLD STILL */}
              <section className="space-y-3.5">
                <button
                  type="button"
                  onClick={() => setWizardMode('giveaway')}
                  className="w-full glass-card rounded-[26px] px-5 py-5 flex items-center justify-between gap-4 text-left cursor-pointer hover:border-rose-300/35 active:scale-[0.99] transition-all group"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="w-[52px] h-[52px] rounded-2xl bg-rose-500/20 border border-rose-300/18 flex items-center justify-center shrink-0">
                      <Gift className="w-6 h-6 text-white" strokeWidth={2} />
                    </div>
                    <div className="min-w-0 space-y-0.5">
                      <h2 className="text-[19px] font-bold tracking-tight text-white">
                        GIVEAWAY
                      </h2>
                      <p className="text-[13px] text-white/58 leading-snug">
                        Timed raffle · Required channels &amp; min messages
                      </p>
                    </div>
                  </div>
                  <ArrowRight className="w-5 h-5 text-white/55 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
                </button>

                <button
                  type="button"
                  onClick={() => setWizardMode('race')}
                  className="w-full glass-card rounded-[26px] px-5 py-5 flex items-center justify-between gap-4 text-left cursor-pointer hover:border-rose-300/35 active:scale-[0.99] transition-all group"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="w-[52px] h-[52px] rounded-2xl bg-rose-500/20 border border-rose-300/18 flex items-center justify-center shrink-0">
                      <Flag className="w-6 h-6 text-white" strokeWidth={2} />
                    </div>
                    <div className="min-w-0 space-y-0.5">
                      <h2 className="text-[19px] font-bold tracking-tight text-white">
                        CHAT RACE
                      </h2>
                      <p className="text-[13px] text-white/58 leading-snug">
                        24h daily or live message race
                      </p>
                    </div>
                  </div>
                  <ArrowRight className="w-5 h-5 text-white/55 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
                </button>

                <button
                  type="button"
                  onClick={() => setWizardMode('still')}
                  className="w-full glass-card rounded-[26px] px-5 py-5 flex items-center justify-between gap-4 text-left cursor-pointer hover:border-rose-300/35 active:scale-[0.99] transition-all group"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="w-[52px] h-[52px] rounded-2xl bg-rose-500/20 border border-rose-300/18 flex items-center justify-center shrink-0">
                      <Timer className="w-6 h-6 text-white" strokeWidth={2} />
                    </div>
                    <div className="min-w-0 space-y-0.5">
                      <h2 className="text-[19px] font-bold tracking-tight text-white">
                        HOLD STILL
                      </h2>
                      <p className="text-[13px] text-white/58 leading-snug">
                        Hold the lead until the timer ends
                      </p>
                    </div>
                  </div>
                  <ArrowRight className="w-5 h-5 text-white/55 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
                </button>
              </section>
            </div>

            {/* Subtle bottom quick links matching screenshot */}
            <div className="flex items-center justify-between px-1 pb-2 text-[13.5px] font-medium text-white/75">
              <button
                type="button"
                onClick={() => setShowCommandsModal(true)}
                className="hover:text-white cursor-pointer transition-colors"
              >
                Bot commands
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('stats')}
                className="hover:text-white cursor-pointer transition-colors"
              >
                Check /eligibility card
              </button>
            </div>
          </div>
        )}

        {/* GIVEAWAYS TAB */}
        {activeTab === 'giveaways' && (
          <div className="space-y-4">
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h1 className="text-[28px] font-bold text-white tracking-tight">Giveaways</h1>
                  <p className="text-[13px] text-white/55">Pick a group to manage</p>
                </div>
                {selectedGroupId && (
                  <button
                    type="button"
                    onClick={() => setSelectedGroupId(null)}
                    className="text-xs text-rose-300 hover:text-rose-200 cursor-pointer whitespace-nowrap"
                  >
                    All groups
                  </button>
                )}
              </div>

              <div className="space-y-2.5">
                {SEED_GROUPS.filter(
                  (g) => (g.role === 'Owner' || g.role === 'Admin') && g.botIsAdmin !== false
                ).map((group) => {
                  const isSelected = selectedGroupId === group.id;
                  return (
                    <button
                      key={group.id}
                      type="button"
                      onClick={() =>
                        setSelectedGroupId((cur) => (cur === group.id ? null : group.id))
                      }
                      className={`w-full rounded-[22px] px-3.5 py-3 flex items-center justify-between gap-3 text-left cursor-pointer glass-row ${
                        isSelected ? 'ring-1 ring-rose-400/60 bg-white/14' : ''
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-11 h-11 rounded-full bg-white/12 border border-white/16 flex items-center justify-center text-xs font-bold text-white shrink-0">
                          {group.initials}
                        </div>
                        <div className="min-w-0">
                          <p className="text-[14.5px] font-semibold text-white truncate">
                            {group.title}
                          </p>
                          <p className="text-xs text-white/55">{group.role}</p>
                        </div>
                      </div>
                      <ChevronRight className="w-4 h-4 text-white/50 shrink-0" />
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => setWizardMode('giveaway')}
                className="w-full h-12 rounded-2xl btn-crimson text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Create giveaway
              </button>
            </section>

            {/* Active / Ended giveaway cards */}
            <section className="space-y-3.5 pt-2">
              <div className="flex items-center justify-between gap-3">
                <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-black/30 border border-white/12">
                  {(['active', 'ended'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setGwFilter(tab)}
                      className={`h-9 px-4 rounded-xl text-xs font-semibold capitalize cursor-pointer transition-colors ${
                        gwFilter === tab ? 'btn-crimson text-white' : 'text-white/60 hover:text-white'
                      }`}
                    >
                      {tab}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-white/55 tabular-nums">
                  {filteredGiveaways.length} {filteredGiveaways.length === 1 ? 'item' : 'items'}
                </span>
              </div>

              {filteredGiveaways.length === 0 ? (
                <div className="glass-card rounded-3xl p-8 text-center space-y-2">
                  <p className="text-sm font-semibold text-white">No {gwFilter} giveaways</p>
                  <p className="text-xs text-white/55">
                    Create a new Giveaway, Chat Race, or Hold Still to get started.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredGiveaways.map((gw) => {
                    const summary = getEligibilitySummary(gw);
                    const modeName =
                      gw.mode === 'giveaway'
                        ? 'Giveaway'
                        : gw.mode === 'race'
                          ? 'Chat Race'
                          : 'Hold Still';
                    return (
                      <article key={gw.id} className="glass-card rounded-3xl p-5 space-y-4">
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0 space-y-1">
                            <p className="text-xs text-white/55 tabular-nums">
                              {modeName} · {gw.groupHandle} · {gw.winners}{' '}
                              {gw.winners === 1 ? 'winner' : 'winners'}
                            </p>
                            <h3 className="text-lg font-bold text-white truncate">{gw.prize}</h3>
                            <p className="text-xs text-white/65">Hosted by {gw.hostHandle}</p>
                          </div>
                          {gw.status === 'active' && (
                            <MiniProgressRing pct={summary.pct} size={50} />
                          )}
                        </div>

                        {gw.mode === 'giveaway' && (
                          <div className="rounded-2xl bg-black/25 border border-white/10 p-3.5 space-y-1.5 text-xs text-white/80">
                            <p className="font-semibold text-white">To participate:</p>
                            {gw.requiredChannels.map((ch) => {
                              const joined = gw.userJoinedChannels.includes(ch.toLowerCase());
                              return (
                                <p key={ch} className="flex items-center justify-between gap-2">
                                  <span>
                                    • Join <span className="text-rose-300">{ch}</span>
                                  </span>
                                  <span className={joined ? 'text-emerald-300' : 'text-white/45'}>
                                    {joined ? 'Joined' : 'Pending'}
                                  </span>
                                </p>
                              );
                            })}
                            {gw.minMessages > 0 && (
                              <p className="flex items-center justify-between gap-2 tabular-nums">
                                <span>
                                  • Send {gw.minMessages} messages in {gw.groupHandle}
                                </span>
                                <span
                                  className={
                                    summary.msgsReady ? 'text-emerald-300' : 'text-rose-200'
                                  }
                                >
                                  {summary.msgsDone}/{gw.minMessages}
                                </span>
                              </p>
                            )}
                          </div>
                        )}

                        {gw.mode === 'giveaway' &&
                          (gw.bonusChannels.length > 0 ||
                            gw.messageBonus.enabled ||
                            gw.inviteBonus.enabled) && (
                            <p className="text-xs text-white/65 tabular-nums">
                              Bonus:{' '}
                              {[
                                gw.bonusChannels.length > 0
                                  ? `${gw.bonusChannels.length} channel${gw.bonusChannels.length === 1 ? '' : 's'} (+${summary.chBonus}/${gw.bonusChannels.length})`
                                  : null,
                                gw.messageBonus.enabled
                                  ? `msgs +${summary.msgBonus}/${gw.messageBonus.maxBonusEntries}`
                                  : null,
                                gw.inviteBonus.enabled
                                  ? `invites +${summary.invBonus}/${gw.inviteBonus.maxBonusEntries}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          )}

                        <div className="flex items-center justify-between gap-2 text-xs text-white/60 tabular-nums pt-1 border-t border-white/10">
                          <span>{gw.participants} participants</span>
                          <span>
                            {gw.status === 'ended'
                              ? gw.winnersList?.length
                                ? `Winner: ${gw.winnersList.join(', ')}`
                                : 'Completed'
                              : formatTimeLeft(gw.endsAt, now)}
                          </span>
                        </div>

                        {gw.status === 'active' && (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handleParticipate(gw)}
                              className={`flex-1 min-w-[140px] h-11 rounded-2xl text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer transition-all ${
                                gw.userEntered
                                  ? 'bg-emerald-500/20 border border-emerald-400/35 text-emerald-100'
                                  : summary.eligible
                                    ? 'btn-crimson text-white'
                                    : 'bg-white/8 border border-white/14 text-white/75 hover:bg-white/12'
                              }`}
                            >
                              {gw.userEntered ? (
                                <>
                                  <Check className="w-4 h-4" />
                                  Entered (+{summary.totalBonus} bonus)
                                </>
                              ) : summary.eligible ? (
                                'Participate'
                              ) : (
                                'Locked — check eligibility'
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => setPreviewTarget({ giveaway: gw, justLaunched: false })}
                              className="h-11 px-3.5 rounded-2xl bg-white/8 hover:bg-white/14 border border-white/14 text-xs font-medium text-white cursor-pointer whitespace-nowrap"
                            >
                              Preview
                            </button>
                            <button
                              type="button"
                              onClick={() => setEligibilityTargetId(gw.id)}
                              className="h-11 px-3.5 rounded-2xl bg-white/8 hover:bg-white/14 border border-white/14 text-xs font-medium text-white cursor-pointer whitespace-nowrap"
                            >
                              Eligibility PNG
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSimulateMessage(gw.id)}
                              aria-label="Simulate sending a message"
                              className="h-11 w-11 rounded-2xl bg-white/8 hover:bg-white/14 border border-white/14 flex items-center justify-center text-white/80 cursor-pointer shrink-0"
                            >
                              <MessageSquarePlus className="w-4 h-4" />
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* STATS TAB (matches screenshot: live /eligibility PNG preview + test controls) */}
        {activeTab === 'stats' && statsGiveaway && statsSummary && (
          <div className="space-y-5">
            <section className="space-y-1">
              <h1 className="text-[28px] font-bold tracking-tight text-white">Stats</h1>
              <p className="text-[13px] text-white/55">
                Live <code className="text-white/75">/eligibility</code> PNG card preview
              </p>
            </section>

            {/* Horizontal scrollable group selector chips */}
            <div className="flex items-center gap-2 overflow-x-auto pb-1 -mx-4 px-4">
              {(activeGiveaways.length > 0 ? activeGiveaways : giveaways).map((gw) => {
                const isSelected = gw.id === statsGiveaway.id;
                return (
                  <button
                    key={gw.id}
                    type="button"
                    onClick={() => setStatsSelectedId(gw.id)}
                    className={`h-10 px-4 rounded-full text-[13px] font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-all ${
                      isSelected
                        ? 'btn-crimson text-white'
                        : 'glass-row text-white/80 hover:text-white'
                    }`}
                  >
                    {gw.groupTitle}
                  </button>
                );
              })}
            </div>

            {/* Outer glass frame wrapping the genuine PNG card */}
            <section className="glass-card rounded-[28px] p-3">
              <div className="rounded-[20px] overflow-hidden bg-[#1d0911]">
                {statsPngUrl && (
                  <img
                    src={statsPngUrl}
                    alt={`${statsGiveaway.groupTitle} eligibility PNG card`}
                    referrerPolicy="no-referrer"
                    className="w-full h-auto block"
                  />
                )}
              </div>
            </section>

            {/* Download row */}
            <div className="flex items-center justify-between gap-3 px-1">
              <p className="text-[12.5px] text-white/58 leading-snug">
                Generated as a PNG card matching <code className="text-white/75">/eligibility</code>
              </p>
              <button
                type="button"
                onClick={handleDownloadStatsPng}
                className="h-11 px-5 rounded-full btn-crimson text-[13px] font-semibold text-white flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-4 h-4" />
                Download PNG
              </button>
            </div>

            {/* Test eligibility progress panel */}
            <section className="glass-card rounded-[26px] p-5 space-y-3.5">
              <h2 className="text-[14px] font-medium text-white/80">
                Test eligibility progress
              </h2>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => handleToggleAllRequiredChannels(statsGiveaway.id)}
                  className={`h-10 px-4 rounded-full text-[13px] font-semibold cursor-pointer transition-colors whitespace-nowrap ${
                    statsSummary.channelsReady
                      ? 'bg-emerald-700/80 border border-emerald-400/35 text-white'
                      : 'bg-white/10 hover:bg-white/16 border border-white/15 text-white/85'
                  }`}
                >
                  {statsSummary.channelsReady ? 'Channels joined' : 'Join channels'}
                </button>
                <button
                  type="button"
                  onClick={() => handleSimulateMessage(statsGiveaway.id, 1)}
                  className="h-10 px-4 rounded-full bg-white/10 hover:bg-white/16 border border-white/14 text-[13px] font-semibold text-white cursor-pointer whitespace-nowrap"
                >
                  +1 message
                </button>
                <button
                  type="button"
                  onClick={() => handleSimulateMessage(statsGiveaway.id, 5)}
                  className="h-10 px-4 rounded-full bg-white/10 hover:bg-white/16 border border-white/14 text-[13px] font-semibold text-white cursor-pointer whitespace-nowrap"
                >
                  +5 messages
                </button>
                <button
                  type="button"
                  onClick={() => handleSimulateInvite(statsGiveaway.id)}
                  className="h-10 px-4 rounded-full bg-white/10 hover:bg-white/16 border border-white/14 text-[13px] font-semibold text-white cursor-pointer whitespace-nowrap"
                >
                  +1 invite
                </button>
                <button
                  type="button"
                  onClick={() => handleResetProgress(statsGiveaway.id)}
                  className="h-10 px-3 text-[13px] font-medium text-white/50 hover:text-white/85 cursor-pointer whitespace-nowrap"
                >
                  Reset
                </button>
              </div>
            </section>
          </div>
        )}

        {/* PROFILE TAB (matches screenshot: identity card, 2 stat cards, bot commands, bot ZIP export) */}
        {activeTab === 'profile' && (
          <div className="space-y-4">
            <section className="space-y-1">
              <h1 className="text-[28px] font-bold tracking-tight text-white">Profile</h1>
              <p className="text-[13px] text-white/55">Host account &amp; bot export</p>
            </section>

            <section className="glass-card rounded-[26px] p-5 flex items-center gap-4">
              <div className="w-[58px] h-[58px] rounded-full bg-rose-900/70 border border-rose-300/20 flex items-center justify-center text-[18px] font-bold text-white shrink-0">
                EG
              </div>
              <div className="min-w-0 space-y-0.5">
                <h2 className="text-[19px] font-bold text-white truncate">Elite Giveaways</h2>
                <p className="text-[13.5px] font-mono text-white/58 truncate">
                  @elitemoderationbot
                </p>
              </div>
            </section>

            <section className="grid grid-cols-2 gap-3.5">
              <div className="glass-card rounded-[24px] p-5 space-y-2.5">
                <p className="text-[13px] text-white/58">Groups managed</p>
                <p className="text-[30px] font-bold text-white tabular-nums leading-none">
                  {SEED_GROUPS.length}
                </p>
              </div>
              <div className="glass-card rounded-[24px] p-5 space-y-2.5">
                <p className="text-[13px] text-white/58">Events created</p>
                <p className="text-[30px] font-bold text-white tabular-nums leading-none">
                  {giveaways.length}
                </p>
              </div>
            </section>

            <button
              type="button"
              onClick={() => setShowCommandsModal(true)}
              className="w-full glass-row rounded-[26px] px-5 py-4 flex items-center justify-between gap-3 text-left cursor-pointer"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="w-11 h-11 rounded-2xl bg-rose-900/55 border border-rose-300/18 flex items-center justify-center shrink-0">
                  <Terminal className="w-5 h-5 text-white/90" />
                </div>
                <div className="min-w-0">
                  <p className="text-[15px] font-bold text-white">Bot commands</p>
                  <p className="text-[12.5px] text-white/58 truncate">
                    Review all group, private DM &amp; owner commands
                  </p>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-white/50 shrink-0" />
            </button>

            <section className="glass-card rounded-[26px] p-5 space-y-4">
              <div className="space-y-1.5">
                <h2 className="text-[16px] font-bold text-white">Download updated bot</h2>
                <p className="text-[13px] text-white/60 leading-relaxed">
                  Exports the restored <code className="text-white/80">tg_guardian</code> Python bot
                  with <code className="text-white/80">min_messages</code>, bonus entry fields, and
                  the minimal <code className="text-white/80">/eligibility</code> PNG card.
                </p>
              </div>
              <button
                type="button"
                onClick={handleExportBotZip}
                disabled={exportingZip}
                className="w-full h-12 rounded-2xl btn-crimson text-[14px] font-semibold text-white flex items-center justify-center gap-2 cursor-pointer disabled:opacity-70"
              >
                <Download className="w-4 h-4" />
                {exportingZip ? 'Preparing archive...' : 'Export Bot (.zip)'}
              </button>
            </section>
          </div>
        )}
      </main>

      {/* Floating bubble bottom navigation bar */}
      <FloatingBubbleNav activeTab={activeTab} onChange={setActiveTab} />

      {/* Multi-step creation sheet */}
      {wizardMode && (
        <GiveawayWizardSheet
          initialMode={wizardMode}
          initialGroupId={selectedGroupId ?? undefined}
          groups={SEED_GROUPS}
          profile={profile}
          onClose={() => setWizardMode(null)}
          onCreate={handleCreateGiveaway}
        />
      )}

      {/* Minimal PNG-only /eligibility modal */}
      {eligibilityTarget && (
        <EligibilityModal
          giveaway={eligibilityTarget}
          profile={profile}
          onClose={() => setEligibilityTargetId(null)}
          onSimulateMessage={(id) => handleSimulateMessage(id, 1)}
          onToggleRequiredChannel={handleToggleRequiredChannel}
          onToggleBonusChannel={handleToggleBonusChannel}
          onSimulateInvite={handleSimulateInvite}
        />
      )}

      {/* Bot commands modal */}
      {showCommandsModal && (
        <BotCommandsModal
          onClose={() => setShowCommandsModal(false)}
          onOpenBotSimulator={onOpenBotSimulator}
        />
      )}

      {/* Exact Giveaway Post Preview modal (shown after creating & on demand) */}
      {previewTarget && (
        <GiveawayPreviewModal
          giveaway={previewTarget.giveaway}
          justLaunched={previewTarget.justLaunched}
          onClose={() => setPreviewTarget(null)}
        />
      )}

      {/* Transient feedback toast */}
      {toast && (
        <div className="fixed top-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-2xl glass-nav text-xs font-medium text-white whitespace-nowrap shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}
