import { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ImagePlus,
  Megaphone,
  Minus,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  BonusChannelEntry,
  GiveawayMode,
  ManagedGroup,
  UserProfileState,
  WebAppGiveaway,
} from '../../types/webapp';
import ChatAvatar from './ChatAvatar';

interface GiveawayWizardSheetProps {
  initialMode: GiveawayMode;
  supportedModes?: GiveawayMode[];
  initialGroupId?: string;
  groups: ManagedGroup[];
  profile: UserProfileState;
  initData?: string;
  onClose: () => void;
  onCreate: (giveaway: WebAppGiveaway) => Promise<boolean> | void;
  onSendPreviewToDm?: (giveaway: WebAppGiveaway) => Promise<boolean> | void;
  onConnectGroup?: (handle: string) => Promise<ManagedGroup | null>;
}

type DurationMode = 'preset' | 'custom' | 'end_at';
type CustomUnit = 'min' | 'hr' | 'day';

const DURATION_PRESETS = [
  { label: '1 hour', sec: 3600 },
  { label: '1 day', sec: 86400 },
  { label: '1 week', sec: 604800 },
];

const CUSTOM_UNIT_MULT: Record<CustomUnit, number> = {
  min: 60,
  hr: 3600,
  day: 86400,
};

const MAX_REQUIRED_CHANNELS = 5;
const MAX_BONUS_CHANNELS = 2;
const MAX_CROSS_POST_CHATS = 4;
const MIN_DURATION_SEC = 60;
const MAX_DURATION_SEC = 604800;

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) {
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    if (m > 0 && h < 24) return `${h}h ${m}m`;
    return `${h} hour${h === 1 ? '' : 's'}`;
  }
  const d = Math.floor(sec / 86400);
  const h = Math.round((sec % 86400) / 3600);
  if (h > 0 && d < 7) return `${d}d ${h}h`;
  return `${d} day${d === 1 ? '' : 's'}`;
}

