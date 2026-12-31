import { Check, X } from 'lucide-react';
import { WebAppGiveaway } from '../../types/webapp';

interface GiveawayPreviewModalProps {
  giveaway: WebAppGiveaway;
  justLaunched?: boolean;
  onClose: () => void;
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) {
    const h = Math.round(sec / 3600);
    return `${h} hour${h === 1 ? '' : 's'}`;
  }
  const d = Math.round(sec / 86400);
  return `${d} day${d === 1 ? '' : 's'}`;
}

export default function GiveawayPreviewModal({
  giveaway,
  justLaunched = false,
  onClose,
}: GiveawayPreviewModalProps) {
  const modeLabel =
    giveaway.mode === 'giveaway'
      ? 'Giveaway Raffle'
      : giveaway.mode === 'race'
        ? 'Chat Race'
        : 'Hold Still';

  const mechanismNote =
    giveaway.mode === 'giveaway'
      ? 'Weighted raffle draw after timer ends'
      : giveaway.mode === 'race'
        ? `Top ${giveaway.winners} chatter${giveaway.winners === 1 ? '' : 's'} with most messages win`
        : 'Last member to send a message when timer ends wins';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-md p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-t-3xl sm:rounded-3xl crimson-canvas border border-white/15 shadow-2xl p-5 sm:p-6 space-y-4 max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-white truncate">
              {justLaunched ? `${modeLabel} Launched` : 'Exact Post Preview'}
            </h2>
            <p className="text-xs text-white/60 truncate">
              How it appears in {giveaway.groupTitle} ({giveaway.groupHandle})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            className="w-10 h-10 rounded-full bg-white/10 hover:bg-white/16 border border-white/14 flex items-center justify-center text-white/80 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Exact Telegram-style post preview card */}
        <div className="rounded-3xl bg-[#181014]/95 border border-white/15 overflow-hidden">
          {giveaway.bannerDataUrl && (
            <img
              src={giveaway.bannerDataUrl}
              alt="Giveaway banner"
              className="w-full h-36 object-cover block"
            />
          )}
          <div className="p-5 space-y-3 text-sm">
            <p className="text-base font-bold text-white">
              🎉 {giveaway.winners > 1 ? `${giveaway.winners}× ` : ''}
              {giveaway.prize} 🎉
            </p>
            <p className="text-white/80">
              <span className="font-semibold text-white">Hosted By:</span>{' '}
              <span className="text-rose-300">{giveaway.hostHandle}</span>
            </p>

            {giveaway.mode === 'giveaway' ? (
              <>
                <div className="rounded-2xl bg-white/[0.06] border border-white/10 p-3.5 space-y-1 text-[13px] text-white/85">
                  <p className="font-semibold text-white mb-1">To Participate:</p>
                  {giveaway.requiredChannels.map((ch) => (
                    <p key={ch}>
                      • Join <span className="text-rose-300">{ch}</span>
                    </p>
                  ))}
                  {giveaway.minMessages > 0 && (
                    <p>
                      • Send <span className="font-semibold text-white tabular-nums">{giveaway.minMessages}</span>{' '}
                      messages in{' '}
                      <span className="text-rose-300">
                        {giveaway.minMessagesChat || giveaway.groupHandle}
                      </span>
                    </p>
                  )}
                  <p>• Tap Participate</p>
                </div>

                {(giveaway.bonusChannels.length > 0 ||
                  giveaway.messageBonus.enabled ||
                  giveaway.inviteBonus.enabled) && (
                  <div className="space-y-1 text-[13px] text-white/80">
                    <p className="font-semibold text-white">Bonus Entries:</p>
                    {giveaway.bonusChannels.map((b) => (
                      <p key={b.handle}>
                        • +1 entry: Join <span className="text-rose-300">{b.handle}</span>
                      </p>
                    ))}
                    {giveaway.messageBonus.enabled && (
                      <p>
                        • +1 per {giveaway.messageBonus.messagesPerEntry} messages (max +
                        {giveaway.messageBonus.maxBonusEntries})
                      </p>
                    )}
                    {giveaway.inviteBonus.enabled && (
                      <p>• +1 per friend invited (max +{giveaway.inviteBonus.maxBonusEntries})</p>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="rounded-2xl bg-white/[0.06] border border-white/10 p-3.5 text-[13px] text-white/85">
                <p className="font-semibold text-white mb-1">How it works:</p>
                <p>• {mechanismNote}</p>
                <p>• Runs in <span className="text-rose-300">{giveaway.groupHandle}</span></p>
              </div>
            )}

            {giveaway.note && <p className="text-xs text-white/65 italic">{giveaway.note}</p>}

            <div className="pt-1 flex items-center justify-between text-xs text-white/65 tabular-nums">
              <span>
                Participants: {giveaway.participants} · Winners: {giveaway.winners}
              </span>
              <span>Ends in {formatDuration(giveaway.durationSec)}</span>
            </div>

            <div className="pt-2">
              <div className="w-full h-11 rounded-xl bg-white/12 border border-white/15 flex items-center justify-center text-xs font-semibold text-white">
                {giveaway.mode === 'giveaway'
                  ? 'Participate'
                  : giveaway.mode === 'race'
                    ? 'Start Chatting'
                    : 'Hold the Lead'}
              </div>
            </div>
          </div>
        </div>

        <p className="text-[11.5px] text-center text-white/55">
          {mechanismNote}
        </p>

        <button
          type="button"
          onClick={onClose}
          className="w-full h-12 rounded-2xl btn-crimson text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer"
        >
          <Check className="w-4 h-4" />
          Done
        </button>
      </div>
    </div>
  );
}
