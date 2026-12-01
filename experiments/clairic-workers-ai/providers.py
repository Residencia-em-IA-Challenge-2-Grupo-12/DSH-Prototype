"""Request construction, raw response parsing and price accounting."""

import base64
import json
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from urllib.parse import unquote

import requests

from documents import EvaluationError, PDF_MAX_BYTES, PDF_MAX_PAGES
from poppler_rules import extract

FIELD_TYPES = {
    "course_name": "text",
    "assessment_name": "text",
    "due_date": "date",
    "due_time": "time",
    "evidence_quote": "text",
}
POLICY = (
    "Extract one explicitly dated graded assessment from an official course syllabus. "
    "Use the official addendum or correction over a superseded deadline. Ignore class schedules, "
    "draft or TBD dates, RSVP, event dates and loan returns. If this is not a syllabus or there "
    "is no dated assessment, return null for every field. Return null for any missing field. "
    "Extraia uma única avaliação com data explícita de uma ementa ou plano de ensino oficial. "
    "Dê prioridade ao adendo oficial ou à retificação sobre o prazo substituído. Ignore horários "
    "de aula, datas provisórias ou a definir, inscrições, eventos e devoluções. Se não houver "
    "ementa ou avaliação com data, devolva null em todos os campos. Use null em campos ausentes."
)
INSTRUCTIONS = {
    "course_name": (
        "Copy the exact course title without its code from an official syllabus with a dated graded task, else null. "
        "Copie o título exato da disciplina sem o código se o plano oficial tiver avaliação com data, senão null."
    ),
    "assessment_name": (
        "Copy the exact graded task name for the current deadline in the official syllabus, else null. "
        "Copie o nome exato da avaliação com prazo vigente no plano oficial, senão null."
    ),
    "due_date": (
        "Use the explicit current graded deadline (YYYY-MM-DD) in the syllabus, honoring official amendments, else null. "
        "Use a data explícita vigente da avaliação (AAAA-MM-DD), seguindo alterações oficiais ao plano, senão null."
    ),
    "due_time": (
        "Format the time printed for the current graded syllabus deadline as 24-hour HH:MM, else null. "
        "Formate o horário explícito do prazo vigente da avaliação no plano em HH:MM de 24 horas, senão null."
    ),
    "evidence_quote": (
        "Copy the shortest verbatim passage with the current graded syllabus deadline and any printed time, else null. "
        "Copie o menor trecho literal com a data vigente da avaliação no plano e, se houver, o horário, senão null."
    ),
}
CF_FLASH = "clairic-flash"
CF_27B = "clairic"
LUNA = "openai/gpt-6-luna"
LUNA_MAX_TOKENS = 1024
USAGE_FIELDS = ("input_tokens", "output_tokens", "state_tokens", "image_tokens", "schema_tokens", "passes")


@dataclass(frozen=True)
class Arm:
    model: str
    media: str
    input_per_million: Decimal = Decimal("0")
    output_per_million: Decimal = Decimal("0")

    def cost(self, input_tokens, output_tokens):
        return (self.input_per_million * input_tokens + self.output_per_million * output_tokens) / 1_000_000

    @property
    def cloudflare(self):
        return self.model in (CF_FLASH, CF_27B)


ARMS = {
    "poppler_rules": Arm("poppler_rules", "text"),
    "clairic_flash_text": Arm(CF_FLASH, "text", Decimal("0.10")),
    "clairic_flash_pdf": Arm(CF_FLASH, "pdf", Decimal("0.10")),
    "clairic_27b_text": Arm(CF_27B, "text", Decimal("0.24")),
    "clairic_27b_pdf": Arm(CF_27B, "pdf", Decimal("0.24")),
    "gpt6_luna_text": Arm(LUNA, "text", Decimal("0.10"), Decimal("0.50")),
}


def cloudflare_fields():
    return {
        field: {"type": kind, "nullable": True, "instructions": INSTRUCTIONS[field]}
        for field, kind in FIELD_TYPES.items()
    }


