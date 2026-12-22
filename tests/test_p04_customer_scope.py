import importlib.util
import json
import os
from pathlib import Path
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "deploy/p04/customer-hermes/plugins/customer-scope/__init__.py"


def load_plugin():
    spec = importlib.util.spec_from_file_location("customer_scope", PLUGIN)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SupportArticleVisibilityTest(unittest.TestCase):
    def setUp(self):
        self.plugin = load_plugin()
        env = mock.patch.dict(
            os.environ,
            {
                "CUSTOMER_SUPPORT_URL": "https://support.example.test",
                "CUSTOMER_SUPPORT_TOKEN": "synthetic-fixture",
            },
        )
        env.start()
        self.addCleanup(env.stop)

    def read(self, args, articles, ticket_id=101):
        def fake_http_json(url, headers, *, method="GET", body=None):
            self.assertEqual(headers, {"Authorization": "Bearer synthetic-fixture"})
            if url.endswith(f"/api/v1/tickets/{ticket_id}?expand=true"):
                return {"ok": True, "status": 200, "data": {"id": ticket_id}}
            prefix = "/api/v1/ticket_articles/"
            if url.endswith(f"/api/v1/ticket_articles/by_ticket/{ticket_id}"):
                return {"ok": True, "status": 200, "data": articles}
            if prefix in url:
                article_id = int(url.rsplit(prefix, 1)[1])
                for article in articles:
                    if article.get("id") == article_id:
                        return {"ok": True, "status": 200, "data": article}
                return {"ok": False, "error": "not_found", "status": 404}
            return {"ok": False, "error": "unexpected_fixture_url"}

        with mock.patch.object(self.plugin, "_http_json", side_effect=fake_http_json):
            return json.loads(self.plugin._support_read(args))

    def test_article_reads_require_explicit_public_marker_on_direct_and_list_paths(self):
        articles = [
            {"id": 1, "ticket_id": 101, "internal": False, "body": "synthetic public"},
            {"id": 2, "ticket_id": 101, "internal": True, "body": "synthetic staff note"},
            {"id": 3, "ticket_id": 101, "body": "synthetic missing marker"},
            {"id": 4, "ticket_id": 101, "internal": "false", "body": "synthetic malformed marker"},
            {"id": 5, "ticket_id": 101, "internal": 0, "body": "synthetic numeric marker"},
            {"id": 6, "ticket_id": 101, "internal": None, "body": "synthetic null marker"},
        ]

        public = self.read({"ticket_id": 101, "article_id": 1}, articles)
        self.assertTrue(public["ok"])
        self.assertEqual(public["data"]["id"], 1)

        for article_id in (2, 3, 4, 5, 6):
            result = self.read({"ticket_id": 101, "article_id": article_id}, articles)
            self.assertEqual(result, {"ok": False, "error": "not_visible"}, article_id)

        listed = self.read({"ticket_id": 101}, articles)
        self.assertTrue(listed["ok"])
        self.assertEqual([article["id"] for article in listed["data"]["articles"]], [1])


if __name__ == "__main__":
    unittest.main()
