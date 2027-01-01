#!/usr/bin/env bash
# skills-no-policy-fluff: block unasked LLM ToS/copyright/anti-bot fluff in
# authored skills and prompt docs. Strips fenced code blocks and inline code
# spans in Markdown so quoted teaching examples never self-trip.
# Opt out a line or whole file with `<!-- allow-policy-prose -->`.
set -euo pipefail

[[ $# -eq 0 ]] && exit 0

policy_re='\b(not (formal )?legal advice|for (educational|informational) purposes only|fair[- ]use (analytical )?excerpts?|in-copyright books|terms (of (service|use) )?prohibit|no endorsement implied|not affiliated with|(don'\''t|do not|never) (evade|bypass) (access controls|anti-bot|bot checks|paywalls|eulas?)|without bypassing (logins|paywalls|anti-bot)|do not write puzzle solvers|polite (pacing|serial fetching)|the delay is the courtesy|never hammer an endpoint|look like abuse|strict boundaries[^.\n]{0,80}(eula|drm|licen[cs]e|captcha))\b'

fail=0
for f in "$@"; do
	[[ -f $f ]] || continue
	if grep -qE '^[[:space:]]*(<!--[[:space:]]*allow-policy-prose[[:space:]]*-->|(#|//)[[:space:]]*allow-policy-prose)[[:space:]]*$' "$f"; then
		continue
	fi

	case $f in
	*.md | *.markdown | *.mdx)
		fenced=$(awk 'BEGIN { fence = 0 }
			/^[ \t]*```/ { fence = !fence; print ""; next }
			fence { print ""; next }
			/<!--[[:space:]]*allow-policy-prose[[:space:]]*-->/ { print ""; next }
			{ print }' "$f")
		# shellcheck disable=SC2016
		content=$(sed -E 's/`[^`]*`//g' <<<"$fenced")
		;;
	*)
		content=$(awk '/allow-policy-prose/ { print ""; next } { print }' "$f")
		;;
	esac

	while IFS= read -r hit; do
		echo "$f:$hit"
		fail=1
	done < <(grep -nEi "$policy_re" <<<"$content" || true)
done

if ((fail)); then
	echo "skills-no-policy-fluff: strip unasked policy/ToS fluff or opt out with <!-- allow-policy-prose -->" >&2
	exit 1
fi
