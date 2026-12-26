# Charging follow plans for real: switching production to Stripe live mode

A FollowPlan is what a fan is on: LIVE HOUSE (free), HALL (300 JPY a month) or ARENA (700 JPY a month), tax included. Production currently runs against the Stripe sandbox `pannpers.dev sandbox`, so no real money moves and HALL and ARENA are not on sale. This runbook switches production to the live account `pannpers.dev`, which puts them on sale and charges fans for real. It also says [which payment records to keep](#payment-records) from then on.

The owner runs it once. It is done by hand because it happens once and needs the live account's Dashboard, secrets only the owner holds, a `pulumi state` command and a prod `pulumi up`.

Only FollowPlan is charged for real. Ticket sales stay closed in production after the switch, not even for a test: the live keys cannot charge a ticket, pay an Organizer or refund a payment, and Connect stays off. Opening ticket sales is the work of the OpenSpec change `payments-legal-compliance`.

The steps, in order:

1. [Prepare the live account](#1-prepare-the-live-account) in the Dashboard.
2. [Check that no sandbox record is left](#2-check-that-no-sandbox-record-is-left) in the database.
3. [Prepare the Kubernetes pull request](#3-prepare-the-kubernetes-pull-request-without-merging-it).
4. [Create the live keys](#4-create-the-live-keys-and-store-them-in-esc) and store them in ESC.
5. [Replace the Stripe objects](#5-replace-the-stripe-objects) with `pulumi up`.
6. [Merge the Kubernetes pull request](#6-merge-the-kubernetes-pull-request-right-away) right away.
7. [Buy a plan with a real card](#7-check-with-a-real-purchase) and finish up.

## Before you start

This runbook is part of the OpenSpec change `charge-follow-plans-in-livemode`. Start only when all of these hold:

- The live account is activated for live payments (step 1 starts the review if it is not).
- The released backend refuses to start a paid plan in production while `STRIPE_MODE` is `test`, and refuses an unrestricted key in live mode.
- The released fan web app shows HALL and ARENA without a button in test mode, and its Privacy Policy and Terms of Service cover paid plans.
- The nightly [Stripe Sandbox E2E](https://github.com/liverty-music/backend/actions/workflows/stripe-sandbox-e2e.yml) passes, including the test that runs the FollowPlan requests with the restricted key `stripeTestFollowPlanKey`.
- The sandbox records are removed from the production database and the Organizer "E2E Test" is deleted (step 2 checks the first).

## What changes, and what keeps it consistent

Test mode and live mode are separate sets of objects at Stripe: a customer, a Price or a webhook endpoint made in one does not exist in the other. Switching therefore means new keys, new Stripe objects and new ids.

| Setting | Where | Before | After |
|---|---|---|---|
| `stripeSecretKey` (the backend's key) | ESC `liverty-music/prod` | a sandbox key | a live restricted key, `rk_live_…` |
| `stripeResourcesKey` (Pulumi's key for the Stripe objects) | ESC `liverty-music/prod` | `rk_test_…` | `rk_live_…` |
| `stripeWebhookAdminKey` (Pulumi's key for the webhook endpoint) | ESC `liverty-music/prod` | `rk_test_…` | `rk_live_…` |
| `stripeDefaultPaymentMethodConfigurationId` | `Pulumi.prod.yaml` | the sandbox's `pmc_…` | the live account's `pmc_…` |
| `STRIPE_MODE` | `k8s/namespaces/backend/overlays/prod/kustomization.yaml` (two patches: Deployment and CronJob) | `test` | `live` |
| `STRIPE_FOLLOW_PLAN_*` (three ids) | `k8s/namespaces/backend/overlays/prod/fan-api/configmap.env` | sandbox ids | live ids |
| `stripePublishableKey` | `k8s/namespaces/frontend/overlays/prod/fan-web-configmap.yaml` | `pk_test_…` | `pk_live_…` |

Two checks stop a half-done switch:

- A backend process exits at start-up when its secret key's mode differs from `STRIPE_MODE`.
- CI fails when the publishable key's mode differs from `STRIPE_MODE` (`scripts/__tests__/stripe-mode.test.ts`).

`stripeTestSecretKey` and `stripeTestFollowPlanKey` stay keys of the `ci` sandbox: only the backend's sandbox E2E in CI uses them.

## 1. Prepare the live account

Everything here is in the Stripe Dashboard, in live mode, on the account `pannpers.dev`.

1. [Activate the account](https://dashboard.stripe.com/account/onboarding) for live payments, if it is not activated. The review takes days, so submit it early. The business is a concert notification service with monthly plans, the site is `https://liverty-music.app`, and the seller disclosure is `https://liverty-music.app/legal/commercial-transactions`.
2. Set the [public business information](https://dashboard.stripe.com/settings/public): business name `pannpers.dev` (the trade name of the seller disclosure) and support email `support@liverty-music.app`. Customers see the business name, support email, phone number and address on card statements or receipts ([Stripe](https://docs.stripe.com/get-started/account/set-up#public-business-information)), so enter only what you are willing to show them.
3. Set the [statement descriptor](https://dashboard.stripe.com/settings/business-details), the name on the fan's card statement: one a fan recognizes, in 5 to 22 Latin characters ([requirements](https://docs.stripe.com/get-started/account/statement-descriptors)).
4. Leave Connect off.
5. Check the failed-payment settings (set on 2026-12-10):
   - **Billing → Revenue recovery → Retries**, **Card payments**: Smart Retries, up to 8 times within 2 weeks.
   - The same tab, **If all retries for a payment fail**: cancel the subscription.
   - **Billing → Revenue recovery → Emails**: **Send emails when card payments fail** is on, with **Link to a Stripe hosted page**.
6. Under [**Settings → Business → Customer emails**](https://dashboard.stripe.com/settings/emails), set **Default language** to Japanese (the backend sets no language on a customer, so Stripe writes in this one), and turn on **Successful payments** and **Refunds** under **Payments**.
7. Open [**Settings → Compliance → Documents**](https://dashboard.stripe.com/settings/compliance/documents) and complete the PCI DSS form if the Dashboard asks for one.
8. Confirm the data processing agreement. [Stripe's DPA](https://stripe.com/legal/dpa) is incorporated by reference into the Stripe Services Agreement, so accepting that agreement accepts it; sign or accept anything further the Dashboard asks for.

## 2. Check that no sandbox record is left

The production database must hold no id that exists only in the sandbox: after the switch, any call that uses one fails at Stripe. The backend's data migration of `charge-follow-plans-in-livemode` removes them. Run this in a read-only session ([cloud-sql-access.md](cloud-sql-access.md)):

```sql
SELECT 'follow_plans' AS t, count(*) FROM follow_plans
  WHERE provider_customer_id IS NOT NULL OR provider_subscription_id IS NOT NULL
UNION ALL SELECT 'card_authorizations', count(*) FROM card_authorizations
UNION ALL SELECT 'orders', count(*) FROM orders
  WHERE provider_payment_id IS NOT NULL OR provider_payment_method_id <> ''
UNION ALL SELECT 'order_refunds', count(*) FROM order_refunds WHERE provider_refund_id IS NOT NULL
UNION ALL SELECT 'resale_listings', count(*) FROM resale_listings WHERE provider_refund_id IS NOT NULL
UNION ALL SELECT 'payout_accounts', count(*) FROM payout_accounts
UNION ALL SELECT 'settlements', count(*) FROM settlements WHERE provider_charge_id IS NOT NULL
UNION ALL SELECT 'settlement_splits', count(*) FROM settlement_splits
  WHERE provider_payout_id IS NOT NULL OR provider_payout_reversal_id IS NOT NULL
UNION ALL SELECT 'disputes', count(*) FROM disputes;
```

Every row must be 0. If one is not, stop and find out where the record came from.

Until the switch is finished, do not cancel the two test subscriptions in `pannpers.dev sandbox`. If the fan's plan is stored when the cancellation reaches the backend, the backend moves the fan to LIVE HOUSE and unfollows every artist above its limit of 30. The subscriptions renew on 2027-01-11, and the renewal stores both plans again. So if `follow_plans` is not 0 after that date, empty it with another data migration, like `20261222080000_delete_sandbox_payments.sql` in the backend, and then switch.

Check too that the admin console lists no Organizer: without one, nobody can open a ticket sale.

## 3. Prepare the Kubernetes pull request, without merging it

In one cloud-provisioning pull request, set `STRIPE_MODE` to `live` (both patches) and `stripePublishableKey` to the live account's publishable key (`pk_live_…`, under **Developers → API keys**). The three follow plan ids are filled in at step 6.

## 4. Create the live keys and store them in ESC

### The three keys

All three are restricted keys, which can do only what their permissions allow ([Stripe](https://docs.stripe.com/keys/restricted-api-keys)). Never create or store an `sk_live_` key. Set the permissions in the column **In your account**, and leave every permission not listed here, and the whole column **In connected accounts**, at **None**. The name in parentheses is the one Stripe's [permissions reference](https://docs.stripe.com/keys/permissions-reference) uses.

| ESC `pulumiConfig.` | Used by | Permissions |
|---|---|---|
| `stripeSecretKey` | every backend workload | **Write**: Customers (`customer_write`), Subscriptions, which includes subscription schedules (`subscription_write`), Customer portal (`customer_portal_write`). **Read**: Prices (`plan_read`), Invoices (`invoice_read`), PaymentIntents (`payment_intent_read`) |
| `stripeResourcesKey` | Pulumi | **Write**: Products (`product_write`), Prices (`plan_write`), Payment method domains (`payment_method_domain_write`), Payment method configurations (`payment_method_configurations_write`), Customer portal (`customer_portal_write`) |
| `stripeWebhookAdminKey` | Pulumi | **Write**: Webhook Endpoints (`webhook_write`) |

The backend's key must be able to charge for a plan and nothing else: no permission on Charges (which covers refunds), no **Write** on PaymentIntents, Transfers or Payouts, and no Connect permission. The list is the one of `design.md` (decision 3) of the change, which the sandbox test with `stripeTestFollowPlanKey` confirms. Give the live key exactly the permissions of that `ci` key. If the key has a permission this table lacks, correct the table first.

### Create the keys and their access policies

1. Under [**Developers → API keys**](https://dashboard.stripe.com/apikeys), for each of the three keys: **Create secret key**, choose custom permissions, set the permissions of the table, name the key after its ESC setting, and create it. Stripe shows a live key only once, so save it to its file (below) before closing the dialog.
2. Under [**Access policies**](https://dashboard.stripe.com/api-access-policies), create two policies of type **Advanced** ([Stripe](https://docs.stripe.com/keys#access-policies) asks for one on every live key) and apply them:
   - for `stripeSecretKey` and `stripeWebhookAdminKey`: block **Tor exit nodes**, **Anonymous VPNs**, **Public proxies** and **Residential proxies**;
   - for `stripeResourcesKey`: block the first three only, because you also use it from your own connection below.

   The policies allow no list of addresses because neither caller has fixed ones: the prod cluster has no Cloud NAT, and Pulumi Cloud chooses where a deployment runs.

### Store them

From storing the keys to the end of step 6, finish in one sitting and run no other prod `pulumi up`: in between, ESC holds the live keys while the program and the cluster still use the sandbox.

Save each key to its own file that only you can read. Run the command, paste the key, press Enter, then Ctrl-D:

```bash
(umask 077; command cat > ~/stripe-secret.key)
```

```bash
(umask 077; command cat > ~/stripe-resources.key)
```

```bash
(umask 077; command cat > ~/stripe-webhook-admin.key)
```

Store them. `tr` removes the line break, and the key reaches `pulumi` on standard input. Never pass a key as a command-line argument.

```bash
tr -d '\r\n' < ~/stripe-secret.key | pulumi env set liverty-music/prod pulumiConfig.stripeSecretKey --secret --string --file -
```

```bash
tr -d '\r\n' < ~/stripe-resources.key | pulumi env set liverty-music/prod pulumiConfig.stripeResourcesKey --secret --string --file -
```

```bash
tr -d '\r\n' < ~/stripe-webhook-admin.key | pulumi env set liverty-music/prod pulumiConfig.stripeWebhookAdminKey --secret --string --file -
```

Read the id of the live account's default payment method configuration (the key reaches `curl` on standard input):

```bash
printf 'user = "%s:"\n' "$(tr -d '\r\n' < ~/stripe-resources.key)" | curl -s -K - https://api.stripe.com/v1/payment_method_configurations | jq -r '.data[] | select(.is_default and .application == null) | .id'
```

Delete the files:

```bash
rm ~/stripe-secret.key ~/stripe-resources.key ~/stripe-webhook-admin.key
```

Set that id as `liverty-music:stripeDefaultPaymentMethodConfigurationId` in `Pulumi.prod.yaml`, in a pull request of its own. Merge it in step 5, not before: its preview fails until the live keys are in ESC, because the sandbox has no such id, and once it is merged with the sandbox keys still in ESC, every prod `pulumi up` fails too.

## 5. Replace the Stripe objects

Because the keys changed mode, Pulumi creates every Stripe object anew in the live account. It leaves the sandbox objects where they are (`retainOnDelete`). The payment method configuration cannot be created, so Pulumi imports the live account's one instead.

The webhook endpoint is protected against replacement, so unprotect it first:

```bash
pulumi state unprotect -s prod 'urn:pulumi:prod::liverty-music::liverty-music:stripe:Resources$stripe:index/webhookEndpoint:WebhookEndpoint::stripe-webhook-endpoint'
```

Preview from the branch of the `Pulumi.prod.yaml` pull request:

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

Secrets in Secret Manager also change (the backend's key and the new endpoint's signing secret). If the preview shows an update instead of a replacement for one of the seven, stop: the object would be looked up in the wrong account.

Then run the pull request's failed preview again, merge it, because `pulumi up` runs what is on `main`, and run `pulumi up` from the [Pulumi Cloud console](https://app.pulumi.com/pannpers/liverty-music/prod/deployments).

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

Put them into `STRIPE_FOLLOW_PLAN_HALL_PRICE_ID`, `STRIPE_FOLLOW_PLAN_ARENA_PRICE_ID` and `STRIPE_FOLLOW_PLAN_BILLING_PORTAL_CONFIGURATION_ID` in the pull request, then merge it. ArgoCD rolls it out. Check that the backend Pods are running and ready (`kubectl -n backend get pods`) and that the Plan screen of the fan app offers HALL and ARENA.

From now on, a payment on `preview.liverty-music.app` charges real money too.

## 7. Check with a real purchase

Live mode has no test cards and no test clocks, so use your own card. Signed in to the fan app, on the Plan screen:

1. Buy HALL. The plan becomes HALL.
2. Open the billing page. It offers to update the card and to read receipts, and no way to change or cancel the plan.
3. Change to ARENA. The plan becomes ARENA.
4. Return to LIVE HOUSE. The fan keeps ARENA until the end of the paid period.

Then, in the Stripe Dashboard:

5. On the [Subscriptions](https://dashboard.stripe.com/subscriptions) page, cancel your subscription **immediately**, with no refund from this dialog. The plan becomes LIVE HOUSE.
6. On the [Payments](https://dashboard.stripe.com/payments) page, refund each of your payments in full.

Check the result:

- Under **Developers → Webhooks**, every delivery was answered with a 2xx.
- The "Stripe Webhook Failures" alert did not fire in the alert chat.
- A receipt in Japanese arrived.
- Your card statement shows the name of step 1.

Finally:

1. In `pannpers.dev sandbox`, delete the webhook endpoint for `https://api.liverty-music.app/stripe-webhook` under **Developers → Webhooks**. It was left in place, and its events would now fail the signature check and raise the alert.
2. After that, cancel the two test subscriptions in that sandbox **immediately**. With the endpoint gone, the backend does not hear of it, so no fan loses a follow.
3. Rename that sandbox to `staging`.
4. Record the live settings and the date in the table of [stripe-follow-plans.md](stripe-follow-plans.md#settings-by-account).

## Going back

1. Cancel and refund in the Dashboard every subscription sold in live mode.
2. Put the three sandbox keys back into ESC and set `stripeDefaultPaymentMethodConfigurationId` back to the sandbox's id.
3. Repeat steps 5 and 6 with the sandbox values. The other Stripe objects are created anew, so their ids are new once more.
4. Delete the live webhook endpoint by hand.

Paid plans then go off sale by themselves. Records made in live mode still hold ids the sandbox does not know.

## Payment records

The seller is an individual (the trade name `pannpers.dev`), and keeps the records of its sales under the 電子帳簿保存法 (electronic books act): records exchanged electronically are kept as electronic data, for as long as the tax law requires ([国税庁, 一問一答【電子取引関係】問17](https://www.nta.go.jp/law/joho-zeikaishaku/sonota/jirei/r0807denshi/02.htm)).

### How long: 7 years

Keep every file below for **7 years**, counted from the day after March 15 of the year following the year of the record. For example, a record of 2027 is kept until March 15, 2035.

The periods of 問17 for an individual are 5 or 7 years, depending on the kind of document and on whether the return is 青色 or 白色; copies of qualified invoices (適格請求書) are kept for 7. One period of 7 years, the longest of them, covers every case. The Privacy Policy states the same number.

### What to export, and when

Once a month, after the 10th, export the previous month:

| File | Where in the Dashboard |
|---|---|
| Balance change from activity, **Itemised** CSV: every payment, refund, dispute and fee | [Reports → Balance](https://dashboard.stripe.com/reports/balance), **Export** in that section ([Stripe](https://docs.stripe.com/reports/balance)) |
| Payouts, itemised CSV: every transfer to the bank account | the same report, **Export** in the **Payouts** section |
| Invoices CSV: what was billed to fans | the **Invoices** page, **Export**, filtered to the month ([Stripe](https://docs.stripe.com/invoicing/dashboard/manage-invoices)) |
| Stripe's tax invoice for its fees (a qualified invoice), PDF | **Settings → Reporting and Documents → Documents**, or **Settings → Plans and fees → Invoice history** (Stripe's help pages name [both](https://support.stripe.com/questions/download-tax-invoices-for-stripe-fees)); available by the 10th |

### Where to, and how

- Save the files to a folder `Liverty Music/payment-records/<YYYY-MM>/` in the owner's Google Drive.
- Do not edit or delete a saved file. A correction is a new file next to it.
- Once, before the first export, adopt an office rule against improper correction and deletion (訂正及び削除の防止に関する事務処理規程) and keep it in the same `payment-records` folder. 問33 of the page above links 国税庁's sample. The law accepts such a rule as the measure against alteration (規則4条1項4号).
- Hand the files over when a tax official asks to download them. With that, a seller whose sales two years earlier were 50 million JPY or less needs no search function over the files (問19 of the same page).