def cloudflare_payload(arm, document):
    payload = {"model": arm.model, "fields": cloudflare_fields(), "options": {"return_state_text": True}}
    if arm.media == "text":
        payload["state"] = document.text
    else:
        if not document.native_pdf or not 1 <= document.pages <= PDF_MAX_PAGES:
            raise EvaluationError("Native PDF request requires a validated 1–4 page PDF")
        if len(document.native_pdf) > PDF_MAX_BYTES:
            raise EvaluationError("Native PDF request exceeds 4 MiB")
        payload["documents"] = [{
            "content_type": "application/pdf",
            "base64": base64.b64encode(document.native_pdf).decode("ascii"),
        }]
    return payload


def luna_payload(document):
    properties = {
        field: {"type": ["string", "null"], "description": INSTRUCTIONS[field]}
        for field in FIELD_TYPES
    }
    return {
        "model": LUNA,
        "messages": [
            {"role": "system", "content": POLICY + " Return the five schema fields."},
            {"role": "user", "content": document.text},
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "syllabus_deadline",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": properties,
                    "required": list(properties),
                    "additionalProperties": False,
                },
            },
        },
        "provider": {"require_parameters": True, "allow_fallbacks": False},
        "max_tokens": LUNA_MAX_TOKENS,
    }


def estimated_charge(arm, document):
    if arm.cloudflare:
        # Estimate from UTF-8 bytes plus a schema pass and a rendered-page allowance.
        # Provider retries can still exceed this estimate.
        field_bytes = len(json.dumps(cloudflare_fields(), ensure_ascii=False).encode("utf-8"))
        prompt = len(document.text.encode("utf-8")) + field_bytes + 512
        if arm.media == "pdf":
            prompt += 4096 * document.pages
        return arm.cost(prompt * 2, 0)
    if arm.model == LUNA:
        payload = json.dumps(luna_payload(document), ensure_ascii=False).encode("utf-8")
        return arm.cost(len(payload), LUNA_MAX_TOKENS)
    return Decimal("0")


CLOUDFLARE_CREDENTIALS = ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN")
LUNA_CREDENTIALS = ("OPENROUTER_API_KEY",)
ERROR_LIMIT = 240
ERROR_SECRET_TAIL = re.compile(
    r"\b(?:headers?|(?:proxy[-_ ])?authorization|(?:set[-_ ])?cookie|bearer|basic|"
    r"[\w-]*(?:token|api[-_ ]?key|password|secret)s?|credentials?|(?:x|cf)-[\w-]+)\b.*"
    r"|\b(?:[\w]+(?:-[\w]+)+|host|referer|origin)['\"]?\s*[:=].*"
    r"|(?:\b[a-z][a-z0-9+.-]*://|\bwww\.|(?<![\w.-])[\w.-]+\.[a-z]{2,}[/?#]"
    r"|(?<!\w)/[^\s]*/|[?&][\w.-]+=).*",
    re.IGNORECASE,
)
OPAQUE_CREDENTIAL = re.compile(r"\b(?:sk-[\w-]+|[\w-]{24,})(?:\.[\w-]+)*")


def provider_error(summary, body, env):
    """Keep diagnostic codes and scrub messages before exposing them to the report."""
    errors = (body.get("errors") or body.get("error")) if isinstance(body, dict) else None
    entries = errors if isinstance(errors, list) else [errors]
    credentials = sorted(
        {env[key] for key in (*CLOUDFLARE_CREDENTIALS, *LUNA_CREDENTIALS) if env.get(key)},
        key=len, reverse=True,
    )
    details = summary
    for entry in entries:
        code = entry.get("code") if isinstance(entry, dict) else None
        message = entry.get("message") if isinstance(entry, dict) else entry
        if isinstance(message, str):
            for credential in credentials:
                message = message.replace(credential, "[redacted]")
            message = unquote(message).replace(r"\/", "/")
            for credential in credentials:
                message = message.replace(credential, "[redacted]")
            message = " ".join(message.split())
            message = ERROR_SECRET_TAIL.sub("[redacted]", message, count=1)
            message = OPAQUE_CREDENTIAL.sub("[redacted]", message)
        else:
            message = ""
        if type(code) is int and 0 <= code < 1_000_000_000:
            message = f"[{code}] {message}".rstrip()
        if message:
            details += f" | {message}"
        if len(details) >= ERROR_LIMIT:
            return EvaluationError(details[:ERROR_LIMIT - 1] + "…")
    return EvaluationError(details)


