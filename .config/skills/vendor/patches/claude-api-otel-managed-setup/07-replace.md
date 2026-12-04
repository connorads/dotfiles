  test -n "${HONEYCOMB_API_KEY:-}" &&
  body=$(jq -n '{headers: {"x-honeycomb-team": (env.HONEYCOMB_API_KEY | rtrimstr("\n") | sub("^@"; "\\@"))}}') &&
