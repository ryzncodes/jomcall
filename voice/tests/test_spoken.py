import pytest

from jomcall_voice import spoken


@pytest.mark.parametrize("n, words", [
    (0, "kosong"), (1, "satu"), (10, "sepuluh"), (11, "sebelas"), (12, "dua belas"),
    (19, "sembilan belas"), (20, "dua puluh"), (25, "dua puluh lima"), (100, "seratus"),
    (101, "seratus satu"), (110, "seratus sepuluh"), (250, "dua ratus lima puluh"),
    (1000, "seribu"), (1200, "seribu dua ratus"), (2005, "dua ribu lima"),
    (15_000, "lima belas ribu"), (1_000_000, "sejuta"), (2_500_000, "dua juta lima ratus ribu"),
])
def test_malay_numbers(n, words):
    assert spoken.malay_number(n) == words


@pytest.mark.parametrize("n, words", [
    (0, "zero"), (7, "seven"), (13, "thirteen"), (25, "twenty-five"), (40, "forty"),
    (105, "one hundred five"), (1200, "one thousand two hundred"),
])
def test_english_numbers(n, words):
    assert spoken.english_number(n) == words


@pytest.mark.parametrize("text, lang, out", [
    ("Potong rambut RM25, cuci dan potong RM35.", "ms",
     "Potong rambut dua puluh lima ringgit, cuci dan potong tiga puluh lima ringgit."),
    ("Harganya RM 1,200.50 sahaja.", "ms", "Harganya seribu dua ratus ringgit lima puluh sen sahaja."),
    ("Caj RM0.50.", "ms", "Caj lima puluh sen."),
    ("Yuran 25 ringgit.", "ms", "Yuran dua puluh lima ringgit."),
    ("Harga RM25 ringgit.", "ms", "Harga dua puluh lima ringgit."),
    ("RM9.5", "ms", "sembilan ringgit lima puluh sen"),
    ("A haircut is RM25.", "en", "A haircut is twenty-five ringgit."),
    ("Haircut RM25 only lah.", "manglish", "Haircut twenty-five ringgit only lah."),
    ("理发RM25。", "zh", "理发RM25。"),
    ("Harga RM25.", None, "Harga RM25."),
    ("Too big RM12,000,000.", "en", "Too big RM12,000,000."),
    ("Nombor 0123456789, pukul 10.", "ms", "Nombor 0123456789, pukul 10."),
])
def test_for_speech(text, lang, out):
    assert spoken.for_speech(text, lang) == out


@pytest.mark.parametrize("lang, code", [
    ("ms", "ms-MY"), ("manglish", "ms-MY"), ("en", ""), ("zh", ""), (None, ""), ("xx", ""),
])
def test_tts_language(lang, code):
    assert spoken.tts_language(lang) == code
