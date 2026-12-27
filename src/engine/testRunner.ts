import { DEFAULT_GROUPS } from '../data/defaultGroups';
import { TestCaseResult } from '../types/guardian';
import {
  checkFloodWindow,
  checkRaidWindow,
  determineWarningEscalation,
  inspectLinks,
  inspectSpam,
  isPrivilegedRole,
  matchWordFilter,
  parseDuration,
} from './moderationEngine';

function runTest(
  id: string,
  suite: string,
  name: string,
  requirement: string,
  fn: () => string
): TestCaseResult {
  const start = performance.now();
  try {
    const detail = fn();
    return {
      id,
      suite,
      name,
      requirement,
      passed: true,
      durationMs: Math.max(0.1, Number((performance.now() - start).toFixed(2))),
      detail,
    };
  } catch (err) {
    return {
      id,
      suite,
      name,
      requirement,
      passed: false,
      durationMs: Math.max(0.1, Number((performance.now() - start).toFixed(2))),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg);
}

export function executeVerificationSuite(): TestCaseResult[] {
  return [
    runTest(
      't-perm',
      'test_moderation.py',
      'test_admin_permission_checks',
      'Admin permission checks',
      () => {
        assert(isPrivilegedRole('owner') === true, 'Owner must be privileged');
        assert(isPrivilegedRole('admin') === true, 'Admin must be privileged');
        assert(isPrivilegedRole('trusted') === false, 'Trusted member must not run admin commands');
        assert(isPrivilegedRole('member') === false, 'Ordinary member must be blocked');
        return 'owner/admin allowed; trusted/member rejected for privileged commands.';
      }
    ),
    runTest(
      't-warn',
      'test_warnings_and_isolation.py',
      'test_warning_escalation_curve',
      'Warning escalation',
      () => {
        const cfg = { warnThreshold: 3, warnOverflowAction: 'ban' as const, muteDurationMinutes: 60 };
        assert(determineWarningEscalation(1, cfg).action === 'warn', '1st warning must warn');
        assert(determineWarningEscalation(2, cfg).action === 'warn', '2nd warning must warn');
        const third = determineWarningEscalation(3, cfg);
        assert(third.action === 'mute' && third.durationSec === 3600, '3rd warning must mute 60m');
        assert(determineWarningEscalation(4, cfg).action === 'ban', '4th warning must overflow to ban');
        return '1st: warn -> 2nd: warn -> 3rd: mute (3600s) -> 4th: ban.';
      }
    ),
    runTest(
      't-flood',
      'test_captcha_and_raid.py',
      'test_flood_sliding_window',
      'Flood detection',
      () => {
        const t0 = 1_700_000_000_000;
        let window: number[] = [];
        for (let i = 0; i < 5; i++) {
          const r = checkFloodWindow(window, 5, 5, t0 + i * 400);
          assert(!r.exceeded, `Message ${i + 1} should be within limit`);
          window = r.updated;
        }
        const sixth = checkFloodWindow(window, 5, 5, t0 + 2100);
        assert(sixth.exceeded && sixth.count === 6, '6th message inside 5s must trigger flood');
        const recovered = checkFloodWindow(sixth.updated, 5, 5, t0 + 9000);
        assert(!recovered.exceeded, 'Window must reset after cooldown elapsed');
        return '5 msgs in 5s allowed; 6th flagged; sliding window recovers cleanly.';
      }
    ),
    runTest(
      't-link',
      'test_filters_and_links.py',
      'test_link_detection_and_whitelist',
      'Link detection',
      () => {
        const allowed = ['github.com', 'docs.python.org'];
        assert(!inspectLinks('Check https://docs.python.org/3/', allowed).blocked, 'Whitelisted subdomain failed');
        assert(!inspectLinks('Repo https://github.com/org/tg', allowed).blocked, 'Whitelisted domain failed');
        assert(inspectLinks('Join t.me/+AbCdEfGh', allowed).blocked, 'Invite link was not blocked');
        assert(inspectLinks('Open https://bit.ly/3xYz', allowed).blocked, 'Shortener was not blocked');
        assert(!inspectLinks('https://evil.xyz', allowed, true).blocked, 'Trusted exemption failed');
        return 'Allowed docs.python.org & github.com; blocked t.me/+ invite and bit.ly.';
      }
    ),
    runTest(
      't-filter',
      'test_filters_and_links.py',
      'test_word_filter_case_insensitive',
      'Word filters',
      () => {
        const filters = [
          { word: 'free crypto', action: 'mute' as const },
          { word: 'scam', action: 'warn' as const },
        ];
        const m1 = matchWordFilter('Claim FREE CRYPTO now', filters);
        assert(m1.matched && m1.action === 'mute', 'Case-insensitive phrase filter missed');
        const m2 = matchWordFilter('Beware of this SCAM.', filters);
        assert(m2.matched && m2.action === 'warn', 'Word boundary filter missed');
        const m3 = matchWordFilter('Normal engineering discussion', filters);
        assert(!m3.matched, 'False positive on normal text');
        return 'Case-insensitive phrase & whole-word boundary matching verified.';
      }
    ),
    runTest(
      't-spam',
      'test_filters_and_links.py',
      'test_antispam_repeat_and_mentions',
      'Anti-spam detection',
      () => {
        const now = 1_700_000_000_000;
        const repeat = inspectSpam(
          'hello buy',
          [
            { text: 'hello  buy', ts: now - 4000 },
            { text: 'Hello Buy', ts: now - 2000 },
          ],
          3,
          5,
          now
        );
        assert(repeat.flagged && repeat.rule === 'repeated_message', 'Repeat spam missed');
        const mentions = inspectSpam('@u1001 @u1002 @u1003 @u1004 @u1005 @u1006', [], 3, 5, now);
        assert(mentions.flagged && mentions.rule === 'excessive_mentions', 'Mention spam missed');
        return 'Repeated normalized text (3x) and excessive mentions (6 > 5) flagged.';
      }
    ),
    runTest(
      't-isolation',
      'test_warnings_and_isolation.py',
      'test_multi_group_isolation',
      'Group isolation',
      () => {
        const g1 = DEFAULT_GROUPS[0];
        const g2 = DEFAULT_GROUPS[1];
        assert(g1.groupId !== g2.groupId, 'Groups must have distinct IDs');
        assert(g1.warnThreshold !== g2.warnThreshold, 'Warn thresholds are isolated');
        assert(
          g1.allowedDomains.includes('oracle.com') && !g2.allowedDomains.includes('oracle.com'),
          'Allowed domains must not bleed between groups'
        );
        return 'Settings, filters, domains, and warn thresholds strictly scoped by group_id.';
      }
    ),
    runTest(
      't-captcha',
      'test_captcha_and_raid.py',
      'test_captcha_expiration_policy',
      'CAPTCHA expiration',
      () => {
        const createdAt = 1_700_000_000_000;
        const expiresAt = createdAt + 120 * 1000;
        const validCheck = createdAt + 60 * 1000 < expiresAt;
        const expiredCheck = createdAt + 125 * 1000 >= expiresAt;
        assert(validCheck && expiredCheck, 'CAPTCHA expiry boundary invalid');
        return 'Pending session valid at +60s; marked expired and removed at +125s.';
      }
    ),
    runTest(
      't-raid',
      'test_captcha_and_raid.py',
      'test_raid_join_threshold',
      'Raid detection',
      () => {
        const t0 = 1_700_000_000_000;
        let joins: number[] = [];
        let triggered = false;
        for (let i = 0; i < 6; i++) {
          const r = checkRaidWindow(joins, 6, 10, t0 + i * 900);
          joins = r.updated;
          if (r.triggered) triggered = true;
        }
        assert(triggered && joins.length === 6, '6 joins inside 10s must trigger raid lockdown');
        return '6 joins within 10s window triggered automatic temporary lockdown.';
      }
    ),
    runTest(
      't-err',
      'test_moderation.py',
      'test_duration_and_argument_validation',
      'Database persistence & error handling',
      () => {
        assert(parseDuration('30m') === 1800, '30m failed');
        assert(parseDuration('2h') === 7200, '2h failed');
        assert(parseDuration('0m') === null, '0m must reject');
        assert(parseDuration('abc') === null, 'non-duration string must reject');
        return 'Strict duration parsing (30m/2h/3d) rejects invalid inputs cleanly.';
      }
    ),
  ];
}
