export interface BotCommandSpec {
  command: string;
  usage: string;
  description: string;
  adminOnly?: boolean;
}

export const BOT_COMMANDS: BotCommandSpec[] = [
  { command: '/start', usage: '/start', description: 'Open @elitemoderationbot gifting & giveaway hub' },
  { command: '/help', usage: '/help', description: 'View gifting & giveaway command guide' },
  { command: '/dailyrace', usage: '/dailyrace', description: 'Group: Top 10 Daily Race PNG card (or inactive status)' },
  { command: '/leaderboard', usage: '/leaderboard', description: 'Group: Top 10 chatters leaderboard PNG card' },
  { command: '/rank', usage: '/rank [@user or reply]', description: 'Group: Individual or tagged Member Rank Card PNG' },
  { command: '/sendgifts', usage: '/sendgifts', description: 'Send Telegram Star gifts (anyone, up to 100⭐)' },
  { command: '/airdrop', usage: '/airdrop', description: 'Timed raffle gift airdrop (custom timer, host name & 30s live entries)' },
  { command: '/giveaway', usage: '/giveaway 2m 300 stars', description: 'Start Hold Still or Live Chat Race in a group (DM)', adminOnly: true },
  { command: '/daily', usage: '/daily', description: '24-hour top-chatter daily race & Star Vault (DM)', adminOnly: true },
  { command: '/endgiveaway', usage: '/endgiveaway', description: 'Stop active live giveaway event (DM)', adminOnly: true },
  { command: '/pickgc', usage: '/pickgc', description: 'Select connected group/channel for giveaways (DM)', adminOnly: true },
  { command: '/cancel', usage: '/cancel', description: 'Cancel active setup & clear payment prompt' },
  { command: '/dashboard', usage: '/dashboard', description: 'Owner dashboard: Live, Groups, People & Payments', adminOnly: true },
  { command: '/broadcast', usage: '/broadcast [message]', description: 'Owner: broadcast updates to users or groups', adminOnly: true },
  { command: '/id', usage: '/id', description: 'Get current chat ID or user ID' },
];
