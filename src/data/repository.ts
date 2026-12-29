import { RepoFile, SchemaTable } from '../types/guardian';
import { repoCoreFiles } from './repoCore';
import { repoDatabaseFiles } from './repoDatabase';
import { repoModuleFiles } from './repoModules';
import { repoHandlerFiles } from './repoHandlers';
import { repoTestsAndDeployFiles } from './repoTestsAndDeploy';

export const repositoryFiles: RepoFile[] = [
  ...repoCoreFiles,
  ...repoHandlerFiles,
  ...repoModuleFiles,
  ...repoDatabaseFiles,
  ...repoTestsAndDeployFiles,
];

export const schemaTables: SchemaTable[] = [
  {
    name: 'users',
    description: 'Telegram member directory updated via safe upsert for leaderboards, gift lookups, and DM broadcasts.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (user_id)', 'ix_users_username (username)'],
    columns: [
      { name: 'user_id', type: 'BIGINT', nullable: false, pk: true, note: 'Telegram numeric user ID' },
      { name: 'username', type: 'VARCHAR(64)', nullable: true, note: 'Optional public @handle' },
      { name: 'first_name', type: 'VARCHAR(128)', nullable: false, note: 'Display first name' },
      { name: 'last_name', type: 'VARCHAR(128)', nullable: true, note: 'Optional last name' },
      { name: 'is_bot', type: 'BOOLEAN', nullable: false, defaultValue: 'false', note: 'Bot account flag' },
      { name: 'has_dm', type: 'BOOLEAN', nullable: false, defaultValue: 'false', note: 'True if user has started private DM with the bot' },
      { name: 'airdrop_alerts_muted', type: 'BOOLEAN', nullable: false, defaultValue: 'false', note: 'Alert preferences flag' },
      { name: 'first_seen_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Initial interaction timestamp' },
      { name: 'last_seen_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Updated on activity' },
    ],
  },
  {
    name: 'groups',
    description: 'Registry of every Telegram group connected to @elitemoderationbot for giveaways and races.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (group_id)', 'ix_groups_username (username)'],
    columns: [
      { name: 'group_id', type: 'BIGINT', nullable: false, pk: true, note: 'Telegram negative chat ID' },
      { name: 'title', type: 'VARCHAR(255)', nullable: false, note: 'Group display title' },
      { name: 'username', type: 'VARCHAR(64)', nullable: true, note: 'Public username if any' },
      { name: 'is_active', type: 'BOOLEAN', nullable: false, defaultValue: 'true', note: 'Bot active membership flag' },
      { name: 'joined_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Bot addition timestamp' },
    ],
  },
  {
    name: 'group_settings',
    description: 'Per-group Star Vault balance and 24-hour daily race configuration.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (group_id)'],
    columns: [
      { name: 'group_id', type: 'BIGINT', nullable: false, pk: true, fk: 'groups.group_id', note: '1:1 cascade FK' },
      { name: 'star_balance', type: 'INTEGER', nullable: false, defaultValue: '0', note: 'Stored Telegram Stars vault' },
      { name: 'daily_giveaway_enabled', type: 'BOOLEAN', nullable: false, defaultValue: 'false', note: '24-hour race active flag' },
      { name: 'daily_top_n', type: 'INTEGER', nullable: false, defaultValue: '5', note: 'Top 1–20 winners' },
      { name: 'daily_gift_label', type: 'VARCHAR(64)', nullable: false, note: 'Selected Star gift label' },
      { name: 'daily_gift_cost', type: 'INTEGER', nullable: false, defaultValue: '15', note: 'Gift cost in Stars (1–100)' },
      { name: 'daily_gift_id', type: 'VARCHAR(64)', nullable: true, note: 'Optional limited gift ID' },
      { name: 'daily_gift_comment', type: 'VARCHAR(128)', nullable: false, defaultValue: "''", note: 'Optional comment with gift' },
      { name: 'daily_configured_by', type: 'BIGINT', nullable: true, note: 'Group owner ID' },
      { name: 'daily_last_payout_day', type: 'VARCHAR(24)', nullable: true, note: '24h marker t:<end_ts> or UTC date' },
      { name: 'updated_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Last update timestamp' },
    ],
  },
  {
    name: 'daily_chat_counts',
    description: 'Tracks non-admin chat counts per group and race window for 24-hour daily race payouts.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'UNIQUE (group_id, day_key, user_id)', 'ix_daily_chat_lookup (group_id, day_key)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'day_key', type: 'VARCHAR(24)', nullable: false, note: 'Active race key t:<end_ts> or YYYY-MM-DD' },
      { name: 'user_id', type: 'BIGINT', nullable: false, note: 'Participant user ID' },
      { name: 'username', type: 'VARCHAR(64)', nullable: true, note: 'Cached @username' },
      { name: 'first_name', type: 'VARCHAR(128)', nullable: false, note: 'Display name' },
      { name: 'message_count', type: 'INTEGER', nullable: false, defaultValue: '0', note: 'Messages sent in race' },
    ],
  },
  {
    name: 'star_payments',
    description: 'Telegram Stars (XTR) payment ledger for sendgifts, timed airdrops, daily deposits, and refunds.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'ix_star_payments_user_created (user_id, created_at)', 'ix_star_payments_type (payment_type)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment payment ID' },
      { name: 'user_id', type: 'BIGINT', nullable: false, note: 'Payer Telegram user ID' },
      { name: 'username', type: 'VARCHAR(64)', nullable: true, note: 'Payer @handle' },
      { name: 'payment_type', type: 'VARCHAR(32)', nullable: false, note: 'sendgifts | airdrop | daily_deposit' },
      { name: 'subtotal_stars', type: 'INTEGER', nullable: false, note: 'Gift Stars subtotal' },
      { name: 'fee_stars', type: 'INTEGER', nullable: false, defaultValue: '0', note: '10% fee when >=100⭐' },
      { name: 'total_stars', type: 'INTEGER', nullable: false, note: 'Total charged in XTR' },
      { name: 'status', type: 'VARCHAR(24)', nullable: false, defaultValue: "'paid'", note: 'paid | refunded | partial' },
      { name: 'telegram_charge_id', type: 'VARCHAR(128)', nullable: false, note: 'Telegram XTR charge reference' },
    ],
  },
  {
    name: 'gift_airdrops',
    description: 'Timed luck-based raffle airdrops (2–15 min) with optional Must-Join chat verification.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'UNIQUE (code)', 'ix_gift_airdrops_creator (creator_id)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment airdrop ID' },
      { name: 'code', type: 'VARCHAR(32)', nullable: false, note: 'Unique deep-link drop code' },
      { name: 'creator_id', type: 'BIGINT', nullable: false, note: 'Creator user ID' },
      { name: 'host_name', type: 'VARCHAR(64)', nullable: true, note: 'Custom or creator display host name' },
      { name: 'gift_label', type: 'VARCHAR(64)', nullable: false, note: 'Gift display label' },
      { name: 'gift_cost', type: 'INTEGER', nullable: false, note: 'Stars per gift' },
      { name: 'total_gifts', type: 'INTEGER', nullable: false, note: 'Total winners/gifts' },
      { name: 'duration_seconds', type: 'INTEGER', nullable: false, note: 'Custom duration (30s–7d)' },
      { name: 'must_join_chat', type: 'VARCHAR(128)', nullable: true, note: 'Optional required channel/group' },
      { name: 'broadcast_enabled', type: 'BOOLEAN', nullable: false, defaultValue: 'true', note: 'Auto-broadcast in bot' },
      { name: 'ends_at', type: 'TIMESTAMPTZ', nullable: true, note: 'Scheduled raffle draw UTC timestamp' },
      { name: 'status', type: 'VARCHAR(16)', nullable: false, defaultValue: "'active'", note: 'active | closed | finalized' },
    ],
  },
  {
    name: 'gift_airdrop_claims',
    description: 'Airdrop participants and final winner delivery/refund state.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'UNIQUE (airdrop_id, user_id)', 'ix_airdrop_claims_lookup (airdrop_id)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment entry ID' },
      { name: 'airdrop_id', type: 'BIGINT', nullable: false, fk: 'gift_airdrops.id', note: 'Parent airdrop ID' },
      { name: 'user_id', type: 'BIGINT', nullable: false, note: 'Participant user ID' },
      { name: 'delivery_status', type: 'VARCHAR(16)', nullable: false, defaultValue: "'entered'", note: 'entered | sent | lost | failed' },
      { name: 'claimed_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Entry timestamp' },
    ],
  },
  {
    name: 'gift_airdrop_broadcasts',
    description: 'Tracks temporary bot DM airdrop broadcast messages for post-draw winner display and 1-minute cleanup.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'UNIQUE (airdrop_code, chat_id)', 'ix_airdrop_broadcasts_code (airdrop_code)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment record ID' },
      { name: 'airdrop_code', type: 'VARCHAR(32)', nullable: false, note: 'Airdrop code' },
      { name: 'chat_id', type: 'BIGINT', nullable: false, note: 'Recipient bot DM chat ID' },
      { name: 'message_id', type: 'BIGINT', nullable: false, note: 'Broadcast message ID' },
      { name: 'delete_after', type: 'TIMESTAMPTZ', nullable: true, note: 'Scheduled cleanup timestamp' },
    ],
  },
];
