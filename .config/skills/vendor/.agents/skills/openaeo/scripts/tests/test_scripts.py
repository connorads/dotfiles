"""Fixture checks for the three scripts. Run: python3 -I tests/test_scripts.py"""
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import site_check as sc  # noqa: E402

# 5. crawl order: key pages first, boilerplate last, one per section in turn
urls = ["https://x.io/terms", "https://x.io/privacy", "https://x.io/legal/dpa", "https://x.io/careers",
        "https://x.io/our-team", "https://x.io/about", "https://x.io/security", "https://x.io/cookies",
        "https://x.io/customers/acme", "https://x.io/blog/a-long-post", "https://x.io/blog/b",
        "https://x.io/docs/start", "https://x.io/pricing", "https://x.io/x-vs-y", "https://x.io/alternatives/foo",
        "https://x.io/product/sso", "https://x.io/changelog"]
order = sc.crawl_order(urls)
print("crawl order:", [u.removeprefix("https://x.io") for u in order])
assert order.index("https://x.io/pricing") < order.index("https://x.io/terms")
assert all(order.index(k) < 9 for k in ["https://x.io/pricing", "https://x.io/blog/b", "https://x.io/docs/start",
                                        "https://x.io/x-vs-y", "https://x.io/product/sso"])
assert set(order[-8:]) == {u for u in urls if sc.BOILERPLATE.search(u.removeprefix("https://x.io"))}

# 6. key paths and subdomains
robots = "User-agent: *\nDisallow: /docs\n\nUser-agent: GPTBot\nDisallow: /\n"
b = sc.check_robots(sc.robots_rules(robots), ["/", "/blog/", "/docs/", "/pricing"])
print("blocked:", {k: v for k, v in b.items() if v})
assert b["OAI-SearchBot"] == ["/docs/"] and b["GPTBot"] == ["/", "/blog/", "/docs/", "/pricing"]
probs = sc.robots_problems("The site's", b)
assert any("Googlebot" in p and "/docs/" in p for p in probs) and not any(p.startswith("The site's robots.txt blocks GPTBot") for p in probs)
assert any("Google-Extended" in p and "Gemini" in p for p in probs)
hosts = sc.related_hosts("www.x.io", ["https://docs.x.io/a", "https://blog.x.io/", "https://docs.other.io/", "https://app.x.io/"])
print("subdomains:", hosts)
assert hosts == ["blog.x.io", "docs.x.io"]

# 7. new user agents
for t in ["Googlebot", "Bingbot", "ChatGPT-User", "Claude-User", "Perplexity-User", "Meta-ExternalAgent",
          "Amazonbot", "DuckAssistBot", "MistralAI-User"]:
    assert t in sc.ROBOTS_TOKENS and t in sc.CRAWLER_UAS, t

# 4. relative canonical resolved before comparing (served locally)
os.chdir(os.path.join(HERE, "fixture", "site"))


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_address[1]}"
rows, problems, _ = sc.crawl([base + "/pricing/"], 1)
print("crawl problems:", problems)
assert rows[0]["canonical"] == "/pricing" and not problems
srv.shutdown()
print("site_check fixture checks passed")

SCRIPTS = os.path.dirname(HERE)
AEO = os.path.join(HERE, "fixture", "audit")


def run(*args):
    return subprocess.run([sys.executable, "-I", *args], capture_output=True, text=True, check=True)


# score_answers.py: 1 (scheme + subdomains), 3 (not_confused_with, citation labels), 2 (recommended matching)
with tempfile.TemporaryDirectory() as tmp:
    out = os.path.join(tmp, "results.json")
    run(os.path.join(SCRIPTS, "score_answers.py"), AEO, "--out", out)
    d = json.load(open(out))
    rows = {r["id"]: r for r in d["answers"]}
    assert rows["p01"]["own_site_cited"] and rows["b01"]["own_site_cited"]
    assert d["summary"]["top_cited_third_party_domains"] == [["g2.com", 2]], d["summary"]["top_cited_third_party_domains"]
    assert rows["p02"]["named_in_order"] == ["Gatehouse"]  # "[docs.keystone.io/sso]" is a citation, "Lumen ... telecom" is the other Lumen
    assert len(rows["p01"]["mentions_skipped_as_other_product"]) == 1 and rows["p01"]["brand_named"]
    rows["p01"]["recommended"] = ["keystone auth", "lumen", "GATEHOUSE"]
    rows["p02"]["recommended"] = ["gatehouse.co.uk", "Okta"]
    json.dump(d, open(out, "w"))
    res = run(os.path.join(SCRIPTS, "score_answers.py"), AEO, "--out", out)
    d = json.load(open(out))
    s = d["summary"]
    assert s["brand_recommended"] == "1/2" and s["share_of_voice"]["Gatehouse"] == "40.0%", s
    assert s["recommended_names_matching_no_tracked_brand"] == {"Okta": 1} and "WARNING" in res.stdout
    assert [r["recommended"] for r in d["answers"] if r["id"] == "p01"] == [["keystone auth", "lumen", "GATEHOUSE"]]
print("score_answers fixture checks passed")

# jam_handoff.py: 8
assert "usage" in run(os.path.join(SCRIPTS, "jam_handoff.py"), "--help").stdout
res = run(os.path.join(SCRIPTS, "jam_handoff.py"), AEO)
onb = json.loads(res.stdout)["onboarding"]
assert onb["locale"] == "uk-en"
assert onb["competitors"][0] == {"name": "Keystone", "domain": "keystone.io", "aliases": ["Keystone Auth"]}
assert onb["notConfusedWith"][0]["domain"] == "lumen.com"
assert "bigger site" not in res.stderr  # gatehouse.co.uk is not a subdomain
assert "unscored" in res.stderr and "alternatives to Keystone" in res.stderr
print("jam_handoff fixture checks passed")
