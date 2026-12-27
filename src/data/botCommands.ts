export interface BotCommandSpec {
  command: string;
  usage: string;
  description: string;
  adminOnly?: boolean;
}

export const BOT_COMMANDS: BotCommandSpec[] = [
  { command: '/start', usage: '/start', description: 'Show @elitemoderationbot welcome menu' },
  { command: '/help', usage: '/help', description: 'Open command reference' },
  { command: '/sendgifts', usage: '/sendgifts', description: 'Send Telegram Star gifts (anyone, up to 100⭐)' },
  { command: '/cancel', usage: '/cancel', description: 'Cancel active setup and delete wizard messages' },
  { command: '/dashboard', usage: '/dashboard', description: 'Bot-owner dashboard listing all connected groups', adminOnly: true },
  { command: '/pickgc', usage: '/pickgc', description: 'Select connected group/channel for giveaways (DM)', adminOnly: true },
  { command: '/starvault', usage: '/starvault', description: 'View Star Vault, top chatters & End This Giveaway (DM)', adminOnly: true },
  { command: '/startdaily', usage: '/startdaily', description: 'Guided 1-day giveaway wizard (DM)', adminOnly: true },
  { command: '/giveaway', usage: '/giveaway 2m 300 stars', description: 'Start live hold-the-lead or race event (DM)', adminOnly: true },
  { command: '/endgiveaway', usage: '/endgiveaway', description: 'Stop active live event (DM)', adminOnly: true },
  { command: '/settings', usage: '/settings', description: 'Toggle group protection modules', adminOnly: true },
  { command: '/id', usage: '/id', description: 'Get current chat ID or user ID' },
  { command: '/info', usage: '/info', description: 'Inspect user details and active warnings' },
  { command: '/admins', usage: '/admins', description: 'List group administrators' },
  { command: '/rules', usage: '/rules', description: 'Display group rules' },
  { command: '/summary', usage: '/summary', description: 'Summarize missed chat messages' },
  { command: '/report', usage: '/report [reason]', description: 'Report replied message to admins' },
  { command: '/warn', usage: '/warn [@user|id] [reason]', description: 'Warn member (reply, @user, or ID)', adminOnly: true },
  { command: '/dwarn', usage: '/dwarn [reason]', description: 'Delete replied message and warn member', adminOnly: true },
  { command: '/setwarns', usage: '/setwarns <1-20>', description: 'Set warn limit before ban (group owner only)', adminOnly: true },
  { command: '/warns', usage: '/warns [@user|id]', description: 'Check how many warns a member has' },
  { command: '/resetwarns', usage: '/resetwarns [@user|id]', description: 'Clear active warnings', adminOnly: true },
  { command: '/mute', usage: '/mute [@user|id] [10m|2h] [reason]', description: 'Mute member (reply, @user, or ID)', adminOnly: true },
  { command: '/dmute', usage: '/dmute [10m|2h] [reason]', description: 'Delete replied message and mute member', adminOnly: true },
  { command: '/unmute', usage: '/unmute [@user|id]', description: 'Restore member messaging (reply, @user, or ID)', adminOnly: true },
  { command: '/ban', usage: '/ban [@user|id] [reason]', description: 'Ban member from group (reply, @user, or ID)', adminOnly: true },
  { command: '/unban', usage: '/unban <@user|user_id>', description: 'Revoke ban by @username or user ID', adminOnly: true },
  { command: '/kick', usage: '/kick [@user|id] [reason]', description: 'Kick member without permanent ban', adminOnly: true },
  { command: '/promote', usage: '/promote [@user|id] [title]', description: 'Promote member to admin (optional title)', adminOnly: true },
  { command: '/demote', usage: '/demote [@user|id] [reason]', description: 'Demote admin back to regular member', adminOnly: true },
  { command: '/purge', usage: '/purge', description: 'Delete messages from replied message', adminOnly: true },
  { command: '/antilink', usage: '/antilink on|off', description: 'Toggle URL and invite link blocking', adminOnly: true },
  { command: '/antiflood', usage: '/antiflood on|off', description: 'Toggle flood guard and view limit', adminOnly: true },
  { command: '/setflood', usage: '/setflood <2-100|off>', description: 'Set flood message threshold (e.g. /setflood 10)', adminOnly: true },
  { command: '/antispam', usage: '/antispam on|off', description: 'Toggle repeat/promo/mention detection', adminOnly: true },
  { command: '/antiraid', usage: '/antiraid on|off', description: 'Toggle automatic join-raid lockdown', adminOnly: true },
  { command: '/captcha', usage: '/captcha on|off', description: 'Toggle new-member button verification', adminOnly: true },
  { command: '/lock', usage: '/lock', description: 'Lock group chat for non-admins', adminOnly: true },
  { command: '/unlock', usage: '/unlock', description: 'Unlock chat and clear raid lockdown', adminOnly: true },
  { command: '/filters', usage: '/filters [list|add|remove]', description: 'Manage banned words and phrases', adminOnly: true },
];
