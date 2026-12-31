export interface BotCommandSpec {
  command: string;
  usage: string;
  description: string;
  adminOnly?: boolean;
}

export const BOT_COMMANDS: BotCommandSpec[] = [
  { command: '/start', usage: '/start', description: 'Open @elitemoderationbot free giveaway hub' },
  { command: '/help', usage: '/help', description: 'View free giveaway & daily race guide' },
  { command: '/dailyrace', usage: '/dailyrace', description: 'Group: Top 10 Daily Race PNG card (or inactive status)' },
  { command: '/leaderboard', usage: '/leaderboard', description: 'Group: Top 10 chatters leaderboard PNG card' },
  { command: '/rank', usage: '/rank [@user or reply]', description: 'Group: Individual or tagged Member Rank Card PNG' },
  { command: '/eligibility', usage: '/eligibility', description: 'Group: Minimal PNG card showing messages completed, needed & progress ring' },
  { command: '/airdrop', usage: '/airdrop', description: 'Free timed raffle giveaway (custom prize, timer, must-join & reroll)' },
  { command: '/endairdrop', usage: '/endairdrop', description: 'End your active timed giveaway & draw winners immediately', adminOnly: true },
  { command: '/giveaway', usage: '/giveaway 2m 300 stars', description: 'Start Hold Still or Live Chat Race in a group (DM)', adminOnly: true },
  { command: '/daily', usage: '/daily', description: 'Free 24-hour top-chatter daily race (DM)', adminOnly: true },
  { command: '/endgiveaway', usage: '/endgiveaway', description: 'Stop active live giveaway event (DM)', adminOnly: true },
  { command: '/pickgc', usage: '/pickgc', description: 'Select connected group/channel for giveaways (DM)', adminOnly: true },
  { command: '/cancel', usage: '/cancel', description: 'Cancel active setup wizard' },
  { command: '/dashboard', usage: '/dashboard', description: 'Owner dashboard: Live, Groups, People & History', adminOnly: true },
  { command: '/broadcast', usage: '/broadcast [message]', description: 'Owner: broadcast updates to users or groups', adminOnly: true },
  { command: '/id', usage: '/id', description: 'Get current chat ID or user ID' },
];
