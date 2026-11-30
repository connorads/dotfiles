#!/usr/bin/env python3
"""Free technical AEO checks for one domain. Standard library only.

Usage: python3 site_check.py example.com [--pricing /pricing] [--out aeo/site-check.json]
"""
import argparse
import gzip
import json
import re
import ssl
import sys
import urllib.error
import urllib.request
import zlib
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse

BROWSER_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")

# robots.txt tokens to check, and what each one does. "search" ones fetch pages when an engine answers
# (or build the index it answers from), so blocking them is a problem. "grounding" is Google-Extended:
# not a crawler of its own, but it controls whether Gemini apps and Vertex AI grounding may use the site,
# as well as Gemini training, so blocking it can remove the site from Gemini's citations.
ROBOTS_TOKENS = {
    "OAI-SearchBot": "search", "ChatGPT-User": "search", "GPTBot": "training",
    "PerplexityBot": "search", "Perplexity-User": "search",
    "Claude-SearchBot": "search", "Claude-User": "search", "ClaudeBot": "training",
    "Googlebot": "search", "Google-Extended": "grounding", "Bingbot": "search",
    "DuckAssistBot": "search", "MistralAI-User": "search",
    "Meta-ExternalAgent": "training", "Amazonbot": "training", "Applebot-Extended": "training",
}

# User agents used to test whether a CDN or firewall treats AI crawlers differently.
CRAWLER_UAS = {
    "OAI-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
    "ChatGPT-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
    "GPTBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot",
    "PerplexityBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
    "Perplexity-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
    "ClaudeBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    "Claude-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
    "Googlebot": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Bingbot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
    "Meta-ExternalAgent": "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
    "Amazonbot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot) Chrome/119.0.6045.214 Safari/537.36",
    "DuckAssistBot": "DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)",
    "MistralAI-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)",
}

CDN_CAVEAT = ("The CDN test sends each crawler's user agent from your own IP address. Cloudflare and other CDNs "
              "verify real bots by their IP addresses, so this can be wrong both ways: a CDN may block the fake "
              "bot while letting the real one in (common for Googlebot and Bingbot), or let the fake one in "
              "while blocking the real one. Confirm a block in the CDN's bot settings or server logs before fixing it.")

# Crawl sampling: pages buyers and AI care about first, boilerplate pages last.
KEY_PAGE = re.compile(r"/(pricing|plans?|blogs?|articles|resources|learn|docs?|documentation|guides?|compare|comparisons?|vs|alternatives?|"
                      r"products?|features?|solutions?|platform|integrations?|use-cases?|customers?)(/|$|-)|-vs-|-alternatives?(/|$)")
BOILERPLATE = re.compile(r"/(terms|tos|privacy|legal|cookies?|careers|jobs|security|trust|our-team|team|about|about-us|"
                         r"company|imprint|impressum|gdpr|dpa|accessibility|press|brand|contact)(/|$|[-.])")

CTX = ssl.create_default_context()


def fetch(url, ua=BROWSER_UA, limit=5_000_000, tries=2):
    """Return (status, headers, text, final_url). status is None when the request never got an answer."""
    for attempt in range(tries):
        result = _fetch_once(url, ua, limit)
        if result[0] is not None:
            return result
    return result


def _fetch_once(url, ua, limit):
    req = urllib.request.Request(url, headers={"User-Agent": ua, "Accept": "*/*",
                                               "Accept-Encoding": "gzip"})
    try:
        with urllib.request.urlopen(req, timeout=20, context=CTX) as r:
            body = r.read(limit)
            if r.headers.get("Content-Encoding") == "gzip" or body[:2] == b"\x1f\x8b":
                try:
                    # decompressobj tolerates a body cut off at the read limit; gzip.decompress doesn't.
                    body = zlib.decompressobj(16 + zlib.MAX_WBITS).decompress(body)
                except Exception:
                    pass
            return r.status, dict(r.headers), body.decode("utf-8", "replace"), r.geturl()
    except urllib.error.HTTPError as e:
        body = e.read(200_000).decode("utf-8", "replace") if e.fp else ""
        return e.code, dict(e.headers or {}), body, url
    except Exception as e:  # network error, TLS, timeout
        return None, {}, f"ERROR: {e}", url


