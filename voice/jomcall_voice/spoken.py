"""How text is handed to text-to-speech so Malay sounds Malaysian.

Gemini TTS reads Bahasa Melayu with an Indonesian accent unless it is told the
language, and it reads "RM25" as Indonesian rupiah. Owner listening tests on
2026-12-02 found what fixes it: the language code ms-MY (Preview in Google's
Gemini-TTS list) and ringgit amounts written out as words.

Only the text sent to the speech service changes; transcripts, captions and the
cache key keep the original text.
"""

from __future__ import annotations

import re

# Call languages (fillers.LANGUAGES) that are spoken as Malaysian Malay. Manglish
# is mostly English words, but a Malaysian accent is what it should sound like.
_TTS_LANGUAGE = {"ms": "ms-MY", "manglish": "ms-MY"}


def tts_language(lang: str | None) -> str:
    """The speech languageCode for a call language, or "" to let Google decide."""
    return _TTS_LANGUAGE.get(lang or "", "")


_MS_ONES = ["kosong", "satu", "dua", "tiga", "empat", "lima", "enam", "tujuh", "lapan", "sembilan"]
_EN_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
            "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
            "seventeen", "eighteen", "nineteen"]
_EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
_MAX = 9_999_999  # larger figures are left as written


def _ms_below_1000(n: int) -> str:
    parts = []
    hundreds, rest = divmod(n, 100)
    if hundreds:
        parts.append("seratus" if hundreds == 1 else f"{_MS_ONES[hundreds]} ratus")
    if rest >= 20:
        tens, ones = divmod(rest, 10)
        parts.append(f"{_MS_ONES[tens]} puluh")
        if ones:
            parts.append(_MS_ONES[ones])
    elif rest >= 12:
        parts.append(f"{_MS_ONES[rest - 10]} belas")
    elif rest == 11:
        parts.append("sebelas")
    elif rest == 10:
        parts.append("sepuluh")
    elif rest:
        parts.append(_MS_ONES[rest])
    return " ".join(parts)


def malay_number(n: int) -> str:
    """0 <= n <= 9,999,999 in Malaysian Malay words."""
    if n == 0:
        return "kosong"
    millions, rest = divmod(n, 1_000_000)
    thousands, below = divmod(rest, 1000)
    parts = []
    if millions:
        parts.append("sejuta" if millions == 1 else f"{_ms_below_1000(millions)} juta")
    if thousands:
        parts.append("seribu" if thousands == 1 else f"{_ms_below_1000(thousands)} ribu")
    if below:
        parts.append(_ms_below_1000(below))
    return " ".join(parts)


def _en_below_1000(n: int) -> str:
    parts = []
    hundreds, rest = divmod(n, 100)
    if hundreds:
        parts.append(f"{_EN_ONES[hundreds]} hundred")
    if rest >= 20:
        tens, ones = divmod(rest, 10)
        parts.append(_EN_TENS[tens] + (f"-{_EN_ONES[ones]}" if ones else ""))
    elif rest:
        parts.append(_EN_ONES[rest])
    return " ".join(parts)


def english_number(n: int) -> str:
    """0 <= n <= 9,999,999 in English words."""
    if n == 0:
        return "zero"
    millions, rest = divmod(n, 1_000_000)
    thousands, below = divmod(rest, 1000)
    parts = []
    if millions:
        parts.append(f"{_en_below_1000(millions)} million")
    if thousands:
        parts.append(f"{_en_below_1000(thousands)} thousand")
    if below:
        parts.append(_en_below_1000(below))
    return " ".join(parts)


_NUM = r"(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?"
_RM = re.compile(r"\bRM\s?" + _NUM + r"(?![\d.,]*\d)(?:\s?ringgit\b)?", re.IGNORECASE)
_RINGGIT = re.compile(r"(?<![\w.,])" + _NUM + r"\s?ringgit\b", re.IGNORECASE)


def _amount(whole: str, cents: str | None, words) -> str | None:
    ringgit = int(whole.replace(",", ""))
    sen = int(cents.ljust(2, "0")) if cents else 0
    if ringgit > _MAX:
        return None
    if ringgit and sen:
        return f"{words(ringgit)} ringgit {words(sen)} sen"
    if sen:
        return f"{words(sen)} sen"
    return f"{words(ringgit)} ringgit"


# Written formatting the brain sometimes sends on the spoken path (owner test call,
# 2026-12-03: "\n- *Landing page*: dari RM1,500. - *Website penuh*: ...").
_LIST_MARK = re.compile(r"(?:^|(?<=\n)|(?<=[.:;!?]) )[ \t]*(?:[-*\u2022]|\d{1,2}[.)])[ \t]+")
_HEADING = re.compile(r"(?m)^[ \t]*#{1,6}[ \t]+")
_EMPHASIS = re.compile(r"[*`]+|(?<![\w])_+|_+(?![\w])")
_SPACE = re.compile(r"[ \t]*\n+[ \t]*|[ \t]{2,}")


def plain(text: str) -> str:
    """Drop list markers, headings and emphasis marks; join lines with a space.

    Words, numbers and punctuation are kept. A hyphen inside a sentence ("1-2
    hari", "e-mel") is not a list marker and stays.
    """
    text = _HEADING.sub("", text)
    text = _LIST_MARK.sub(" ", text)
    text = _EMPHASIS.sub("", text)
    return _SPACE.sub(" ", text).strip()


def for_speech(text: str, lang: str | None) -> str:
    """The text to send to text-to-speech for this call language.

    Written formatting (list markers, headings, emphasis) is removed first, in
    every language. Ringgit amounts ("RM25", "RM 1,200.50", "25 ringgit") become
    words: Malay words for a Malay call, English words for English and Manglish.
    Mandarin and anything unrecognised keeps its numbers as written.
    """
    text = plain(text)
    if lang == "ms":
        words = malay_number
    elif lang in ("en", "manglish"):
        words = english_number
    else:
        return text

    def sub(match: re.Match) -> str:
        spoken = _amount(match.group(1), match.group(2), words)
        return match.group(0) if spoken is None else spoken

    return _RINGGIT.sub(sub, _RM.sub(sub, text))
