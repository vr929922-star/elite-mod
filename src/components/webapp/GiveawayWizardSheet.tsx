import { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ImagePlus,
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

interface GiveawayWizardSheetProps {
  initialMode: GiveawayMode;
  supportedModes?: GiveawayMode[];
  initialGroupId?: string;
  groups: ManagedGroup[];
  profile: UserProfileState;
  onClose: () => void;
  onCreate: (giveaway: WebAppGiveaway) => Promise<boolean> | void;
}

const DURATION_PRESETS = [
  { label: '15m', sec: 900 },
  { label: '1 hour', sec: 3600 },
  { label: '1 day', sec: 86400 },
  { label: '1 week', sec: 604800 },
];

const MAX_REQUIRED_CHANNELS = 5;
const MAX_BONUS_CHANNELS = 2;

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) return `${Math.round(sec / 3600)} hour${Math.round(sec / 3600) === 1 ? '' : 's'}`;
  const days = Math.round(sec / 86400);
  return `${days} day${days === 1 ? '' : 's'}`;
}

function normalizeHandle(raw: string): string {
  const clean = raw.trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^t\.me\//i, '').split(/[/?]/)[0].trim();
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
  onClose,
  onCreate,
}: GiveawayWizardSheetProps) {
  const [mode, setMode] = useState<GiveawayMode>(initialMode);
  const [step, setStep] = useState<number>(1);
  const [groupId, setGroupId] = useState<string>(initialGroupId || groups[0]?.id || '');
  const [prize, setPrize] = useState<string>(
    initialMode === 'race'
      ? '500 Stars Sprint'
      : initialMode === 'still'
        ? '250 Stars Hold Still'
        : '250 Stars Giveaway'
  );
  const [winners, setWinners] = useState<number>(initialMode === 'race' ? 3 : 1);
  const [hostHandle, setHostHandle] = useState<string>(profile.username || '@host');
  const [note, setNote] = useState<string>('');
  const [durationSec, setDurationSec] = useState<number>(
    initialMode === 'still' ? 600 : initialMode === 'race' ? 1800 : 3600
  );
  const [customMinutes, setCustomMinutes] = useState<string>('');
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
  const [reqInput, setReqInput] = useState<string>('');
  const [requiredChannels, setRequiredChannels] = useState<string[]>(
    selectedGroup ? [selectedGroup.handle] : []
  );
  const [minMessages, setMinMessages] = useState<number>(initialMode === 'giveaway' ? 5 : 0);

  // Bonus Entries (Step 3 for Giveaway)
  const [bonusChInput, setBonusChInput] = useState<string>('');
  const [bonusChannels, setBonusChannels] = useState<BonusChannelEntry[]>([]);
  const [msgBonusEnabled, setMsgBonusEnabled] = useState<boolean>(initialMode === 'giveaway');
  const [msgPerEntry, setMsgPerEntry] = useState<number>(5);
  const [msgMaxBonus, setMsgMaxBonus] = useState<number>(3);
  const [invBonusEnabled, setInvBonusEnabled] = useState<boolean>(initialMode === 'giveaway');
  const [invMaxBonus, setInvMaxBonus] = useState<number>(5);
  const [openBonusSection, setOpenBonusSection] = useState<'channels' | 'messages' | 'invites' | null>('channels');
  const [groupPickerOpen, setGroupPickerOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const totalSteps = mode === 'giveaway' ? 4 : 2;
  const isReviewStep = step === totalSteps;

  const handleAddRequiredChannel = () => {
    setErrorMsg('');
    const tokens = reqInput
      .split(/[\s,;]+/)
      .map(normalizeHandle)
      .filter(Boolean);
    if (tokens.length === 0) return;
    const next = [...requiredChannels];
    const seen = new Set(next.map((c) => c.toLowerCase()));
    for (const tok of tokens) {
      if (next.length >= MAX_REQUIRED_CHANNELS) break;
      if (seen.has(tok.toLowerCase())) continue;
      seen.add(tok.toLowerCase());
      next.push(tok);
    }
    setRequiredChannels(next);
    // Automatically strip any bonus channel that became a required gate
    setBonusChannels((prev) => prev.filter((b) => !seen.has(b.handle.toLowerCase())));
    setReqInput('');
  };

  const handleAddBonusChannel = () => {
    setErrorMsg('');
    const norm = normalizeHandle(bonusChInput);
    if (!norm) return;
    if (bonusChannels.length >= MAX_BONUS_CHANNELS) {
      setErrorMsg(`Up to ${MAX_BONUS_CHANNELS} bonus channels allowed.`);
      return;
    }
    const reqSet = new Set(requiredChannels.map((c) => c.toLowerCase()));
    if (reqSet.has(norm.toLowerCase())) {
      setErrorMsg(`${norm} is already a required Must-Join channel.`);
      return;
    }
    if (bonusChannels.some((b) => b.handle.toLowerCase() === norm.toLowerCase())) {
      setErrorMsg(`${norm} is already added as a bonus channel.`);
      return;
    }
    setBonusChannels([...bonusChannels, { handle: norm, entries: 1 }]);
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
    }
    if (mode === 'giveaway' && step === 2) {
      // Auto-add any pending handle the user typed without pressing "Add"
      let effectiveReq = requiredChannels;
      if (reqInput.trim()) {
        const tokens = reqInput.split(/[\s,;]+/).map(normalizeHandle).filter(Boolean);
        if (tokens.length > 0) {
          const next = [...requiredChannels];
          const seen = new Set(next.map((c) => c.toLowerCase()));
          for (const tok of tokens) {
            if (next.length >= MAX_REQUIRED_CHANNELS) break;
            if (seen.has(tok.toLowerCase())) continue;
            seen.add(tok.toLowerCase());
            next.push(tok);
          }
          effectiveReq = next;
          setRequiredChannels(next);
          setBonusChannels((prev) => prev.filter((b) => !seen.has(b.handle.toLowerCase())));
          setReqInput('');
        }
      }
      if (effectiveReq.length === 0) {
        setErrorMsg('Add at least one required channel or group.');
        return;
      }
    }
    if (step < totalSteps) {
      setStep((prev) => prev + 1);
      return;
    }
    if (!selectedGroup) {
      setErrorMsg('Select a valid target group first.');
      return;
    }
    const now = Date.now();
    const customSec = Number(customMinutes) > 0 ? Math.round(Number(customMinutes) * 60) : 0;
    const finalDur = customSec > 0 ? Math.min(604800, Math.max(60, customSec)) : durationSec;
    const finalReq =
      mode === 'giveaway'
        ? requiredChannels
        : [selectedGroup.handle];
    const reqSet = new Set(finalReq.map((c) => c.toLowerCase()));
    const cleanBonusCh =
      mode === 'giveaway'
        ? bonusChannels.filter((b) => !reqSet.has(b.handle.toLowerCase())).slice(0, MAX_BONUS_CHANNELS)
        : [];

    setSubmitting(true);
    try {
      await onCreate({
        id: `gw-${now.toString(36)}`,
        mode,
        groupId: selectedGroup.id,
        groupTitle: selectedGroup.title,
        groupHandle: selectedGroup.handle,
        prize: prize.trim(),
        winners: Math.max(1, winners),
        hostHandle: hostHandle.trim() || profile.username,
        note: note.trim(),
        durationSec: finalDur,
        endsAt: now + finalDur * 1000,
        createdAt: now,
        status: 'active',
        bannerDataUrl,
        requiredChannels: finalReq,
        minMessages: mode === 'giveaway' ? Math.max(0, minMessages) : 0,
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
      });
    } finally {
      setSubmitting(false);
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
                    <div className="w-9 h-9 rounded-full bg-rose-500/20 border border-rose-300/25 flex items-center justify-center text-[11px] font-bold text-rose-100 shrink-0">
                      {selectedGroup?.initials || 'G'}
                    </div>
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
                            if (requiredChannels.length <= 1) {
                              setRequiredChannels([g.handle]);
                            }
                            setGroupPickerOpen(false);
                          }}
                          className={`w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left cursor-pointer transition-colors ${
                            active ? 'bg-rose-500/20' : 'hover:bg-white/6'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div
                              className={`w-9 h-9 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 ${
                                active
                                  ? 'bg-rose-500 text-white'
                                  : 'bg-white/10 border border-white/14 text-white/85'
                              }`}
                            >
                              {g.initials}
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-white truncate">
                                {g.title}
                              </p>
                              <p className="text-[11.5px] text-white/55 truncate">
                                {g.handle} · {g.role}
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
                  placeholder="@yourhandle"
                  className="w-full h-12 px-4 rounded-2xl bg-black/35 border border-white/14 text-sm text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400"
                />
              </div>

              {/* Duration */}
              <div>
                <label className="block text-xs font-medium text-white/65 mb-1.5">Duration</label>
                <div className="grid grid-cols-4 gap-2">
                  {DURATION_PRESETS.map((preset) => {
                    const active = !customMinutes && durationSec === preset.sec;
                    return (
                      <button
                        key={preset.sec}
                        type="button"
                        onClick={() => {
                          setCustomMinutes('');
                          setDurationSec(preset.sec);
                        }}
                        className={`h-11 rounded-2xl text-xs font-semibold border cursor-pointer whitespace-nowrap transition-colors ${
                          active
                            ? 'btn-crimson text-white'
                            : 'bg-black/30 border-white/12 text-white/75 hover:bg-white/10'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={customMinutes}
                  onChange={(e) => setCustomMinutes(e.target.value)}
                  placeholder="Custom duration in minutes (optional)"
                  className="w-full h-11 mt-2 px-4 rounded-2xl bg-black/30 border border-white/12 text-xs text-white placeholder:text-white/35 focus:outline-none focus:border-rose-400 tabular-nums"
                />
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
                      Up to {MAX_REQUIRED_CHANNELS} channels or groups required to enter
                    </p>
                  </div>
                  <span className="text-xs font-mono text-white/70 tabular-nums">
                    {requiredChannels.length}/{MAX_REQUIRED_CHANNELS}
                  </span>
                </div>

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
                    placeholder="@channel1 @channel2"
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
                        <span className="text-sm text-white font-medium truncate">{ch}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setRequiredChannels((prev) => prev.filter((item) => item !== ch))
                          }
                          aria-label={`Remove ${ch}`}
                          className="w-8 h-8 rounded-lg bg-white/8 hover:bg-rose-500/25 flex items-center justify-center text-white/70 hover:text-white cursor-pointer"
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
                    Participants must send this many messages in {selectedGroup?.handle || 'the group'} after joining to qualify (0 to turn off).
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
                        placeholder="@bonuschannel"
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
                      <div key={b.handle} className="flex items-center justify-between py-1">
                        <span className="text-sm text-white">
                          {b.handle} <span className="text-white/55 text-xs">· +1 entry</span>
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setBonusChannels((prev) =>
                              prev.filter((item) => item.handle !== b.handle)
                            )
                          }
                          aria-label={`Remove ${b.handle}`}
                          className="w-8 h-8 rounded-lg bg-white/8 hover:bg-rose-500/25 flex items-center justify-center text-white/70 cursor-pointer"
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
                  <div className="px-4 pb-4 border-t border-white/10 pt-3 grid grid-cols-2 gap-3">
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
                    {winners > 1 ? `${winners}× ` : ''}
                    {prize}
                  </p>
                  <p className="text-white/80">
                    <span className="font-semibold text-white">Hosted By:</span>{' '}
                    <span className="text-rose-300">{hostHandle}</span>
                  </p>

                  {mode === 'giveaway' && (
                    <div className="rounded-2xl bg-white/[0.06] border border-white/10 p-3.5 space-y-1 text-[13px] text-white/85">
                      <p className="font-semibold text-white mb-1">To Participate:</p>
                      {requiredChannels.map((ch) => (
                        <p key={ch}>
                          • Join <span className="text-rose-300">{ch}</span>
                        </p>
                      ))}
                      {minMessages > 0 && (
                        <p>
                          • Send <span className="font-semibold text-white tabular-nums">{minMessages}</span> messages in{' '}
                          <span className="text-rose-300">{selectedGroup?.handle || '@group'}</span>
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
                      Ends in{' '}
                      {Number(customMinutes) > 0
                        ? formatDuration(Number(customMinutes) * 60)
                        : formatDuration(durationSec)}
                    </span>
                  </div>

                  <div className="pt-2">
                    <div className="w-full h-11 rounded-xl bg-white/12 border border-white/15 flex items-center justify-center text-xs font-semibold text-white">
                      {mode === 'giveaway' ? 'Participate' : mode === 'race' ? 'Start Chatting' : 'Join Hold Still'}
                    </div>
                  </div>
                </div>
              </div>

              <p className="text-xs text-center text-white/55">
                {winners} {winners === 1 ? 'winner' : 'winners'} ·{' '}
                {modeLabel} · {selectedGroup?.title}
              </p>
            </>
          )}

          {errorMsg && (
            <p className="text-xs text-rose-200 bg-rose-500/20 border border-rose-400/35 rounded-xl px-3.5 py-2.5">
              {errorMsg}
            </p>
          )}
        </div>

        {/* Sticky footer actions */}
        <div className="px-5 py-4 border-t border-white/10 bg-[#120509]/85 backdrop-blur-md flex items-center gap-3 shrink-0">
          <button
            type="button"
            disabled={submitting}
            onClick={() => (step > 1 ? setStep(step - 1) : onClose())}
            className="h-12 px-5 rounded-2xl bg-white/8 hover:bg-white/14 border border-white/14 text-sm font-medium text-white cursor-pointer whitespace-nowrap disabled:opacity-50"
          >
            Back
          </button>
          <button
            type="button"
            disabled={submitting}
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
  );
}
