from __future__ import annotations

import re
from dataclasses import dataclass

NON_LATIN_SCRIPT_RE = re.compile(
    r"[\u0370-\u03FF\u0400-\u052F\u0590-\u06FF\u0750-\u077F\u0900-\u0D7F"
    r"\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u9FFF\uAC00-\uD7AF]"
)
NON_ENGLISH_LATIN_RE = re.compile(
    r"[àáâãäåçèéêëìíîïñòóôõöøùúûüýÿāăąćčďđēĕėęěğģīĭįıķĺļľłńņňōŏőœŕŗřśŝşšţťūŭůűųźżžßđơư]",
    re.IGNORECASE,
)
NON_ENGLISH_ROMANIZED_RE = re.compile(
    r"\b(kaise|kaisa|kaisi|kya|bhai|yaar|nahi|nhi|haan|accha|achha|mera|meri|tera|teri|"
    r"tum|aap|bahut|samajh|karo|karna|chalo|abhi|kidhar|kahan|kyun|kyu|thik|theek|mujhe|"
    r"tumhe|wala|wali|bhi|sirf|arre|arey|paisa|paisay|dost|namaste|shukriya|hola|"
    r"como\s+estas|gracias|por\s+favor|amigo|bonjour|merci|salut|pourquoi|oui|hallo|"
    r"danke|bitte|obrigado|obrigada|ciao|grazie|privet|spasibo|habibi|wallah|inshallah|"
    r"mashallah|salam|shukran|terima\s+kasih|selamat|merhaba|tesekkur|kamusta|salamat|"
    r"konnichiwa|arigato|annyeong|ni\s+hao|xie\s+xie)\b",
    re.IGNORECASE,
)
STRIP_ALLOWED_RE = re.compile(r"https?://\S+|@[a-zA-Z0-9_]+|[\d\s\W]+", re.UNICODE)


@dataclass(frozen=True)
class EnglishVerdict:
    is_non_english: bool
    reason: str = ""


class EnglishOnlyService:
    def inspect(self, text: str) -> EnglishVerdict:
        cleaned = text.strip()
        if not cleaned or cleaned.startswith("/"):
            return EnglishVerdict(is_non_english=False)
        if not STRIP_ALLOWED_RE.sub("", cleaned):
            return EnglishVerdict(is_non_english=False)
        if NON_LATIN_SCRIPT_RE.search(cleaned):
            return EnglishVerdict(is_non_english=True, reason="non_latin_script")
        if NON_ENGLISH_LATIN_RE.search(cleaned):
            return EnglishVerdict(is_non_english=True, reason="non_english_diacritic")
        if NON_ENGLISH_ROMANIZED_RE.search(cleaned):
            return EnglishVerdict(is_non_english=True, reason="mixed_or_romanized_language")
        return EnglishVerdict(is_non_english=False)
