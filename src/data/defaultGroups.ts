import { GroupSettings, SimUser } from '../types/guardian';

export const SIM_USERS: SimUser[] = [
  { id: 100101, username: 'viktor_owner', firstName: 'Viktor', role: 'owner' },
  { id: 100202, username: 'nadia_mod', firstName: 'Nadia', role: 'admin' },
  { id: 100303, username: 'dev_trusted', firstName: 'Tomas', role: 'trusted' },
  { id: 100404, username: 'alex_member', firstName: 'Alex', role: 'member' },
  { id: 100505, username: 'maya_racer', firstName: 'Maya', role: 'member' },
];

export const DEFAULT_GROUPS: GroupSettings[] = [
  {
    groupId: -1001849201142,
    groupTitle: 'Linux ARM64 Builders',
    groupUsername: 'linux_arm64_ops',
    memberCount: 1428,
    starBalance: 250,
  },
  {
    groupId: -1001920445510,
    groupTitle: 'Star Giveaway Lounge',
    groupUsername: 'star_giveaway_lounge',
    memberCount: 684,
    starBalance: 150,
  },
];
