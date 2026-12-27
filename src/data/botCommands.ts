export interface BotCommandSpec {
  command: string;
  usage: string;
  description: string;
  adminOnly?: boolean;
}

export const BOT_COMMANDS: BotCommandSpec[] = [
  { command: '/start', usage: '/start', description: 'Show @elitemoderationbot welcome menu' },
  { command: '/help', usage: '/help', description: 'Open interactive command reference' },
  { command: '/dashboard', usage: '/dashboard', description: 'Bot-owner dashboard listing all connected groups', adminOnly: true },
  { command: '/pickgc', usage: '/pickgc', description: 'Select which group you own for giveaways (DM only)', adminOnly: true },
  { command: '/giveaway', usage: '/giveaway 2m 300 stars', description: 'Start a live hold-the-lead event (DM only, owner)', adminOnly: true },
  { command: '/endgiveaway', usage: '/endgiveaway', description: 'Stop the active giveaway event (DM only, owner)', adminOnly: true },
  { command: '/fundstars', usage: '/fundstars <amount>', description: 'Deposit any amount of Stars into vault (DM only, owner)', adminOnly: true },
  { command: '/starvault', usage: '/starvault', description: 'View stored Stars, daily gifts & top chatters (DM only)', adminOnly: true },
  { command: '/startdaily', usage: '/startdaily', description: 'Guided 1-day giveaway wizard: winners → gift → comment → deposit (DM)', adminOnly: true },
  { command: '/dailygiveaway', usage: '/dailygiveaway 1-20 teddy [msg]', description: 'Quick 1-day top-chatter giveaway, max 100⭐ (DM only)', adminOnly: true },
  { command: '/setgiftmsg', usage: '/setgiftmsg <text|none>', description: 'Set or clear delivered gift message (DM only, owner)', adminOnly: true },
  { command: '/enddaily', usage: '/enddaily', description: 'Deliver daily top-chatter gifts now & stop (DM only)', adminOnly: true },
  { command: '/canceldaily', usage: '/canceldaily', description: 'Cancel active 1-day top-chatter giveaway (DM only)', adminOnly: true },
  { command: '/settings', usage: '/settings', description: 'Toggle group protection modules', adminOnly: true },
  { command: '/id', usage: '/id', description: 'Get current chat ID or replied user ID' },
  { command: '/info', usage: '/info', description: 'Inspect user details and active warnings' },
  { command: '/admins', usage: '/admins', description: 'List group administrators' },
  { command: '/rules', usage: '/rules', description: 'Display group rules' },
  { command: '/summary', usage: '/summary', description: 'Summarize chat since you were last online' },
  { command: '/report', usage: '/report [reason]', description: 'Report replied message to admins' },
  { command: '/warn', usage: '/warn [reason]', description: 'Issue a warning to replied member', adminOnly: true },
  { command: '/setwarns', usage: '/setwarns <3|6>', description: 'Set warn limit before ban (group owner only)', adminOnly: true },
  { command: '/warnings', usage: '/warnings', description: 'List active warnings for a member' },
  { command: '/resetwarns', usage: '/resetwarns', description: 'Clear all active warnings', adminOnly: true },
  { command: '/mute', usage: '/mute [10m|2h] [reason]', description: 'Restrict member messaging', adminOnly: true },
  { command: '/unmute', usage: '/unmute', description: 'Restore member messaging', adminOnly: true },
  { command: '/ban', usage: '/ban [reason]', description: 'Ban replied member from group', adminOnly: true },
  { command: '/unban', usage: '/unban <user_id>', description: 'Revoke ban by numeric user ID', adminOnly: true },
  { command: '/kick', usage: '/kick [reason]', description: 'Remove member without permanent ban', adminOnly: true },
  { command: '/purge', usage: '/purge', description: 'Delete messages from replied message', adminOnly: true },
  { command: '/antilink', usage: '/antilink on|off', description: 'Toggle URL and invite link blocking', adminOnly: true },
  { command: '/antiflood', usage: '/antiflood on|off', description: 'Toggle flood guard and view current limit', adminOnly: true },
  { command: '/setflood', usage: '/setflood <2-100|off>', description: 'Set flood message threshold before muting (e.g. /setflood 10)', adminOnly: true },
  { command: '/antispam', usage: '/antispam on|off', description: 'Toggle repeat/promo/mention detection', adminOnly: true },
  { command: '/antiraid', usage: '/antiraid on|off', description: 'Toggle automatic join-raid lockdown', adminOnly: true },
  { command: '/captcha', usage: '/captcha on|off', description: 'Toggle new-member button verification', adminOnly: true },
  { command: '/englishonly', usage: '/englishonly on|off', description: 'Delete non-English text and post anonymous warn', adminOnly: true },
  { command: '/lock', usage: '/lock', description: 'Lock group chat for non-admins', adminOnly: true },
  { command: '/unlock', usage: '/unlock', description: 'Unlock chat and clear raid lockdown', adminOnly: true },
  { command: '/filters', usage: '/filters [list|add|remove]', description: 'Manage banned words and phrases', adminOnly: true },
];
