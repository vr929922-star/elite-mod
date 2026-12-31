import { useMemo } from 'react';
import { Download, MessageSquarePlus, X } from 'lucide-react';
import { UserProfileState, WebAppGiveaway } from '../../types/webapp';
import { renderEligibilityCardDataUrl } from '../../utils/eligibilityCardPng';

interface EligibilityModalProps {
  giveaway: WebAppGiveaway;
  profile: UserProfileState;
  onClose: () => void;
  onSimulateMessage: (giveawayId: string) => void;
  onToggleRequiredChannel: (giveawayId: string, handle: string) => void;
  onToggleBonusChannel: (giveawayId: string, handle: string) => void;
  onSimulateInvite: (giveawayId: string) => void;
}

export default function EligibilityModal({
  giveaway,
  profile,
  onClose,
  onSimulateMessage,
  onToggleRequiredChannel,
  onToggleBonusChannel,
  onSimulateInvite,
}: EligibilityModalProps) {
  const joinedReqCount = giveaway.requiredChannels.filter((ch) =>
    giveaway.userJoinedChannels.includes(ch.toLowerCase())
  ).length;
  const joinedBonusChCount = giveaway.bonusChannels.filter((b) =>
    giveaway.userJoinedBonusChannels.includes(b.handle.toLowerCase())
  ).length;
  const msgBonusEarned = giveaway.messageBonus.enabled
    ? Math.min(
        giveaway.messageBonus.maxBonusEntries,
        Math.floor(giveaway.userMessagesCompleted / Math.max(1, giveaway.messageBonus.messagesPerEntry))
      )
    : 0;
  const invBonusEarned = giveaway.inviteBonus.enabled
    ? Math.min(giveaway.inviteBonus.maxBonusEntries, giveaway.userInvitesCompleted)
    : 0;

  const pngUrl = useMemo(
    () =>
      renderEligibilityCardDataUrl({
        userName: profile.firstName,
        userHandle: profile.username,
        groupHandle: giveaway.groupHandle,
        groupTitle: giveaway.groupTitle,
        prizeLabel: giveaway.prize,
        messagesCompleted: giveaway.userMessagesCompleted,
        messagesRequired: giveaway.minMessages,
        joinedRequiredCount: joinedReqCount,
        totalRequiredCount: giveaway.requiredChannels.length,
        bonusChannelEntries: joinedBonusChCount,
        maxBonusChannelEntries: giveaway.bonusChannels.length,
        bonusMessageEntries: msgBonusEarned,
        maxBonusMessageEntries: giveaway.messageBonus.enabled
          ? giveaway.messageBonus.maxBonusEntries
          : 0,
        bonusInviteEntries: invBonusEarned,
        maxBonusInviteEntries: giveaway.inviteBonus.enabled
          ? giveaway.inviteBonus.maxBonusEntries
          : 0,
        avatarInitials: profile.firstName.slice(0, 2).toUpperCase(),
      }),
    [
      profile.firstName,
      profile.username,
      giveaway,
      joinedReqCount,
      joinedBonusChCount,
      msgBonusEarned,
      invBonusEarned,
    ]
  );

  const handleDownload = () => {
    if (!pngUrl) return;
    const link = document.createElement('a');
    link.href = pngUrl;
    link.download = `eligibility-${giveaway.id}.png`;
    link.click();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-md p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl rounded-t-3xl sm:rounded-3xl glass-card p-5 sm:p-6 max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-white truncate">/eligibility Card</h2>
            <p className="text-xs text-white/60 truncate">
              PNG card preview · {giveaway.prize}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleDownload}
              className="h-10 px-4 rounded-xl bg-white/10 hover:bg-white/16 border border-white/15 text-xs font-medium text-white flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-4 h-4" />
              Save PNG
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close eligibility card"
              className="w-10 h-10 rounded-xl bg-white/10 hover:bg-white/16 border border-white/15 text-white/80 flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* PNG Card Version ONLY */}
        <div className="rounded-2xl overflow-hidden border border-white/15 bg-[#13070b]">
          {pngUrl && (
            <img
              src={pngUrl}
              alt={`Eligibility card for ${giveaway.prize}`}
              referrerPolicy="no-referrer"
              className="w-full h-auto block"
            />
          )}
        </div>

        {/* Minimal interactive test controls to update card progress live */}
        <div className="mt-4 pt-4 border-t border-white/10 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onSimulateMessage(giveaway.id)}
              className="h-10 px-4 rounded-xl btn-crimson text-xs font-semibold text-white flex items-center gap-2 cursor-pointer whitespace-nowrap"
            >
              <MessageSquarePlus className="w-4 h-4" />
              Send +1 message
            </button>
            {giveaway.inviteBonus.enabled && (
              <button
                type="button"
                onClick={() => onSimulateInvite(giveaway.id)}
                className="h-10 px-4 rounded-xl bg-white/10 hover:bg-white/16 border border-white/15 text-xs font-medium text-white cursor-pointer whitespace-nowrap"
              >
                +1 Invite ({giveaway.userInvitesCompleted}/{giveaway.inviteBonus.maxBonusEntries})
              </button>
            )}
          </div>

          {(giveaway.requiredChannels.length > 0 || giveaway.bonusChannels.length > 0) && (
            <div className="flex flex-wrap gap-2">
              {giveaway.requiredChannels.map((ch) => {
                const joined = giveaway.userJoinedChannels.includes(ch.toLowerCase());
                return (
                  <button
                    key={`req-${ch}`}
                    type="button"
                    onClick={() => onToggleRequiredChannel(giveaway.id, ch)}
                    className={`h-9 px-3 rounded-xl text-xs font-medium border cursor-pointer whitespace-nowrap transition-colors ${
                      joined
                        ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-100'
                        : 'bg-white/5 border-white/15 text-white/75 hover:bg-white/10'
                    }`}
                  >
                    {joined ? `Joined ${ch}` : `Join ${ch}`}
                  </button>
                );
              })}
              {giveaway.bonusChannels.map((b) => {
                const joined = giveaway.userJoinedBonusChannels.includes(b.handle.toLowerCase());
                return (
                  <button
                    key={`bon-${b.handle}`}
                    type="button"
                    onClick={() => onToggleBonusChannel(giveaway.id, b.handle)}
                    className={`h-9 px-3 rounded-xl text-xs font-medium border cursor-pointer whitespace-nowrap transition-colors ${
                      joined
                        ? 'bg-rose-500/25 border-rose-400/50 text-rose-100'
                        : 'bg-white/5 border-white/15 text-white/75 hover:bg-white/10'
                    }`}
                  >
                    {joined ? `Bonus ${b.handle} (+1)` : `Bonus: ${b.handle}`}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
