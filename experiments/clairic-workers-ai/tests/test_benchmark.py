import base64
import io
import json
import os
import subprocess
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import providers
import run
from corpus import EXPECTED
from documents import EvaluationError, PDF_MAX_BYTES, read_document
from fixtures.make_pdfs import Page, generate_pdfs, pdf
from scoring import score, source_slice, summarize
from spend import Ledger

PT_CASE = "pt-ementa-tabela-2p"
PT_AMENDMENT = "pt-ementa-retificacao-3p"
EN_PROSE = "en-syllabus-prose-4p"
NO_TIME = "pt-ementa-sem-hora-2p"
NEGATIVE = "neg-pt-ementa-sem-prazos"
FIELDS = {"course_name", "assessment_name", "due_date", "due_time", "evidence_quote"}
CF_ENV = {"CLOUDFLARE_ACCOUNT_ID": "test-account", "CLOUDFLARE_API_TOKEN": "offline-token"}


class OfflineTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.out = self.root / "output"
        self.addCleanup(patch.stopall)
        patch("requests.sessions.Session.request", side_effect=AssertionError("Network disabled in tests")).start()

    def document(self, case=PT_CASE, native=True):
        generate_pdfs(self.root, [case])
        return read_document(case, self.root / f"{case}.pdf", native)

    def cli(self, *argv):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            status = run.main(["--out-dir", str(self.out), *map(str, argv)])
        return status, stdout.getvalue(), stderr.getvalue()

    def artifact(self, filename):
        return json.loads((self.out / filename).read_text(encoding="utf-8"))


class CorpusTests(OfflineTest):
    def test_all_ten_pdfs_have_expected_pages_oracle_and_utf8_text(self):
        generate_pdfs(self.root)
        self.assertEqual({path.stem for path in self.root.glob("*.pdf")}, set(EXPECTED))
        self.assertEqual(sum(label is not None for label in EXPECTED.values()), 6)
        for case, expected in EXPECTED.items():
            with self.subTest(case=case):
                path = self.root / f"{case}.pdf"
                document = read_document(case, path, native=True)
                direct = subprocess.check_output(["pdftotext", "-layout", "-enc", "UTF-8", str(path), "-"])
                self.assertEqual(document.text.encode("utf-8"), direct)
                self.assertNotIn("\ufffd", document.text)
                if expected is None:
                    self.assertIn(document.pages, (1, 2))
                else:
                    self.assertEqual(document.pages, int(case[-2]))
                    self.assertIn(expected.course_name, document.text)
                    self.assertIn(expected.assessment_name, document.text)
                    page = document.text.split("\f")[expected.page - 1]
                    self.assertIn(expected.printed_deadline, " ".join(page.split()))
                    self.assertNotRegex(document.text, r"(?im)^(?:Course|Disciplina|Assessment|Avaliação):")
        self.assertIn("Relatório de Replicação", self.document().text)
        self.assertIn("às 18h30", self.document().text)
        self.assertIn("Práticas de Observação", self.document(NEGATIVE).text)

    def test_native_pdf_has_size_and_page_caps_text_does_not(self):
        document = self.document()
        with document.path.open("ab") as source:
            source.truncate(PDF_MAX_BYTES + 1)
        with self.assertRaisesRegex(EvaluationError, "exceeds 4 MiB"):
            read_document(PT_CASE, document.path, native=True)

        pages = [Page("Test", "Long PDF", "Page content") for _ in range(5)]
        document.path.write_bytes(pdf(pages))
        with self.assertRaisesRegex(EvaluationError, r"exceeds 4 pages \(5\)"):
            read_document(PT_CASE, document.path, native=True)
        self.assertEqual(read_document(PT_CASE, document.path, native=False).pages, 5)


