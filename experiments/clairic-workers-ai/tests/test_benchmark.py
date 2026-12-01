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
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import providers
import run
from corpus import EXPECTED
from documents import EvaluationError, PDF_MAX_BYTES, read_document
from fixtures.make_pdfs import Page, generate_pdfs, pdf
from scoring import score, source_slice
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


if __name__ == "__main__":
    unittest.main()
