from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urlparse

URL_RE = re.compile(
    r"(?:https?://|www\.)[^\s<>\"'()]+|\b(?:t\.me|telegram\.me|telegram\.dog)/[^\s<>\"'()]+",
    re.IGNORECASE,
)
SUSPICIOUS_TLDS = (".zip", ".mov", ".tk", ".ml", ".ga", ".cf", ".gq", ".xyz")
URL_SHORTENERS = frozenset({"bit.ly", "tinyurl.com", "is.gd", "shorturl.at", "rb.gy", "cutt.ly"})


@dataclass(frozen=True)
class LinkVerdict:
    blocked: bool
    matched_domain: str | None = None
    reason: str = ""


def extract_domain(raw_url: str) -> str:
    candidate = raw_url if raw_url.lower().startswith(("http://", "https://")) else f"https://{raw_url}"
    parsed = urlparse(candidate)
    host = (parsed.hostname or "").lower().rstrip(".")
    return host[4:] if host.startswith("www.") else host


def is_domain_whitelisted(domain: str, allowed_domains: list[str]) -> bool:
    clean = domain.lower().rstrip(".")
    for allowed in allowed_domains:
        entry = allowed.strip().lower().lstrip(".")
        if clean == entry or clean.endswith(f".{entry}"):
            return True
    return False


class AntiLinkService:
    def inspect(
        self,
        text: str,
        allowed_domains: list[str],
        is_trusted: bool = False,
    ) -> LinkVerdict:
        if is_trusted or not text:
            return LinkVerdict(blocked=False)

        matches = URL_RE.findall(text)
        if not matches:
            return LinkVerdict(blocked=False)

        for raw_url in matches:
            domain = extract_domain(raw_url)
            if not domain:
                continue
            if is_domain_whitelisted(domain, allowed_domains):
                continue

            if domain in {"t.me", "telegram.me", "telegram.dog"}:
                if "+" in raw_url or "joinchat" in raw_url.lower():
                    return LinkVerdict(
                        blocked=True,
                        matched_domain=domain,
                        reason="Unauthorized Telegram invite link",
                    )
                return LinkVerdict(
                    blocked=True,
                    matched_domain=domain,
                    reason="Unauthorized Telegram link",
                )

            if domain in URL_SHORTENERS:
                return LinkVerdict(
                    blocked=True,
                    matched_domain=domain,
                    reason=f"Blocked URL shortener ({domain})",
                )

            if any(domain.endswith(tld) for tld in SUSPICIOUS_TLDS):
                return LinkVerdict(
                    blocked=True,
                    matched_domain=domain,
                    reason=f"Suspicious TLD detected ({domain})",
                )

            return LinkVerdict(
                blocked=True,
                matched_domain=domain,
                reason=f"Unapproved external link ({domain})",
            )

        return LinkVerdict(blocked=False)
