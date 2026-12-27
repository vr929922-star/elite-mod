from __future__ import annotations

import re
from dataclasses import dataclass
from database.models import WordFilter


@dataclass(frozen=True)
class FilterMatch:
    matched: bool
    pattern: str | None = None
    action: str = "delete"


class WordFilterService:
    def match(self, text: str, filters: list[WordFilter]) -> FilterMatch:
        if not text or not filters:
            return FilterMatch(matched=False)

        lowered = text.lower()
        for entry in filters:
            phrase = entry.pattern.strip().lower()
            if not phrase:
                continue
            if " " in phrase:
                if phrase in lowered:
                    return FilterMatch(matched=True, pattern=entry.pattern, action=entry.action)
            else:
                if re.search(rf"(?<!\w){re.escape(phrase)}(?!\w)", lowered):
                    return FilterMatch(matched=True, pattern=entry.pattern, action=entry.action)

        return FilterMatch(matched=False)
