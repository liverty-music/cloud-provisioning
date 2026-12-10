# Switching production from the Stripe sandbox to live mode

Production runs against the Stripe sandbox `pannpers.dev sandbox`, so no real money moves. This runbook switches it to the live account, after which fans are charged for real.

It is run once, by the owner. It is done by hand because it happens once and needs the live account's Dashboard, secrets only the owner holds, a `pulumi state` command and a prod `pulumi up` (AGENTS.md, "the action happens once").

Do it only after the launch gate of the OpenSpec change `payments-legal-compliance` (task 4.1) is met.

## What changes, and what keeps it consistent

Test mode and live mode are separate sets of objects at Stripe: a customer, a Price or a webhook endpoint made in one does not exist in the other. Switching therefore means new keys, new Stripe objects and new ids.

| Setting | Where | Today | After |
|---|---|---|---|
| `stripeSecretKey` | ESC `liverty-music/prod` | `sk_test_…` | `sk_live_…` |
| `stripeWebhookAdminKey` | ESC `liverty-music/prod` | `rk_test_…` | `rk_live_…` |
| `stripeDefaultPaymentMethodConfigurationId` | `Pulumi.prod.yaml` | the sandbox's `pmc_…` | the live account's `pmc_…` |
| `STRIPE_MODE` | `k8s/namespaces/backend/overlays/prod/kustomization.yaml` (two patches: Deployment and CronJob) | `test` | `live` |
| `STRIPE_FOLLOW_PLAN_*` (three ids) | `k8s/namespaces/backend/overlays/prod/fan-api/configmap.env` | sandbox ids | live ids |
| `stripePublishableKey` | `k8s/namespaces/frontend/overlays/prod/fan-web-configmap.yaml` | `pk_test_…` | `pk_live_…` |

Two checks stop a half-done switch:

- A backend process exits at start-up when its secret key's mode differs from `STRIPE_MODE`.
- CI fails when the publishable key's mode differs from `STRIPE_MODE` (`scripts/__tests__/stripe-mode.test.ts`).

`stripeTestSecretKey` stays a sandbox key: it is only for the backend's sandbox E2E in CI.

## 1. Prepare the live account (Stripe Dashboard)

