#!/usr/bin/env python3
"""Run the matched syllabus-deadline extraction benchmark."""

import argparse
import fcntl
import os
import shlex
import sys
from dataclasses import asdict
from decimal import Decimal, InvalidOperation
from pathlib import Path
from time import perf_counter

from corpus import EXPECTED
from documents import EvaluationError, read_document
from fixtures.make_pdfs import generate_pdfs
from providers import (
    ALL_ARMS, ARMS, CLOUDFLARE_CREDENTIALS, LUNA_CREDENTIALS, USAGE_FIELDS, V1_SCHEMA, V2_ARMS,
    estimated_charge, parse, post, truncation, usage_and_charge,
)
from scoring import score, summarize
from spend import LEDGER_NAME, Ledger, guard_git, money, write_json

REPO = Path(__file__).resolve().parents[2]
BASELINE = "poppler_rules"


def budget_arg(value):
    try:
        return money(value)
    except (InvalidOperation, ValueError):
        raise argparse.ArgumentTypeError("expected a finite, non-negative dollar amount") from None


def arguments(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generate-fixtures", action="store_true", help="write the selected synthetic PDFs")
    parser.add_argument("--arm", action="append", choices=["all", "v2", *ALL_ARMS],
                        help="repeat to select multiple arms")
    parser.add_argument("--cases", nargs="+", help="space- or comma-separated fixture IDs")
    parser.add_argument("--pdf", type=Path, help="run one unlabeled PDF instead of fixtures")
    parser.add_argument("--out-dir", type=Path, default=REPO / ".runtime/clairic-workers-ai")
    parser.add_argument("--env-file", type=Path)
    parser.add_argument("--budget-usd", type=budget_arg, default=Decimal("0.15"))
    parser.add_argument("--dry-run", action="store_true", help="prepare inputs and check budget without requests")
    args = parser.parse_args(argv)
    if args.pdf and (args.cases or args.generate_fixtures):
        parser.error("--pdf cannot be combined with --cases or --generate-fixtures")
    args.cases = list(dict.fromkeys(
        case for selection in args.cases for case in selection.split(",")
    )) if args.cases else list(EXPECTED)
    for case in args.cases:
        if case not in EXPECTED:
            parser.error(f"unknown fixture {case!r}; choose from {', '.join(EXPECTED)}")
    args.generate_only = args.generate_fixtures and not (args.arm or args.dry_run)
    requested = args.arm or [BASELINE]
    args.arms = list(ARMS) if "all" in requested else list(dict.fromkeys(
        name for selection in requested for name in (V2_ARMS if selection == "v2" else (selection,))
    ))
    return args


def read_env_file(path, required_keys):
    values = {}
    for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
        key, separator, value = line.strip().removeprefix("export ").partition("=")
        key = key.strip()
        if not separator or key not in required_keys:
            continue
        try:
            parts = shlex.split(value, comments=True)
            if len(parts) > 1:
                raise ValueError
        except ValueError:
            raise EvaluationError(f"Invalid credential assignment at {path}:{number}") from None
        values[key] = parts[0] if parts else ""
    return values


def credentials(arms, env_file):
    keys = set()
    for name in arms:
        if ALL_ARMS[name].cloudflare:
            keys.update(CLOUDFLARE_CREDENTIALS)
        elif name != BASELINE:
            keys.update(LUNA_CREDENTIALS)
    if not keys:
        return {}
    env = {}
    repo_env = REPO / ".env"
    if repo_env.is_file():
        env.update(read_env_file(repo_env, keys))
    if env_file:
        env.update(read_env_file(env_file, keys))
    env.update({key: os.environ[key] for key in keys if key in os.environ})
    missing = sorted(key for key in keys if not env.get(key))
    if missing:
        raise EvaluationError(f"Missing environment variables: {', '.join(missing)}")
    return env


def load_inputs(args, out_dir):
    native = any(ALL_ARMS[name].media == "pdf" for name in args.arms)
    if args.pdf:
        return [read_document("custom", args.pdf, native)]
    fixture_dir = guard_git(out_dir / "fixtures")
    paths = {case: fixture_dir / f"{case}.pdf" for case in args.cases}
    for path in paths.values():
        guard_git(path)
    generate_pdfs(fixture_dir, args.cases)
    if args.generate_only:
        print(f"Generated {len(paths)} fixtures in {fixture_dir}")
        return []
    return [read_document(case, path, native) for case, path in paths.items()]


def request_record(name, document, estimate, ledger, budget, env):
    arm = ALL_ARMS[name]
    record = {
        "case": document.case, "requested_model": arm.model, "served_model": None, "served_provider": None,
        "status": "skipped_budget", "latency_ms": None, "truncated": None,
        "usage": dict.fromkeys(USAGE_FIELDS), "cost_usd": None, "cost_source": None,
        "raw_response": None, "raw_values": None, "score": None,
    }
    entry = None
    if name != BASELINE:
        entry = ledger.reserve(name, document.case, estimate, budget)
        if entry is None:
            return record

    charge = None
    started = perf_counter()
    try:
        response = {"model": BASELINE} if name == BASELINE else post(arm, document, env)
        usage, charge, price_source = usage_and_charge(arm, response)
        model = response.get("model")
        provider = response.get("provider")
        record.update(raw_response=response, usage=usage, cost_source=price_source,
                      served_model=model if isinstance(model, str) else None,
                      served_provider=provider if isinstance(provider, str) else None,
                      cost_usd=str(charge) if charge is not None else None,
                      truncated=truncation(arm, response))
        answers, state_text = parse(arm, response, document)
        record.update(raw_values={field: answers[field]["value"] for field in arm.field_types},
                      score=score(document, arm, answers, state_text), status="ok")
    except EvaluationError as error:
        record.update(status="error", error=str(error))
    finally:
        record["latency_ms"] = round((perf_counter() - started) * 1000, 3)
        if entry is not None:
            ledger.settle(entry, charge)
    return record


def run(args, out_dir):
    report_path = out_dir / ("dry-run.json" if args.dry_run else "report.json")
    if not args.generate_only:
        guard_git(report_path)
        guard_git(out_dir / LEDGER_NAME)
    documents = load_inputs(args, out_dir)
    if args.generate_only:
        return 0
    ledger = Ledger(out_dir)
    estimates = {
        name: {doc.case: estimated_charge(ALL_ARMS[name], doc) for doc in documents} for name in args.arms
    }
    totals = {name: sum(charges.values(), Decimal("0")) for name, charges in estimates.items()}
    estimate = sum(totals.values(), Decimal("0"))
    fits = ledger.fits(estimate, args.budget_usd)
    report = {
        "budget_usd": str(args.budget_usd), "estimated_usd": str(estimate),
        "ledger_start_usd": str(ledger.total), "budget_fits": fits,
        "documents": [doc.provenance() for doc in documents],
        "oracle": {doc.case: asdict(EXPECTED[doc.case]) if EXPECTED[doc.case] else None
                   for doc in documents if doc.case in EXPECTED},
        "arms": {
            name: {
                "requested_model": ALL_ARMS[name].model, "media": ALL_ARMS[name].media,
                "schema_kind": ALL_ARMS[name].schema_kind,
                "estimated_usd": str(totals[name]),
                "estimated_case_usd": {case: str(charge) for case, charge in estimates[name].items()},
            } for name in args.arms
        },
    }
    if args.dry_run:
        write_json(report_path, report)
        print(f"Dry run: {len(documents)} PDFs, {len(args.arms)} arms, "
              f"{len(documents) * len(args.arms)} planned evaluations")
        for name, total in totals.items():
            print(f"{name}: estimated ${total}")
        print(f"Estimated total ${estimate} + ledger ${ledger.total} against ${args.budget_usd} budget")
        print(f"Wrote {report_path}")
    if not fits:
        raise EvaluationError(f"Budget preflight failed: ${estimate} estimated + ${ledger.total} accounted "
                              f"exceeds ${args.budget_usd}")
    if args.dry_run:
        return 0

    env = credentials(args.arms, args.env_file)
    failed = False
    for name in args.arms:
        records = [request_record(name, doc, estimates[name][doc.case], ledger, args.budget_usd, env)
                   for doc in documents]
        cost = sum((money(r["cost_usd"]) for r in records if r["cost_usd"] is not None), Decimal("0"))
        schema_kind = ALL_ARMS[name].schema_kind
        summary = summarize(records, cost, schema_kind)
        report["arms"][name].update(results=records, summary=summary)
        failed |= bool(summary["errors"] or summary["skipped_budget"])
        if schema_kind == V1_SCHEMA:
            deadline = summary["deadline_grounded"]
            strict = summary["strict_all_fields_grounded"]
            metrics = (f"{deadline['count']}/{deadline['observed']} deadlines grounded, "
                       f"{strict['count']}/{strict['observed']} strict all-fields grounded")
        else:
            deadline = summary["deadline_exact"]
            all_fields = summary["all_fields_exact"]
            fpr = summary["negative_deadline_false_positive_rate"]
            rate = f"{fpr:.1%}" if fpr is not None else "n/a"
            metrics = (f"{deadline['count']}/{deadline['observed']} deadlines exact, "
                       f"{all_fields['count']}/{all_fields['observed']} all-fields exact, neg deadline FPR {rate}")
        cost_note = f" ({summary['unknown_cost_attempts']} unknown)" if summary["unknown_cost_attempts"] else ""
        print(f"{name}: {summary['scored']}/{summary['scheduled']} scored, "
              f"{metrics}, "
              f"{summary['errors']} errors, {summary['skipped_budget']} budget skips, cost ${cost}{cost_note}")
    report["ledger_end_usd"] = str(ledger.total)
    write_json(report_path, report)
    print(f"Wrote {report_path}")
    if ledger.total > args.budget_usd and ledger.total > money(report["ledger_start_usd"]):
        print(f"Final accounted spend ${ledger.total} exceeded the ${args.budget_usd} budget", file=sys.stderr)
        failed = True
    return int(failed)


def main(argv=None):
    args = arguments(argv)
    try:
        out_dir = guard_git(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        # Preflight and reservations must see a single shared ledger per output directory.
        fd = os.open(out_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            return run(args, out_dir)
        finally:
            os.close(fd)
    except (EvaluationError, OSError, RuntimeError, UnicodeError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