class ProviderTests(OfflineTest):
    def test_workers_ai_rest_requests_use_only_contract_keys_for_all_four_arms(self):
        document = self.document()
        result = {"model": "served-model", "truncated": True, "state_text": "returned"}
        response = Mock(status_code=200)
        response.json.return_value = {"success": True, "result": result}
        with patch("providers.requests.post", return_value=response) as send:
            for arm in providers.ARMS.values():
                if not arm.cloudflare:
                    continue
                with self.subTest(model=arm.model, media=arm.media):
                    self.assertIs(providers.post(arm, document, CF_ENV), result)
                    url, = send.call_args.args
                    kwargs = send.call_args.kwargs
                    self.assertEqual(url, f"https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/"
                                          f"@cf/cloudflare/{arm.model}")
                    self.assertEqual(kwargs["headers"], {"Authorization": "Bearer offline-token"})
                    self.assertFalse(kwargs["allow_redirects"])
                    body = kwargs["json"]
                    self.assertEqual(body["model"], arm.model)
                    self.assertEqual(body["options"], {"return_state_text": True})
                    self.assertEqual(set(body["fields"]), FIELDS)
                    for field, definition in body["fields"].items():
                        self.assertEqual(set(definition), {"type", "nullable", "instructions"})
                        self.assertEqual(definition["type"], providers.FIELD_TYPES[field])
                        self.assertIs(definition["nullable"], True)
                        self.assertLess(len(definition["instructions"].encode("utf-8")), 256)
                        self.assertIn("senão null", definition["instructions"])
                    input_key = "state" if arm.media == "text" else "documents"
                    self.assertEqual(set(body), {"model", "options", "fields", input_key})
                    if input_key == "state":
                        self.assertEqual(body["state"], document.text)
                    else:
                        entry, = body["documents"]
                        self.assertEqual(set(entry), {"content_type", "base64"})
                        self.assertEqual(entry["content_type"], "application/pdf")
                        self.assertEqual(base64.b64decode(entry["base64"]), document.path.read_bytes())

    def test_luna_uses_same_text_and_requires_strict_nullable_schema(self):
        document = self.document()
        body = {"model": "openai/gpt-6-luna"}
        response = Mock(status_code=200)
        response.json.return_value = body
        with patch("providers.requests.post", return_value=response) as send:
            result = providers.post(providers.ARMS["gpt6_luna_text"], document, {"OPENROUTER_API_KEY": "luna-token"})
        self.assertIs(result, body)
        self.assertEqual(send.call_args.args, ("https://openrouter.ai/api/v1/chat/completions",))
        self.assertEqual(send.call_args.kwargs["headers"], {"Authorization": "Bearer luna-token"})
        payload = send.call_args.kwargs["json"]
        self.assertEqual(payload["model"], "openai/gpt-6-luna")
        flash = providers.cloudflare_payload(providers.ARMS["clairic_flash_text"], document)
        self.assertEqual(payload["messages"][-1], {"role": "user", "content": flash["state"]})
        self.assertTrue(payload["provider"]["require_parameters"])
        schema = payload["response_format"]["json_schema"]
        self.assertTrue(schema["strict"])
        self.assertFalse(schema["schema"]["additionalProperties"])
        self.assertEqual(set(schema["schema"]["required"]), FIELDS)
        for definition in schema["schema"]["properties"].values():
            self.assertEqual(definition["type"], ["string", "null"])

    def test_costs_preserve_all_workers_ai_counters_and_prefer_luna_usage_cost(self):
        usage = {"input_tokens": 1000, "output_tokens": 200, "state_tokens": 600,
                 "image_tokens": 100, "schema_tokens": 300, "passes": 2}
        for name, expected in [("clairic_flash_text", "0.0001"), ("clairic_27b_pdf", "0.00024")]:
            self.assertEqual(providers.usage_and_charge(providers.ARMS[name], {"usage": usage}),
                             (usage, Decimal(expected), "token_pricing"))
        luna = providers.ARMS["gpt6_luna_text"]
        response = {"usage": {"prompt_tokens": 1000, "completion_tokens": 200, "cost": 0}}
        counts, cost, source = providers.usage_and_charge(luna, response)
        self.assertEqual((counts["input_tokens"], counts["output_tokens"], cost, source),
                         (1000, 200, Decimal("0"), "provider_usage"))
        response["usage"]["cost"] = "0.00231"
        self.assertEqual(providers.usage_and_charge(luna, response)[1], Decimal("0.00231"))
        del response["usage"]["cost"]
        self.assertEqual(providers.usage_and_charge(luna, response)[1:], (Decimal("0.0002"), "token_pricing"))
        del response["usage"]["completion_tokens"]
        self.assertEqual(providers.usage_and_charge(luna, response)[1:], (None, "unavailable"))

    def test_cloudflare_parsing_preserves_raw_answer_fields(self):
        arm = providers.ARMS["clairic_27b_pdf"]
        answers = dict.fromkeys(FIELDS, {"value": None, "guess": "draft", "p_null": 0.3, "confidence": 0.5,
                                        "span": [0, 5], "valid": True, "complete": False, "other": [1]})
        response = {"answers": answers, "state_text": "draft", "truncated": True}
        self.assertEqual(providers.parse(arm, response, None), (answers, "draft"))
        self.assertIs(providers.truncation(arm, response), True)
        del answers["due_time"]
        with self.assertRaisesRegex(EvaluationError, "missing a requested field"):
            providers.parse(arm, response, None)

    def test_luna_rejects_output_outside_schema(self):
        arm = providers.ARMS["gpt6_luna_text"]
        values = dict.fromkeys(FIELDS)
        response = {"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(values)}}]}
        self.assertEqual(providers.parse(arm, response, None)[0], {field: {"value": None} for field in FIELDS})
        values["due_time"] = 0
        response["choices"][0]["message"]["content"] = json.dumps(values)
        with self.assertRaisesRegex(EvaluationError, "outside the nullable string schema"):
            providers.parse(arm, response, None)

    def test_cloudflare_unsuccessful_envelope_keeps_codes_and_scrubs_secrets(self):
        response = Mock(status_code=200)
        response.json.return_value = {"success": False, "errors": [
            {"code": 10000, "message": "Account test-account is unavailable", "headers": {"x-key": "private-value"}},
            {"code": 400, "message": "Invalid field\nAuthorization: Bearer another-private-value"},
        ]}
        with patch("providers.requests.post", return_value=response):
            with self.assertRaises(EvaluationError) as error:
                providers.post(providers.ARMS["clairic_flash_text"], self.document(), CF_ENV)
        detail = str(error.exception)
        self.assertIn("[10000] Account [redacted] is unavailable", detail)
        self.assertIn("[400] Invalid field", detail)
        for secret in ("test-account", "Authorization", "Bearer", "private-value"):
            self.assertNotIn(secret, detail)

    def test_http_error_preserves_diagnostic_and_status_with_bounded_sanitized_details(self):
        response = Mock(status_code=429)
        response.json.return_value = {"error": {
            "code": 429,
            "message": "Rate limit exceeded at https%3A%2F%2Fprovider.test%2Fpath%3Fkey%3Dprivate-url-value",
            "metadata": {"secret": "private-metadata"},
        }}
        arm = providers.ARMS["gpt6_luna_text"]
        document = self.document()
        env = {"OPENROUTER_API_KEY": "luna-token"}
        with patch("providers.requests.post", return_value=response):
            with self.assertRaisesRegex(EvaluationError, r"HTTP 429.*\[429\] Rate limit exceeded") as error:
                providers.post(arm, document, env)
            for secret in ("provider.test", "private-url-value", "private-metadata"):
                self.assertNotIn(secret, str(error.exception))

            response.json.return_value = {"error": "Invalid field " + "details " * 80}
            with self.assertRaisesRegex(EvaluationError, "Invalid field") as error:
                providers.post(arm, document, env)
            self.assertEqual(len(str(error.exception)), 240)

            response.json.side_effect = ValueError("offline body with a secret")
            with self.assertRaisesRegex(EvaluationError, r"HTTP 429") as error:
                providers.post(arm, document, env)
            self.assertNotIn("secret", str(error.exception))


class ScoringTests(OfflineTest):
    def test_verbatim_quote_and_spans_do_not_rescue_null_typed_values(self):
        document = self.document()
        oracle = EXPECTED[document.case]
        text = document.text
        quote = oracle.printed_deadline
        start = text.index(quote)
        span = [start, start + len(quote)]
        answers = {
            "course_name": {"value": oracle.course_name}, "assessment_name": {"value": oracle.assessment_name},
            "due_date": {"value": None, "guess": oracle.due_date, "span": span},
            "due_time": {"value": None, "guess": oracle.due_time, "span": span},
            "evidence_quote": {"value": quote, "span": span},
        }
        arm = providers.ARMS["clairic_flash_text"]
        result = score(document, arm, answers, text)
        self.assertEqual(result["raw_typed_exact"], {"due_date": False, "due_time": False})
        grounding = result["verbatim_grounding"]
        self.assertTrue(grounding["operative_quote"])
        self.assertTrue(grounding["evidence_span_exact"])
        self.assertEqual(grounding["span_text"]["due_time"], quote)
        self.assertFalse(result["deadline_grounded"])
        self.assertFalse(result["strict_all_fields_grounded"])
        answers["due_date"]["value"] = oracle.due_date
        answers["due_time"]["value"] = oracle.due_time
        answers["evidence_quote"]["value"] = quote.replace("às", "as")
        result = score(document, arm, answers, text)
        self.assertEqual(result["raw_typed_exact"], {"due_date": True, "due_time": True})
        self.assertFalse(result["verbatim_grounding"]["quote_verbatim"])
        self.assertFalse(result["verbatim_grounding"]["quote_normalized"])
        self.assertFalse(result["verbatim_grounding"]["evidence_span_exact"])

    def test_native_grounding_uses_returned_state_and_text_arm_uses_original_source(self):
        document = self.document()
        quote = EXPECTED[PT_CASE].printed_deadline
        returned = f"Native only: {quote}"
        start = returned.index(quote)
        answers = {field: {"value": None} for field in FIELDS}
        answers["evidence_quote"] = {"value": returned, "span": [0, len(returned)]}
        native = score(document, providers.ARMS["clairic_flash_pdf"], answers, returned)
        text = score(document, providers.ARMS["clairic_flash_text"], answers, returned)
        self.assertTrue(native["verbatim_grounding"]["operative_quote"])
        self.assertFalse(text["verbatim_grounding"]["quote_verbatim"])
        self.assertTrue(text["verbatim_grounding"]["evidence_span_exact"])
        self.assertEqual(source_slice({"span": [start, len(returned)]}, returned), quote)
        for span in ([True, 5], [-1, 5], [0, len(returned) + 1], [3, 3], None):
            self.assertIsNone(source_slice({"span": span}, returned))

    def test_native_fallback_normalizes_line_breaks_without_fabricating_spans(self):
        document = self.document(PT_AMENDMENT)
        oracle = EXPECTED[PT_AMENDMENT]
        quote = oracle.printed_deadline
        self.assertNotIn(quote, document.text)  # The PDF breaks the printed deadline across two lines.
        start = document.text.index(quote.split()[0])
        answers = {field: {"value": None} for field in FIELDS}
        answers["evidence_quote"] = {"value": quote, "span": [start, start + len(quote)]}
        arm = providers.ARMS["clairic_flash_pdf"]
        for state in (None, "", "\n "):
            with self.subTest(state=state):
                metrics = score(document, arm, answers, state)["verbatim_grounding"]
                self.assertFalse(metrics["quote_verbatim"])
                self.assertTrue(metrics["quote_normalized"])
                self.assertTrue(metrics["operative_quote"])
                self.assertFalse(metrics["evidence_span_exact"])
                self.assertIsNone(metrics["span_text"]["evidence_quote"])

        metrics = score(document, arm, answers, "Earlier deadline only")["verbatim_grounding"]
        self.assertFalse(metrics["quote_normalized"])
        self.assertFalse(metrics["operative_quote"])

    def test_only_raw_zero_second_time_is_equivalent_and_names_are_scored_separately(self):
        document = self.document("en-syllabus-table-2p")
        oracle = EXPECTED[document.case]
        quote = oracle.printed_deadline
        answers = {
            "course_name": {"value": None}, "assessment_name": {"value": oracle.assessment_name},
            "due_date": {"value": oracle.due_date}, "evidence_quote": {"value": quote},
        }
        arm = providers.ARMS["clairic_flash_pdf"]
        for raw, matches in (("23:59", True), ("23:59:00", True), ("23:59:01", False),
                             ("23:59:00.000", False), ("23:59Z", False), (" 23:59", False), (None, False)):
            with self.subTest(raw=raw):
                answers["due_time"] = {"value": raw, "guess": "23:59", "span": [0, 5]}
                result = score(document, arm, answers, "23:59\n" + quote)
                self.assertEqual(result["raw_typed_exact"]["due_time"], matches)
                self.assertEqual(result["deadline_grounded"], matches)
                self.assertFalse(result["strict_all_fields_grounded"])
                self.assertEqual(answers["due_time"]["value"], raw)

    def test_operative_quote_checks_the_oracle_page_when_using_poppler_text(self):
        document = self.document()
        quote = EXPECTED[PT_CASE].printed_deadline
        answers = {field: {"value": None} for field in FIELDS}
        answers["evidence_quote"] = {"value": quote}
        # Keep the quote in the document while moving it away from the expected page.
        first, second, footer = document.text.split("\f")
        reordered = replace(document, text="\f".join((second, first, footer)))
        for name in ("clairic_flash_text", "clairic_flash_pdf"):
            result = score(reordered, providers.ARMS[name], answers, None)["verbatim_grounding"]
            self.assertTrue(result["quote_normalized"])
            self.assertFalse(result["operative_quote"])

    def test_abstention_tracks_literal_null_and_probability_independently(self):
        answers = {field: {"value": None} for field in FIELDS}
        answers["due_time"] = {"value": "", "p_null": 0.5}
        answers["due_date"] = {"value": None, "p_null": 0.49}
        arm = providers.ARMS["clairic_flash_text"]
        negative = score(self.document(NEGATIVE), arm, answers, None)
        self.assertEqual(negative["abstention"]["due_time"], {"raw_value_null": False, "p_null_at_least_0_5": True})
        self.assertEqual(negative["abstention"]["due_date"], {"raw_value_null": True, "p_null_at_least_0_5": False})
        self.assertIsNone(negative["abstention"]["evidence_quote"]["p_null_at_least_0_5"])
        positive = score(self.document(NO_TIME), arm, answers, None)
        self.assertEqual(set(positive["abstention"]), {"due_time"})
        self.assertFalse(positive["raw_typed_exact"]["due_time"])


class RunnerTests(OfflineTest):
    def test_dry_run_plans_six_matched_arms_without_credentials_or_spend(self):
        status, stdout, stderr = self.cli("--dry-run", "--arm", "all", "--env-file", self.root / "absent")
        self.assertEqual((status, stderr), (0, ""))
        self.assertIn("60 planned evaluations", stdout)
        plan = self.artifact("dry-run.json")
        self.assertTrue(plan["budget_fits"])
        self.assertLess(Decimal(plan["estimated_usd"]), Decimal("0.12"))
        self.assertEqual(set(plan["arms"]), set(providers.ARMS))
        for arm in plan["arms"].values():
            self.assertEqual(set(arm["estimated_case_usd"]), set(EXPECTED))
        self.assertFalse((self.out / "spend-ledger.json").exists())

    def test_baseline_reports_grounding_abstention_latency_and_zero_cost(self):
        status, stdout, _ = self.cli("--arm", "poppler_rules")
        self.assertEqual(status, 0)
        self.assertIn("1/6 deadlines grounded, 0/6 strict all-fields grounded", stdout)
        result = self.artifact("report.json")["arms"]["poppler_rules"]
        summary = result["summary"]
        self.assertEqual(summary["deadline_grounded"], {"count": 1, "observed": 6})
        self.assertEqual(summary["strict_all_fields_grounded"], {"count": 0, "observed": 6})
        self.assertEqual(summary["abstention"]["negative_case_false_positive_rate"], 0.75)
        self.assertEqual(summary["abstention"]["positive_missing_due_time"]["raw_value_null"]["count"], 1)
        self.assertEqual(summary["verbatim_grounding"]["quote_normalized"], {"count": 3, "observed": 6})
        self.assertEqual(summary["truncated"], {"count": 0, "observed": 10})
        self.assertEqual(summary["served_models"], ["poppler_rules"])
        self.assertEqual(set(summary["latency_ms"]), {"p50", "mean"})
        self.assertEqual(summary["usage"]["passes"], {"total": 0, "observed": 10})
        self.assertEqual(summary["total_cost_usd"], "0")
        self.assertEqual(summary["cost_per_deadline_grounded_usd"], "0")
        self.assertIsNone(summary["cost_per_strict_all_fields_grounded_usd"])
        raw = {row["case"]: row["raw_values"] for row in result["results"]}
        self.assertIsNone(raw[PT_CASE]["due_date"])
        self.assertIsNone(raw[EN_PROSE]["due_date"])
        self.assertEqual(raw[PT_AMENDMENT]["due_date"], "2026-11-20")
        self.assertEqual(raw["en-syllabus-amendment-3p"]["due_date"], "2026-11-18")
        self.assertEqual(raw["neg-en-library-receipt"]["due_date"], "2026-12-14")

    def test_generation_and_custom_path_do_not_infer_labels(self):
        self.assertEqual(self.cli("--generate-fixtures")[0], 0)
        paths = self.out / "fixtures"
        self.assertEqual(len(list(paths.glob("*.pdf"))), 10)
        custom_dir = self.root / "another folder"
        custom_dir.mkdir()
        self.assertEqual(self.cli("--pdf", custom_dir / ".." / "output" / "fixtures" / f"{NO_TIME}.pdf")[0], 0)
        report = self.artifact("report.json")
        self.assertEqual(report["oracle"], {})
        item, = report["arms"]["poppler_rules"]["results"]
        self.assertEqual(item["score"]["kind"], "unlabeled")
        self.assertEqual(item["raw_values"]["due_date"], EXPECTED[NO_TIME].due_date)

    def test_refuses_git_directories_parent_traversal_and_artifact_symlinks(self):
        git = self.root / ".git"
        git.mkdir()
        target = git / "protected"
        target.write_text("unchanged", encoding="utf-8")
        alias = self.root / "alias"
        alias.symlink_to(git, target_is_directory=True)
        for path in (git / "run", alias / "run", alias / ".." / ".git" / "run"):
            status, _, stderr = self.cli("--dry-run", "--out-dir", path)
            self.assertEqual(status, 1)
            self.assertIn("inside .git", stderr)
        self.out.mkdir()
        for artifact, options in [("dry-run.json", ("--dry-run",)), ("report.json", ()),
                                  ("spend-ledger.json", ("--dry-run",))]:
            link = self.out / artifact
            link.symlink_to(target)
            self.assertEqual(self.cli(*options)[0], 1)
            link.unlink()
        (self.out / "fixtures").symlink_to(git, target_is_directory=True)
        self.assertEqual(self.cli("--generate-fixtures")[0], 1)
        (self.out / "fixtures").unlink()
        (self.out / "fixtures").mkdir()
        (self.out / "fixtures" / f"{PT_CASE}.pdf").symlink_to(target)
        self.assertEqual(self.cli("--generate-fixtures")[0], 1)
        self.assertEqual(list(git.iterdir()), [target])
        self.assertEqual(target.read_text(encoding="utf-8"), "unchanged")

    def test_preflight_refuses_budget_even_with_credentials(self):
        with patch.dict(os.environ, CF_ENV), patch("run.post") as post:
            status, _, stderr = self.cli("--arm", "clairic_flash_text", "--budget-usd", "0")
        self.assertEqual(status, 1)
        self.assertIn("Budget preflight failed", stderr)
        post.assert_not_called()

    def test_all_arms_use_same_fixture_and_account_for_mocked_responses(self):
        document = self.document()
        oracle = EXPECTED[PT_CASE]
        quote = oracle.printed_deadline
        start = document.text.index(quote)
        values = {field: getattr(oracle, field) for field in FIELDS - {"evidence_quote"}}
        values["evidence_quote"] = quote
        answers = {field: {"value": value} for field, value in values.items()}
        answers["due_time"]["value"] = f"{oracle.due_time}:00"
        answers["evidence_quote"].update(span=[start, start + len(quote)], confidence=0.99, complete=True)

        def mock_request(url, **request):
            payload = request["json"]
            response = Mock(status_code=200)
            if "api.cloudflare.com" in url:
                result = {"model": payload["model"], "answers": answers, "state_text": document.text,
                          "truncated": False, "usage": {"input_tokens": 1000, "passes": 2}}
                response.json.return_value = {"success": True, "result": result}
            else:
                response.json.return_value = {
                    "model": payload["model"], "usage": {"cost": 0.001},
                    "choices": [{"finish_reason": "stop", "message": {"content": json.dumps(values)}}],
                }
            return response

        env = {**CF_ENV, "OPENROUTER_API_KEY": "offline-luna-token"}
        with patch.dict(os.environ, env), patch("providers.requests.post", side_effect=mock_request) as post:
            status, _, stderr = self.cli("--arm", "all", "--cases", PT_CASE)
        self.assertEqual((status, stderr), (0, ""))
        self.assertEqual(post.call_count, 5)
        report = self.artifact("report.json")
        self.assertEqual(report["documents"], [dict(document.provenance(), pdf=str(self.out / "fixtures" / document.path.name))])
        for name, arm in report["arms"].items():
            with self.subTest(arm=name):
                record, = arm["results"]
                expected_count = 0 if name == "poppler_rules" else 1
                for metric in ("deadline_grounded", "strict_all_fields_grounded"):
                    self.assertEqual(arm["summary"][metric], {"count": expected_count, "observed": 1})
                if expected_count:
                    self.assertEqual(record["raw_values"]["due_date"], oracle.due_date)
                    self.assertEqual(arm["summary"]["cost_per_deadline_grounded_usd"], record["cost_usd"])
                if providers.ARMS[name].cloudflare:
                    self.assertEqual(record["raw_values"]["due_time"], f"{oracle.due_time}:00")
                    self.assertEqual(record["raw_response"]["answers"], answers)
                    self.assertTrue(record["score"]["verbatim_grounding"]["evidence_span_exact"])
        self.assertEqual(Ledger(self.out).total, Decimal("0.00168"))

    def test_unsuccessful_provider_response_records_only_sanitized_error(self):
        response = Mock(status_code=401)
        response.json.return_value = {"success": False, "errors": [
            {"code": 10000, "message": "Authentication failed", "headers": {"Authorization": "Bearer offline-token"}},
            {"message": "Rejected offline-token for test-account"},
        ]}
        with patch.dict(os.environ, CF_ENV), patch("providers.requests.post", return_value=response):
            status, _, stderr = self.cli("--arm", "clairic_flash_text", "--cases", PT_CASE)
        self.assertEqual((status, stderr), (1, ""))
        report = self.artifact("report.json")
        arm = report["arms"]["clairic_flash_text"]
        record, = arm["results"]
        self.assertEqual(record["status"], "error")
        self.assertIsNone(record["raw_response"])
        self.assertIn("[10000] Authentication failed", record["error"])
        self.assertIn("Rejected [redacted] for [redacted]", record["error"])
        self.assertLessEqual(len(record["error"]), 240)
        self.assertEqual(arm["summary"]["unknown_cost_attempts"], 1)
        for secret in ("offline-token", "test-account", "Authorization", "Bearer"):
            self.assertNotIn(secret, json.dumps(report))

    def test_running_budget_records_billed_invalid_response_and_blocks_later_calls(self):
        response = {"model": "served-clairic", "truncated": True, "usage": {"input_tokens": 40000, "passes": 2}}
        charge = Decimal("0.004")
        next_estimate = providers.estimated_charge(providers.ARMS["clairic_flash_text"], self.document(NEGATIVE))
        budget = charge + next_estimate / 2
        with patch.dict(os.environ, CF_ENV), patch("run.post", return_value=response) as post:
            status, _, _ = self.cli("--arm", "clairic_flash_text", "--cases", f"{PT_CASE},{NEGATIVE}",
                                    "--budget-usd", budget)
        self.assertEqual(status, 1)
        post.assert_called_once()
        self.assertEqual(Ledger(self.out).total, charge)
        arm = self.artifact("report.json")["arms"]["clairic_flash_text"]
        first, second = arm["results"]
        self.assertEqual(first["raw_response"], response)
        self.assertEqual(first["status"], "error")
        self.assertEqual(second["status"], "skipped_budget")
        self.assertEqual(arm["summary"]["served_models"], ["served-clairic"])
        self.assertEqual(arm["summary"]["truncated"], {"count": 1, "observed": 1})
        self.assertEqual(arm["summary"]["usage"]["passes"], {"total": 2, "observed": 1})

    def test_reservations_survive_reopen_and_unknown_charge(self):
        self.out.mkdir()
        ledger = Ledger(self.out)
        entry = ledger.reserve("clairic_flash_text", PT_CASE, Decimal("0.02"), Decimal("0.03"))
        self.assertEqual(Ledger(self.out).total, Decimal("0.02"))
        ledger.settle(entry, None)
        reopened = Ledger(self.out)
        self.assertEqual(reopened.entries[0]["status"], "charge_unknown")
        self.assertIsNone(reopened.reserve("clairic_flash_text", NEGATIVE, Decimal("0.02"), Decimal("0.03")))

    def test_dotenv_precedence_and_errors_do_not_expose_values(self):
        (self.root / ".env").write_text("CLOUDFLARE_ACCOUNT_ID=repo-account\nCLOUDFLARE_API_TOKEN=repo-token\n")
        explicit = self.root / "credentials.env"
        explicit.write_text('export CLOUDFLARE_API_TOKEN="explicit-token" # local override\n')
        with patch("run.REPO", self.root), patch.dict(os.environ, {"CLOUDFLARE_ACCOUNT_ID": "shell"}, clear=True):
            actual = run.credentials(["clairic_flash_text"], explicit)
            self.assertEqual(actual, {"CLOUDFLARE_ACCOUNT_ID": "shell", "CLOUDFLARE_API_TOKEN": "explicit-token"})
            explicit.write_text('CLOUDFLARE_API_TOKEN="secret\n')
            with self.assertRaisesRegex(EvaluationError, "Invalid credential assignment") as error:
                run.credentials(["clairic_flash_text"], explicit)
            self.assertNotIn("secret", str(error.exception))


class V2ProviderTests(OfflineTest):
    def test_v2_registry_has_thirteen_text_arms_with_exact_models_schemas_and_rates(self):
        expected = {
            "clairic_flash_text_v2": ("cloudflare", "clairic-flash", "typed_date_time", "0.10", "0"),
            "clairic_27b_text_v2": ("cloudflare", "clairic", "typed_date_time", "0.24", "0"),
            "clairic_flash_text_dt": ("cloudflare", "clairic-flash", "typed_datetime", "0.10", "0"),
            "clairic_27b_text_dt": ("cloudflare", "clairic", "typed_datetime", "0.24", "0"),
            "liquid_d12_text": ("openrouter_extractions", "liquid/d1.2", "liquid_date_text_time", "0.02", "0"),
            "liquid_d12_ultra_text": (
                "openrouter_extractions", "liquid/d1.2-ultra", "liquid_date_text_time", "0.042", "0",
            ),
            "schematron_small_text": (
                "openrouter_extractions", "inference-net/schematron-v2-small", "typed_date_time", "0.05", "0.23",
            ),
            "schematron_turbo_text": (
                "openrouter_extractions", "inference-net/schematron-v2-turbo", "typed_date_time", "0.03", "0.15",
            ),
            "schematron_small_text_dt": (
                "openrouter_extractions", "inference-net/schematron-v2-small", "typed_datetime", "0.05", "0.23",
            ),
            "schematron_turbo_text_dt": (
                "openrouter_extractions", "inference-net/schematron-v2-turbo", "typed_datetime", "0.03", "0.15",
            ),
            "pplx_decider_text": (
                "openrouter_extractions", "perplexity/pplx-decider-v1.3:free", "text_span", "0", "0",
            ),
            "pplx_decider_flash_text": (
                "openrouter_extractions", "perplexity/pplx-decider-flash-v1.3:free", "text_span", "0", "0",
            ),
            "scaledown_extract_text": ("openrouter_extractions", "scaledown/extract", "text_span", "0.04", "0"),
        }
        self.assertEqual(list(providers.V2_ARMS), list(expected))
        self.assertEqual(providers.ALL_ARMS, {**providers.ARMS, **providers.V2_ARMS})
        self.assertEqual({arm.schema_kind for arm in providers.ARMS.values()}, {"v1_five_field"})
        for name, arm in providers.V2_ARMS.items():
            with self.subTest(arm=name):
                backend, model, schema, input_rate, output_rate = expected[name]
                self.assertEqual((arm.backend, arm.model, arm.schema_kind, arm.media),
                                 (backend, model, schema, "text"))
                self.assertEqual((arm.input_per_million, arm.output_per_million),
                                 (Decimal(input_rate), Decimal(output_rate)))

    def test_v2_wire_payloads_and_estimates_for_all_arms(self):
        document = self.document(native=False)
        env = {**CF_ENV, "OPENROUTER_API_KEY": "offline-openrouter-token"}
        schemas = {
            "typed_date_time": {"due_date": "date", "due_time": "time"},
            "typed_datetime": {"due_datetime": "datetime"},
            "liquid_date_text_time": {"due_date": "date", "due_time": "text"},
            "text_span": {"deadline_text": "text"},
        }
        for name, arm in providers.V2_ARMS.items():
            with self.subTest(arm=name):
                fields = {"course_name": "text", "assessment_name": "text", **schemas[arm.schema_kind]}
                answers = {field: {"value": None, "p_null": 0.7} for field in fields}
                result = {"answers": answers, "state_text": "returned state"}
                response = Mock(status_code=200)
                response.json.return_value = {"success": True, "result": result} if arm.cloudflare else result
                with patch("providers.requests.post", return_value=response) as send:
                    self.assertIs(providers.post(arm, document, env), result)
                self.assertEqual(providers.parse(arm, result, document), (answers, "returned state"))
                kwargs = send.call_args.kwargs
                payload = kwargs["json"]
                expected_keys = {"model", "state", "fields"}
                if arm.cloudflare:
                    self.assertEqual(send.call_args.args, (
                        f"https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/@cf/cloudflare/{arm.model}",
                    ))
                    self.assertEqual(kwargs["headers"], {"Authorization": "Bearer offline-token"})
                    self.assertEqual(payload["options"], {"return_state_text": True})
                    expected_keys.add("options")
                else:
                    self.assertEqual(send.call_args.args, ("https://openrouter.ai/api/alpha/extractions",))
                    self.assertEqual(kwargs["headers"], {"Authorization": "Bearer offline-openrouter-token"})
                self.assertEqual(set(payload), expected_keys)
                self.assertEqual(payload["model"], arm.model)
                self.assertEqual(payload["state"], document.text)
                self.assertEqual(set(payload["fields"]), set(fields))
                for field, spec in payload["fields"].items():
                    keys = {"type", "instructions"}
                    if arm.cloudflare:
                        keys.add("nullable")
                        self.assertIs(spec["nullable"], True)
                        if fields[field] != "text":
                            keys.add("source_only")
                            self.assertIs(spec["source_only"], False)
                    self.assertEqual(set(spec), keys)
                    self.assertEqual(spec["type"], fields[field])
                    self.assertIn("null", spec["instructions"])
                    self.assertIn("avaliação", spec["instructions"])
                    self.assertLess(len(spec["instructions"].encode("utf-8")), 256)
                    self.assertNotRegex(spec["instructions"], r"(?i)print|expl[ií]cit|verbatim|shown|YYYY-MM-DD|AAAA-MM-DD|HH:MM")

                if arm.cloudflare:
                    field_bytes = len(json.dumps(payload["fields"], ensure_ascii=False).encode("utf-8"))
                    input_tokens = 2 * (field_bytes + len(document.text.encode("utf-8")) + 512)
                else:
                    input_tokens = 2 * len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
                self.assertEqual(providers.estimated_charge(arm, document),
                                 arm.cost(input_tokens, 256 if arm.output_per_million else 0))

    def test_openrouter_rejects_incomplete_answer_shapes_for_each_schema(self):
        for name in ("liquid_d12_text", "schematron_small_text", "schematron_turbo_text_dt", "pplx_decider_text"):
            arm = providers.V2_ARMS[name]
            missing = next(reversed(arm.field_types))
            answers = {field: {"value": None} for field in arm.field_types if field != missing}
            with self.subTest(arm=name):
                for value in (None, "string", {"guess": "string"}):
                    if value is not None:
                        answers[missing] = value
                    with self.assertRaisesRegex(EvaluationError, "missing a requested field or raw value"):
                        providers.parse(arm, {"answers": answers}, None)
                with self.assertRaisesRegex(EvaluationError, "no answers object"):
                    providers.parse(arm, {"answers": []}, None)

    def test_429_retries_twice_using_default_delays(self):
        document = self.document()
        response = Mock(status_code=429, headers={})
        response.json.return_value = {"error": "Rate limited"}
        arm = providers.V2_ARMS["pplx_decider_text"]
        with patch("providers.requests.post", return_value=response) as send, patch("providers.time.sleep") as sleep:
            with self.assertRaisesRegex(EvaluationError, "HTTP 429"):
                providers.post(arm, document, {"OPENROUTER_API_KEY": "offline-token"})
        self.assertEqual(send.call_count, 3)
        self.assertEqual(sleep.call_args_list, [call(2), call(5)])

    def test_429_caps_retry_after_and_reuses_request(self):
        document = self.document()
        responses = [
            Mock(status_code=429, headers={"Retry-After": "40"}),
            Mock(status_code=429, headers={"Retry-After": "0.5"}),
            Mock(status_code=200),
        ]
        responses[-1].json.return_value = {"answers": {}}
        arm = providers.V2_ARMS["schematron_small_text"]
        with patch("providers.requests.post", side_effect=responses) as send, patch("providers.time.sleep") as sleep:
            result = providers.post(arm, document, {"OPENROUTER_API_KEY": "offline-token"})
        self.assertEqual(result, {"answers": {}})
        self.assertEqual(send.call_args_list, [send.call_args] * 3)
        self.assertEqual(sleep.call_args_list, [call(10), call(0.5)])

    def test_non_429_http_errors_do_not_retry(self):
        arm = providers.V2_ARMS["liquid_d12_text"]
        document = self.document()
        for status in (400, 401, 403, 422, 500, 503):
            with self.subTest(status=status):
                response = Mock(status_code=status, headers={"Retry-After": "5"})
                response.json.return_value = {"error": "Request failed"}
                with patch("providers.requests.post", return_value=response) as send, patch("providers.time.sleep") as sleep:
                    with self.assertRaisesRegex(EvaluationError, f"HTTP {status}"):
                        providers.post(arm, document, {"OPENROUTER_API_KEY": "offline-token"})
                send.assert_called_once()
                sleep.assert_not_called()

    def test_openrouter_extractions_prefers_reported_cost_then_token_pricing_or_free_tier(self):
        free = providers.V2_ARMS["pplx_decider_text"]
        schematron = providers.V2_ARMS["schematron_small_text"]
        liquid = providers.V2_ARMS["liquid_d12_text"]
        usage = {"input_tokens": 1000, "output_tokens": 200, "state_tokens": 600,
                 "image_tokens": 0, "schema_tokens": 300, "passes": 2}
        self.assertEqual(providers.usage_and_charge(free, {"usage": {**usage, "cost": 0}}),
                         (usage, Decimal("0"), "provider_usage"))
        self.assertEqual(providers.usage_and_charge(free, {})[1:], (Decimal("0"), "free_tier"))
        self.assertEqual(providers.usage_and_charge(schematron, {"usage": {**usage, "cost": "0.01"}}),
                         (usage, Decimal("0.01"), "provider_usage"))
        self.assertEqual(providers.usage_and_charge(schematron, {"usage": usage}),
                         (usage, Decimal("0.000096"), "token_pricing"))
        partial = {"usage": {"input_tokens": 1000}}
        self.assertEqual(providers.usage_and_charge(schematron, partial)[1:], (None, "unavailable"))
        self.assertEqual(providers.usage_and_charge(liquid, partial)[1:], (Decimal("0.00002"), "token_pricing"))

    def test_openrouter_extractions_reads_boolean_truncated_flag(self):
        arm = providers.V2_ARMS["liquid_d12_text"]
        self.assertIs(providers.truncation(arm, {"truncated": True}), True)
        self.assertIs(providers.truncation(arm, {"truncated": False}), False)
        self.assertIsNone(providers.truncation(arm, {}))


class V2ScoringTests(OfflineTest):
    def named_answers(self, case, **deadline):
        expected = EXPECTED[case]
        return {
            "course_name": {"value": expected.course_name},
            "assessment_name": {"value": expected.assessment_name},
            **{field: {"value": value} for field, value in deadline.items()},
        }

    def test_typed_date_time_scores_raw_values_and_prefers_returned_span_source(self):
        document = self.document()
        expected = EXPECTED[PT_CASE]
        arm = providers.V2_ARMS["clairic_flash_text_v2"]
        answers = self.named_answers(PT_CASE, due_date=expected.due_date, due_time=f"{expected.due_time}:00")
        name_start = document.text.index(expected.course_name)
        answers["course_name"]["span"] = [name_start, name_start + len(expected.course_name)]
        answers["due_time"]["span"] = [0, len(expected.due_time)]
        result = score(document, arm, answers, "   ")
        self.assertEqual(result["raw_typed_exact"], {"due_date": True, "due_time": True})
        self.assertTrue(result["deadline_exact"])
        self.assertTrue(result["all_fields_exact"])
        self.assertEqual(result["native_spans"]["course_name"],
                         {"span_text": expected.course_name, "span_exact": True})

        answers["due_time"].update(value=None, guess=expected.due_time)
        result = score(document, arm, answers, expected.due_time)
        self.assertEqual(result["native_spans"]["due_time"], {"span_text": expected.due_time, "span_exact": False})
        self.assertFalse(result["deadline_exact"])
        self.assertFalse(result["all_fields_exact"])

    def test_datetime_distinguishes_strict_offsetless_values_utc_z_and_prefix(self):
        document = self.document()
        expected = EXPECTED[PT_CASE]
        minute = f"{expected.due_date}T{expected.due_time}"
        arm = providers.V2_ARMS["clairic_flash_text_dt"]
        for value, strict, z, prefix in (
            (minute, True, False, True), (f"{minute}:00", True, False, True),
            (f"{minute}Z", False, True, True), (f"{minute}:00Z", False, True, True),
            (f"{minute}:00-03:00", False, False, True), (f"{minute}:01", False, False, True),
            (expected.due_date, False, False, True), (None, False, False, False),
        ):
            with self.subTest(value=value):
                answers = self.named_answers(PT_CASE, due_datetime=value)
                answers["due_datetime"]["span"] = [0, len(minute)]
                result = score(document, arm, answers, minute)
                self.assertEqual(result["raw_typed_exact"], {
                    "due_datetime_strict": strict, "due_datetime_with_utc_z": z, "due_date_prefix_match": prefix,
                })
                self.assertEqual(result["deadline_exact"], strict)
                self.assertEqual(result["all_fields_exact"], strict)
                self.assertEqual(result["native_spans"]["due_datetime"],
                                 {"span_text": minute, "span_exact": value == minute})
                self.assertIsNone(result["date_only_fabricated_time"])

    def test_datetime_requires_date_alone_for_no_time_positive(self):
        document = self.document(NO_TIME)
        date = EXPECTED[NO_TIME].due_date
        arm = providers.V2_ARMS["schematron_turbo_text_dt"]
        for value, strict, fabricated in ((date, True, False), (f"{date}T00:00:00Z", False, True),
                                          (f"{date}T12:00", False, True), (None, False, False)):
            with self.subTest(value=value):
                result = score(document, arm, self.named_answers(NO_TIME, due_datetime=value), None)
                self.assertEqual(result["deadline_exact"], strict)
                self.assertEqual(result["date_only_fabricated_time"], fabricated)
                self.assertFalse(result["raw_typed_exact"]["due_datetime_with_utc_z"])
                self.assertEqual(result["abstention"], {})

    def test_liquid_scores_source_time_and_grounding_on_expected_page(self):
        document = self.document()
        expected = EXPECTED[PT_CASE]
        arm = providers.V2_ARMS["liquid_d12_text"]
        answers = self.named_answers(PT_CASE, due_date=expected.due_date, due_time=" 18h30 ")
        start = document.text.index("18h30")
        answers["due_time"]["span"] = [start, start + len("18h30")]
        result = score(document, arm, answers, "Different returned state")
        self.assertEqual(result["raw_typed_exact"],
                         {"due_date": True, "due_time_exact_24h": False, "due_time_in_printed_deadline": True})
        self.assertTrue(result["all_fields_exact"])
        self.assertEqual(result["native_spans"]["due_time"], {"span_text": "18h30", "span_on_expected_page": True})

        first, second, footer = document.text.split("\f")
        reordered = replace(document, text="\f".join((second, first, footer)))
        moved = reordered.text.index("18h30")
        answers["due_time"].update(value=expected.due_time, span=[moved, moved + len("18h30")])
        result = score(reordered, arm, answers, None)
        self.assertEqual(result["raw_typed_exact"],
                         {"due_date": True, "due_time_exact_24h": True, "due_time_in_printed_deadline": False})
        self.assertFalse(result["deadline_exact"])
        self.assertEqual(result["native_spans"]["due_time"], {"span_text": "18h30", "span_on_expected_page": False})

    def test_due_time_schemas_observe_abstention_on_no_time_positive(self):
        document = self.document(NO_TIME)
        for name in ("clairic_27b_text_v2", "liquid_d12_ultra_text"):
            arm = providers.V2_ARMS[name]
            for time in (None, "", "   ", "00:00"):
                with self.subTest(arm=name, time=time):
                    answers = self.named_answers(NO_TIME, due_date=EXPECTED[NO_TIME].due_date, due_time=time)
                    result = score(document, arm, answers, None)
                    self.assertEqual(result["deadline_exact"], time is None)
                    self.assertEqual(result["abstention"]["due_time"]["raw_value_null"], time is None)

    def test_text_span_scores_operating_deadline_on_expected_page_and_span_independently(self):
        document = self.document()
        expected = EXPECTED[PT_CASE]
        arm = providers.V2_ARMS["scaledown_extract_text"]
        quote = expected.printed_deadline
        first_page = "O colegiado arquivou o cronograma anterior."
        second_page = f"\nA entrega fica para {quote}. O portal fechará depois do envio."
        rephrased = replace(document, text=f"{first_page}\f{second_page}")
        answers = self.named_answers(PT_CASE, deadline_text=quote)
        start = rephrased.text.index(quote)
        answers["deadline_text"]["span"] = [start, start + len(quote)]
        result = score(rephrased, arm, answers, None)
        self.assertIsNone(result["raw_typed_exact"])
        self.assertEqual(result["verbatim_grounding"], {
            "quote_verbatim": True, "quote_normalized": True, "operative_quote": True, "deadline_span_exact": True,
        })
        self.assertTrue(result["all_fields_exact"])
        self.assertEqual(result["native_spans"]["deadline_text"], {"span_text": quote, "span_exact": True})

        wrong_page = replace(document, text=f"{second_page}\f{first_page}")
        result = score(wrong_page, arm, answers, rephrased.text)
        self.assertTrue(result["verbatim_grounding"]["deadline_span_exact"])
        self.assertTrue(result["verbatim_grounding"]["quote_normalized"])
        self.assertFalse(result["deadline_exact"])

        answers["deadline_text"]["value"] = quote.replace(" ", "  ")
        result = score(rephrased, arm, answers, None)
        self.assertTrue(result["deadline_exact"])
        self.assertFalse(result["verbatim_grounding"]["quote_verbatim"])
        self.assertFalse(result["verbatim_grounding"]["deadline_span_exact"])

    def test_null_answers_cannot_get_credit_from_guesses_or_native_spans(self):
        document = self.document(EN_PROSE)
        quote = EXPECTED[EN_PROSE].printed_deadline
        for name in ("clairic_flash_text_v2", "clairic_flash_text_dt", "liquid_d12_text", "pplx_decider_text"):
            arm = providers.V2_ARMS[name]
            answers = {field: {"value": None, "guess": quote, "span": [0, len(quote)]}
                       for field in arm.field_types}
            with self.subTest(arm=name):
                result = score(document, arm, answers, quote)
                self.assertFalse(result["deadline_exact"])
                self.assertFalse(result["all_fields_exact"])

    def test_negative_deadline_fpr_excludes_name_only_false_positives(self):
        document = self.document(NEGATIVE)
        for name, deadline_field in (("clairic_27b_text_v2", "due_time"), ("clairic_27b_text_dt", "due_datetime"),
                                     ("liquid_d12_text", "due_date"), ("pplx_decider_text", "deadline_text")):
            arm = providers.V2_ARMS[name]
            with self.subTest(arm=name):
                records = []
                for field in ("course_name", deadline_field, None):
                    answers = {key: {"value": "" if key == field else None} for key in arm.field_types}
                    result = score(document, arm, answers, None)
                    self.assertEqual(set(result["abstention"]), set(arm.field_types))
                    records.append({"score": result, "latency_ms": None, "usage": dict.fromkeys(providers.USAGE_FIELDS),
                                    "cost_usd": "0", "status": "ok", "truncated": None, "served_model": None})
                summary = summarize(records, Decimal("0"), arm.schema_kind)
                self.assertEqual(summary["negative_deadline_false_positive_rate"], 1 / 3)
                self.assertEqual(summary["abstention"]["negative_case_false_positive_rate"], 2 / 3)
                self.assertEqual(summary["deadline_exact"], {"count": 0, "observed": 0})
                self.assertEqual(summary["date_only_fabricated_time"], {"count": 0, "observed": 0})


class V2RunnerTests(OfflineTest):
    def test_v2_dry_run_plans_130_evaluations_within_budget_without_a_ledger(self):
        status, stdout, stderr = self.cli("--dry-run", "--arm", "v2", "--budget-usd", "0.05",
                                          "--env-file", self.root / "absent")
        self.assertEqual((status, stderr), (0, ""))
        self.assertIn("10 PDFs, 13 arms, 130 planned evaluations", stdout)
        plan = self.artifact("dry-run.json")
        self.assertTrue(plan["budget_fits"])
        self.assertLessEqual(Decimal(plan["estimated_usd"]), Decimal("0.05"))
        self.assertEqual(list(plan["arms"]), list(providers.V2_ARMS))
        for name, arm in plan["arms"].items():
            with self.subTest(arm=name):
                self.assertEqual(arm["schema_kind"], providers.V2_ARMS[name].schema_kind)
                self.assertEqual(set(arm["estimated_case_usd"]), set(EXPECTED))
                if arm["requested_model"].endswith(":free"):
                    self.assertEqual(arm["estimated_usd"], "0")
                    self.assertEqual(set(arm["estimated_case_usd"].values()), {"0"})
        self.assertFalse((self.out / "spend-ledger.json").exists())

    def test_v2_selection_expands_in_order_and_deduplicates_individual_arms(self):
        args = run.arguments(["--arm", "liquid_d12_text", "--arm", "v2", "--arm", "liquid_d12_text",
                              "--arm", "gpt6_luna_text"])
        self.assertEqual(args.arms, list(dict.fromkeys(["liquid_d12_text", *providers.V2_ARMS, "gpt6_luna_text"])))
        self.assertEqual(run.arguments(["--arm", "all"]).arms, list(providers.ARMS))

    def test_openrouter_extractions_require_credentials_even_for_free_arms(self):
        with patch("run.REPO", self.root), patch.dict(os.environ, {}, clear=True):
            for name in ("gpt6_luna_text", "liquid_d12_text", "pplx_decider_flash_text"):
                with self.subTest(arm=name):
                    with self.assertRaisesRegex(EvaluationError, "Missing environment variables: OPENROUTER_API_KEY"):
                        run.credentials([name], None)

    def test_free_extractions_reserve_and_settle_zero_and_record_provider(self):
        name = "pplx_decider_text"
        expected = EXPECTED[PT_CASE]
        quote = expected.printed_deadline
        document = self.document(PT_CASE)
        start = document.text.index(quote)
        answers = {
            "course_name": {"value": expected.course_name}, "assessment_name": {"value": expected.assessment_name},
            "deadline_text": {"value": quote, "span": [start, start + len(quote)]},
        }

        def mock_post(arm, doc, env):
            pending = Ledger(self.out).entries[-1]
            self.assertEqual(pending["status"], "reserved")
            self.assertEqual((pending["estimated_usd"], pending["accounted_usd"]), ("0", "0"))
            if doc.case == PT_CASE:
                return {"model": arm.model, "provider": "offline-route", "answers": answers, "usage": {"cost": 0}}
            return {"model": arm.model, "provider": {"name": "invalid"},
                    "answers": {field: {"value": None} for field in answers}}

        with patch.dict(os.environ, {"OPENROUTER_API_KEY": "offline-token"}), patch("run.post", side_effect=mock_post):
            status, stdout, stderr = self.cli("--arm", name, "--cases", PT_CASE, NEGATIVE, "--budget-usd", "0")
        self.assertEqual((status, stderr), (0, ""))
        self.assertIn("1/1 deadlines exact, 1/1 all-fields exact, neg deadline FPR 0.0%, "
                      "0 errors, 0 budget skips, cost $0", stdout)
        arm = self.artifact("report.json")["arms"][name]
        first, second = arm["results"]
        self.assertEqual((first["served_provider"], second["served_provider"]), ("offline-route", None))
        self.assertEqual((first["cost_source"], second["cost_source"]), ("provider_usage", "free_tier"))
        self.assertEqual(first["raw_response"]["answers"], answers)
        self.assertEqual(first["raw_values"], {field: answer["value"] for field, answer in answers.items()})
        summary = arm["summary"]
        self.assertEqual(summary["served_providers"], ["offline-route"])
        self.assertEqual(summary["schema_kind"], "text_span")
        self.assertEqual(summary["cost_per_deadline_exact_usd"], "0")
        self.assertEqual(summary["cost_per_all_fields_exact_usd"], "0")
        self.assertEqual(summary["native_spans"]["deadline_text"]["span_exact"], {"count": 1, "observed": 1})
        self.assertEqual(summary["verbatim_grounding"]["deadline_span_exact"], {"count": 1, "observed": 1})
        self.assertEqual(summary["abstention"]["positive_missing_due_time"]["raw_value_null"],
                         {"count": 0, "observed": 0})
        ledger = Ledger(self.out)
        self.assertEqual(ledger.total, Decimal("0"))
        self.assertEqual([(entry["status"], entry["accounted_usd"]) for entry in ledger.entries],
                         [("settled", "0"), ("settled", "0")])


if __name__ == "__main__":
    unittest.main()
