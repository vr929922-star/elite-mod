import { useEffect, useMemo, useState } from 'react';
import { Download, RefreshCw, X } from 'lucide-react';
import { UserProfileState, WebAppGiveaway } from '../../types/webapp';
import { renderEligibilityCardDataUrl } from '../../utils/eligibilityCardPng';

interface EligibilityModalProps {
  giveaway: WebAppGiveaway;
  profile: UserProfileState;
  serverPngUrl?: string;
  onRefresh?: () => void;
  onClose: () => void;
}

export default function EligibilityModal({
  giveaway,
  profile,
  serverPngUrl,
  onRefresh,
  onClose,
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

  const fallbackPngUrl = useMemo(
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

  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [serverPngUrl]);

  const pngUrl = !imgFailed && serverPngUrl ? serverPngUrl : fallbackPngUrl;

  const handleDownload = async () => {
    if (!pngUrl) return;
    try {
      const link = document.createElement('a');
      link.href = pngUrl;
      link.download = `eligibility-${giveaway.id}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch {
      // Fallback safely ignored in restricted WebViews
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-md p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl rounded-t-3xl sm:rounded-3xl glass-card p-5 sm:p-6 max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-white truncate">/eligibility Card</h2>
            <p className="text-xs text-white/60 truncate">{giveaway.prize}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                aria-label="Refresh eligibility"
                className="w-10 h-10 rounded-xl bg-white/10 hover:bg-white/16 border border-white/15 text-white/85 flex items-center justify-center cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={handleDownload}
              className="h-10 px-4 rounded-xl btn-crimson text-xs font-semibold text-white flex items-center gap-2 cursor-pointer whitespace-nowrap"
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

        <div className="rounded-2xl overflow-hidden border border-white/15 bg-[#1d0911]">
          {pngUrl && (
            <img
              src={pngUrl}
              alt={`Eligibility card for ${giveaway.prize}`}
              onError={() => {
                if (!imgFailed) setImgFailed(true);
              }}
              referrerPolicy="no-referrer"
              className="w-full h-auto block"
            />
          )}
        </div>
      </div>
    </div>
  );
}
