#!/usr/bin/env python3
"""Turn an openaeo audit folder into a Jam agent-connect setup request.

Usage: python3 jam_handoff.py aeo > aeo/jam-onboarding.json
Builds the JSON only. It sends nothing. See references/jam.md for the next step.
Field rules follow https://docs.spreadjam.com/onboard-with-your-agent/agent-connect
"""
import argparse
import json
import os
import re
import sys

PERSONA = {"best": "discoverer", "howto": "discoverer", "persona": "buyer", "price": "buyer",
           "alternatives": "competitor", "vs": "competitor", "branded": "branded"}
TOPIC = {"best": "Best tools", "howto": "How-to", "persona": "Use cases", "price": "Pricing",
         "alternatives": "Alternatives", "vs": "Comparisons", "branded": "Brand"}

# The locales Jam's agent-connect accepts, by country (ISO code or name). Jam defaults to us-en.
LOCALES = {"us": "us-en", "usa": "us-en", "united states": "us-en",
           "uk": "uk-en", "gb": "uk-en", "united kingdom": "uk-en", "great britain": "uk-en",
           "es": "es-es", "spain": "es-es", "de": "de-de", "germany": "de-de",
           "fr": "fr-fr", "france": "fr-fr", "br": "br-pt", "brazil": "br-pt"}
LOCALE_IDS = sorted(set(LOCALES.values()))

# Two-part public suffixes, so "gatehouse.co.uk" isn't mistaken for a subdomain of a bigger site.
TWO_PART_SUFFIXES = {"co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "com.au", "net.au", "org.au",
                     "co.nz", "org.nz", "co.jp", "ne.jp", "or.jp", "co.kr", "co.in", "com.br", "com.mx", "com.ar",
                     "com.tr", "com.sg", "com.hk", "com.cn", "com.tw", "co.za", "co.il", "com.es", "co.id"}


def bare_host(value):
    return re.sub(r"^[a-z][a-z0-9+.-]*://", "", (value or "").strip(), flags=re.I).split("/")[0].lower().removeprefix("www.")


def is_subdomain(host):
    labels = host.split(".")
    suffix = 2 if ".".join(labels[-2:]) in TWO_PART_SUFFIXES else 1
    return len(labels) > suffix + 1


def load_prompts(path):
    rows = []
    for line in open(path, encoding="utf-8"):
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) >= 2 and re.fullmatch(r"[pb]\d+", cells[0]):
            ptype = cells[2] if len(cells) > 2 and cells[2] else ("branded" if cells[0].startswith("b") else "best")
            rows.append((cells[1], ptype))
    return rows


