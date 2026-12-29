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
  starBalance: number;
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
  mode: 'still' | 'race';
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
  startedAt: number;
  endsAt: number;
  raceMarker: string;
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
