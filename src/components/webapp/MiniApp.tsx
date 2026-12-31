import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Flag,
  Gift,
  Plus,
  RefreshCw,
  Terminal,
  Timer,
} from 'lucide-react';
import {
  GiveawayMode,
  ManagedGroup,
  UserProfileState,
  WebAppGiveaway,
  WebAppTab,
} from '../../types/webapp';
import {
  renderEligibilityCardDataUrl,
  renderNoActiveGiveawayCardDataUrl,
} from '../../utils/eligibilityCardPng';
import BotCommandsModal from './BotCommandsModal';
import ChatAvatar from './ChatAvatar';
import EligibilityModal from './EligibilityModal';
import FloatingBubbleNav from './FloatingBubbleNav';
import GiveawayPreviewModal from './GiveawayPreviewModal';
import GiveawayWizardSheet from './GiveawayWizardSheet';

interface TelegramWebAppInstance {
  initData?: string;
  initDataUnsafe?: {
    user?: {
      id: number;
      first_name?: string;
      username?: string;
    };
  };
  ready?: () => void;
  expand?: () => void;
  openTelegramLink?: (url: string) => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebAppInstance;
    };
  }
}

interface BootstrapResponse {
  botUsername: string;
  profile: UserProfileState;
  groups: ManagedGroup[];
  giveaways: WebAppGiveaway[];
}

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