class TextAndMeta(HTMLParser):
    def __init__(self):
        super().__init__()
        self.text, self.skip, self.jsonld, self.canonical, self.robots = [], 0, [], None, ""
        self._in_ld = False
        self._ld_buf = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("script", "style", "noscript", "svg", "template"):
            self.skip += 1
            if tag == "script" and (a.get("type") or "").lower() == "application/ld+json":
                self._in_ld, self._ld_buf = True, []
        if tag == "link" and (a.get("rel") or "").lower() == "canonical":
            self.canonical = a.get("href")
        if tag == "meta" and (a.get("name") or "").lower() in ("robots", "googlebot"):
            self.robots += " " + (a.get("content") or "").lower()

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript", "svg", "template"):
            self.skip = max(0, self.skip - 1)
            if tag == "script" and self._in_ld:
                self.jsonld.append("".join(self._ld_buf))
                self._in_ld = False

    def handle_data(self, data):
        if self._in_ld:
            self._ld_buf.append(data)
        elif not self.skip:
            self.text.append(data)


def parse_html(html):
    p = TextAndMeta()
    try:
        p.feed(html)
    except Exception:
        pass
    text = re.sub(r"\s+", " ", " ".join(p.text)).strip()
    types = set()
    for blob in p.jsonld:
        try:
            data = json.loads(blob)
        except Exception:
            continue
        stack = [data]
        while stack:
            item = stack.pop()
            if isinstance(item, list):
                stack.extend(item)
            elif isinstance(item, dict):
                t = item.get("@type")
                if isinstance(t, list):
                    types.update(map(str, t))
                elif t:
                    types.add(str(t))
                stack.extend(v for v in item.values() if isinstance(v, (dict, list)))
    return text, sorted(types), p.canonical


def page_meta(html):
    p = TextAndMeta()
    try:
        p.feed(html)
    except Exception:
        pass
    text = re.sub(r"\s+", " ", " ".join(p.text)).strip()
    return len(text), p.canonical, p.robots


def norm(url):
    url = (url or "").split("#")[0].split("?")[0].rstrip("/").lower()
    return re.sub(r"^https?://(www\.)?", "", url)


def crawl_order(urls):
    """Key pages (pricing, blog, docs, comparisons, product) first, then other pages, then legal and
    company boilerplate. Within each tier, take one page per top-level section in turn, shortest first,
    so 300 blog posts don't crowd out the product pages."""
    tiers = ([], [], [])
    for u in sorted(urls, key=lambda u: (urlparse(u).path.rstrip("/").count("/"), len(u))):
        path = urlparse(u).path.lower()
        tiers[2 if BOILERPLATE.search(path) else 0 if KEY_PAGE.search(path) else 1].append(u)
    ordered = []
    for tier in tiers:
        sections = {}
        for u in tier:
            sections.setdefault((urlparse(u).path.strip("/").split("/") or [""])[0], []).append(u)
        queues = list(sections.values())
        while queues:
            ordered += [q.pop(0) for q in queues]
            queues = [q for q in queues if q]
    return ordered


def crawl(urls, limit):
    urls = list(dict.fromkeys(urls))
    picked = (urls[:2] + crawl_order(urls[2:]))[:limit]
    rows, problems, unreachable = [], [], []
    for u in picked:
        status, headers, html, final = fetch(u)
        if status is None:
            unreachable.append(f"{u}: {html.removeprefix('ERROR: ')}")
            rows.append({"url": u, "status": None, "error": html})
            continue
        h = {k.lower(): v for k, v in headers.items()}
        chars, canonical, robots = page_meta(html) if status == 200 else (0, None, "")
        noindex = "noindex" in robots or "noindex" in (h.get("x-robots-tag") or "").lower()
        row = {"url": u, "status": status, "text_chars": chars, "canonical": canonical, "noindex": noindex}
        rows.append(row)
        if status != 200:
            problems.append(f"{u} returned {status}.")
            continue
        if noindex:
            problems.append(f"{u} has a noindex tag, so search engines and AI search won't show it.")
        if not canonical:
            problems.append(f"{u} has no canonical tag.")
        elif norm(urljoin(final, canonical)) != norm(final):
            problems.append(f"{u} has a canonical pointing to a different page ({canonical}).")
        if chars < 200:
            problems.append(f"{u} has only {chars} characters of text in its raw HTML (needs JavaScript to show content).")
    return rows, problems, unreachable


