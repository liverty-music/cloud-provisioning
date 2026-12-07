# Runbook: limits on paid APIs

Every limit that keeps a looping bug from running up charges in
`liverty-music-prod`, where each is set, and what to do when one is reached.
The OpenSpec specs state no amounts.

## The limits

| Limit | Value | Set in | When reached |
|---|---|---|---|
| Gemini API monthly spend cap, gross (before credits) | read it below | Cloud Billing budget "liverty-music-prod Gemini API spend cap", by hand | Calls are refused until the next month, or until the cap is lifted |
| Places API (New) per-day quotas | `placesDailyCaps` | `src/gcp/index.ts` | HTTP 429 until midnight Pacific Time |
| Project monthly budget, gross after credits | ESC `budgetAmountJpy`, emails at 50/90/100% | `cost-budget` in `src/gcp/index.ts` | Email only; nothing is refused |
| Gemini API project spend cap in AI Studio | read it there | The AI Studio Spend page, by hand: Google [documents](https://ai.google.dev/gemini-api/docs/billing) no API for it | HTTP 429 "Your project has exceeded its monthly spending cap" (observed 2026-09-30) |

The AI Studio cap sits above the Cloud Billing cap, so it acts only if the
Cloud Billing cap is missing.

## What the backend sees

| Refusal | Answer | Backend |
|---|---|---|
| Cloud Billing spend cap reached (observed 2026-11-30) | 403 `PERMISSION_DENIED`, "Permission denied on the service.", reason `ACCESS_DENIED` | Not retried, logged at ERROR by the concert search |
| Temporary limit near the cap (observed 2026-11-27) | 429 "temporarily rate-limited to prevent exceeding its monthly spending cap" | Retried |
| AI Studio spend cap reached | 429 naming the monthly spending cap | Not retried, logged at ERROR by the concert search |

## Read, change or lift the Gemini spend cap

The owner changes this cap often and sets it by hand, in the
[Budgets & alerts](https://console.cloud.google.com/billing/budgets) page or
with the commands below. It is not in the Pulumi program. Keep the budget
scoped to `liverty-music-prod` and the Gemini API, with credits excluded.

```bash
account=$(gcloud billing projects describe liverty-music-prod \
  --configuration=liverty-music --format='value(billingAccountName)')
auth() {
  printf 'Authorization: Bearer %s\n' \
    "$(gcloud auth print-access-token --configuration=liverty-music)"
}
api=https://billingbudgets.googleapis.com/v1

# Find the budget and read its amount and state.
auth | curl -sf -H @- -H 'x-goog-user-project: liverty-music-prod' \
  "$api/$account/budgets" |
  jq '.budgets[] | select(.displayName == "liverty-music-prod Gemini API spend cap") | {name, amount, spendCap}'

# Change the amount. <name> is the `name` printed above.
auth | curl -sf -H @- -H 'x-goog-user-project: liverty-music-prod' \
  -H 'Content-Type: application/json' -X PATCH \
  "$api/<name>?updateMask=amount" \
  -d '{"amount":{"specifiedAmount":{"currencyCode":"JPY","units":"<yen>"}}}'

# Lift an enforced cap.
auth | curl -sf -H @- -H 'x-goog-user-project: liverty-music-prod' \
  -H 'Content-Type: application/json' -X PATCH \
  "$api/<name>?updateMask=spendCap.inputState" \
  -d '{"spendCap":{"inputState":"AWAITING_NEXT_PERIOD"}}'
```

Cloud Billing refuses to edit or delete a budget whose cap is enforced. To
resume before the month ends, lift it; the cap applies again from the next
month.
