"""Measure typed values, source grounding and abstention independently."""

from statistics import mean, median

from corpus import EXPECTED
from providers import FIELD_TYPES, SCHEMA_FIELDS, USAGE_FIELDS, V1_SCHEMA

DEADLINE_FIELDS = {"due_date", "due_time", "due_datetime", "deadline_text"}
RAW_METRICS = {
    V1_SCHEMA: ("due_date", "due_time"),
    "typed_date_time": ("due_date", "due_time"),
    "typed_datetime": ("due_datetime_strict", "due_datetime_with_utc_z", "due_date_prefix_match"),
    "liquid_date_text_time": ("due_date", "due_time_exact_24h", "due_time_in_printed_deadline"),
}
QUOTE_METRICS = ("quote_verbatim", "quote_normalized", "operative_quote")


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


def normalize_whitespace(value):
    return " ".join(value.split()) if isinstance(value, str) else ""


def abstention(answer):
    p_null = answer.get("p_null")
    return {
        "raw_value_null": answer["value"] is None,
        "p_null_at_least_0_5": p_null >= 0.5 if type(p_null) in (int, float) and 0 <= p_null <= 1 else None,
    }


def expected_page_text(text, expected):
    pages = text.split("\f")
    return pages[expected.page - 1] if expected.page <= len(pages) else None


def quote_grounding(source, quote):
    return {
        "quote_verbatim": contains(source, quote),
        "quote_normalized": contains(normalize_whitespace(source), normalize_whitespace(quote)),
    }


def time_matches(raw_time, expected_time):
    return raw_time == expected_time or (expected_time is not None and raw_time == f"{expected_time}:00")


def score(document, arm, answers, state_text):
    if arm.schema_kind != V1_SCHEMA:
        return score_v2(document, arm, answers, state_text)

    values = {field: answers[field]["value"] for field in FIELD_TYPES}
    quote = values["evidence_quote"]
    uses_state = arm.media == "pdf" and isinstance(state_text, str) and bool(state_text.strip())
    grounding_source = state_text if uses_state else document.text
    normalized_quote = normalize_whitespace(quote)
    span_text = {field: source_slice(answers[field], state_text) for field in FIELD_TYPES}
    span_quote = span_text["evidence_quote"]
    grounding = {
        **quote_grounding(grounding_source, quote),
        "span_text": span_text,
        "evidence_span_exact": (span_quote is not None and quote == span_quote) if arm.cloudflare else None,
        "operative_quote": None,
    }
    result = {"kind": "unlabeled", "raw_typed_exact": None, "verbatim_grounding": grounding,
              "abstention": {}, "deadline_grounded": None, "strict_all_fields_grounded": None}
    if document.case not in EXPECTED:
        return result
    expected = EXPECTED[document.case]
    if expected is None:
        result["kind"] = "negative"
        result["abstention"] = {field: abstention(answers[field]) for field in FIELD_TYPES}
        return result

    result["kind"] = "positive"
    result["raw_typed_exact"] = {
        "due_date": values["due_date"] == expected.due_date,
        "due_time": time_matches(values["due_time"], expected.due_time),
    }
    quote_on_expected_page = grounding["quote_normalized"]
    if quote_on_expected_page and not uses_state:
        expected_page = expected_page_text(grounding_source, expected)
        quote_on_expected_page = contains(normalize_whitespace(expected_page), normalized_quote)
    grounding["operative_quote"] = (
        quote_on_expected_page and contains(normalized_quote, normalize_whitespace(expected.printed_deadline))
    )
    if expected.due_time is None:
        result["abstention"]["due_time"] = abstention(answers["due_time"])
    result["deadline_grounded"] = all(result["raw_typed_exact"].values()) and grounding["operative_quote"]
    result["strict_all_fields_grounded"] = (
        result["deadline_grounded"]
        and values["course_name"] == expected.course_name
        and values["assessment_name"] == expected.assessment_name
    )
    return result


