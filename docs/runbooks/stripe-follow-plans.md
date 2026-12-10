# Stripe follow plans

Fans pay for a bigger follow plan (HALL 300 JPY, ARENA 700 JPY a month, tax included) through a Stripe Subscription. This runbook says which Stripe settings the plans need, which of them this program manages, and the one setting that is made by hand. OpenSpec change: `cap-follows-with-fan-plans`.

## What this program manages

`src/stripe/resources.ts` declares every Stripe object this program keeps, through the official Stripe provider (`stripe/stripe`, bridged into `sdks/stripe`). Removing or replacing a resource there leaves the object at Stripe (`retainOnDelete`), so an object that should go is also removed in the Dashboard.

For the follow plans it declares, in the prod stack only:

| Resource | What it is | Backend setting |
|---|---|---|
| `stripe-follow-plan-product` | the Product the plan Prices charge for | none |
| `stripe-follow-plan-hall-price` | HALL, 300 JPY, monthly, tax inclusive | `STRIPE_FOLLOW_PLAN_HALL_PRICE_ID` |
| `stripe-follow-plan-arena-price` | ARENA, 700 JPY, monthly, tax inclusive | `STRIPE_FOLLOW_PLAN_ARENA_PRICE_ID` |
| `stripe-follow-plan-billing-portal` | the billing page: update the card and read receipts only, back link to the Plan screen | `STRIPE_FOLLOW_PLAN_BILLING_PORTAL_CONFIGURATION_ID` |

The webhook endpoint also subscribes to `customer.subscription.created`, `.updated` and `.deleted` (`src/stripe/webhook-events.ts`).

The ids are stack outputs (`stripeFollowPlanPriceIds`, `stripeFollowPlanBillingPortalConfigurationId`) and are copied into `k8s/namespaces/backend/overlays/prod/fan-api/configmap.env`. The backend refuses to start when one is missing, or when a Price's amount, currency, interval or tax behavior differs from its tier table.

The billing page must never let a fan change or cancel the plan, because the app's keep picker would be skipped. A plain `pulumi up` does not read Stripe, so a feature turned on in the Dashboard is noticed only after a refresh of that one resource:

```bash
pulumi refresh -s prod --target 'urn:pulumi:prod::liverty-music::liverty-music:stripe:Resources$stripe:index/billingPortalConfiguration:BillingPortalConfiguration::stripe-follow-plan-billing-portal'
```

The next `pulumi up` then turns the feature off again. The owner runs both (prod is applied from the Pulumi Cloud console).

They are created with `stripeSecretKey`, a secret key in prod. The webhook admin key may write only webhook endpoints, and the dev stack's `stripeSecretKey` is a restricted key that cannot write Products, Prices or Billing Portal configurations.

### Changing a price

Stripe Prices cannot change. Changing `unitAmount` in `src/stripe/follow-plan.ts` creates a new Price and leaves the old one active at Stripe, so the backend keeps working on the old id; existing subscriptions keep renewing on the old Price. Every plan Price carries the metadata `follow_plan_tier` (`hall`, `arena`), and the backend reads the tier of a subscription from it when the subscription's Price is not one of the configured ids, so a subscriber left on the old Price keeps their tier and their notices still take effect. Do not remove that metadata in the Dashboard; the next `pulumi up` after a refresh puts it back. After the prod `pulumi up`, put the new id from `pulumi stack output stripeFollowPlanPriceIds` into the ConfigMap in the same release as the backend's tier table change. Archive the old Price in the Dashboard afterwards if you want it hidden.

## Set by hand: failed payments

Why by hand: Stripe has no API for the subscription retry and failed-payment email settings; they exist only in the Dashboard (the first case in AGENTS.md, "the service has no API").

Each Stripe account keeps its own settings. The live account `pannpers.dev` needs all three below before fans are charged for real. A sandbox needs only the first two, which decide what the backend receives when a test payment fails; Stripe does not email customers from a sandbox ([Stripe: testing](https://docs.stripe.com/testing-use-cases)).

1. **Billing → Revenue recovery → Retries**, under **Card payments** choose **Manage**: select **Smart Retries**, up to 8 times within 2 weeks.
2. On the same tab, under **Subscription status**, **If all retries for a payment fail**: choose **cancel the subscription**. The backend then receives `customer.subscription.deleted` and returns the fan to LIVE HOUSE, keeping the artists by hype level.
3. Live account only: **Billing → Revenue recovery → Emails**: turn on **Send emails when card payments fail**, with **Link to a Stripe hosted page**.

Verify by reading the same pages again, and record the date below.

| Account | Retries and cancellation | Failed-payment email | Checked on |
|---|---|---|---|
| `pannpers.dev` (live) | set | on | 2026-12-10 |
| `pannpers.dev sandbox` (prod stack until the switch to live) | set | not needed | 2026-12-10 |
| `dev` sandbox | not yet (dev stopped) | not needed | |

## When dev runs again

1. Put a secret key (`sk_test_…`) of the `dev` sandbox into ESC `liverty-music/dev` `pulumiConfig.stripeSecretKey`, and set `liverty-music:stripeDefaultPaymentMethodConfigurationId` in `Pulumi.dev.yaml` to that sandbox's default payment method configuration.
2. In `src/stripe/resources.ts`, let dev past the `env !== 'prod'` condition, with dev's own domain and without the `import` ids, which are prod's objects. Run `pulumi up -s dev` and copy the three ids into `k8s/namespaces/backend/overlays/dev/fan-api/configmap.env`.
3. Make the retry and cancellation settings above in the `dev` sandbox.

Until then the dev backend has no follow plan ids and refuses to start; dev is stopped (`workloadEnabled: false`).
