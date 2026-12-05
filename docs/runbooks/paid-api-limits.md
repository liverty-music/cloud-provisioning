# Runbook: limits on paid APIs

Every limit that keeps a looping bug from running up charges in
`liverty-music-prod`, where each is set, and what to do when one is reached.
Amounts live here and in the program, not in the OpenSpec specs.

## The limits

| Limit | Value | Set in | When reached |
|---|---|---|---|
| Gemini API monthly spend cap, gross (before credits) | ¥5,500, emails at 50/80/100% | `SpendCapBudget` in `src/gcp/index.ts` | Calls are refused until the next month, or until the cap is lifted |
| Places API (New) per-day quotas | `placesDailyCaps` | `src/gcp/index.ts` | HTTP 429 until midnight Pacific Time |
| Project monthly budget, gross after credits | ESC `budgetAmountJpy`, emails at 50/90/100% | `cost-budget` in `src/gcp/index.ts` | Email only; nothing is refused |
| Gemini API project spend cap in AI Studio | ¥6,000 when set on 2026-10-22 | The AI Studio Spend page, by hand: Google [documents](https://ai.google.dev/gemini-api/docs/billing) no API for it | HTTP 429 "Your project has exceeded its monthly spending cap" (observed 2026-09-30) |

The AI Studio cap sits above the Cloud Billing cap, so it acts only if the
Cloud Billing cap is missing.

## What the backend sees

| Refusal | Answer | Backend |
|---|---|---|
| Cloud Billing spend cap reached (observed 2026-11-30) | 403 `PERMISSION_DENIED`, "Permission denied on the service.", reason `ACCESS_DENIED` | Not retried, logged at ERROR by the concert search |
| Temporary limit near the cap (observed 2026-11-27) | 429 "temporarily rate-limited to prevent exceeding its monthly spending cap" | Retried |
| AI Studio spend cap reached | 429 naming the monthly spending cap | Not retried, logged at ERROR by the concert search |

## Lift an enforced Gemini spend cap

Cloud Billing refuses to edit or delete a budget whose cap is enforced. To
resume before the month ends, set its state to `AWAITING_NEXT_PERIOD`; the cap
applies again from the next month.

```bash
account=$(gcloud billing projects describe liverty-music-prod \
  --configuration=liverty-music --format='value(billingAccountName)')
auth() {
  printf 'Authorization: Bearer %s\n' \
    "$(gcloud auth print-access-token --configuration=liverty-music)"
}
api=https://billingbudgets.googleapis.com/v1

# Find the budget and read its state.
auth | curl -sf -H @- -H 'x-goog-user-project: liverty-music-prod' \
  "$api/$account/budgets" |
  jq '.budgets[] | select(.displayName == "liverty-music-prod Gemini API spend cap") | {name, amount, spendCap}'

# Lift it. <name> is the `name` printed above.
auth | curl -sf -H @- -H 'x-goog-user-project: liverty-music-prod' \
  -H 'Content-Type: application/json' -X PATCH \
  "$api/<name>?updateMask=spendCap.inputState" \
  -d '{"spendCap":{"inputState":"AWAITING_NEXT_PERIOD"}}'
```

## Change a value

Edit the program and apply it. For the Gemini spend cap:

- Lift an enforced cap first, or the apply fails with the API's refusal.
- To cap another service, change the display name too. With the old name the
  apply fails, because the budget of that name counts something else.
- Capping another project creates a new budget, even under the old name. The
  old project's budget stays capped until it is deleted in the console.

The spend cap is a dynamic resource because `@pulumi/gcp` has no spend cap
field:

- It adopts an existing budget by its display name.
- The deployment's service account has no role on the billing account. It
  reaches this budget through `roles/owner` on the project, which Google allows
  for [single-project budgets](https://docs.cloud.google.com/billing/docs/how-to/budget-api-access-control),
  so the budget must keep counting this project only.
- Removing it from the program leaves the budget in place. Delete the budget in
  the console if the cap must go.
- `pulumi refresh` does not read it, so a change made in the console is not
  detected. Change the program instead.