def post(arm, document, env):
    if arm.cloudflare:
        account = env["CLOUDFLARE_ACCOUNT_ID"]
        url = f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/@cf/cloudflare/{arm.model}"
        token = env["CLOUDFLARE_API_TOKEN"]
        payload = cloudflare_payload(arm, document)
    else:
        url = "https://openrouter.ai/api/v1/chat/completions"
        token = env["OPENROUTER_API_KEY"]
        payload = luna_payload(document)
    try:
        response = requests.post(
            url, json=payload, headers={"Authorization": f"Bearer {token}"},
            timeout=(10, 120), allow_redirects=False,
        )
    except requests.RequestException:
        raise EvaluationError("Provider request failed") from None
    try:
        body = response.json()
    except ValueError:
        body = None
    if not 200 <= response.status_code < 300:
        raise provider_error(f"Provider request failed (HTTP {response.status_code})", body, env)
    if not isinstance(body, dict):
        raise EvaluationError(f"Provider returned an invalid JSON object (HTTP {response.status_code})")
    if arm.cloudflare:
        if body.get("success") is not True or not isinstance(body.get("result"), dict):
            raise provider_error("Cloudflare did not return a successful result", body, env)
        return body["result"]
    return body


def nonnegative_int(value):
    return value if type(value) is int and value >= 0 else None


def usage_and_charge(arm, response):
    raw_usage = response.get("usage")
    raw_usage = raw_usage if isinstance(raw_usage, dict) else {}
    usage = {field: nonnegative_int(raw_usage.get(field)) for field in USAGE_FIELDS}
    if arm.model == "poppler_rules":
        return dict.fromkeys(USAGE_FIELDS, 0), Decimal("0"), "deterministic"
    if arm.model == LUNA:
        usage["input_tokens"] = nonnegative_int(raw_usage.get("prompt_tokens"))
        usage["output_tokens"] = nonnegative_int(raw_usage.get("completion_tokens"))
        try:
            cost = Decimal(str(raw_usage.get("cost")))
        except InvalidOperation:
            cost = None
        if cost is not None and cost.is_finite() and cost >= 0:
            return usage, cost, "provider_usage"
    input_tokens = usage["input_tokens"]
    output_tokens = usage["output_tokens"]
    if input_tokens is not None and (output_tokens is not None or not arm.output_per_million):
        return usage, arm.cost(input_tokens, output_tokens or 0), "token_pricing"
    return usage, None, "unavailable"


def truncation(arm, response):
    if arm.cloudflare:
        value = response.get("truncated")
        return value if type(value) is bool else None
    if arm.model == "poppler_rules":
        return False
    choices = response.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        reason = choices[0].get("finish_reason")
        return reason == "length" if isinstance(reason, str) else None
    return None


def parse(arm, response, document):
    if arm.cloudflare:
        answers = response.get("answers")
        if not isinstance(answers, dict):
            raise EvaluationError("Cloudflare result has no answers object")
        if any(not isinstance(answers.get(field), dict) or "value" not in answers[field]
               for field in FIELD_TYPES):
            raise EvaluationError("Cloudflare result is missing a requested field or raw value")
        return answers, response.get("state_text")

    if arm.model == "poppler_rules":
        values = extract(document.text)
    else:
        try:
            values = json.loads(response["choices"][0]["message"]["content"])
        except (KeyError, IndexError, TypeError, ValueError, AttributeError):
            raise EvaluationError("Luna did not return a JSON object for scoring") from None
        if not isinstance(values, dict) or set(values) != set(FIELD_TYPES):
            raise EvaluationError("Luna returned a JSON object with unexpected fields")
        if any(value is not None and not isinstance(value, str) for value in values.values()):
            raise EvaluationError("Luna returned a value outside the nullable string schema")
    return {field: {"value": value} for field, value in values.items()}, None
