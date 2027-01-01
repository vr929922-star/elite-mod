export type WebAppTab = 'home' | 'giveaways' | 'stats' | 'profile';

export type GiveawayMode = 'giveaway' | 'race' | 'still';

export interface ManagedGroup {
  id: string;
  title: string;
  handle: string;
  initials: string;
  role: 'Owner' | 'Admin';
  chatType?: 'group' | 'supergroup' | 'channel';
  botIsAdmin?: boolean;
  members: number;
}

export interface BonusChannelEntry {
  id?: string;
  handle: string;
  entries: number;
}

export interface MessageBonusConfig {
  enabled: boolean;
  messagesPerEntry: number;
  maxBonusEntries: number; // 1..5 (e.g. 3 or 5)
}

export interface InviteBonusConfig {
  enabled: boolean;
  maxBonusEntries: number; // e.g. 3, 5, 10
}

export interface WebAppGiveaway {
  id: string;
  mode: GiveawayMode;
  groupId: string;
  groupTitle: string;
  groupHandle: string;
  prize: string;
  winners: number;
  hostHandle: string;
  note: string;
  durationSec: number;
  endsAt: number;
  createdAt: number;
  status: 'active' | 'ended';
  bannerDataUrl?: string;
  // Mandatory entry gates
  requiredChannels: string[]; // up to 5
  requiredChannelIds?: string[]; // permanent numeric chat IDs (-100...)
  minMessages: number; // 0 = disabled
  minMessagesChat?: string; // group @handle or title where messages must be sent
  minMessagesChatId?: string;
  crossPostChatIds?: string[]; // up to 4 extra dual-admin chats
  // Bonus entries
  bonusChannels: BonusChannelEntry[]; // up to 2 channels (+1 each)
  messageBonus: MessageBonusConfig;
  inviteBonus: InviteBonusConfig;
  // Live participation & progress state for current user
  participants: number;
  userEntered: boolean;
  userMessagesCompleted: number;
  userJoinedChannels: string[]; // lowercase handles
  userJoinedChannelIds?: string[]; // permanent numeric chat IDs (-100...)
  userJoinedBonusChannels: string[]; // lowercase handles
  userInvitesCompleted: number;
  winnersList?: string[];
  userWon?: boolean;
}

export interface UserProfileState {
  id: number;
  firstName: string;
  username: string;
  hostedCount: number;
  joinedCount: number;
  winsCount: number;
  totalMessages: number;
  totalInvites: number;
}

export interface EligibilityCardInput {
  userName: string;
  userHandle: string;
  groupHandle: string;
  prizeLabel: string;
  messagesCompleted: number;
  messagesRequired: number;
  joinedRequiredCount: number;
  totalRequiredCount: number;
  bonusChannelEntries: number;
  maxBonusChannelEntries: number;
  bonusMessageEntries: number;
  maxBonusMessageEntries: number;
  bonusInviteEntries: number;
  maxBonusInviteEntries: number;
  avatarInitials: string;
}