export default function MiniApp() {
  const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
  const initData = (tg?.initData || '').trim();

  const [activeTab, setActiveTab] = useState<WebAppTab>('home');
  const [loading, setLoading] = useState<boolean>(Boolean(initData));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [botUsername, setBotUsername] = useState<string>('elitemoderationbot');
  const [profile, setProfile] = useState<UserProfileState | null>(null);
  const [groups, setGroups] = useState<ManagedGroup[]>([]);
  const [giveaways, setGiveaways] = useState<WebAppGiveaway[]>([]);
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
  const [copiedRef, setCopiedRef] = useState(false);
  const [pngVersion, setPngVersion] = useState(0);
  const [statsBlobUrl, setStatsBlobUrl] = useState<string>('');
  const [modalBlobUrl, setModalBlobUrl] = useState<string>('');
  const [logoImg, setLogoImg] = useState<HTMLImageElement | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [connectHandle, setConnectHandle] = useState<string>('');
  const [connectingChat, setConnectingChat] = useState<boolean>(false);
  const [now, setNow] = useState(Date.now());

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2800);
  }, []);

  const fetchBootstrap = useCallback(async () => {
    if (!initData) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/bootstrap', {
        headers: { 'X-Telegram-Init-Data': initData },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Could not load your account from the bot.');
      }
      const data = (await res.json()) as BootstrapResponse;
      if (data.botUsername) setBotUsername(data.botUsername);
      setProfile(data.profile);
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setGiveaways(Array.isArray(data.giveaways) ? data.giveaways : []);
      setPngVersion((v) => v + 1);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach bot server.');
    } finally {
      setLoading(false);
    }
  }, [initData]);

  useEffect(() => {
    if (tg) {
      tg.ready?.();
      tg.expand?.();
      tg.setHeaderColor?.('#16060b');
      tg.setBackgroundColor?.('#120509');
    }
    fetchBootstrap();
  }, [tg, fetchBootstrap]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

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
    if (activeGiveaways.length === 0) return null;
    return activeGiveaways.find((g) => g.id === statsSelectedId) || activeGiveaways[0] || null;
  }, [activeGiveaways, statsSelectedId]);

  const statsSummary = useMemo(
    () => (statsGiveaway ? getEligibilitySummary(statsGiveaway) : null),
    [statsGiveaway]
  );

  useEffect(() => {
    const img = new Image();
    img.onload = () => setLogoImg(img);
    img.src = '/assets/aistudio/giftbot_logo_5b32a279.png';
  }, []);

  useEffect(() => {
    if (!initData) {
      setStatsBlobUrl('');
      return;
    }
    const targetCode = statsGiveaway ? statsGiveaway.id : 'empty';
    let cancelled = false;
    let objectUrl = '';
    fetch(`/api/eligibility/${encodeURIComponent(targetCode)}.png?v=${pngVersion}`, {
      headers: { 'X-Telegram-Init-Data': initData },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob || cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setStatsBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setStatsBlobUrl('');
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [initData, statsGiveaway, pngVersion]);

  useEffect(() => {
    if (!initData || !eligibilityTargetId) {
      setModalBlobUrl('');
      return;
    }
    let cancelled = false;
    let objectUrl = '';
    fetch(`/api/eligibility/${encodeURIComponent(eligibilityTargetId)}.png?v=${pngVersion}`, {
      headers: { 'X-Telegram-Init-Data': initData },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob || cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setModalBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setModalBlobUrl('');
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [initData, eligibilityTargetId, pngVersion]);

  const statsServerPngUrl = statsBlobUrl;

  const statsFallbackPngUrl = useMemo(() => {
    if (!statsGiveaway || !statsSummary || !profile) {
      return renderNoActiveGiveawayCardDataUrl(logoImg);
    }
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
      avatarInitials: (profile.firstName || 'U').slice(0, 2).toUpperCase(),
    });
  }, [statsGiveaway, statsSummary, profile, logoImg]);

  const eligibilityTarget = useMemo(
    () => giveaways.find((g) => g.id === eligibilityTargetId) || null,
    [giveaways, eligibilityTargetId]
  );

  const openBotCommandHint = (mode: GiveawayMode) => {
    if (mode === 'giveaway') {
      setSelectedGroupId(null);
      setActiveTab('giveaways');
      return;
    }
    const url = `https://t.me/${botUsername}?start=${mode === 'race' ? 'race' : 'holdstill'}`;
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(url);
    } else {
      window.location.href = url;
    }
  };

  const handleCreateGiveaway = async (draft: WebAppGiveaway): Promise<boolean> => {
    if (!initData) return false;
    try {
      const res = await fetch('/api/giveaways', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': initData,
        },
        body: JSON.stringify(draft),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Could not launch giveaway');
        return false;
      }
      const serverCreated = data.giveaway as WebAppGiveaway;
      const created: WebAppGiveaway = draft.bannerDataUrl
        ? { ...serverCreated, bannerDataUrl: draft.bannerDataUrl }
        : serverCreated;
      setGiveaways((prev) => [created, ...prev]);
      setProfile((prev) => (prev ? { ...prev, hostedCount: prev.hostedCount + 1 } : prev));
      setWizardMode(null);
      setSelectedGroupId(null);
      setGwFilter('active');
      setStatsSelectedId(created.id);
      setActiveTab('giveaways');
      setPreviewTarget({ giveaway: created, justLaunched: true });
      showToast(`${created.prize} launched`);
      return true;
    } catch {
      showToast('Network error launching giveaway');
      return false;
    }
  };

  const handleSendPreviewToDm = async (draft: WebAppGiveaway): Promise<boolean> => {
    if (!initData) return false;
    try {
      const res = await fetch('/api/giveaways/preview-dm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': initData,
        },
        body: JSON.stringify(draft),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Could not send preview to DM');
        return false;
      }
      setWizardMode(null);
      showToast('Preview sent to your bot DM — launch from there anytime');
      return true;
    } catch {
      showToast('Network error sending preview');
      return false;
    }
  };

  const handleConnectGroup = async (handle: string): Promise<ManagedGroup | null> => {
    if (!initData) return null;
    const clean = handle.trim();
    if (!clean) return null;
    setConnectingChat(true);
    try {
      const res = await fetch('/api/groups/connect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': initData,
        },
        body: JSON.stringify({ handle: clean }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Could not connect channel or group');
        return null;
      }
      const added = data.group as ManagedGroup;
      setGroups((prev) =>
        prev.some((g) => g.id === added.id) ? prev : [added, ...prev]
      );
      setConnectHandle('');
      showToast(`Connected ${added.title}`);
      return added;
    } catch {
      showToast('Network error connecting chat');
      return null;
    } finally {
      setConnectingChat(false);
    }
  };

  const handleParticipate = async (gw: WebAppGiveaway) => {
    if (gw.userEntered) {
      setEligibilityTargetId(gw.id);
      return;
    }
    if (!initData) return;
    setBusyCode(gw.id);
    try {
      const res = await fetch(`/api/giveaways/${encodeURIComponent(gw.id)}/participate`, {
        method: 'POST',
        headers: { 'X-Telegram-Init-Data': initData },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error || 'Not eligible yet');
        setEligibilityTargetId(gw.id);
        return;
      }
      setGiveaways((prev) =>
        prev.map((g) =>
          g.id === gw.id
            ? {
                ...g,
                userEntered: true,
                participants: typeof data.participants === 'number' ? data.participants : g.participants + 1,
              }
            : g
        )
      );
      setProfile((prev) => (prev ? { ...prev, joinedCount: prev.joinedCount + 1 } : prev));
      showToast(`Entered ${gw.prize}`);
    } catch {
      showToast('Network error entering giveaway');
    } finally {
      setBusyCode(null);
    }
  };

  const handleCopyInvite = async () => {
    if (!profile) return;
    const text = `https://t.me/${botUsername}?start=ref_${profile.id}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const el = document.createElement('textarea');
        el.value = text;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        el.remove();
      } catch {
        showToast('Could not copy link');
        return;
      }
    }
    setCopiedRef(true);
    window.setTimeout(() => setCopiedRef(false), 1800);
  };

  const handleDownloadStatsPng = () => {
    const url = statsServerPngUrl || statsFallbackPngUrl;
    if (!url) return;
    const link = document.createElement('a');
    link.href = url;
    link.download = statsGiveaway ? `eligibility-${statsGiveaway.id}.png` : 'eligibility-none.png';
    link.click();
  };

  // Outside Telegram browser state — clean, honest production prompt (zero fake data / zero zip)
  if (!initData) {
    return (
      <div className="min-h-screen crimson-canvas text-white flex items-center justify-center p-6">
        <div className="w-full max-w-sm glass-card rounded-[30px] p-8 text-center space-y-5">
          <div className="mx-auto w-[88px] h-[88px] rounded-[22px] bg-[#f7f4ed] overflow-hidden shadow-lg flex items-center justify-center">
            <img
              src="/assets/aistudio/giftbot_logo_5b32a279.png"
              alt="Elite Giveaways"
              className="w-full h-full object-cover scale-[1.48]"
            />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-[26px] font-bold tracking-tight text-white">Elite Giveaways</h1>
            <p className="text-[13.5px] text-white/62 leading-relaxed">
              Open this Mini App inside Telegram from <span className="text-rose-200 font-medium">@{botUsername}</span> to manage your real groups, live giveaways, and <code className="text-white/80">/eligibility</code> cards.
            </p>
          </div>
          <a
            href={`https://t.me/${botUsername}`}
            className="w-full h-12 rounded-2xl btn-crimson text-sm font-semibold text-white flex items-center justify-center gap-2"
          >
            Open in Telegram
            <ExternalLink className="w-4 h-4" />
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen crimson-canvas text-white pb-36">
      <main className="mx-auto max-w-md md:max-w-lg px-4 pt-6 space-y-4">
        {loading && !profile ? (
          <div className="min-h-[70vh] flex flex-col items-center justify-center gap-3 text-white/65">
            <RefreshCw className="w-6 h-6 animate-spin text-rose-300" />
            <p className="text-sm">Loading your giveaways...</p>
          </div>
        ) : loadError && !profile ? (
          <div className="glass-card rounded-[26px] p-6 text-center space-y-4 mt-10">
            <p className="text-base font-semibold text-white">Unable to connect</p>
            <p className="text-xs text-white/65">{loadError}</p>
            <button
              type="button"
              onClick={fetchBootstrap}
              className="h-11 px-5 rounded-2xl btn-crimson text-xs font-semibold text-white cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            {/* HOME TAB */}
            {activeTab === 'home' && (
              <div className="min-h-[calc(100vh-160px)] flex flex-col justify-between gap-5">
                <div className="space-y-4">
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
                      @{botUsername} · 100% free giveaways &amp; daily races
                    </p>
                  </section>

                  <section className="space-y-3.5">
                    <button
                      type="button"
                      onClick={() => openBotCommandHint('giveaway')}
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
                      onClick={() => openBotCommandHint('race')}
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
                      onClick={() => openBotCommandHint('still')}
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
                      <p className="text-[13px] text-white/55">
                        Pick a group or channel to manage
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={fetchBootstrap}
                      aria-label="Refresh groups and giveaways"
                      className="w-10 h-10 rounded-full bg-white/8 hover:bg-white/14 border border-white/14 flex items-center justify-center text-white/80 cursor-pointer shrink-0"
                    >
                      <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>

                  {groups.length === 0 ? (
                    <div className="glass-card rounded-[24px] p-5 text-center space-y-1.5">
                      <p className="text-sm font-semibold text-white">No admin groups found</p>
                      <p className="text-xs text-white/58">
                        Add @{botUsername} as admin in a group or channel where you are also an admin, then refresh.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {groups.map((group) => {
                        const isSelected = selectedGroupId === group.id;
                        return (
                          <button
                            key={group.id}
                            type="button"
                            onClick={() => {
                              setSelectedGroupId(group.id);
                              setWizardMode('giveaway');
                            }}
                            className={`w-full rounded-[22px] px-3.5 py-3 flex items-center justify-between gap-3 text-left cursor-pointer glass-row ${
                              isSelected ? 'ring-1 ring-rose-400/60 bg-white/14' : ''
                            }`}
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              <ChatAvatar
                                chatId={group.id}
                                initials={group.initials}
                                initData={initData}
                                sizeClass="w-11 h-11 text-xs"
                                active={isSelected}
                              />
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
                  )}

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={connectHandle}
                      onChange={(e) => setConnectHandle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleConnectGroup(connectHandle);
                        }
                      }}
                      placeholder="Connect channel or group @handle"
                      className="flex-1 h-11 px-3.5 rounded-2xl bg-black/35 border border-white/14 text-xs text-white placeholder:text-white/40 focus:outline-none focus:border-rose-400"
                    />
                    <button
                      type="button"
                      disabled={connectingChat || !connectHandle.trim()}
                      onClick={() => handleConnectGroup(connectHandle)}
                      className="h-11 px-4 rounded-2xl bg-white/10 hover:bg-white/16 border border-white/15 text-xs font-semibold text-white cursor-pointer disabled:opacity-45 whitespace-nowrap"
                    >
                      {connectingChat ? '...' : 'Connect'}
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={groups.length === 0}
                    onClick={() => setWizardMode('giveaway')}
                    className="w-full h-12 rounded-2xl btn-crimson text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer disabled:opacity-45"
                  >
                    <Plus className="w-4 h-4" />
                    Create giveaway
                  </button>
                </section>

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
                        Launch a new giveaway to see it live here.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-3.5">
                      {filteredGiveaways.map((gw) => {
                        const summary = getEligibilitySummary(gw);
                        return (
                          <article key={gw.id} className="glass-card rounded-3xl p-5 space-y-4">
                            <div className="flex items-start justify-between gap-4">
                              <div className="min-w-0 space-y-1">
                                <p className="text-xs text-white/55 tabular-nums">
                                  Giveaway · {gw.groupHandle || gw.groupTitle} · {gw.winners}{' '}
                                  {gw.winners === 1 ? 'winner' : 'winners'}
                                </p>
                                <h3 className="text-lg font-bold text-white truncate">{gw.prize}</h3>
                                <p className="text-xs text-white/65">Hosted by {gw.hostHandle}</p>
                              </div>
                              {gw.status === 'active' && (
                                <MiniProgressRing pct={summary.pct} size={50} />
                              )}
                            </div>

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
                                    • Send {gw.minMessages} messages in {gw.groupHandle || gw.groupTitle}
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

                            {(gw.bonusChannels.length > 0 ||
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
                                {gw.status === 'ended' ? 'Completed' : formatTimeLeft(gw.endsAt, now)}
                              </span>
                            </div>

                            {gw.status === 'active' && (
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  disabled={busyCode === gw.id}
                                  onClick={() => handleParticipate(gw)}
                                  className={`flex-1 min-w-[140px] h-11 rounded-2xl text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer transition-all disabled:opacity-60 ${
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
                                  ) : busyCode === gw.id ? (
                                    'Checking...'
                                  ) : summary.eligible ? (
                                    'Participate'
                                  ) : (
                                    'Check eligibility'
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
                                  Eligibility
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

            {/* STATS TAB (real live /eligibility PNG card — ZERO test controls) */}
            {activeTab === 'stats' && (
              <div className="space-y-5">
                <section className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <h1 className="text-[28px] font-bold tracking-tight text-white">Stats</h1>
                    <p className="text-[13px] text-white/55">
                      Live <code className="text-white/75">/eligibility</code> PNG card
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={fetchBootstrap}
                    aria-label="Refresh eligibility"
                    className="w-10 h-10 rounded-full bg-white/8 hover:bg-white/14 border border-white/14 flex items-center justify-center text-white/80 cursor-pointer shrink-0"
                  >
                    <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                  </button>
                </section>

                {!statsGiveaway ? (
                  <>
                    <section className="glass-card rounded-[28px] p-3">
                      <div className="rounded-[20px] overflow-hidden bg-[#1d0911]">
                        <img
                          src={statsServerPngUrl || statsFallbackPngUrl}
                          alt="No active GIVEAWAYS going on right now"
                          onError={(e) => {
                            if (statsFallbackPngUrl && e.currentTarget.src !== statsFallbackPngUrl) {
                              e.currentTarget.src = statsFallbackPngUrl;
                            }
                          }}
                          referrerPolicy="no-referrer"
                          className="w-full h-auto block"
                        />
                      </div>
                    </section>

                    <div className="flex items-center justify-between gap-3 px-1">
                      <p className="text-[12.5px] text-white/58 leading-snug">
                        No active giveaways right now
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
                  </>
                ) : (
                  <>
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

                    <section className="glass-card rounded-[28px] p-3">
                      <div className="rounded-[20px] overflow-hidden bg-[#1d0911]">
                        <img
                          src={statsServerPngUrl || statsFallbackPngUrl}
                          alt={`${statsGiveaway.groupTitle} eligibility PNG card`}
                          onError={(e) => {
                            if (statsFallbackPngUrl && e.currentTarget.src !== statsFallbackPngUrl) {
                              e.currentTarget.src = statsFallbackPngUrl;
                            }
                          }}
                          referrerPolicy="no-referrer"
                          className="w-full h-auto block"
                        />
                      </div>
                    </section>

                    <div className="flex items-center justify-between gap-3 px-1">
                      <p className="text-[12.5px] text-white/58 leading-snug">
                        Live status from <code className="text-white/75">/eligibility</code>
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
                  </>
                )}
              </div>
            )}

            {/* PROFILE TAB (real Telegram user profile — ZERO bot zip download) */}
            {activeTab === 'profile' && profile && (
              <div className="space-y-4">
                <section className="space-y-1">
                  <h1 className="text-[28px] font-bold tracking-tight text-white">Profile</h1>
                  <p className="text-[13px] text-white/55">Your Telegram account &amp; activity</p>
                </section>

                <section className="glass-card rounded-[26px] p-5 flex items-center gap-4">
                  <div className="w-[58px] h-[58px] rounded-full bg-rose-900/70 border border-rose-300/20 flex items-center justify-center text-[18px] font-bold text-white shrink-0">
                    {(profile.firstName || 'U').slice(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <h2 className="text-[19px] font-bold text-white truncate">
                      {profile.firstName}
                    </h2>
                    <p className="text-[13.5px] font-mono text-white/58 truncate">
                      {profile.username}
                    </p>
                  </div>
                </section>

                <section className="grid grid-cols-2 gap-3.5">
                  <div className="glass-card rounded-[24px] p-5 space-y-2.5">
                    <p className="text-[13px] text-white/58">Groups managed</p>
                    <p className="text-[30px] font-bold text-white tabular-nums leading-none">
                      {groups.length}
                    </p>
                  </div>
                  <div className="glass-card rounded-[24px] p-5 space-y-2.5">
                    <p className="text-[13px] text-white/58">Giveaways hosted</p>
                    <p className="text-[30px] font-bold text-white tabular-nums leading-none">
                      {profile.hostedCount}
                    </p>
                  </div>
                  <div className="glass-card rounded-[24px] p-5 space-y-2.5">
                    <p className="text-[13px] text-white/58">Entered</p>
                    <p className="text-[30px] font-bold text-white tabular-nums leading-none">
                      {profile.joinedCount}
                    </p>
                  </div>
                  <div className="glass-card rounded-[24px] p-5 space-y-2.5">
                    <p className="text-[13px] text-white/58">Messages counted</p>
                    <p className="text-[30px] font-bold text-white tabular-nums leading-none">
                      {profile.totalMessages}
                    </p>
                  </div>
                </section>

                <section className="glass-card rounded-[26px] p-5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-white">Invite link</p>
                    <p className="text-xs font-mono text-white/55 truncate">
                      t.me/{botUsername}?start=ref_{profile.id}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyInvite}
                    className="h-10 px-4 rounded-xl btn-crimson text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
                  >
                    {copiedRef ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedRef ? 'Copied' : 'Copy'}
                  </button>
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
                        All group, private DM &amp; admin commands
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-white/50 shrink-0" />
                </button>
              </div>
            )}
          </>
        )}
      </main>

      <FloatingBubbleNav activeTab={activeTab} onChange={setActiveTab} />

      {wizardMode && profile && groups.length > 0 && (
        <GiveawayWizardSheet
          key={selectedGroupId || 'default'}
          initialMode={wizardMode}
          supportedModes={['giveaway']}
          initialGroupId={selectedGroupId ?? undefined}
          groups={groups}
          profile={profile}
          initData={initData}
          onClose={() => setWizardMode(null)}
          onCreate={handleCreateGiveaway}
          onSendPreviewToDm={handleSendPreviewToDm}
          onConnectGroup={handleConnectGroup}
        />
      )}

      {eligibilityTarget && profile && (
        <EligibilityModal
          giveaway={eligibilityTarget}
          profile={profile}
          serverPngUrl={modalBlobUrl || undefined}
          onRefresh={fetchBootstrap}
          onClose={() => setEligibilityTargetId(null)}
        />
      )}

      {showCommandsModal && (
        <BotCommandsModal onClose={() => setShowCommandsModal(false)} />
      )}

      {previewTarget && (
        <GiveawayPreviewModal
          giveaway={previewTarget.giveaway}
          justLaunched={previewTarget.justLaunched}
          onClose={() => setPreviewTarget(null)}
        />
      )}

      {toast && (
        <div className="fixed top-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-2xl glass-nav text-xs font-medium text-white whitespace-nowrap shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}
