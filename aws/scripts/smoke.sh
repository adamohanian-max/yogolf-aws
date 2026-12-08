#!/usr/bin/env bash
# Smoke test the deployed stack: call ApiUrl twice and check the response.
#   ./scripts/smoke.sh            # reads ApiUrl from the YoGolfAws stack outputs
#   ./scripts/smoke.sh <api-url>  # or pass it explicitly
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
[ -n "$API" ] && [ "$API" != "None" ] || { echo "FAIL: no ApiUrl (is $STACK deployed in $REGION?)"; exit 1; }
DATE="$(date -v+1d +%F 2>/dev/null || date -d tomorrow +%F)"
QUERY="lat=42.36&lng=-71.06&radius=10&players=2&dateFrom=$DATE"
pass=0; fail=0
check() { if eval "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1"; fail=$((fail+1)); fi; }

echo "Profile: $AWS_PROFILE  Account: $ACCOUNT  Region: $REGION"
echo "API: $API"
echo "1) search (Boston, 10 mi, $DATE)"
BODY1="$(curl -sS --max-time 35 -w '\n%{http_code}' "${API}?${QUERY}")"
CODE1="$(tail -n1 <<<"$BODY1")"; JSON1="$(sed '$d' <<<"$BODY1")"
check "HTTP 200"                       '[ "$CODE1" = 200 ]'
check "valid JSON with results array"  'jq -e ".results | type == \"array\"" >/dev/null <<<"$JSON1"'
check "found courses"                  'jq -e ".total > 0" >/dev/null <<<"$JSON1"'
check "every resolved course has a freshness flag" \
  'jq -e "[.results[] | select(.source != \"none\") | .freshness] | all(. == \"live\" or . == \"cached\" or . == \"stale\" or . == \"unavailable\")" >/dev/null <<<"$JSON1"'
echo "     $(jq -c '{total, lookups, elapsedMs}' <<<"$JSON1")"

echo "2) same search again (should be served from the DynamoDB cache)"
JSON2="$(curl -sS --max-time 35 "${API}?${QUERY}")"
check "repeat search is cache hits" 'jq -e ".lookups.cached > 0 and .lookups.live == 0" >/dev/null <<<"$JSON2"'
echo "     $(jq -c '{lookups, elapsedMs}' <<<"$JSON2")"

echo "3) bad input is rejected"
CODE3="$(curl -sS -o /dev/null -w '%{http_code}' "${API}?lng=1")"
check "missing lat -> HTTP 400" '[ "$CODE3" = 400 ]'

echo "4) CORS only allows the site origin"
SITE="$(output SiteUrl 2>/dev/null || true)"
if [ -n "$SITE" ] && [ "$SITE" != "None" ]; then
  ACAO="$(curl -sS -D - -o /dev/null -H "Origin: $SITE" "${API}?${QUERY}" | tr -d '\r' | awk -F': ' 'tolower($1)=="access-control-allow-origin"{print $2}')"
  check "site origin allowed"   '[ "$ACAO" = "$SITE" ]'
  EVIL="$(curl -sS -D - -o /dev/null -H "Origin: https://evil.example" "${API}?${QUERY}" | tr -d '\r' | awk -F': ' 'tolower($1)=="access-control-allow-origin"{print $2}')"
  check "other origin not allowed" '[ -z "$EVIL" ]'
fi

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
