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
    description: 'Telegram member directory updated via safe upsert without storing sensitive credentials.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (user_id)', 'ix_users_username (username)'],
    columns: [
      { name: 'user_id', type: 'BIGINT', nullable: false, pk: true, note: 'Telegram numeric user ID' },
      { name: 'username', type: 'VARCHAR(64)', nullable: true, note: 'Optional public @handle' },
      { name: 'first_name', type: 'VARCHAR(128)', nullable: false, note: 'Display first name' },
      { name: 'last_name', type: 'VARCHAR(128)', nullable: true, note: 'Optional last name' },
      { name: 'is_bot', type: 'BOOLEAN', nullable: false, defaultValue: 'false', note: 'Bot account flag' },
      { name: 'first_seen_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Initial join/event time' },
      { name: 'last_seen_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'Updated on activity' },
    ],
  },
  {
    name: 'groups',
    description: 'Registry of every Telegram group protected by TG Guardian.',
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
    description: 'Strictly isolated per-group moderation thresholds, actions, welcome templates, and log destination.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: [
      'PRIMARY KEY (group_id)',
      'ix_group_settings_log_channel_id (log_channel_id)',
      'ix_group_settings_lockdown_until (lockdown_until)',
    ],
    columns: [
      { name: 'group_id', type: 'BIGINT', nullable: false, pk: true, fk: 'groups.group_id', note: '1:1 cascade FK' },
      { name: 'log_channel_id', type: 'BIGINT', nullable: true, note: 'Moderation log destination ID' },
      { name: 'antilink_enabled', type: 'BOOLEAN', nullable: false, defaultValue: 'true', note: 'Toggle URL/invite detection' },
      { name: 'antilink_action', type: 'VARCHAR(16)', nullable: false, defaultValue: "'delete'", note: 'delete | warn | mute | ban' },
      { name: 'antispam_enabled', type: 'BOOLEAN', nullable: false, defaultValue: 'true', note: 'Toggle repeat/promo/mention checks' },
      { name: 'antispam_repeat_threshold', type: 'INTEGER', nullable: false, defaultValue: '3', note: 'Identical message repeat cap' },
      { name: 'antiflood_limit', type: 'INTEGER', nullable: false, defaultValue: '5', note: 'Max messages per window' },
      { name: 'antiflood_window_sec', type: 'INTEGER', nullable: false, defaultValue: '5', note: 'Redis sliding window seconds' },
      { name: 'antiraid_join_threshold', type: 'INTEGER', nullable: false, defaultValue: '8', note: 'Joins triggering lockdown' },
      { name: 'lockdown_until', type: 'TIMESTAMPTZ', nullable: true, note: 'Auto-expiring raid lockdown deadline' },
      { name: 'captcha_enabled', type: 'BOOLEAN', nullable: false, defaultValue: 'true', note: 'Inline button verification toggle' },
      { name: 'captcha_timeout_sec', type: 'INTEGER', nullable: false, defaultValue: '120', note: 'Removal deadline in seconds' },
      { name: 'warn_limit', type: 'INTEGER', nullable: false, defaultValue: '3', note: 'Warnings before mute escalation' },
      { name: 'warn_overflow_action', type: 'VARCHAR(16)', nullable: false, defaultValue: "'ban'", note: 'Action beyond warn_limit' },
      { name: 'welcome_message', type: 'TEXT', nullable: false, note: 'Supports {username} and {group_name}' },
      { name: 'rules_text', type: 'TEXT', nullable: false, note: 'Returned by /rules' },
    ],
  },
  {
    name: 'warnings',
    description: 'Active and expired member warnings scoped per group with automatic expiration sweep index.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: [
      'PRIMARY KEY (id)',
      'ix_warnings_group_user_active (group_id, user_id, is_active)',
      'ix_warnings_expires_active (is_active, expires_at)',
    ],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment identifier' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'user_id', type: 'BIGINT', nullable: false, note: 'Warned member ID' },
      { name: 'issued_by', type: 'BIGINT', nullable: false, note: 'Administrator user ID' },
      { name: 'reason', type: 'VARCHAR(512)', nullable: false, note: 'Moderation reason' },
      { name: 'is_active', type: 'BOOLEAN', nullable: false, defaultValue: 'true', note: 'False when reset or expired' },
      { name: 'expires_at', type: 'TIMESTAMPTZ', nullable: false, note: 'Automatic expiry timestamp' },
    ],
  },
  {
    name: 'moderation_actions',
    description: 'Immutable moderation history log for bans, mutes, kicks, warns, and auto-mod triggers.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: [
      'PRIMARY KEY (id)',
      'ix_mod_actions_group_created (group_id, created_at)',
      'ix_mod_actions_group_user (group_id, target_user_id)',
    ],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment log ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'target_user_id', type: 'BIGINT', nullable: false, note: 'Moderated user ID' },
      { name: 'admin_user_id', type: 'BIGINT', nullable: false, note: 'Admin or bot user ID' },
      { name: 'action', type: 'VARCHAR(32)', nullable: false, note: 'warn | mute | kick | ban | delete' },
      { name: 'module', type: 'VARCHAR(32)', nullable: false, note: 'manual | antispam | antiflood | antilink' },
      { name: 'duration_sec', type: 'INTEGER', nullable: true, note: 'Temporary restriction duration' },
      { name: 'created_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'now()', note: 'UTC event timestamp' },
    ],
  },
  {
    name: 'word_filters',
    description: 'Case-insensitive banned words and phrases unique per group.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'UNIQUE (group_id, pattern)', 'ix_word_filters_group (group_id)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'pattern', type: 'VARCHAR(128)', nullable: false, note: 'Lowercased word or phrase' },
      { name: 'action', type: 'VARCHAR(16)', nullable: false, defaultValue: "'delete'", note: 'Punishment action' },
      { name: 'added_by', type: 'BIGINT', nullable: false, note: 'Admin ID who added filter' },
    ],
  },
  {
    name: 'allowed_domains',
    description: 'Per-group domain whitelist exempting safe links from Anti-Link deletion.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'UNIQUE (group_id, domain)', 'ix_allowed_domains_group (group_id)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'domain', type: 'VARCHAR(253)', nullable: false, note: 'Normalized hostname' },
      { name: 'added_by', type: 'BIGINT', nullable: false, note: 'Admin ID' },
    ],
  },
  {
    name: 'captcha_sessions',
    description: 'Restart-safe pending, verified, and expired CAPTCHA verification records.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: [
      'PRIMARY KEY (id)',
      'UNIQUE (token)',
      'ix_captcha_status_expires (status, expires_at)',
      'ix_captcha_group_user (group_id, user_id)',
    ],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'user_id', type: 'BIGINT', nullable: false, note: 'Joining member ID' },
      { name: 'token', type: 'VARCHAR(32)', nullable: false, note: 'CSPRNG callback token' },
      { name: 'status', type: 'VARCHAR(16)', nullable: false, defaultValue: "'pending'", note: 'pending | verified | expired' },
      { name: 'expires_at', type: 'TIMESTAMPTZ', nullable: false, note: 'Kick deadline' },
    ],
  },
  {
    name: 'raid_events',
    description: 'Recorded join-velocity spikes triggering automatic group lockdowns.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'ix_raid_events_group_started (group_id, started_at)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'join_count', type: 'INTEGER', nullable: false, note: 'Observed joins in window' },
      { name: 'window_sec', type: 'INTEGER', nullable: false, note: 'Configured detection window' },
      { name: 'lockdown_until', type: 'TIMESTAMPTZ', nullable: false, note: 'Auto-unlock timestamp' },
      { name: 'resolved', type: 'BOOLEAN', nullable: false, defaultValue: 'false', note: 'Set true on expiry' },
    ],
  },
  {
    name: 'admin_logs',
    description: 'Audit trail recording every group configuration change by an administrator.',
    modelFile: 'tg_guardian/database/models.py',
    indexes: ['PRIMARY KEY (id)', 'ix_admin_logs_group_created (group_id, created_at)'],
    columns: [
      { name: 'id', type: 'BIGINT', nullable: false, pk: true, note: 'Auto-increment ID' },
      { name: 'group_id', type: 'BIGINT', nullable: false, fk: 'groups.group_id', note: 'Scoped group ID' },
      { name: 'admin_user_id', type: 'BIGINT', nullable: false, note: 'Admin making the change' },
      { name: 'setting_key', type: 'VARCHAR(64)', nullable: false, note: 'Modified group_settings column' },
      { name: 'old_value', type: 'TEXT', nullable: true, note: 'Previous value' },
      { name: 'new_value', type: 'TEXT', nullable: true, note: 'New persisted value' },
    ],
  },
];
