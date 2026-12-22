# Stripe follow plans

Fans pay for a bigger follow plan (HALL 300 JPY, ARENA 700 JPY a month, tax included) through a Stripe Subscription. This runbook says which Stripe accounts there are, which Stripe objects the plans need and this program manages, which keys do so, and which settings are made by hand. OpenSpec changes: `cap-follows-with-fan-plans`, `charge-follow-plans-in-livemode`.

## Stripe accounts

One live account serves Liverty Music. Sandboxes are separated by purpose, and Stripe does not copy settings between live mode and a sandbox ([Stripe](https://docs.stripe.com/sandboxes/dashboard/sandbox-settings)).

| Account | Use |
|---|---|
| `pannpers.dev` (live) | production, after [the switch to live mode](stripe-livemode-cutover.md) |
| `staging` (still named `pannpers.dev sandbox`; renamed at the switch) | production until the switch; afterwards, trying a Dashboard setting or a key's permissions before live |
| `ci` | the nightly Stripe Sandbox E2E |
| `local` | development on a laptop |
| `dev` | unused while the dev environment is stopped |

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

### Which key does what

| ESC `liverty-music/prod` `pulumiConfig.` | Used by | May write |
|---|---|---|
| `stripeSecretKey` | every backend workload | Customers, Subscriptions, Customer portal (and read Prices, Invoices and PaymentIntents) |
| `stripeResourcesKey` | this program, for every object above and the wallet settings; prod only, and `pulumi` fails without it | Products, Prices, Payment method domains, Payment method configurations, Customer portal |
| `stripeWebhookAdminKey` | this program, for the webhook endpoint | Webhook endpoints |
| `stripeTestFollowPlanKey` | the backend's sandbox E2E, through the Actions secret `STRIPE_TEST_FOLLOW_PLAN_KEY` this program publishes; a key of the `ci` sandbox | the same as `stripeSecretKey` |

In live mode all of them are restricted keys; the permissions and access policies are in [stripe-livemode-cutover.md](stripe-livemode-cutover.md#the-three-keys).

### Changing a price

Stripe Prices cannot change. Changing `unitAmount` in `src/stripe/follow-plan.ts` creates a new Price and leaves the old one active at Stripe, so the backend keeps working on the old id; existing subscriptions keep renewing on the old Price. Every plan Price carries the metadata `follow_plan_tier` (`hall`, `arena`), and the backend reads the tier of a subscription from it when the subscription's Price is not one of the configured ids, so a subscriber left on the old Price keeps their tier and their notices still take effect. Do not remove that metadata in the Dashboard; the next `pulumi up` after a refresh puts it back. After the prod `pulumi up`, put the new id from `pulumi stack output stripeFollowPlanPriceIds` into the ConfigMap in the same release as the backend's tier table change. Archive the old Price in the Dashboard afterwards if you want it hidden.

## Set by hand: failed payments

Why by hand: Stripe has no API for the subscription retry and failed-payment email settings; they exist only in the Dashboard (the first case in AGENTS.md, "the service has no API").

The live account `pannpers.dev` needs all three below before fans are charged for real. A sandbox needs only the first two, which decide what the backend receives when a test payment fails; Stripe does not email customers from a sandbox ([Stripe: testing](https://docs.stripe.com/testing-use-cases)).

1. **Billing → Revenue recovery → Retries**, under **Card payments** choose **Manage**: select **Smart Retries**, up to 8 times within 2 weeks.
2. On the same tab, under **Subscription status**, **If all retries for a payment fail**: choose **cancel the subscription**. The backend then receives `customer.subscription.deleted` and returns the fan to LIVE HOUSE, keeping the artists by hype level.
3. Live account only: **Billing → Revenue recovery → Emails**: turn on **Send emails when card payments fail**, with **Link to a Stripe hosted page**.

Verify by reading the same pages again, and record the date below.

## Settings by account

What has been set by hand in each account. The customer emails of the live account (Japanese, receipts for payments and refunds) are set as [the cutover runbook](stripe-livemode-cutover.md#1-prepare-the-live-account) says.

| Account | Retries and cancellation | Failed-payment email | Customer emails | Checked on |
|---|---|---|---|---|
| `pannpers.dev` (live) | set | on | not checked | 2026-12-10 |
| `staging` (`pannpers.dev sandbox`) | set | not needed | not needed | 2026-12-10 |
| `ci` | not checked | not needed | not needed | |
| `local` | not checked | not needed | not needed | |
| `dev` | not yet (dev stopped) | not needed | not needed | |

## When dev runs again

1. Put two restricted keys of the `dev` sandbox into ESC `liverty-music/dev`, as `pulumiConfig.stripeSecretKey` and `pulumiConfig.stripeResourcesKey`, with the permissions of the table above, and set `liverty-music:stripeDefaultPaymentMethodConfigurationId` in `Pulumi.dev.yaml` to that sandbox's default payment method configuration.
2. In `src/stripe/resources.ts`, let dev past the `env !== 'prod'` condition, with dev's own domain. Run `pulumi up -s dev` and copy the three ids into `k8s/namespaces/backend/overlays/dev/fan-api/configmap.env`.
3. Make the retry and cancellation settings above in the `dev` sandbox.

Until then the dev backend has no follow plan ids and refuses to start; dev is stopped (`workloadEnabled: false`).
