#!/usr/bin/env bash
# Smoke test the deployed stack: the website and every API route.
#   ./scripts/smoke.sh            # reads SiteUrl / ApiUrl from the YoGolfAws stack outputs
#   ./scripts/smoke.sh <api-url>  # or pass the API URL explicitly
# Needs: aws CLI (for the lookup), curl, jq. Uses region us-east-2 explicitly,
# regardless of your CLI default region.
set -euo pipefail

REGION="${AWS_REGION_OVERRIDE:-us-east-2}"
STACK="${STACK_NAME:-YoGolfAws}"
# Always target the personal AWS account (never the shared class account).
export AWS_PROFILE="${AWS_PROFILE:-personal}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || { echo "Not signed in for profile '$AWS_PROFILE'. Run: aws login --profile $AWS_PROFILE --region us-east-2"; exit 1; }

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

API="${1:-$(output ApiUrl)}"
API="${API%/}"
[ -n "$API" ] && [ "$API" != "None" ] || { echo "FAIL: no ApiUrl (is $STACK deployed in $REGION?)"; exit 1; }
SITE="$(output SiteUrl 2>/dev/null || true)"
DATE="$(date -v+1d +%F 2>/dev/null || date -d tomorrow +%F)"
QUERY="lat=42.36&lng=-71.06&radius=10&players=2&dateFrom=$DATE"
pass=0; fail=0
check() { if eval "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1"; fail=$((fail+1)); fi; }

echo "Profile: $AWS_PROFILE  Account: $ACCOUNT  Region: $REGION"
echo "Site: $SITE"
echo "API:  $API"

if [ -n "$SITE" ] && [ "$SITE" != "None" ]; then
  echo "0) website"
  HTML="$(curl -sS --max-time 15 "$SITE/")"
  check "home page is the YoGolf app"       'grep -q "id=\"location\"" <<<"$HTML"'
  CFG="$(curl -sS --max-time 15 "$SITE/config.json")"
  check "config.json points at this API"     '[ "$(jq -r .apiUrl <<<"$CFG" | sed "s:/*$::")" = "$API" ]'
  check "about page exists"                  '[ "$(curl -s -o /dev/null -w "%{http_code}" "$SITE/about/")" = 200 ]'
fi

echo "1) search (Boston, 10 mi, $DATE): NDJSON stream with real providers"
T0=$(date +%s)
S1="$(curl -sS --max-time 70 "$API/api/search?$QUERY")"
T1=$(( $(date +%s) - T0 ))
check "first line is meta"                 '[ "$(head -n1 <<<"$S1" | jq -r .type)" = meta ]'
check "last line is done"                  '[ "$(tail -n1 <<<"$S1" | jq -r .type)" = done ]'
check "one line per course"                '[ "$(grep -c "\"type\":\"course\"" <<<"$S1")" = "$(head -n1 <<<"$S1" | jq .total)" ]'
LIVE1="$(grep '"type":"course"' <<<"$S1" | jq -s '[.[].result | select(.slots|length>0)] | length')"
check "some courses have tee times"        '[ "$LIVE1" -gt 0 ]'
echo "     $(head -n1 <<<"$S1" | jq -c '{total}') courses, $LIVE1 with tee times, ${T1}s"

echo "2) same search again (DynamoDB cache)"
T0=$(date +%s)
S2="$(curl -sS --max-time 70 "$API/api/search?$QUERY")"
T2=$(( $(date +%s) - T0 ))
check "tee-time courses served from cache" \
  '[ "$(grep "\"type\":\"course\"" <<<"$S2" | jq -s "[.[].result | select(.slots|length>0) | .freshness] | all(. == \"cached\")")" = true ]'
echo "     ${T2}s"

echo "3) provider outage demo (?mockMode=fail)"
S3="$(curl -sS --max-time 70 "$API/api/search?$QUERY&mockMode=fail")"
check "cached results served as stale" \
  '[ "$(grep "\"type\":\"course\"" <<<"$S3" | jq -s "[.[].result | select(.slots|length>0) | .freshness] | (length > 0 and all(. == \"stale\"))")" = true ]'

echo "4) other routes"
check "geocode town"   '[ "$(curl -sS "$API/api/geocode?q=Natick,%20MA" | jq -r .resolved.label)" = "Natick, MA" ]'
check "geocode zip"    '[ "$(curl -sS "$API/api/geocode?zip=02134" | jq "has(\"lat\")")" = true ]'
check "places typeahead" '[ "$(curl -sS "$API/api/places?q=bost" | jq -r ".places[0].label")" = "Boston, MA" ]'
check "course search"  '[ "$(curl -sS "$API/api/courses?q=franklin%20park" | jq ".courses | length")" -gt 0 ]'
check "bad input -> 400" '[ "$(curl -sS -o /dev/null -w "%{http_code}" "$API/api/search?lng=1")" = 400 ]'
check "unknown path -> 404" '[ "$(curl -sS -o /dev/null -w "%{http_code}" "$API/api/nope")" = 404 ]'

if [ -n "$SITE" ] && [ "$SITE" != "None" ]; then
  echo "5) CORS only allows the site origin"
  ACAO="$(curl -sS -D - -o /dev/null -H "Origin: $SITE" "$API/api/places?q=bo" | tr -d '\r' | awk -F': ' 'tolower($1)=="access-control-allow-origin"{print $2}')"
  check "site origin allowed"      '[ "$ACAO" = "$SITE" ]'
  EVIL="$(curl -sS -D - -o /dev/null -H "Origin: https://evil.example" "$API/api/places?q=bo" | tr -d '\r' | awk -F': ' 'tolower($1)=="access-control-allow-origin"{print $2}')"
  check "other origin not allowed" '[ -z "$EVIL" ]'
fi

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
