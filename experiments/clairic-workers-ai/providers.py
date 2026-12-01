"""Request construction, raw response parsing and price accounting."""

import base64
import json
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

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
    "course_name": "Copy the exact course name. Copie o nome exato da disciplina.",
    "assessment_name": "Copy the exact graded assessment name. Copie o nome exato da avaliação.",
    "due_date": "Return the printed assessment date (YYYY-MM-DD). Use a data da avaliação (AAAA-MM-DD).",
    "due_time": (
        "Return only a time printed for that deadline (24-hour HH:MM). Never assume midnight. "
        "Use somente o horário impresso para esse prazo (HH:MM de 24 horas). Não presuma meia-noite."
    ),
    "evidence_quote": (
        "Copy the shortest contiguous passage containing the operative printed date and, if given, "
        "its time. Preserve exact characters and whitespace. Copie um trecho contínuo com a data e, "
        "se houver, o horário vigentes. Preserve os caracteres e espaços originais."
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


def cloudflare_payload(arm, document):
    fields = {
        field: {"type": kind, "nullable": True, "instructions": f"{POLICY} {INSTRUCTIONS[field]}"}
        for field, kind in FIELD_TYPES.items()
    }
    payload = {"model": arm.model, "fields": fields, "options": {"return_state_text": True}}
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
        field_bytes = sum(len((POLICY + value).encode("utf-8")) for value in INSTRUCTIONS.values())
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
        body = response.json()
    except (requests.RequestException, ValueError):
        raise EvaluationError("Provider request failed or returned invalid JSON") from None
    if not 200 <= response.status_code < 300 or not isinstance(body, dict):
        raise EvaluationError(f"Provider request failed (HTTP {response.status_code})")
    if arm.cloudflare:
        if body.get("success") is not True or not isinstance(body.get("result"), dict):
            raise EvaluationError("Cloudflare did not return a successful result")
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
