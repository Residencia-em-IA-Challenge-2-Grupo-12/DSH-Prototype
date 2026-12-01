"""A small bilingual rules baseline operating only on source text."""

import re
from datetime import date

EN_MONTHS = "january february march april may june july august september october november december"
PT_MONTHS = "janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro"
MONTHS = {}
for index, (en, pt) in enumerate(zip(EN_MONTHS.split(), PT_MONTHS.split()), 1):
    MONTHS.update({en: index, en[:3]: index, pt: index})

MONTH = "|".join(MONTHS)
DATE = re.compile(
    rf"\b(?:(?P<us_month>{MONTH})\.?\s+(?P<us_day>\d{{1,2}}),?\s+(?P<us_year>\d{{4}})"
    rf"|(?P<day>\d{{1,2}})(?: de)?\s+(?P<month>{MONTH})\.?(?: de)?\s+(?P<year>\d{{4}})"
    r"|(?P<local_day>\d{1,2})/(?P<local_month>\d{1,2})/(?P<local_year>\d{4}))\b",
    re.IGNORECASE,
)
TIME = re.compile(r"\b(\d{1,2})[:h](\d{2})(?:\s*([AP]M))?\b", re.IGNORECASE)
COURSE = re.compile(r"^(?:Course|Disciplina):\s*(.+)$", re.IGNORECASE | re.MULTILINE)
ASSESSMENT = re.compile(r"^(?:Assessment|Avaliação):\s*(.+)$", re.IGNORECASE)
DEADLINE = re.compile(r"\b(?:submission|upload) deadline\b|\bprazo (?:\w+ )?de entrega\b", re.IGNORECASE)
SYLLABUS = re.compile(r"\bcourse syllabus\b|\bementa da disciplina\b", re.IGNORECASE)
REVISION = re.compile(r"^\s*(?:official addendum|retificação)\s*$", re.IGNORECASE | re.MULTILINE)
PROVISIONAL = re.compile(r"\btentative\b|\bprovisório\b", re.IGNORECASE)


def printed_date(line):
    match = DATE.search(line)
    if not match:
        return None
    parts = match.groupdict()
    month = parts["us_month"] or parts["month"]
    try:
        return date(
            int(parts["us_year"] or parts["year"] or parts["local_year"]),
            MONTHS[month.lower()] if month else int(parts["local_month"]),
            int(parts["us_day"] or parts["day"] or parts["local_day"]),
        ).isoformat()
    except ValueError:
        return None


def printed_time(line):
    match = TIME.search(line)
    if not match:
        return None
    hour, minute = map(int, match.group(1, 2))
    period = match[3]
    if period:
        if not 1 <= hour <= 12:
            return None
        hour = hour % 12 + (12 if period.upper() == "PM" else 0)
    return f"{hour:02d}:{minute:02d}" if hour < 24 and minute < 60 else None


def extract(source):
    empty = dict.fromkeys(("course_name", "assessment_name", "due_date", "due_time", "evidence_quote"))
    if not SYLLABUS.search(source):
        return empty
    course = COURSE.search(source)
    assessment = None
    candidates = []
    for page in source.split("\f"):
        revised = bool(REVISION.search(page))
        for physical_line in page.splitlines():
            line = physical_line.strip()
            label = ASSESSMENT.match(line)
            if label:
                assessment = re.split(r"\s{2,}", label[1], maxsplit=1)[0]
            if PROVISIONAL.search(line) or not (label or DEADLINE.search(line)):
                continue
            due = printed_date(line)
            if due and assessment:
                candidates.append((revised, assessment, due, printed_time(line), line))

    preferred = [candidate for candidate in candidates if candidate[0]] or candidates
    if len({candidate[1:4] for candidate in preferred}) != 1:
        return empty
    _, assessment, due, time, evidence = preferred[0]
    return {
        "course_name": course[1].strip() if course else None,
        "assessment_name": assessment,
        "due_date": due,
        "due_time": time,
        "evidence_quote": evidence,
    }
