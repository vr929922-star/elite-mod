import { useEffect, useState } from 'react';

// In-memory avatar cache per session so repeated renders don't re-fetch photos
const avatarCache = new Map<string, string | null>();

interface ChatAvatarProps {
  chatId: string;
  initials: string;
  initData?: string;
  sizeClass?: string;
  active?: boolean;
}

export default function ChatAvatar({
  chatId,
  initials,
  initData,
  sizeClass = 'w-11 h-11 text-xs',
  active = false,
}: ChatAvatarProps) {
  const [src, setSrc] = useState<string | null>(() => avatarCache.get(chatId) ?? null);

  useEffect(() => {
    if (!initData || !chatId) return;
    if (avatarCache.has(chatId)) {
      setSrc(avatarCache.get(chatId) ?? null);
      return;
    }
    let cancelled = false;
    fetch(`/api/chat-avatar/${encodeURIComponent(chatId)}`, {
      headers: { 'X-Telegram-Init-Data': initData },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob) {
          avatarCache.set(chatId, null);
          return;
        }
        const url = URL.createObjectURL(blob);
        avatarCache.set(chatId, url);
        if (!cancelled) setSrc(url);
      })
      .catch(() => {
        avatarCache.set(chatId, null);
      });
    return () => {
      cancelled = true;
    };
  }, [chatId, initData]);

  if (src) {
    return (
      <img
        src={src}
        alt=""
        className={`${sizeClass} rounded-full object-cover border border-white/15 shrink-0`}
      />
    );
  }

  return (
    <div
      className={`${sizeClass} rounded-full flex items-center justify-center font-bold shrink-0 ${
        active
          ? 'bg-rose-500 text-white'
          : 'bg-white/12 border border-white/16 text-white'
      }`}
    >
      {initials}
    </div>
  );
}
