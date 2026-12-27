from __future__ import annotations

from database.models import WordFilter
from modules.antilink.service import AntiLinkService
from modules.filters.service import WordFilterService


def test_link_detection_and_whitelist():
    svc = AntiLinkService()
    allowed = ["github.com", "python.org"]

    assert svc.inspect("Read https://docs.python.org/3/", allowed).blocked is False
    assert svc.inspect("Source at https://github.com/org/repo", allowed).blocked is False

    invite = svc.inspect("Join t.me/+AbCdEfGh", allowed)
    assert invite.blocked is True
    assert "invite" in invite.reason.lower()

    shortener = svc.inspect("Click https://bit.ly/3x99", allowed)
    assert shortener.blocked is True

    assert svc.inspect("https://evil.xyz", allowed, is_trusted=True).blocked is False


def test_word_filter_case_insensitive():
    svc = WordFilterService()
    filters = [
        WordFilter(group_id=-1001, pattern="free airdrop", action="mute", added_by=1),
        WordFilter(group_id=-1001, pattern="scam", action="warn", added_by=1),
    ]
    assert svc.match("Claim your FREE AIRDROP now!", filters).matched is True
    assert svc.match("This is a SCAM", filters).action == "warn"
    assert svc.match("Normal technical discussion", filters).matched is False
