  test -s ~/.honeycomb-key &&
  body=$(jq -n --rawfile key ~/.honeycomb-key '{headers: {"x-honeycomb-team": ($key | rtrimstr("\n") | sub("^@"; "\\@"))}}') &&