function toLocalDateTimeInput(ms: number): string {
  const dt = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function normalizeHandle(raw: string): string {
  let clean = raw.trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^t\.me\//i, '');
  if (clean.startsWith('c/')) {
    const inner = clean.slice(2).split(/[/?]/)[0].trim();
    if (/^\d+$/.test(inner)) return `-100${inner}`;
  }
  clean = clean.split(/[/?]/)[0].trim();
  if (!clean) return '';
  if (/^-?\d+$/.test(clean)) return clean;
  return clean.startsWith('@') ? clean : `@${clean}`;
}

export default function GiveawayWizardSheet({
  initialMode,
  supportedModes,
  initialGroupId,
  groups,
  profile,
  initData,
  onClose,
  onCreate,
  onSendPreviewToDm,
  onConnectGroup,
}: GiveawayWizardSheetProps) {
  const [mode, setMode] = useState<GiveawayMode>(initialMode);
  const [step, setStep] = useState<number>(1);
  const [groupId, setGroupId] = useState<string>(initialGroupId || groups[0]?.id || '');
  const [prize, setPrize] = useState<string>('');
  const [winners, setWinners] = useState<number>(initialMode === 'race' ? 3 : 1);
  const [hostHandle, setHostHandle] = useState<string>('');
  const [note, setNote] = useState<string>('');
  const [durationMode, setDurationMode] = useState<DurationMode>('preset');
  const [durationSec, setDurationSec] = useState<number>(
    initialMode === 'still' ? 600 : initialMode === 'race' ? 1800 : 3600
  );
  const [customValue, setCustomValue] = useState<string>('30');
  const [customUnit, setCustomUnit] = useState<CustomUnit>('min');
  const [endAtLocal, setEndAtLocal] = useState<string>(() =>
    toLocalDateTimeInput(Date.now() + 2 * 3600 * 1000)
  );
  const [bannerDataUrl, setBannerDataUrl] = useState<string | undefined>(undefined);

  const eligibleGroups = useMemo(
    () =>
      groups.filter(
        (g) => (g.role === 'Owner' || g.role === 'Admin') && g.botIsAdmin !== false
      ),
    [groups]
  );

  // Requirements (Step 2 for Giveaway)
  const selectedGroup = useMemo(
    () => eligibleGroups.find((g) => g.id === groupId) || eligibleGroups[0] || groups[0],
    [eligibleGroups, groups, groupId]
  );
  const otherGroups = useMemo(
    () => eligibleGroups.filter((g) => g.id !== selectedGroup?.id),
    [eligibleGroups, selectedGroup?.id]
  );
  const [crossPostIds, setCrossPostIds] = useState<string[]>([]);
  const [crossPostOpen, setCrossPostOpen] = useState<boolean>(true);
  const [reqInput, setReqInput] = useState<string>('');
  const [requiredChannels, setRequiredChannels] = useState<string[]>(
    selectedGroup ? [selectedGroup.id] : []
  );
  const [minMessages, setMinMessages] = useState<number>(initialMode === 'giveaway' ? 5 : 0);
  const connectableMessageGroups = useMemo(
    () => eligibleGroups.filter((g) => g.chatType !== 'channel'),
    [eligibleGroups]
  );
  const [minMessagesChat, setMinMessagesChat] = useState<string>(() => {
    if (selectedGroup && selectedGroup.chatType !== 'channel') {
      return selectedGroup.id;
    }
    return eligibleGroups.find((g) => g.chatType !== 'channel')?.id || '';
  });

  // Bonus Entries (Step 3 for Giveaway — everything starts OFF so host chooses)
  const [bonusChInput, setBonusChInput] = useState<string>('');
  const [bonusChannels, setBonusChannels] = useState<BonusChannelEntry[]>([]);
  const [msgBonusEnabled, setMsgBonusEnabled] = useState<boolean>(false);
  const [msgPerEntry, setMsgPerEntry] = useState<number>(5);
  const [msgMaxBonus, setMsgMaxBonus] = useState<number>(3);
  const [invBonusEnabled, setInvBonusEnabled] = useState<boolean>(false);
  const [invMaxBonus, setInvMaxBonus] = useState<number>(5);
  const [openBonusSection, setOpenBonusSection] = useState<'channels' | 'messages' | 'invites' | null>(null);
  const [groupPickerOpen, setGroupPickerOpen] = useState<boolean>(false);
  const [connectInput, setConnectInput] = useState<string>('');
  const [connecting, setConnecting] = useState<boolean>(false);
  const [sendingDm, setSendingDm] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const totalSteps = mode === 'giveaway' ? 4 : 2;
  const isReviewStep = step === totalSteps;

  const resolveRefToId = (rawRef: string): string => {
    const norm = normalizeHandle(rawRef);
    if (!norm) return '';
    if (/^-?\d+$/.test(norm)) return norm;
    const matched = groups.find(
      (g) => g.id === norm || g.handle.toLowerCase() === norm.toLowerCase()
    );
    return matched ? matched.id : norm;
  };

  const formatChatDisplay = (rawRef: string): string => {
    const matched = groups.find(
      (g) => g.id === rawRef || g.handle.toLowerCase() === rawRef.toLowerCase()
    );
    if (matched) {
      return matched.handle && matched.handle !== matched.id
        ? `${matched.title} (${matched.handle})`
        : `${matched.title} (ID ${matched.id})`;
    }
    return /^-?\d+$/.test(rawRef) ? `ID ${rawRef}` : rawRef;
  };

  const handleAddRequiredChannel = () => {
    setErrorMsg('');
    const tokens = reqInput
      .split(/[\s,;]+/)
      .map(resolveRefToId)
      .filter(Boolean);
    if (tokens.length === 0) return;
    const next = [...requiredChannels];
    const seen = new Set(next.map((c) => resolveRefToId(c).toLowerCase()));
    for (const tok of tokens) {
      if (next.length >= MAX_REQUIRED_CHANNELS) break;
      const key = tok.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(tok);
    }
    setRequiredChannels(next);
    // Automatically strip any bonus channel that became a required gate
    setBonusChannels((prev) =>
      prev.filter((b) => !seen.has(resolveRefToId(b.id || b.handle).toLowerCase()))
    );
    setReqInput('');
  };

  const handleToggleQuickRequired = (gid: string) => {
    setErrorMsg('');
    const exists = requiredChannels.some((c) => resolveRefToId(c) === gid);
    if (exists) {
      setRequiredChannels((prev) => prev.filter((c) => resolveRefToId(c) !== gid));
      return;
    }
    if (requiredChannels.length >= MAX_REQUIRED_CHANNELS) {
      setErrorMsg(`Up to ${MAX_REQUIRED_CHANNELS} required channels or groups allowed.`);
      return;
    }
    setRequiredChannels((prev) => [...prev, gid]);
    setBonusChannels((prev) => prev.filter((b) => resolveRefToId(b.id || b.handle) !== gid));
  };

  const handleAddBonusChannel = () => {
    setErrorMsg('');
    const resolved = resolveRefToId(bonusChInput);
    if (!resolved) return;
    if (bonusChannels.length >= MAX_BONUS_CHANNELS) {
      setErrorMsg(`Up to ${MAX_BONUS_CHANNELS} bonus channels allowed.`);
      return;
    }
    const reqSet = new Set(requiredChannels.map((c) => resolveRefToId(c).toLowerCase()));
    if (reqSet.has(resolved.toLowerCase())) {
      setErrorMsg(`${formatChatDisplay(resolved)} is already a required Must-Join channel.`);
      return;
    }
    if (
      bonusChannels.some(
        (b) => resolveRefToId(b.id || b.handle).toLowerCase() === resolved.toLowerCase()
      )
    ) {
      setErrorMsg(`${formatChatDisplay(resolved)} is already added as a bonus channel.`);
      return;
    }
    setBonusChannels([...bonusChannels, { id: resolved, handle: formatChatDisplay(resolved), entries: 1 }]);
    setBonusChInput('');
  };

  const handleBannerPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorMsg('');
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setErrorMsg('Use a PNG, JPEG, or WebP banner image.');
      e.target.value = '';
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setErrorMsg('Banner image must be 5 MB or smaller.');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setBannerDataUrl(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const resolveDuration = (): { sec: number | null; error?: string } => {
    if (durationMode === 'custom') {
      const n = Number(customValue);
      if (!Number.isFinite(n) || n <= 0) {
        return { sec: null, error: 'Enter a valid custom duration.' };
      }
      const raw = Math.round(n * CUSTOM_UNIT_MULT[customUnit]);
      if (raw < MIN_DURATION_SEC) {
        return { sec: null, error: 'Minimum duration is 1 minute.' };
      }
      if (raw > MAX_DURATION_SEC) {
        return { sec: null, error: 'Maximum duration is 7 days.' };
      }
      return { sec: raw };
    }
    if (durationMode === 'end_at') {
      if (!endAtLocal) {
        return { sec: null, error: 'Pick an end date and time.' };
      }
      const targetMs = new Date(endAtLocal).getTime();
      if (!Number.isFinite(targetMs)) {
        return { sec: null, error: 'Pick a valid end date and time.' };
      }
      const diffSec = Math.round((targetMs - Date.now()) / 1000);
      if (diffSec < MIN_DURATION_SEC) {
        return { sec: null, error: 'End time must be at least 1 minute from now.' };
      }
      if (diffSec > MAX_DURATION_SEC) {
        return { sec: null, error: 'End time must be within 7 days from now.' };
      }
      return { sec: diffSec };
    }
    return { sec: Math.min(MAX_DURATION_SEC, Math.max(MIN_DURATION_SEC, durationSec)) };
  };

  const toggleCrossPost = (id: string) => {
    setErrorMsg('');
    setCrossPostIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      if (prev.length >= MAX_CROSS_POST_CHATS) {
        setErrorMsg(`You can also post to up to ${MAX_CROSS_POST_CHATS} extra chats.`);
        return prev;
      }
      return [...prev, id];
    });
  };

  const handleNext = async () => {
    if (submitting) return;
    setErrorMsg('');
    if (step === 1) {
      if (!selectedGroup) {
        setErrorMsg('Select a target group first.');
        return;
      }
      if (!prize.trim()) {
        setErrorMsg('Enter a prize title to continue.');
        return;
      }
      const dur = resolveDuration();
      if (dur.sec === null) {
        setErrorMsg(dur.error || 'Select a valid duration.');
        return;
      }
    }
    if (mode === 'giveaway' && step === 2) {
      // Auto-add any pending handle/ID the user typed without pressing "Add"
      let effectiveReq = requiredChannels;
      if (reqInput.trim()) {
        const tokens = reqInput.split(/[\s,;]+/).map(resolveRefToId).filter(Boolean);
        if (tokens.length > 0) {
          const next = [...requiredChannels];
          const seen = new Set(next.map((c) => resolveRefToId(c).toLowerCase()));
          for (const tok of tokens) {
            if (next.length >= MAX_REQUIRED_CHANNELS) break;
            if (seen.has(tok.toLowerCase())) continue;
            seen.add(tok.toLowerCase());
            next.push(tok);
          }
          effectiveReq = next;
          setRequiredChannels(next);
          setBonusChannels((prev) =>
            prev.filter((b) => !seen.has(resolveRefToId(b.id || b.handle).toLowerCase()))
          );
          setReqInput('');
        }
      }
      if (effectiveReq.length === 0) {
        setErrorMsg('Add at least one required channel or group ID.');
        return;
      }
      if (minMessages > 0) {
        const msgChatRef = resolveRefToId(minMessagesChat);
        if (!msgChatRef) {
          setErrorMsg('Enter the group ID (-100...) or @group where participants must send messages (or set Required Messages to Off).');
          return;
        }
        const isKnownChannel = groups.some(
          (g) =>
            g.chatType === 'channel' &&
            (g.id === msgChatRef || g.handle.toLowerCase() === msgChatRef.toLowerCase())
        );
        if (isKnownChannel) {
          setErrorMsg('Channels do not allow chatting. Pick a group chat for Required Messages.');
          return;
        }
        setMinMessagesChat(msgChatRef);
      }
    }
    if (mode === 'giveaway' && step === 3 && msgBonusEnabled && minMessages === 0) {
      const msgChatRef = resolveRefToId(minMessagesChat);
      if (!msgChatRef) {
        setErrorMsg('Enter the group ID (-100...) or @group where participants earn Messages bonus.');
        return;
      }
      const isKnownChannel = groups.some(
        (g) =>
          g.chatType === 'channel' &&
          (g.id === msgChatRef || g.handle.toLowerCase() === msgChatRef.toLowerCase())
      );
      if (isKnownChannel) {
        setErrorMsg('Channels do not allow chatting. Pick a group chat for Messages bonus.');
        return;
      }
      setMinMessagesChat(msgChatRef);
    }
    if (step < totalSteps) {
      setStep((prev) => prev + 1);
      return;
    }
    if (!selectedGroup) {
      setErrorMsg('Select a valid target group first.');
      return;
    }
    const draft = buildDraft();
    if (!draft) return;
    setSubmitting(true);
    try {
      await onCreate(draft);
    } finally {
      setSubmitting(false);
    }
  };

  const buildDraft = (): WebAppGiveaway | null => {
    if (!selectedGroup) {
      setErrorMsg('Select a valid target group or channel first.');
      return null;
    }
    const now = Date.now();
    const dur = resolveDuration();
    if (dur.sec === null) {
      setErrorMsg(dur.error || 'Select a valid duration.');
      return null;
    }
    const finalDur = dur.sec;
    const finalReqRefs =
      mode === 'giveaway'
        ? requiredChannels.map(resolveRefToId)
        : [selectedGroup.id];
    const reqSet = new Set(finalReqRefs.map((c) => c.toLowerCase()));
    const cleanBonusCh =
      mode === 'giveaway'
        ? bonusChannels
            .filter((b) => !reqSet.has(resolveRefToId(b.id || b.handle).toLowerCase()))
            .slice(0, MAX_BONUS_CHANNELS)
            .map((b) => ({ ...b, id: resolveRefToId(b.id || b.handle) }))
        : [];
    const cleanCrossPost =
      mode === 'giveaway'
        ? crossPostIds.filter((id) => id !== selectedGroup.id).slice(0, MAX_CROSS_POST_CHATS)
        : [];
    const resolvedMsgChatRef =
      mode === 'giveaway' && (minMessages > 0 || msgBonusEnabled)
        ? resolveRefToId(minMessagesChat) ||
          (selectedGroup.chatType !== 'channel' ? selectedGroup.id : '')
        : undefined;
    return {
      id: `gw-${now.toString(36)}`,
      mode,
      groupId: selectedGroup.id,
      groupTitle: selectedGroup.title,
      groupHandle: selectedGroup.handle,
      crossPostChatIds: cleanCrossPost,
      prize: prize.trim(),
      winners: Math.max(1, winners),
      hostHandle: hostHandle.trim() || profile.username,
      note: note.trim(),
      durationSec: finalDur,
      endsAt: now + finalDur * 1000,
      createdAt: now,
      status: 'active',
      bannerDataUrl,
      requiredChannels: finalReqRefs.map(formatChatDisplay),
      requiredChannelIds: finalReqRefs,
      minMessages: mode === 'giveaway' ? Math.max(0, minMessages) : 0,
      minMessagesChat: resolvedMsgChatRef ? formatChatDisplay(resolvedMsgChatRef) : undefined,
      minMessagesChatId: resolvedMsgChatRef,
      bonusChannels: cleanBonusCh,
      messageBonus:
        mode === 'giveaway' && msgBonusEnabled
          ? {
              enabled: true,
              messagesPerEntry: Math.max(1, msgPerEntry),
              maxBonusEntries: Math.max(1, Math.min(5, msgMaxBonus)),
            }
          : { enabled: false, messagesPerEntry: 5, maxBonusEntries: 3 },
      inviteBonus:
        mode === 'giveaway' && invBonusEnabled
          ? { enabled: true, maxBonusEntries: Math.max(1, Math.min(20, invMaxBonus)) }
          : { enabled: false, maxBonusEntries: 5 },
      participants: 0,
      userEntered: false,
      userMessagesCompleted: 0,
      userJoinedChannels: [],
      userJoinedBonusChannels: [],
      userInvitesCompleted: 0,
    };
  };

  const handleSendDm = async () => {
    if (!onSendPreviewToDm || sendingDm || submitting) return;
    setErrorMsg('');
    const draft = buildDraft();
    if (!draft) return;
    setSendingDm(true);
    try {
      await onSendPreviewToDm(draft);
    } finally {
      setSendingDm(false);
    }
  };

  const handleConnectInline = async () => {
    if (!onConnectGroup || connecting) return;
    const raw = connectInput.trim();
    if (!raw) return;
    setErrorMsg('');
    setConnecting(true);
    try {
      const added = await onConnectGroup(raw);
      if (added) {
        setGroupId(added.id);
        setCrossPostIds((prev) => prev.filter((id) => id !== added.id));
        if (requiredChannels.length <= 1) {
          setRequiredChannels([added.id]);
        }
        if (added.chatType !== 'channel' && !minMessagesChat.trim()) {
          setMinMessagesChat(added.id);
        }
        setConnectInput('');
        setGroupPickerOpen(false);
      }
    } finally {
      setConnecting(false);
    }
  };

  const modeLabel =
    mode === 'giveaway' ? 'Giveaway' : mode === 'race' ? 'Chat Race' : 'Hold Still';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-md p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-t-3xl sm:rounded-3xl crimson-canvas border border-white/15 shadow-2xl max-h-[92vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top sheet header */}
        <div className="px-5 pt-5 pb-3 border-b border-white/10 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => (step > 1 ? setStep(step - 1) : onClose())}
                aria-label={step > 1 ? 'Previous step' : 'Close'}
                className="w-10 h-10 rounded-full bg-white/8 hover:bg-white/14 border border-white/12 flex items-center justify-center text-white cursor-pointer shrink-0"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <div className="min-w-0">
                <h2 className="text-lg font-bold text-white truncate">Create {modeLabel}</h2>
                <p className="text-xs text-white/60 tabular-nums">
                  Step {step} of {totalSteps}
                  {' · '}
                  {isReviewStep
                    ? 'Review & Launch'
                    : step === 1
                      ? 'Basics'
                      : step === 2
                        ? 'Requirements'
                        : 'Bonus Entries'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close wizard"
              className="w-10 h-10 rounded-full bg-white/8 hover:bg-white/14 border border-white/12 flex items-center justify-center text-white/80 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Segmented step progress bar matching the screenshots */}
          <div className="grid gap-1.5 mt-4" style={{ gridTemplateColumns: `repeat(${totalSteps}, 1fr)` }}>
            {Array.from({ length: totalSteps }).map((_, idx) => (
              <div
                key={idx}
                className={`h-1 rounded-full transition-colors ${
                  idx < step ? 'bg-gradient-to-r from-[#e11d48] to-[#b81d46]' : 'bg-white/14'
                }`}
              />
            ))}
          </div>
        </div>

        {/* Scrollable step content */}
        <div className="flex-1 overflow-y-auto px-5 py-5 space-y-4">
          {step === 1 && (
            <>
              {/* Mode switcher */}
              {(!supportedModes || supportedModes.length > 1) && (
                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-2xl bg-black/30 border border-white/10">
                  {(
                    [
                      { id: 'giveaway', label: 'Giveaway' },
                      { id: 'race', label: 'Chat Race' },
                      { id: 'still', label: 'Hold Still' },
                    ] as const
                  )
                    .filter((item) => !supportedModes || supportedModes.includes(item.id))
                    .map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setMode(item.id);
                          setStep(1);
                        }}
                        className={`h-10 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                          mode === item.id
                            ? 'btn-crimson text-white'
                            : 'text-white/65 hover:text-white hover:bg-white/6'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                </div>
              )}

              {/* Target Group — custom dark glass picker (avoids ugly Android native radio dialog) */}
              <div className="relative">
                <label className="block text-xs font-medium text-white/65 mb-1.5">
                  Target group
                </label>
                <button
                  type="button"
                  onClick={() => setGroupPickerOpen((open) => !open)}
                  className={`w-full h-14 px-3.5 rounded-2xl bg-black/35 border text-left flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                    groupPickerOpen ? 'border-rose-400/70 bg-black/50' : 'border-white/14 hover:border-white/25'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <ChatAvatar
                      chatId={selectedGroup?.id || ''}
                      initials={selectedGroup?.initials || 'G'}
                      initData={initData}
                      sizeClass="w-9 h-9 text-[11px]"
                      active
                    />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        {selectedGroup?.title || 'Select group'}
                      </p>
                      <p className="text-[11.5px] text-white/55 truncate">
                        {selectedGroup?.handle || ''}{selectedGroup?.role ? ` · ${selectedGroup.role}` : ''}
                      </p>
                    </div>
                  </div>
                  <ChevronDown
                    className={`w-4 h-4 text-white/60 shrink-0 transition-transform duration-150 ${
                      groupPickerOpen ? 'rotate-180 text-rose-200' : ''
                    }`}
                  />
                </button>

                {groupPickerOpen && (
                  <div className="mt-2 rounded-2xl bg-[#1f0a13]/95 backdrop-blur-xl border border-rose-300/20 shadow-2xl overflow-hidden divide-y divide-white/8">
                    {eligibleGroups.map((g) => {
                      const active = g.id === (selectedGroup?.id || groupId);
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => {
                            setGroupId(g.id);
                            setCrossPostIds((prev) => prev.filter((id) => id !== g.id));
                            if (requiredChannels.length <= 1) {
                              setRequiredChannels([g.id]);
                            }
                            if (g.chatType !== 'channel') {
                              setMinMessagesChat(g.id);
                            } else if (resolveRefToId(minMessagesChat) === g.id) {
                              setMinMessagesChat(connectableMessageGroups[0]?.id || '');
                            }
                            setGroupPickerOpen(false);
                          }}
                          className={`w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left cursor-pointer transition-colors ${
                            active ? 'bg-rose-500/20' : 'hover:bg-white/6'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <ChatAvatar
                              chatId={g.id}
                              initials={g.initials}
                              initData={initData}
                              sizeClass="w-9 h-9 text-[11px]"
                              active={active}
                            />
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-white truncate">
                                {g.title}
                              </p>
                              <p className="text-[11.5px] text-white/55 truncate font-mono">
                                {g.role} · ID {g.id}
                              </p>
                            </div>
                          </div>
                          {active && (
                            <div className="w-6 h-6 rounded-full bg-rose-500/25 border border-rose-400/50 flex items-center justify-center shrink-0">
                              <Check className="w-3.5 h-3.5 text-rose-200" strokeWidth={2.5} />
                            </div>
                          )}
                        </button>
                      );
                    })}
                    {onConnectGroup && (
                      <div className="p-2.5 bg-black/30 flex items-center gap-2">
                        <input
                          type="text"
                          value={connectInput}
                          onChange={(e) => setConnectInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleConnectInline();
                            }
                          }}
                          placeholder="Connect ID (-100...) or @handle"
                          className="flex-1 h-9 px-3 rounded-xl bg-black/40 border border-white/14 text-xs text-white placeholder:text-white/40 focus:outline-none focus:border-rose-400"
                        />
                        <button
                          type="button"
                          disabled={connecting || !connectInput.trim()}
                          onClick={handleConnectInline}
                          className="h-9 px-3 rounded-xl btn-crimson text-xs font-semibold text-white cursor-pointer disabled:opacity-45 whitespace-nowrap"
                        >
                          {connecting ? '...' : 'Add'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <p className="mt-1.5 text-[11px] text-white/50">
                  Only channels &amp; groups where both you and the bot are admin appear here.
                </p>
              </div>

              {/* Prize + Winners stepper */}
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_144px] gap-3">
                <div>
                  <label className="block text-xs font-medium text-white/65 mb-1.5">Prize</label>
                  <input
                    type="text"
                    value={prize}
                    onChange={(e) => setPrize(e.target.value)}
                    placeholder="e.g. 250 Stars or NFT Gift"
                    className="w-full h-12 px-4 rounded-2xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-white/65 mb-1.5">Winners</label>
                  <div className="h-12 px-1.5 rounded-2xl bg-black/35 border border-white/14 flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setWinners((w) => Math.max(1, w - 1))}
                      aria-label="Decrease winners"
                      className="w-9 h-9 rounded-xl bg-white/8 hover:bg-white/15 flex items-center justify-center text-white cursor-pointer"
                    >
                      <Minus className="w-4 h-4" />
                    </button>
                    <span className="text-sm font-bold text-white tabular-nums">{winners}</span>
                    <button
                      type="button"
                      onClick={() => setWinners((w) => Math.min(100, w + 1))}
                      aria-label="Increase winners"
                      className="w-9 h-9 rounded-xl bg-white/8 hover:bg-white/15 flex items-center justify-center text-white cursor-pointer"
                    >
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Host handle */}
              <div>
                <label className="block text-xs font-medium text-white/65 mb-1.5">Host handle</label>
                <input
                  type="text"
                  value={hostHandle}
                  onChange={(e) => setHostHandle(e.target.value)}
                  placeholder="Enter host @handle (optional)"
                  className="w-full h-12 px-4 rounded-2xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                />
              </div>

              {/* Also post to (optional) — cross-posting */}
              {mode === 'giveaway' && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => setCrossPostOpen((o) => !o)}
                    className="w-full h-12 px-4 rounded-2xl bg-black/35 border border-white/14 hover:border-white/24 flex items-center justify-between gap-3 text-left cursor-pointer transition-colors"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Megaphone className="w-4 h-4 text-rose-300 shrink-0" />
                      <span className="text-sm font-semibold text-white truncate">
                        Also post to (optional)
                      </span>
                      {crossPostIds.length > 0 && (
                        <span className="text-[11px] font-semibold text-rose-200 tabular-nums shrink-0">
                          {crossPostIds.length}/{MAX_CROSS_POST_CHATS}
                        </span>
                      )}
                    </div>
                    <ChevronDown
                      className={`w-4 h-4 text-white/60 shrink-0 transition-transform duration-150 ${
                        crossPostOpen ? 'rotate-180 text-rose-200' : ''
                      }`}
                    />
                  </button>

                  {crossPostOpen && (
                    <div className="space-y-1.5">
                      {otherGroups.length === 0 ? (
                        <p className="text-[11.5px] text-white/50 px-3 py-2.5 rounded-2xl bg-black/25 border border-white/10">
                          Connect another group or channel where both you and the bot are admin to cross-post.
                        </p>
                      ) : (
                        <>
                          {otherGroups.map((g) => {
                            const added = crossPostIds.includes(g.id);
                            return (
                              <button
                                key={g.id}
                                type="button"
                                onClick={() => toggleCrossPost(g.id)}
                                className={`w-full px-3.5 py-2.5 rounded-2xl border flex items-center justify-between gap-3 text-left cursor-pointer transition-colors ${
                                  added
                                    ? 'bg-rose-500/18 border-rose-400/45'
                                    : 'bg-black/30 border-white/12 hover:bg-white/6'
                                }`}
                              >
                                <div className="flex items-center gap-3 min-w-0">
                                  <ChatAvatar
                                    chatId={g.id}
                                    initials={g.initials}
                                    initData={initData}
                                    sizeClass="w-9 h-9 text-[11px]"
                                    active={added}
                                  />
                                  <span className="text-[13.5px] font-medium text-white truncate">
                                    {g.title}
                                  </span>
                                </div>
                                <span
                                  className={`text-xs font-semibold shrink-0 transition-colors ${
                                    added ? 'text-rose-300' : 'text-white/55'
                                  }`}
                                >
                                  {added ? 'added' : 'add'}
                                </span>
                              </button>
                            );
                          })}
                          <p className="text-[11.5px] text-white/50 px-1 pt-0.5">
                            Posts to the current chat plus the selected chats (up to {MAX_CROSS_POST_CHATS} more).
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Duration */}
              <div className="space-y-2.5">
                <label className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-white/60">
                  Duration
                </label>

                {/* Row 1: 3 presets */}
                <div className="grid grid-cols-3 gap-2">
                  {DURATION_PRESETS.map((preset) => {
                    const active = durationMode === 'preset' && durationSec === preset.sec;
                    return (
                      <button
                        key={preset.sec}
                        type="button"
                        onClick={() => {
                          setDurationMode('preset');
                          setDurationSec(preset.sec);
                        }}
                        className={`h-11 rounded-2xl text-[13px] font-semibold border cursor-pointer whitespace-nowrap transition-colors ${
                          active
                            ? 'btn-crimson text-white border-transparent'
                            : 'bg-black/30 border-white/12 text-white/80 hover:bg-white/8'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>

                {/* Row 2: Custom | End at a time */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setDurationMode('custom')}
                    className={`h-11 rounded-2xl text-[13px] font-semibold border cursor-pointer whitespace-nowrap transition-colors ${
                      durationMode === 'custom'
                        ? 'btn-crimson text-white border-transparent'
                        : 'bg-black/30 border-white/12 text-white/80 hover:bg-white/8'
                    }`}
                  >
                    Custom
                  </button>
                  <button
                    type="button"
                    onClick={() => setDurationMode('end_at')}
                    className={`h-11 rounded-2xl text-[13px] font-semibold border cursor-pointer whitespace-nowrap transition-colors ${
                      durationMode === 'end_at'
                        ? 'btn-crimson text-white border-transparent'
                        : 'bg-black/30 border-white/12 text-white/80 hover:bg-white/8'
                    }`}
                  >
                    End at a time
                  </button>
                </div>

                {/* Custom input + Min / Hr / Day */}
                {durationMode === 'custom' && (
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      max={customUnit === 'day' ? 7 : customUnit === 'hr' ? 168 : 10080}
                      value={customValue}
                      onChange={(e) => setCustomValue(e.target.value)}
                      placeholder="30"
                      className="flex-1 min-w-0 h-12 px-4 rounded-2xl bg-black/35 border border-white/14 text-sm font-medium text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400 tabular-nums"
                    />
                    <div className="flex items-center gap-1.5 shrink-0">
                      {(
                        [
                          { id: 'min', label: 'Min' },
                          { id: 'hr', label: 'Hr' },
                          { id: 'day', label: 'Day' },
                        ] as const
                      ).map((unit) => {
                        const active = customUnit === unit.id;
                        return (
                          <button
                            key={unit.id}
                            type="button"
                            onClick={() => setCustomUnit(unit.id)}
                            className={`h-12 px-3.5 rounded-2xl text-[13px] font-semibold border cursor-pointer whitespace-nowrap transition-colors ${
                              active
                                ? 'btn-crimson text-white border-transparent'
                                : 'bg-black/30 border-white/12 text-white/75 hover:bg-white/8'
                            }`}
                          >
                            {unit.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* End at a time */}
                {durationMode === 'end_at' && (
                  <div className="space-y-1.5">
                    <input
                      type="datetime-local"
                      value={endAtLocal}
                      onChange={(e) => setEndAtLocal(e.target.value)}
                      min={toLocalDateTimeInput(Date.now() + 60 * 1000)}
                      max={toLocalDateTimeInput(Date.now() + 7 * 86400 * 1000)}
                      className="w-full h-12 px-4 rounded-2xl bg-black/35 border border-white/14 text-sm text-white focus:outline-none focus:border-rose-400 [color-scheme:dark]"
                    />
                    {(() => {
                      const d = resolveDuration();
                      return d.sec !== null ? (
                        <p className="text-[11.5px] text-white/55 px-1">
                          Ends in {formatDuration(d.sec)}
                        </p>
                      ) : (
                        <p className="text-[11.5px] text-rose-300 px-1">{d.error}</p>
                      );
                    })()}
                  </div>
                )}
              </div>

              {/* Optional note */}
              <div>
                <label className="block text-xs font-medium text-white/65 mb-1.5">
                  Winner note (optional)
                </label>
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Short message shown on the giveaway card"
                  className="w-full h-12 px-4 rounded-2xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                />
              </div>

              {/* Optional banner upload */}
              <div>
                <label className="block text-xs font-medium text-white/65 mb-1.5">
                  Banner image (optional)
                </label>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={handleBannerPick}
                />
                {bannerDataUrl ? (
                  <div className="relative rounded-2xl overflow-hidden border border-white/15">
                    <img
                      src={bannerDataUrl}
                      alt="Giveaway banner preview"
                      className="w-full h-32 object-cover block"
                    />
                    <button
                      type="button"
                      onClick={() => setBannerDataUrl(undefined)}
                      aria-label="Remove banner"
                      className="absolute top-2 right-2 w-8 h-8 rounded-full bg-black/70 text-white flex items-center justify-center cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full h-14 rounded-2xl border border-dashed border-white/22 bg-black/25 hover:bg-white/6 text-xs font-medium text-white/70 flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <ImagePlus className="w-4 h-4" />
                    Upload banner image
                  </button>
                )}
              </div>
            </>
          )}

          {mode === 'giveaway' && step === 2 && (
            <>
              <div className="glass-card rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-white">Must Join Channels</h3>
                    <p className="text-xs text-white/55">
                      Linked by permanent Channel ID so username changes stay safe ({MAX_REQUIRED_CHANNELS} max)
                    </p>
                  </div>
                  <span className="text-xs font-mono text-white/70 tabular-nums">
                    {requiredChannels.length}/{MAX_REQUIRED_CHANNELS}
                  </span>
                </div>

                {eligibleGroups.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {eligibleGroups.map((g) => {
                      const active = requiredChannels.some((c) => resolveRefToId(c) === g.id);
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => handleToggleQuickRequired(g.id)}
                          className={`h-8 px-3 rounded-xl text-xs font-medium border cursor-pointer transition-colors ${
                            active
                              ? 'btn-crimson text-white border-transparent'
                              : 'bg-black/30 border-white/14 text-white/75 hover:bg-white/10'
                          }`}
                        >
                          {g.title}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={reqInput}
                    onChange={(e) => setReqInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddRequiredChannel();
                      }
                    }}
                    placeholder="Channel/Group ID (-100...) or @handle"
                    className="flex-1 h-11 px-4 rounded-xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                  />
                  <button
                    type="button"
                    onClick={handleAddRequiredChannel}
                    disabled={requiredChannels.length >= MAX_REQUIRED_CHANNELS}
                    className="h-11 px-4 rounded-xl btn-crimson text-xs font-semibold text-white cursor-pointer disabled:opacity-45 whitespace-nowrap"
                  >
                    Add
                  </button>
                </div>

                {requiredChannels.length > 0 && (
                  <div className="divide-y divide-white/10 pt-1">
                    {requiredChannels.map((ch) => (
                      <div key={ch} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm text-white font-medium truncate">
                            {formatChatDisplay(ch)}
                          </p>
                          {/^-?\d+$/.test(resolveRefToId(ch)) && (
                            <p className="text-[11px] font-mono text-white/45">
                              ID {resolveRefToId(ch)}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setRequiredChannels((prev) => prev.filter((item) => item !== ch))
                          }
                          aria-label={`Remove ${ch}`}
                          className="w-8 h-8 rounded-lg bg-white/8 hover:bg-rose-500/25 flex items-center justify-center text-white/70 hover:text-white cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Must Complete N Messages */}
              <div className="glass-card rounded-2xl p-4 space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-white">Required Messages</h3>
                  <p className="text-xs text-white/55">
                    Participants must complete these messages in the selected group chat before they can enter (0 to turn off).
                  </p>
                </div>

                <div className="grid grid-cols-5 gap-2">
                  {[0, 2, 5, 10, 20].map((val) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setMinMessages(val)}
                      className={`h-10 rounded-xl text-xs font-semibold border cursor-pointer tabular-nums transition-colors ${
                        minMessages === val
                          ? 'btn-crimson text-white'
                          : 'bg-black/30 border-white/12 text-white/75 hover:bg-white/10'
                      }`}
                    >
                      {val === 0 ? 'Off' : val}
                    </button>
                  ))}
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <span className="text-xs text-white/65">Custom message count</span>
                  <input
                    type="number"
                    min={0}
                    max={500}
                    value={minMessages}
                    onChange={(e) => setMinMessages(Math.max(0, Number(e.target.value) || 0))}
                    className="w-24 h-10 px-3 rounded-xl bg-black/35 border border-white/14 text-sm text-white text-center font-mono tabular-nums focus:outline-none focus:border-rose-400"
                  />
                </div>

                {minMessages > 0 && (
                  <div className="pt-2 border-t border-white/10 space-y-2">
                    <div>
                      <label className="block text-xs font-medium text-white/80">
                        Group chat where messages must be sent
                      </label>
                      <p className="text-[11px] text-white/50">
                        Enter a group ID (-100...) or @group where the bot is present (cannot be a channel).
                      </p>
                    </div>
                    {connectableMessageGroups.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {connectableMessageGroups.map((g) => {
                          const active = resolveRefToId(minMessagesChat) === g.id;
                          return (
                            <button
                              key={g.id}
                              type="button"
                              onClick={() => setMinMessagesChat(g.id)}
                              className={`h-8 px-3 rounded-xl text-xs font-medium border cursor-pointer transition-colors ${
                                active
                                  ? 'btn-crimson text-white border-transparent'
                                  : 'bg-black/30 border-white/14 text-white/75 hover:bg-white/10'
                              }`}
                            >
                              {g.title}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <input
                      type="text"
                      value={minMessagesChat}
                      onChange={(e) => setMinMessagesChat(e.target.value)}
                      placeholder="Group ID (-100...) or @groupchat"
                      className="w-full h-11 px-4 rounded-xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                    />
                  </div>
                )}
              </div>
            </>
          )}

          {mode === 'giveaway' && step === 3 && (
            <>
              <p className="text-xs text-white/60">
                Everyone gets 1 entry after meeting required gates. Each bonus below stacks extra entries on top.
              </p>

              {/* Bonus 1: Join Channels (up to 2) */}
              <div className="glass-card rounded-2xl overflow-hidden">
                <button
                  type="button"
                  onClick={() =>
                    setOpenBonusSection(openBonusSection === 'channels' ? null : 'channels')
                  }
                  className="w-full px-4 py-3.5 flex items-center justify-between gap-3 text-left cursor-pointer"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-white">Join bonus channels</h3>
                    <p className="text-xs text-white/55">
                      +1 entry per channel · {bonusChannels.length}/{MAX_BONUS_CHANNELS} added
                    </p>
                  </div>
                  <ChevronDown
                    className={`w-4 h-4 text-white/60 transition-transform ${
                      openBonusSection === 'channels' ? 'rotate-180' : ''
                    }`}
                  />
                </button>
                {openBonusSection === 'channels' && (
                  <div className="px-4 pb-4 space-y-3 border-t border-white/10 pt-3">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={bonusChInput}
                        onChange={(e) => setBonusChInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddBonusChannel();
                          }
                        }}
                        placeholder="Channel/Group ID (-100...) or @channel"
                        className="flex-1 h-11 px-4 rounded-xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                      />
                      <button
                        type="button"
                        onClick={handleAddBonusChannel}
                        disabled={bonusChannels.length >= MAX_BONUS_CHANNELS}
                        className="h-11 px-4 rounded-xl btn-crimson text-xs font-semibold text-white cursor-pointer disabled:opacity-45"
                      >
                        Add +1
                      </button>
                    </div>
                    {bonusChannels.map((b) => (
                      <div key={b.id || b.handle} className="flex items-center justify-between py-1">
                        <span className="text-sm text-white truncate">
                          {b.handle} <span className="text-white/55 text-xs">· +1 entry</span>
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setBonusChannels((prev) =>
                              prev.filter((item) => (item.id || item.handle) !== (b.id || b.handle))
                            )
                          }
                          aria-label={`Remove ${b.handle}`}
                          className="w-8 h-8 rounded-lg bg-white/8 hover:bg-rose-500/25 flex items-center justify-center text-white/70 cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Bonus 2: Messages Bonus (+1 per N msgs, up to +3 or +5) */}
              <div className="glass-card rounded-2xl overflow-hidden">
                <div className="px-4 py-3.5 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      setOpenBonusSection(openBonusSection === 'messages' ? null : 'messages')
                    }
                    className="flex-1 text-left cursor-pointer"
                  >
                    <h3 className="text-sm font-semibold text-white">Messages bonus</h3>
                    <p className="text-xs text-white/55">
                      {msgBonusEnabled
                        ? `+1 per ${msgPerEntry} messages · max +${msgMaxBonus} entries`
                        : 'Disabled'}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMsgBonusEnabled((v) => !v)}
                    aria-label="Toggle message bonus entries"
                    className={`w-11 h-7 rounded-full border p-0.5 transition-colors cursor-pointer ${
                      msgBonusEnabled
                        ? 'bg-[#c81e4f] border-rose-300/60'
                        : 'bg-white/10 border-white/20'
                    }`}
                  >
                    <span
                      className={`block w-5 h-5 rounded-full bg-white transition-transform ${
                        msgBonusEnabled ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
                {msgBonusEnabled && (
                  <div className="px-4 pb-4 border-t border-white/10 pt-3 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-white/60 mb-1.5">
                          Messages per entry
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={msgPerEntry}
                          onChange={(e) => setMsgPerEntry(Math.max(1, Number(e.target.value) || 1))}
                          className="w-full h-11 px-3 rounded-xl bg-black/35 border border-white/14 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-rose-400"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-white/60 mb-1.5">
                          Max bonus entries
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                          {[3, 5].map((cap) => (
                            <button
                              key={cap}
                              type="button"
                              onClick={() => setMsgMaxBonus(cap)}
                              className={`h-11 rounded-xl text-xs font-semibold border cursor-pointer tabular-nums ${
                                msgMaxBonus === cap
                                  ? 'btn-crimson text-white'
                                  : 'bg-black/30 border-white/12 text-white/75'
                              }`}
                            >
                              +{cap}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                    {minMessages === 0 && (
                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-medium text-white/65">
                          Group chat for message bonus
                        </label>
                        {connectableMessageGroups.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {connectableMessageGroups.map((g) => {
                              const active = resolveRefToId(minMessagesChat) === g.id;
                              return (
                                <button
                                  key={g.id}
                                  type="button"
                                  onClick={() => setMinMessagesChat(g.id)}
                                  className={`h-8 px-3 rounded-xl text-xs font-medium border cursor-pointer transition-colors ${
                                    active
                                      ? 'btn-crimson text-white border-transparent'
                                      : 'bg-black/30 border-white/14 text-white/75 hover:bg-white/10'
                                  }`}
                                >
                                  {g.title}
                                </button>
                              );
                            })}
                          </div>
                        )}
                        <input
                          type="text"
                          value={minMessagesChat}
                          onChange={(e) => setMinMessagesChat(e.target.value)}
                          placeholder="Group ID (-100...) or @groupchat"
                          className="w-full h-11 px-3 rounded-xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Bonus 3: Invite Friends Bonus */}
              <div className="glass-card rounded-2xl overflow-hidden">
                <div className="px-4 py-3.5 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      setOpenBonusSection(openBonusSection === 'invites' ? null : 'invites')
                    }
                    className="flex-1 text-left cursor-pointer"
                  >
                    <h3 className="text-sm font-semibold text-white">Invite friends bonus</h3>
                    <p className="text-xs text-white/55">
                      {invBonusEnabled
                        ? `+1 per friend invited · max +${invMaxBonus} entries`
                        : 'Disabled'}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setInvBonusEnabled((v) => !v)}
                    aria-label="Toggle invite bonus entries"
                    className={`w-11 h-7 rounded-full border p-0.5 transition-colors cursor-pointer ${
                      invBonusEnabled
                        ? 'bg-[#c81e4f] border-rose-300/60'
                        : 'bg-white/10 border-white/20'
                    }`}
                  >
                    <span
                      className={`block w-5 h-5 rounded-full bg-white transition-transform ${
                        invBonusEnabled ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
                {invBonusEnabled && (
                  <div className="px-4 pb-4 border-t border-white/10 pt-3">
                    <label className="block text-[11px] font-medium text-white/60 mb-1.5">
                      Max invite bonus entries
                    </label>
                    <div className="grid grid-cols-3 gap-2">
                      {[3, 5, 10].map((cap) => (
                        <button
                          key={cap}
                          type="button"
                          onClick={() => setInvMaxBonus(cap)}
                          className={`h-11 rounded-xl text-xs font-semibold border cursor-pointer tabular-nums ${
                            invMaxBonus === cap
                              ? 'btn-crimson text-white'
                              : 'bg-black/30 border-white/12 text-white/75'
                          }`}
                        >
                          +{cap} max
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {isReviewStep && (
            <>
              {/* Live Telegram Post Preview */}
              <div className="rounded-3xl bg-[#181014]/90 border border-white/15 overflow-hidden">
                {bannerDataUrl && (
                  <img
                    src={bannerDataUrl}
                    alt="Giveaway banner"
                    className="w-full h-36 object-cover block"
                  />
                )}
                <div className="p-5 space-y-3 text-sm">
                  <p className="text-base font-bold text-white">
                    🎉 {winners > 1 ? `${winners}× ` : ''}
                    {prize} 🎉
                  </p>
                  <p className="text-white/80">
                    <span className="font-semibold text-white">Hosted By:</span>{' '}
                    <span className="text-rose-300">{hostHandle.trim() || profile.username}</span>
                  </p>

                  {mode === 'giveaway' && (
                    <div className="rounded-2xl bg-white/[0.06] border border-white/10 p-3.5 space-y-1 text-[13px] text-white/85">
                      <p className="font-semibold text-white mb-1">To Participate:</p>
                      {requiredChannels.map((ch) => (
                        <p key={ch}>
                          • Join <span className="text-rose-300">{formatChatDisplay(ch)}</span>
                        </p>
                      ))}
                      {minMessages > 0 && (
                        <p>
                          • Send <span className="font-semibold text-white tabular-nums">{minMessages}</span> messages in{' '}
                          <span className="text-rose-300">
                            {minMessagesChat.trim()
                              ? formatChatDisplay(minMessagesChat)
                              : selectedGroup?.handle || '@group'}
                          </span>
                        </p>
                      )}
                      <p>• Tap Participate</p>
                    </div>
                  )}

                  {mode === 'giveaway' &&
                    (bonusChannels.length > 0 || msgBonusEnabled || invBonusEnabled) && (
                      <div className="space-y-1 text-[13px] text-white/80">
                        <p className="font-semibold text-white">Bonus Entries:</p>
                        {bonusChannels.map((b) => (
                          <p key={b.handle}>
                            • +1 entry: Join <span className="text-rose-300">{b.handle}</span>
                          </p>
                        ))}
                        {msgBonusEnabled && (
                          <p>
                            • +1 per {msgPerEntry} messages (max +{msgMaxBonus})
                          </p>
                        )}
                        {invBonusEnabled && (
                          <p>• +1 per friend invited (max +{invMaxBonus})</p>
                        )}
                      </div>
                    )}

                  {note && <p className="text-xs text-white/65 italic">{note}</p>}

                  <div className="pt-1 flex items-center justify-between text-xs text-white/65 tabular-nums">
                    <span>Participants: 0 · Winners: {winners}</span>
                    <span>
                      Ends in {formatDuration(resolveDuration().sec ?? durationSec)}
                    </span>
                  </div>

                  <div className="pt-2">
                    <div className="w-full h-11 rounded-xl bg-white/12 border border-white/15 flex items-center justify-center text-xs font-semibold text-white">
                      {mode === 'giveaway' ? 'Participate' : mode === 'race' ? 'Start Chatting' : 'Join Hold Still'}
                    </div>
                  </div>
                </div>
              </div>

              <div className="space-y-1 text-center">
                <p className="text-xs text-white/55">
                  {winners} {winners === 1 ? 'winner' : 'winners'} ·{' '}
                  {modeLabel} · {selectedGroup?.title}
                </p>
                {mode === 'giveaway' && crossPostIds.length > 0 && (
                  <p className="text-[11.5px] text-rose-200/80">
                    Also posted to:{' '}
                    {crossPostIds
                      .map((id) => otherGroups.find((g) => g.id === id)?.title || id)
                      .join(', ')}
                  </p>
                )}
              </div>
            </>
          )}

          {errorMsg && (
            <p className="text-xs text-rose-200 bg-rose-500/20 border border-rose-400/35 rounded-xl px-3.5 py-2.5">
              {errorMsg}
            </p>
          )}
        </div>

        {/* Sticky footer actions */}
        <div className="px-5 py-4 border-t border-white/10 bg-[#120509]/85 backdrop-blur-md space-y-2.5 shrink-0">
          {isReviewStep && onSendPreviewToDm && (
            <button
              type="button"
              disabled={sendingDm || submitting}
              onClick={handleSendDm}
              className="w-full h-11 px-4 rounded-2xl bg-white/10 hover:bg-white/16 border border-white/16 text-xs font-semibold text-white flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap disabled:opacity-55"
            >
              {sendingDm ? 'Sending preview to DM...' : 'Send preview to bot DM (launch later)'}
            </button>
          )}
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={submitting || sendingDm}
              onClick={() => (step > 1 ? setStep(step - 1) : onClose())}
              className="h-12 px-5 rounded-2xl bg-white/8 hover:bg-white/14 border border-white/14 text-sm font-medium text-white cursor-pointer whitespace-nowrap disabled:opacity-50"
            >
              Back
            </button>
            <button
              type="button"
              disabled={submitting || sendingDm}
              onClick={handleNext}
              className="flex-1 h-12 px-5 rounded-2xl btn-crimson text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              {submitting ? (
                'Launching...'
              ) : isReviewStep ? (
                <>
                  <Check className="w-4 h-4" />
                  Launch {modeLabel}
                </>
              ) : (
                <>
                  Continue
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