1. Activate the account for live payments (`payments-legal-compliance` task 1.3). Fill in the business name, the statement descriptor, and the support email and phone number. The code sets none of these, so charges show the account's values.
2. Turn on Connect in live mode. Organizers are paid through connected accounts.
3. Check the failed-payment settings listed in [stripe-follow-plans.md](stripe-follow-plans.md#set-by-hand-failed-payments): Smart Retries on, cancel the subscription when every retry fails, and email customers when a card payment fails. They were set in the live account on 2026-12-10.
4. Under **Settings → Business → Customer emails**, set **Default language** to Japanese (the backend sets no language on a customer, so Stripe writes in this one), and turn on the **Successful payments** and **Refunds** receipts.
5. Create the keys under **Developers → API keys**:
   - the live secret key (`sk_live_…`),
   - a restricted key with **Webhook Endpoints: write** and nothing else (`rk_live_…`),
   - note the publishable key (`pk_live_…`).

## 2. Deal with the sandbox ids in the database

The production database holds ids that exist only in the sandbox. After the switch, any call that uses one fails at Stripe.

| Table | Column |
|---|---|
| `follow_plans` | `provider_customer_id`, `provider_subscription_id` |
| `payout_accounts` | `provider_account_id` (the Organizer has to onboard again) |
| `card_authorizations` | `provider_card_authorization_id` |
| `orders` | `provider_payment_id`, `provider_payment_method_id` |
| `order_refunds`, `resale_listings` | `provider_refund_id` |
| `settlements` | `provider_charge_id` |
| `settlement_splits`, `disputes` | `provider_payout_id`, `provider_payout_reversal_id(s)`, `provider_dispute_id` |

Count them with a read-only session ([cloud-sql-access.md](cloud-sql-access.md)), for example:

```sql
SELECT 'follow_plans' AS t, count(*) FROM follow_plans WHERE provider_customer_id IS NOT NULL
UNION ALL SELECT 'payout_accounts', count(*) FROM payout_accounts
UNION ALL SELECT 'card_authorizations', count(*) FROM card_authorizations
UNION ALL SELECT 'orders', count(*) FROM orders;
```

If any count is not zero, decide what happens to those records (they are test purchases) and remove or reset them before going on. Make sure no sale, lottery or resale is open: its next step would call Stripe with a sandbox id.

## 3. Prepare the Kubernetes pull request, without merging it

In one cloud-provisioning pull request, set `STRIPE_MODE` to `live` (both patches) and `stripePublishableKey` to the `pk_live_…` key. The three follow plan ids are filled in at step 6.

## 4. Put the live keys into ESC

Save each key to a file readable only by you, then:

```bash
pulumi env set liverty-music/prod pulumiConfig.stripeSecretKey --secret --string --file <file-with-sk_live>
```

```bash
pulumi env set liverty-music/prod pulumiConfig.stripeWebhookAdminKey --secret --string --file <file-with-rk_live>
```

Read the id of the live account's default payment method configuration (the key goes to `curl` through stdin, not as an argument):

```bash
printf 'user = "%s:"\n' "$(cat <file-with-sk_live>)" | curl -s -K - https://api.stripe.com/v1/payment_method_configurations | jq -r '.data[] | select(.is_default and .application == null) | .id'
```

Delete the files. Never pass a key as a command-line argument.

Set that id as `liverty-music:stripeDefaultPaymentMethodConfigurationId` in `Pulumi.prod.yaml`, in a pull request of its own, and merge it: `pulumi up` runs what is on `main`.

## 5. Replace the Stripe objects

Because the keys changed mode, Pulumi creates every Stripe object anew in the live account. It leaves the sandbox objects where they are (`retainOnDelete`). The payment method configuration cannot be created, so Pulumi imports the live account's one instead.

The webhook endpoint is protected against replacement, so unprotect it first:

```bash
pulumi state unprotect -s prod 'urn:pulumi:prod::liverty-music::liverty-music:stripe:Resources$stripe:index/webhookEndpoint:WebhookEndpoint::stripe-webhook-endpoint'
```

Preview:

```bash
pulumi preview -s prod
```

The preview must show **replace** for these seven resources, and no other replacement or deletion of a Stripe resource:

- `stripe-webhook-endpoint`
- `stripe-payment-method-domain-fan-web`
- `stripe-wallet-payment-methods` (an import of the new id)
- `stripe-follow-plan-product`
- `stripe-follow-plan-hall-price`
- `stripe-follow-plan-arena-price`
- `stripe-follow-plan-billing-portal`

Secrets in Secret Manager also change (the secret key and the new endpoint's signing secret). If the preview shows an update instead of a replacement, stop: the objects would be looked up in the wrong account.

Then run `pulumi up` from the [Pulumi Cloud console](https://app.pulumi.com/pannpers/liverty-music/prod/deployments).

The program declares the endpoint with `protect: true`, so the new one is protected again. Check that `protect` is `true`:

```bash
pulumi stack export -s prod | jq '.deployment.resources[] | select(.urn | endswith("::stripe-webhook-endpoint")) | .protect'
```

## 6. Merge the Kubernetes pull request right away

Within an hour of `pulumi up`, the cluster picks up the new secrets and restarts the backend. A new Pod with a live key and `STRIPE_MODE=test` refuses to start (the old Pods keep serving), so do not leave the pull request waiting.

Read the new ids:

```bash
pulumi stack output -s prod stripeFollowPlanPriceIds
```

```bash
pulumi stack output -s prod stripeFollowPlanBillingPortalConfigurationId
```

Put them into `STRIPE_FOLLOW_PLAN_HALL_PRICE_ID`, `STRIPE_FOLLOW_PLAN_ARENA_PRICE_ID` and `STRIPE_FOLLOW_PLAN_BILLING_PORTAL_CONFIGURATION_ID` in the pull request, then merge it. ArgoCD rolls it out.

Then, in the sandbox Dashboard under **Developers → Webhooks**, delete the endpoint for `https://api.liverty-music.app/stripe-webhook`. It was left in place, and its events would now fail the signature check and raise the "Stripe Webhook Failures" alert.

## 7. Check with a real purchase

Live mode has no test cards and no test clocks, so use your own card.

1. Check that the backend Pods are running and ready: `kubectl -n backend get pods`.
2. Buy the cheapest item in the fan app.
3. Refund it at once.
4. In the Stripe Dashboard, under **Developers → Webhooks**, check that the events of both the payment and the refund were delivered with a 2xx response.
5. Check that the "Stripe Webhook Failures" alert did not fire in the alert chat.

## Going back

To return to the sandbox, put the two sandbox keys back into ESC, set `stripeDefaultPaymentMethodConfigurationId` back to the sandbox's id, and repeat steps 5 and 6 with the sandbox values. The other Stripe objects are created anew, so their ids are new once more, and the live webhook endpoint has to be deleted by hand. Records made in live mode then hold ids the sandbox does not know.
