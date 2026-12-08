#!/usr/bin/env bash
# After `npx cdk destroy`, confirm nothing from this project (YoGolfAws*) is
# left. Bootstrap resources (CDKToolkit, cdk-*-assets-* buckets) are expected;
# resources from other projects in the account are listed but not flagged.
# Read-only: this script deletes nothing.
#   ./scripts/verify-clean.sh
# Checks region us-east-2 explicitly (your CLI default may differ).
set -uo pipefail

REGION="${AWS_REGION_OVERRIDE:-us-east-2}"
# Always target the personal AWS account (never the shared class account).
export AWS_PROFILE="${AWS_PROFILE:-personal}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || { echo "Not signed in for profile '$AWS_PROFILE'. Run: aws login --profile $AWS_PROFILE --region us-east-2"; exit 1; }
problems=0
flag() { echo "  LEFTOVER: $1"; problems=$((problems+1)); }

echo "Profile: $AWS_PROFILE  Account: $ACCOUNT  Region: $REGION"

echo
echo "CloudFormation stacks (not deleted):"
STACKS="$(aws cloudformation list-stacks --region "$REGION" \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE UPDATE_ROLLBACK_COMPLETE ROLLBACK_COMPLETE \
    CREATE_FAILED DELETE_FAILED UPDATE_ROLLBACK_FAILED DELETE_IN_PROGRESS IMPORT_COMPLETE \
  --query 'StackSummaries[].StackName' --output text | tr '\t' '\n' | sed '/^$/d')"
if [ -z "$STACKS" ]; then echo "  (none)"; fi
others=0
for s in $STACKS; do
  case "$s" in
    YoGolfAws*) flag "stack $s" ;;
    CDKToolkit*) echo "  $s (expected: CDK bootstrap stack)" ;;
    *) others=$((others+1)) ;;
  esac
done
[ "$others" -gt 0 ] && echo "  + $others stack(s) from other projects (not checked)"

echo
echo "DynamoDB tables:"
TABLES="$(aws dynamodb list-tables --region "$REGION" --query 'TableNames' --output text | tr '\t' '\n' | sed '/^$/d')"
if [ -z "$TABLES" ]; then echo "  (none)"; fi
n=0
for t in $TABLES; do
  case "$t" in YoGolf*) flag "table $t" ;; *) n=$((n+1));; esac
done
[ "$n" -gt 0 ] && echo "  + $n table(s) from other projects (not checked)"

echo
echo "Log groups from this project (YoGolfAws*, /aws/lambda/YoGolfAws*):"
LGS="$( (aws logs describe-log-groups --region "$REGION" --log-group-name-prefix YoGolfAws --query 'logGroups[].logGroupName' --output text;
         aws logs describe-log-groups --region "$REGION" --log-group-name-prefix /aws/lambda/YoGolfAws --query 'logGroups[].logGroupName' --output text) \
       | tr '\t' '\n' | sed '/^$/d')"
if [ -z "$LGS" ]; then echo "  (none)"; fi
for g in $LGS; do flag "log group $g"; done

echo
echo "S3 buckets:"
BUCKETS="$(aws s3api list-buckets --query 'Buckets[].Name' --output text | tr '\t' '\n' | sed '/^$/d')"
if [ -z "$BUCKETS" ]; then echo "  (none)"; fi
n=0
for b in $BUCKETS; do
  case "$b" in
    cdk-*-assets-*-"$REGION") echo "  $b (expected: CDK bootstrap asset bucket)";;
    yogolfaws-*) flag "bucket $b" ;;
    *) n=$((n+1));;
  esac
done
[ "$n" -gt 0 ] && echo "  + $n bucket(s) from other projects or regions (not checked)"

echo
echo "CloudWatch dashboards and alarms:"
DASH="$(aws cloudwatch list-dashboards --region "$REGION" --dashboard-name-prefix YoGolfAws --query 'DashboardEntries[].DashboardName' --output text | tr '\t' '\n' | sed '/^$/d')"
ALARMS="$(aws cloudwatch describe-alarms --region "$REGION" --alarm-name-prefix YoGolfAws --query 'MetricAlarms[].AlarmName' --output text | tr '\t' '\n' | sed '/^$/d')"
[ -z "$DASH$ALARMS" ] && echo "  (none)"
for d in $DASH; do flag "dashboard $d"; done
for a in $ALARMS; do flag "alarm $a"; done

echo
if [ "$problems" -eq 0 ]; then
  echo "CLEAN: nothing from YoGolfAws remains (bootstrap resources and other projects are untouched)."
else
  echo "NOT CLEAN: $problems leftover resource(s) listed above."
  exit 1
fi