def robots_rules(robots_txt):
    """Return {lowercased agent: [(allow?, path), ...]} from a robots.txt."""
    groups, current, last_was_agent = {}, [], False
    for raw in robots_txt.splitlines():
        line = raw.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        key, val = [s.strip() for s in line.split(":", 1)]
        key = key.lower()
        if key == "user-agent":
            if not last_was_agent:
                current = []
            current.append(val.lower())
            groups.setdefault(val.lower(), [])
            last_was_agent = True
        elif key in ("allow", "disallow"):
            last_was_agent = False
            for agent in current:
                groups[agent].append((key == "allow", val))
        else:
            last_was_agent = False
    return groups


def blocked(groups, token, path="/"):
    rules = groups.get(token.lower())
    if rules is None:
        rules = groups.get("*", [])
    best = None  # longest matching rule wins; Allow wins ties
    for allow, rule_path in rules:
        if rule_path == "":
            continue
        pattern = re.escape(rule_path).replace(r"\*", ".*")
        if pattern.endswith(r"\$"):
            pattern = pattern[:-2] + "$"
        if re.match(pattern, path):
            if best is None or len(rule_path) > len(best[1]) or (len(rule_path) == len(best[1]) and allow):
                best = (allow, rule_path)
    return bool(best and not best[0])


def related_hosts(domain, urls):
    """docs.* and blog.* subdomains of the site seen in the sitemap or homepage links."""
    root = domain.removeprefix("www.")
    found = set()
    for u in urls:
        h = urlparse(u).netloc.lower().split(":")[0]
        if h.startswith(("docs.", "blog.")) and h.endswith("." + root):
            found.add(h)
    return sorted(found)


def check_robots(groups, paths):
    """{token: [blocked paths]} for every token in ROBOTS_TOKENS."""
    return {token: [p for p in paths if blocked(groups, token, p)] for token in ROBOTS_TOKENS}


def robots_problems(where, blocked_paths):
    problems = []
    for token, paths in blocked_paths.items():
        if not paths:
            continue
        kind, shown = ROBOTS_TOKENS[token], ", ".join(paths)
        if kind == "search":
            problems.append(f"{where} robots.txt blocks {token} from {shown}. {token} fetches pages for answers "
                            "(or builds the index answers come from), so that engine can't read those pages.")
        elif kind == "grounding":
            problems.append(f"{where} robots.txt blocks Google-Extended from {shown}. That also stops Gemini apps and "
                            "Vertex AI grounding from using those pages, which can remove the site from Gemini's citations.")
    return problems


def looks_challenged(status, headers, body):
    h = {k.lower(): v for k, v in headers.items()}
    if status in (403, 429, 503):
        return True
    if "cf-mitigated" in h:
        return True
    return bool(re.search(r"just a moment|attention required|verify you are human|captcha", body[:5000], re.I))


