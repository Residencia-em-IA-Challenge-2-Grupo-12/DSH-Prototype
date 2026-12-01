"""Measure typed values, source grounding and abstention independently."""

from statistics import mean, median

from corpus import EXPECTED
from providers import FIELD_TYPES, USAGE_FIELDS


def source_slice(answer, state_text):
    span = answer.get("span")
    if not isinstance(state_text, str) or not isinstance(span, list) or len(span) != 2:
        return None
    start, end = span
    if type(start) is int and type(end) is int and 0 <= start < end <= len(state_text):
        return state_text[start:end]
    return None


def contains(source, value):
    return isinstance(source, str) and isinstance(value, str) and bool(value) and value in source


def abstention(answer):
    p_null = answer.get("p_null")
    return {
        "raw_value_null": answer["value"] is None,
        "p_null_at_least_0_5": p_null >= 0.5 if type(p_null) in (int, float) and 0 <= p_null <= 1 else None,
    }


def score(document, arm, answers, state_text):
    values = {field: answers[field]["value"] for field in FIELD_TYPES}
    quote = values["evidence_quote"]
    source = state_text if arm.media == "pdf" else document.text
    span_text = {field: source_slice(answers[field], state_text) for field in FIELD_TYPES}
    span_quote = span_text["evidence_quote"]
    grounding = {
        "quote_verbatim": contains(source, quote),
        "span_text": span_text,
        "evidence_span_exact": (
            contains(source, span_quote) and quote == span_quote if arm.cloudflare else None
        ),
        "operative_quote": None,
    }
    result = {"kind": "unlabeled", "raw_typed_exact": None, "verbatim_grounding": grounding,
              "abstention": {}, "correctly_grounded": None}
    if document.case not in EXPECTED:
        return result
    expected = EXPECTED[document.case]
    if expected is None:
        result["kind"] = "negative"
        result["abstention"] = {field: abstention(answers[field]) for field in FIELD_TYPES}
        return result

    result["kind"] = "positive"
    result["raw_typed_exact"] = {
        field: values[field] == getattr(expected, field) for field in ("due_date", "due_time")
    }
    expected_source = source
    if arm.media == "text":
        pages = source.split("\f")
        expected_source = pages[expected.page - 1] if expected.page <= len(pages) else None
    grounding["operative_quote"] = (
        contains(expected_source, quote) and expected.printed_deadline in quote
    )
    if expected.due_time is None:
        result["abstention"]["due_time"] = abstention(answers["due_time"])
    result["correctly_grounded"] = (
        all(result["raw_typed_exact"].values()) and grounding["operative_quote"]
        and values["course_name"] == expected.course_name
        and values["assessment_name"] == expected.assessment_name
    )
    return result


def count_flags(flags):
    known = [flag for flag in flags if flag is not None]
    return {"count": sum(known), "observed": len(known)}


def abstention_summary(records):
    raw = count_flags(record["raw_value_null"] for record in records)
    return {
        "raw_value_null": raw,
        "p_null_at_least_0_5": count_flags(record["p_null_at_least_0_5"] for record in records),
        "false_positive_rate": (raw["observed"] - raw["count"]) / raw["observed"] if raw["observed"] else None,
    }


def summarize(records, total_cost):
    scored = [record["score"] for record in records if record["score"] is not None]
    positives = [result for result in scored if result["kind"] == "positive"]
    negatives = [result["abstention"] for result in scored if result["kind"] == "negative"]
    no_time = [result["abstention"]["due_time"] for result in positives if result["abstention"]]
    correctly_grounded = count_flags(result["correctly_grounded"] for result in positives)
    latency = [record["latency_ms"] for record in records if record["latency_ms"] is not None]
    usage = {}
    for field in USAGE_FIELDS:
        values = [record["usage"][field] for record in records if record["usage"][field] is not None]
        usage[field] = {"total": sum(values) if values else None, "observed": len(values)}
    unknown_costs = sum(record["cost_usd"] is None and record["latency_ms"] is not None for record in records)
    return {
        "scheduled": len(records),
        "scored": len(scored),
        "errors": sum(record["status"] == "error" for record in records),
        "skipped_budget": sum(record["status"] == "skipped_budget" for record in records),
        "raw_typed_exact": {
            field: count_flags(result["raw_typed_exact"][field] for result in positives)
            for field in ("due_date", "due_time")
        },
        "verbatim_grounding": {
            metric: count_flags(result["verbatim_grounding"][metric] for result in positives)
            for metric in ("quote_verbatim", "operative_quote", "evidence_span_exact")
        },
        "abstention": {
            "negative_fields": {
                field: abstention_summary([result[field] for result in negatives]) for field in FIELD_TYPES
            },
            "negative_case_false_positive_rate": (
                mean(any(not field["raw_value_null"] for field in result.values()) for result in negatives)
                if negatives else None
            ),
            "positive_missing_due_time": abstention_summary(no_time),
        },
        "correctly_grounded": correctly_grounded,
        "truncated": count_flags(record["truncated"] for record in records),
        "served_models": sorted({record["served_model"] for record in records if record["served_model"]}),
        "latency_ms": {"p50": median(latency), "mean": mean(latency)} if latency else None,
        "usage": usage,
        "total_cost_usd": str(total_cost),
        "unknown_cost_attempts": unknown_costs,
        "cost_per_correctly_grounded_usd": (
            str(total_cost / correctly_grounded["count"]) if correctly_grounded["count"] and not unknown_costs else None
        ),
    }