def main():
    ap = argparse.ArgumentParser(description="Build a Jam agent-connect setup request from an openaeo audit folder. "
                                 "Prints JSON to stdout and notes to stderr; sends nothing.")
    ap.add_argument("folder", help="the aeo/ folder (with brand.json and prompts.md)")
    plan = ap.add_argument_group("plan (optional)", "The plan the Jam review page opens on. The user can change all of "
                                 "it there. Live prices: GET https://api.spreadjam.com/v1/pricing")
    plan.add_argument("--questions", type=int, help="questions to track, 50 to 1000 in steps of 50")
    plan.add_argument("--cadence", choices=["weekly", "every_other_day", "daily"], help="how often Jam asks them")
    plan.add_argument("--credits", type=int, choices=[1000, 2000, 5000, 10000],
                      help="work credits a month, for the pages and fixes Jam writes")
    plan.add_argument("--claude", action="store_true", help="add Claude to the 6 default engines (costs more)")
    args = ap.parse_args()
    folder = args.folder
    brand = json.load(open(os.path.join(folder, "brand.json"), encoding="utf-8"))
    domain = bare_host(brand["domain"])

    description = brand.get("description") or f"{brand['brand']}: {brand.get('sells', '').strip()}. Built for {brand.get('buyers', '').strip()}."
    description = description.strip()[:2000]
    warnings = []
    if len(description) < 20:
        warnings.append("description is under 20 characters; add 'description' to brand.json")

    audiences = brand.get("audiences") or [{"title": "Main buyers", "blurb": brand.get("buyers", "")}]
    if not brand.get("audiences"):
        warnings.append("no 'audiences' in brand.json: sent one audience called 'Main buyers'; add 1-5 named audiences for better prompts")
    audiences = audiences[:5]

    competitors, tracked_names = [], [brand["brand"]] + list(brand.get("aliases") or [])
    for name, val in (brand.get("competitors") or {}).items():
        # A competitor is "domain" or {"domain": ..., "aliases": [...]}.
        val = val if isinstance(val, dict) else {"domain": val}
        dom = bare_host(val.get("domain"))
        if dom and dom == domain:
            continue
        if dom and is_subdomain(dom):
            warnings.append(f"{name}'s domain {dom} looks like part of a bigger site; Jam may count every mention of that site as {name}. Check it on the review page.")
        row = {"name": name, "domain": dom} if dom else {"name": name}
        aliases = [a for a in (val.get("aliases") or []) if a and a.lower() != name.lower()][:8]
        if aliases:
            row["aliases"] = aliases
        competitors.append(row)
        tracked_names += [name] + aliases
    competitors = competitors[:25]

    not_confused = []
    for e in brand.get("not_confused_with") or []:
        e = e if isinstance(e, dict) else {"name": str(e)}
        name, dom, terms = (e.get("name") or "").strip(), bare_host(e.get("domain")), [t for t in (e.get("terms") or []) if t][:8]
        if not name or not (dom or terms):
            warnings.append(f"not_confused_with entry {name or e!r} has no domain or terms, which Jam needs to tell the products apart; not sent. Add it on the review page.")
            continue
        not_confused.append({"name": name[:80], **({"domain": dom} if dom else {}), **({"terms": terms} if terms else {})})

    prompts, seen, unscored = [], set(), []
    name_res = [re.compile(r"(?<![\w-])" + re.escape(n) + r"(?![\w-])", re.I) for n in tracked_names if n]
    for text, ptype in load_prompts(os.path.join(folder, "prompts.md")):
        if not (8 <= len(text) <= 300):
            warnings.append(f"skipped a prompt outside 8-300 characters: {text[:40]}")
            continue
        if text.lower() in seen:
            continue
        seen.add(text.lower())
        prompts.append({"text": text, "topic": TOPIC.get(ptype, "General"), "persona": PERSONA.get(ptype, "discoverer")})
        if ptype in ("vs", "alternatives", "branded") or any(r.search(text) for r in name_res):
            unscored.append(text)

    onboarding = {"site": domain, "brandName": brand["brand"], "description": description,
                  "audience": audiences, "competitors": competitors, "prompts": prompts}
    if not_confused:
        onboarding["notConfusedWith"] = not_confused[:10]
    market = (brand.get("market") or brand.get("country") or "").strip()
    locale = market.lower() if market.lower() in LOCALE_IDS else LOCALES.get(market.lower())
    if locale:
        onboarding["locale"] = locale
    else:
        warnings.append(f"market '{market}' isn't one Jam supports ({', '.join(LOCALE_IDS)}): no locale sent, so Jam "
                        "asks in us-en. Pick the closest market on the review page.")
    if args.questions or args.cadence or args.credits or args.claude:
        questions = args.questions or 50
        if questions < 50 or questions > 1000 or questions % 50:
            sys.exit("--questions must be 50 to 1000, in steps of 50")
        if questions < len(prompts):
            warnings.append(f"--questions {questions} is fewer than the {len(prompts)} prompts sent; Jam needs room for all of them")
        platforms = ["chatgpt", "gemini", "perplexity", "google_ai_mode", "google_ai_overview", "copilot"]
        onboarding["plan"] = {"promptCapacity": questions, "cadence": args.cadence or "weekly",
                              "platforms": platforms + (["claude"] if args.claude else [])}
        if args.credits:
            onboarding["plan"]["workCredits"] = args.credits
    elif len(prompts) > 50:
        warnings.append(f"{len(prompts)} prompts: pass --questions with at least that many, or pick it on the review page")
    if unscored:
        warnings.append(f"{len(unscored)} prompt(s) name your brand or a competitor (vs, alternatives, branded). Jam tracks "
                        "them and keeps their answers, but doesn't score them: visibility, citation share and position "
                        "count only prompts that name no tracked brand, so these show as unscored in Jam: "
                        + "; ".join(t[:60] for t in unscored))

    print(json.dumps({"agentName": "openaeo skill", "onboarding": onboarding}, indent=2))
    for w in warnings:
        print("note:", w, file=sys.stderr)


if __name__ == "__main__":
    main()