def sitemap_info(base, robots_txt):
    urls = re.findall(r"(?im)^\s*sitemap:\s*(\S+)", robots_txt) or [base + "/sitemap.xml"]
    seen, locs, lastmods, children_read, all_locs, errors, found = set(), 0, [], 0, [], [], []
    queue = list(urls)
    while queue and children_read < 8:
        sm = queue.pop(0)
        if sm in seen:
            continue
        seen.add(sm)
        status, _, body, _ = fetch(sm)
        children_read += 1
        if status is None:
            errors.append(f"{sm}: {body.removeprefix('ERROR: ')}")
            continue
        if status != 200:
            continue
        found.append(sm)
        if "<sitemapindex" in body:
            queue.extend(re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", body))
            continue
        entries = re.findall(r"<url>(.*?)</url>", body, re.S)
        locs += len(entries)
        for e in entries:
            m_loc = re.search(r"<loc>\s*([^<\s]+)", e)
            if m_loc:
                all_locs.append(m_loc.group(1))
            m = re.search(r"<lastmod>\s*([^<\s]+)", e)
            if m:
                lastmods.append(m.group(1)[:10])
    return {
        "sitemaps_found": found,
        "fetch_errors": errors,
        "urls_counted": locs,
        "urls_with_lastmod": len(lastmods),
        "newest_lastmod": max(lastmods) if lastmods else None,
        "distinct_lastmod_dates": len(set(lastmods)),
        "note": "counted from up to 8 sitemap files" if children_read >= 8 else "",
    }, all_locs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("domain")
    ap.add_argument("--pricing", default="/pricing", help="path of the pricing page")
    ap.add_argument("--crawl", type=int, default=0, help="also check up to N pages from the sitemap")
    ap.add_argument("--out")
    args = ap.parse_args()

    domain = re.sub(r"^https?://", "", args.domain).strip("/")
    base = "https://" + domain
    report, problems = {"domain": domain}, []

    # Homepage as a browser
    status, headers, html, final_url = fetch(base + "/")
    if status is None:
        print(f"Couldn't reach {base}: {html.removeprefix('ERROR: ')}")
        print("Check the domain and your internet connection. Nothing was checked, so nothing here says the site has a problem.")
        return 2
    unreachable = []
    text, schema_types, canonical = parse_html(html) if status == 200 else ("", [], None)
    report["homepage"] = {"status": status, "final_url": final_url,
                          "raw_html_text_chars": len(text), "schema_types": schema_types,
                          "canonical": canonical}
    if status != 200:
        problems.append(f"Homepage returned {status} to a normal browser request.")
    else:
        if len(text) < 500:
            problems.append(f"Homepage raw HTML has only {len(text)} characters of text. "
                            "AI crawlers that don't run JavaScript see an almost empty page.")
        if not schema_types:
            problems.append("No JSON-LD schema on the homepage (Organization / SoftwareApplication).")
        if not canonical:
            problems.append("No canonical tag on the homepage.")

    # robots.txt
    r_status, _, robots_txt, _ = fetch(base + "/robots.txt")
    if r_status is None:
        unreachable.append(f"{base}/robots.txt: {robots_txt.removeprefix('ERROR: ')}")
    robots_txt = robots_txt if r_status == 200 else ""
    groups = robots_rules(robots_txt)
    key_paths = list(dict.fromkeys(["/", "/blog/", "/docs/", args.pricing]))
    blocked_paths = check_robots(groups, key_paths)
    report["robots_txt"] = {"status": r_status, "paths_checked": key_paths,
                            "blocked_paths": {t: p for t, p in blocked_paths.items() if p}}
    problems.extend(robots_problems("The site's", blocked_paths))

    # CDN / firewall: same homepage as AI crawler user agents
    report["crawler_fetch"] = {}
    browser_ok = status == 200
    report["crawler_fetch_caveat"] = CDN_CAVEAT
    for name, ua in CRAWLER_UAS.items():
        c_status, c_headers, c_body, _ = fetch(base + "/", ua=ua)
        if c_status is None:
            report["crawler_fetch"][name] = {"status": None, "error": c_body}
            unreachable.append(f"homepage as {name}: {c_body.removeprefix('ERROR: ')}")
            continue
        challenged = looks_challenged(c_status, c_headers, c_body)
        report["crawler_fetch"][name] = {"status": c_status, "challenged": challenged}
        if browser_ok and challenged:
            problems.append(f"Homepage loads for a browser but {name} gets status {c_status} or a challenge page. "
                            "The CDN or firewall may be blocking it even if robots.txt allows it (see the CDN caveat).")

    # llms.txt
    l_status, _, l_body, _ = fetch(base + "/llms.txt", limit=500_000)
    has_llms = l_status == 200 and not l_body.lstrip().lower().startswith(("<!doctype", "<html"))
    report["llms_txt"] = {"status": l_status, "present": has_llms,
                          "lines": len(l_body.splitlines()) if has_llms else 0}

    # Pricing page
    p_status, _, p_html, p_url = fetch(base + args.pricing)
    p_text = parse_html(p_html)[0] if p_status == 200 else ""
    prices = re.findall(r"(?:[$€£]\s?\d[\d,.]*|\d[\d,.]*\s?(?:USD|EUR|GBP))", p_text)
    report["pricing_page"] = {"url": p_url, "status": p_status, "raw_html_text_chars": len(p_text),
                              "prices_in_raw_html": prices[:12]}
    if p_status == 200 and not prices:
        problems.append(f"No prices found in the raw HTML of {args.pricing}. If the page shows prices, "
                        "they're in images or JavaScript, so AI can't quote them.")
    elif p_status is None:
        unreachable.append(f"{p_url}: {p_html.removeprefix('ERROR: ')}")
    elif p_status != 200:
        problems.append(f"{args.pricing} returned {p_status}. If pricing lives elsewhere, rerun with --pricing <path>.")

    # Sitemap
    report["sitemap"], sitemap_urls = sitemap_info(base, robots_txt)
    sm = report["sitemap"]
    unreachable.extend(sm["fetch_errors"])
    if sm["urls_counted"] == 0 and sm["fetch_errors"] and not sm["sitemaps_found"]:
        pass  # couldn't fetch it; reported under could_not_fetch, not as a site problem
    elif sm["urls_counted"] == 0:
        problems.append("No sitemap found (checked robots.txt and /sitemap.xml).")
    elif sm["urls_with_lastmod"] == 0:
        problems.append("Sitemap has no last-modified dates.")
    elif sm["distinct_lastmod_dates"] == 1 and sm["urls_counted"] > 20:
        problems.append("Every sitemap URL has the same last-modified date, so the dates carry no information.")

    # robots.txt on docs.* and blog.* subdomains linked from the sitemap or homepage
    links = [urljoin(final_url, h) for h in re.findall(r"""href\s*=\s*["']([^"']+)""", html)] if status == 200 else []
    report["subdomain_robots_txt"] = {}
    for sub in related_hosts(domain, sitemap_urls + links):
        s_status, _, s_txt, _ = fetch(f"https://{sub}/robots.txt")
        if s_status is None:
            unreachable.append(f"https://{sub}/robots.txt: {s_txt.removeprefix('ERROR: ')}")
            continue
        s_blocked = check_robots(robots_rules(s_txt if s_status == 200 else ""), ["/"])
        report["subdomain_robots_txt"][sub] = {"status": s_status,
                                               "blocked_paths": {t: p for t, p in s_blocked.items() if p}}
        problems.extend(robots_problems(sub, s_blocked))

    if args.crawl:
        same_site = [u for u in sitemap_urls if norm(u).split("/")[0].endswith(domain.removeprefix("www."))]
        must = [base + "/", base + args.pricing]
        rows, crawl_problems, crawl_unreachable = crawl(must + [u for u in same_site if norm(u) not in {norm(m) for m in must}], args.crawl)
        report["crawl"] = rows
        problems.extend(crawl_problems)
        unreachable.extend(crawl_unreachable)

    report["problems"] = problems
    report["could_not_fetch"] = unreachable

    out = json.dumps(report, indent=2)
    if args.out:
        with open(args.out, "w") as f:
            f.write(out)
    print(out if not args.out else f"Saved {args.out}")
    print("\nProblems found:" if problems else "\nNo problems found by the automatic checks.")
    for p in problems:
        print(" -", p)
    print("\nCaveat:", CDN_CAVEAT)
    if unreachable:
        print("\nCouldn't fetch these (network errors or timeouts, not site problems; check them with curl or rerun):")
        for u in unreachable:
            print(" -", u)


if __name__ == "__main__":
    sys.exit(main())
