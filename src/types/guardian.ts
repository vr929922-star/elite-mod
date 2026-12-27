export type NavView =
  | 'overview'
  | 'sandbox'
  | 'settings'
  | 'database'
  | 'code'
  | 'tests'
  | 'deploy';

export type PunishmentAction = 'warn' | 'mute' | 'kick' | 'ban' | 'delete';

export type UserRole = 'owner' | 'admin' | 'trusted' | 'member';

export interface SimUser {
  id: number;
  username: string;
  firstName: string;
  role: UserRole;
  isBot?: boolean;
}

export interface GroupSettings {
  groupId: number;
  groupTitle: string;
  groupUsername: string;
  memberCount: number;
  logChannelId: string;
  antiLinkEnabled: boolean;
  antiLinkAction: PunishmentAction;
  antiSpamEnabled: boolean;
  antiSpamRepeatThreshold: number;
  antiSpamMaxMentions: number;
  antiSpamAction: PunishmentAction;
  antiFloodEnabled: boolean;
  antiFloodLimit: number;
  antiFloodWindowSec: number;
  antiFloodAction: PunishmentAction;
  antiRaidEnabled: boolean;
  antiRaidJoinThreshold: number;
  antiRaidWindowSec: number;
  antiRaidLockdownMinutes: number;
  antiRaidEnableCaptcha: boolean;
  summaryCooldownSec: number;
  lockdownActive: boolean;
  lockdownUntil: number | null;
  chatLocked: boolean;
  captchaEnabled: boolean;
  captchaTimeoutSec: number;
  warnThreshold: number;
  warnExpiryHours: number;
  warnOverflowAction: PunishmentAction;
  muteDurationMinutes: number;
  welcomeEnabled: boolean;
  welcomeMessage: string;
  goodbyeEnabled: boolean;
  goodbyeMessage: string;
  rulesText: string;
  allowedDomains: string[];
  wordFilters: { word: string; action: PunishmentAction }[];
}

export interface WarningRecord {
  id: number;
  groupId: number;
  userId: number;
  reason: string;
  issuedBy: number;
  issuedAt: number;
  expiresAt: number;
}

export interface ActiveRestriction {
  groupId: number;
  userId: number;
  type: 'mute' | 'ban';
  reason: string;
  until: number | null;
}

export interface CaptchaSession {
  id: string;
  groupId: number;
  userId: number;
  username: string;
  token: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'verified' | 'expired';
}

export interface ModerationLogEntry {
  id: number;
  groupId: number;
  userId: number;
  username: string | null;
  action: string;
  reason: string;
  adminId: number;
  adminLabel: string;
  timestamp: number;
}

export interface ChatMessage {
  id: number;
  groupId: number;
  senderId: number;
  senderName: string;
  senderUsername: string;
  senderRole: UserRole | 'bot';
  text: string;
  timestamp: number;
  deleted?: boolean;
  deletedReason?: string;
  replyToId?: number;
  imageUrl?: string;
  eventBannerId?: string;
  inlineButtons?: {
    label: string;
    callbackData: string;
    style?: 'default' | 'danger';
  }[][];
}

export interface GiveawayEvent {
  id: string;
  groupId: number;
  mode?: 'still' | 'race';
  prize: string;
  holdDurationSec: number;
  endsAt: number;
  leaderId: number | null;
  leaderUsername: string | null;
  startedBy: number;
  bannerMsgId: number;
  pinned?: boolean;
  active: boolean;
  raceCounts?: Record<number, { username: string | null; firstName: string; count: number }>;
}

export interface DailyGiveawayConfig {
  groupId: number;
  enabled: boolean;
  topN: number;
  giftLabel: string;
  giftCostStars: number;
  comment: string;
  configuredBy: number;
  lastPayoutDay: string | null;
}

export interface RepoFile {
  path: string;
  language: 'python' | 'sql' | 'yaml' | 'dockerfile' | 'ini' | 'markdown' | 'env' | 'txt' | 'systemd';
  category:
    | 'Root'
    | 'Handlers'
    | 'Modules'
    | 'Database'
    | 'Middlewares'
    | 'Services & Utils'
    | 'Tests'
    | 'Deployment';
  summary: string;
  content: string;
}

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
  pk?: boolean;
  fk?: string;
  defaultValue?: string;
  note: string;
}

export interface SchemaTable {
  name: string;
  description: string;
  columns: SchemaColumn[];
  indexes: string[];
  modelFile: string;
}

export interface TestCaseResult {
  id: string;
  suite: string;
  name: string;
  requirement: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}