def score_v2(document, arm, answers, state_text):
    schema = arm.schema_kind
    values = {field: answers[field]["value"] for field in arm.field_types}
    expected = EXPECTED.get(document.case)
    expected_page = normalize_whitespace(expected_page_text(document.text, expected)) if expected else None
    span_source = state_text if isinstance(state_text, str) and state_text.strip() else document.text
    native_spans = {}
    for field, value in values.items():
        span = source_slice(answers[field], document.text if schema == "liquid_date_text_time" else span_source)
        metrics = {"span_text": span}
        if schema == "liquid_date_text_time":
            metrics["span_on_expected_page"] = contains(expected_page, normalize_whitespace(span))
        else:
            metrics["span_exact"] = span is not None and value == span
        native_spans[field] = metrics

    result = {
        "kind": "unlabeled", "raw_typed_exact": None, "verbatim_grounding": None, "abstention": {},
        "native_spans": native_spans, "deadline_exact": None, "all_fields_exact": None,
        "date_only_fabricated_time": None,
    }
    if schema == "text_span":
        result["verbatim_grounding"] = {
            **quote_grounding(document.text, values["deadline_text"]),
            "operative_quote": None,
            "deadline_span_exact": native_spans["deadline_text"]["span_exact"],
        }
    if document.case not in EXPECTED:
        return result
    if expected is None:
        result["kind"] = "negative"
        result["abstention"] = {field: abstention(answers[field]) for field in values}
        return result

    result["kind"] = "positive"
    if "due_time" in values and expected.due_time is None:
        result["abstention"]["due_time"] = abstention(answers["due_time"])
    if schema == "typed_date_time":
        exact = {
            "due_date": values["due_date"] == expected.due_date,
            "due_time": time_matches(values["due_time"], expected.due_time),
        }
        deadline_exact = all(exact.values())
    elif schema == "typed_datetime":
        value = values["due_datetime"]
        if expected.due_time is None:
            strict = value == expected.due_date
            with_utc_z = False
            result["date_only_fabricated_time"] = isinstance(value, str) and value.startswith(f"{expected.due_date}T")
        else:
            minute = f"{expected.due_date}T{expected.due_time}"
            strict = value in (minute, f"{minute}:00")
            with_utc_z = value in (f"{minute}Z", f"{minute}:00Z")
        exact = {
            "due_datetime_strict": strict,
            "due_datetime_with_utc_z": with_utc_z,
            "due_date_prefix_match": isinstance(value, str) and value.startswith(expected.due_date),
        }
        deadline_exact = strict
    elif schema == "liquid_date_text_time":
        raw_time = values["due_time"]
        exact = {
            "due_date": values["due_date"] == expected.due_date,
            "due_time_exact_24h": time_matches(raw_time, expected.due_time),
            "due_time_in_printed_deadline": (
                raw_time is None if expected.due_time is None
                else isinstance(raw_time, str) and contains(expected.printed_deadline, raw_time.strip())
            ),
        }
        deadline_exact = exact["due_date"] and exact["due_time_in_printed_deadline"]
    else:  # text_span
        exact = None
        quote = normalize_whitespace(values["deadline_text"])
        deadline_exact = (
            contains(expected_page, quote) and contains(quote, normalize_whitespace(expected.printed_deadline))
        )
        result["verbatim_grounding"]["operative_quote"] = deadline_exact

    result["raw_typed_exact"] = exact
    result["deadline_exact"] = deadline_exact
    result["all_fields_exact"] = (
        deadline_exact and values["course_name"] == expected.course_name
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


def negative_false_positive_rate(negatives, fields):
    if not negatives:
        return None
    return mean(any(not result[field]["raw_value_null"] for field in fields) for result in negatives)


def summarize(records, total_cost, schema_kind=V1_SCHEMA):
    fields = SCHEMA_FIELDS[schema_kind]
    scored = [record["score"] for record in records if record["score"] is not None]
    positives = [result for result in scored if result["kind"] == "positive"]
    negatives = [result["abstention"] for result in scored if result["kind"] == "negative"]
    no_time = [result["abstention"]["due_time"] for result in positives if "due_time" in result["abstention"]]
    deadline_fpr = negative_false_positive_rate(negatives, DEADLINE_FIELDS.intersection(fields))
    raw_metrics = RAW_METRICS.get(schema_kind)
    latency = [record["latency_ms"] for record in records if record["latency_ms"] is not None]
    usage = {}
    for field in USAGE_FIELDS:
        values = [record["usage"][field] for record in records if record["usage"][field] is not None]
        usage[field] = {"total": sum(values) if values else None, "observed": len(values)}
    unknown_costs = sum(record["cost_usd"] is None and record["latency_ms"] is not None for record in records)
    summary = {
        "schema_kind": schema_kind,
        "scheduled": len(records),
        "scored": len(scored),
        "errors": sum(record["status"] == "error" for record in records),
        "skipped_budget": sum(record["status"] == "skipped_budget" for record in records),
        "raw_typed_exact": {
            field: count_flags(result["raw_typed_exact"][field] for result in positives)
            for field in raw_metrics
        } if raw_metrics else None,
        "abstention": {
            "negative_fields": {
                field: abstention_summary([result[field] for result in negatives]) for field in fields
            },
            "negative_case_false_positive_rate": negative_false_positive_rate(negatives, fields),
            "negative_deadline_false_positive_rate": deadline_fpr,
            "positive_missing_due_time": abstention_summary(no_time),
        },
        "truncated": count_flags(record["truncated"] for record in records),
        "served_models": sorted({record["served_model"] for record in records if record["served_model"]}),
        "served_providers": sorted({record["served_provider"] for record in records if record.get("served_provider")}),
        "latency_ms": {"p50": median(latency), "mean": mean(latency)} if latency else None,
        "usage": usage,
        "total_cost_usd": str(total_cost),
        "unknown_cost_attempts": unknown_costs,
    }
    quote_metrics = {
        V1_SCHEMA: (*QUOTE_METRICS, "evidence_span_exact"),
        "text_span": (*QUOTE_METRICS, "deadline_span_exact"),
    }.get(schema_kind)
    summary["verbatim_grounding"] = {
        metric: count_flags(result["verbatim_grounding"][metric] for result in positives)
        for metric in quote_metrics
    } if quote_metrics else None
    if schema_kind == V1_SCHEMA:
        deadline_metric, all_fields_metric = "deadline_grounded", "strict_all_fields_grounded"
    else:
        deadline_metric, all_fields_metric = "deadline_exact", "all_fields_exact"
        span_metric = "span_on_expected_page" if schema_kind == "liquid_date_text_time" else "span_exact"
        summary.update(
            negative_deadline_false_positive_rate=deadline_fpr,
            native_spans={
                field: {span_metric: count_flags(result["native_spans"][field][span_metric] for result in positives)}
                for field in fields
            },
            date_only_fabricated_time=count_flags(result["date_only_fabricated_time"] for result in positives),
        )
    for metric in (deadline_metric, all_fields_metric):
        counts = count_flags(result[metric] for result in positives)
        summary[metric] = counts
        summary[f"cost_per_{metric}_usd"] = (
            str(total_cost / counts["count"]) if counts["count"] and not unknown_costs else None
        )
    return summary
