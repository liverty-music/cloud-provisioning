# Workflow needs an admin

Alert: **Workflow Needs Admin** (Cloud Monitoring, metric
`workload.googleapis.com/workflow.needs_admin` above 0, labels
`workflow_name` and `status`).

A durable workflow ended in a state that no retry will leave. The workflow
worker (Deployment `workflow-worker`, namespace `backend`) counts these every 5
minutes into the gauge and logs each one once. The alert notifies when it
opens and again every 24 hours while it is open. It stays open until the
gauge returns to 0, that is until every such workflow is resumed or deleted
(forking one leaves the original in place). Nothing deletes them on its own: the daily `delete-old-workflows`
schedule removes only workflows that ended successfully.

| `status` | What happened | Usual action |
|---|---|---|
| `ERROR` | A step failed with an error nobody planned for (not `Unavailable` or `DeadlineExceeded`, which are retried), or the workflow returned one. | Fix the cause, then `fork` from the failed step |
| `MAX_RECOVERY_ATTEMPTS_EXCEEDED` | The worker stopped while running it more than 100 times, usually because the workflow crashes or overruns the worker's memory. | Fix the crash, then `resume` |
| `CANCELLED` | It passed the deadline its starter gave it, still retrying a step that stayed `Unavailable`. | Decide whether the work still matters: `resume` (it runs on without a deadline), `fork`, or handle by hand and `delete` |

## 1. Find the workflow ids

The worker logs each workflow once, at ERROR, with its id:

```
resource.type="k8s_container"
resource.labels.namespace_name="backend"
resource.labels.container_name="worker"
jsonPayload.msg="workflow needs an admin"
```

Each entry carries `workflow_id`, `workflow_name`, `status` and the error. A
worker that restarted logs the open ones again on its first report.

Or list them from the worker (get prod credentials first:
[prod-cluster-credentials.md](prod-cluster-credentials.md)):

```bash
kubectl exec deploy/workflow-worker -n backend -- \
  /worker workflow list -status ERROR,MAX_RECOVERY_ATTEMPTS_EXCEEDED,CANCELLED
```

The `workflow` subcommands run in the worker's Pod, as its database identity
(`workflow-worker`), which may also change the workflow records. Every subcommand
prints JSON on stdout and logs on stderr.

To only read them, use the personal read-only `db-proxy` login
([cloud-sql-access.md](cloud-sql-access.md)), which reads schema `dbos`
without touching the worker:

```sql
SELECT workflow_uuid, name, status, queue_name, error,
       to_timestamp(created_at / 1000.0) AS create_time,
       to_timestamp(updated_at / 1000.0) AS change_time
FROM dbos.workflow_status
WHERE status IN ('ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'CANCELLED')
ORDER BY created_at;

-- The steps of one workflow (section 2).
SELECT function_id, function_name, output, error, child_workflow_id
FROM dbos.operation_outputs
WHERE workflow_uuid = '<workflow_id>'
ORDER BY function_id;
```

## 2. Read its steps

```bash
kubectl exec deploy/workflow-worker -n backend -- /worker workflow steps <workflow_id>
```

Each step has its position (`function_id`), name, recorded output and error.
The last step with an error is where it stopped. Search Cloud Logging for
`jsonPayload.workflow_id="<workflow_id>"` and the trace of the run for the
full error.

## 3. Resolve it

Pick one. The gauge drops on the next report, within 5 minutes, and the alert
closes.

- **Resume**, for `CANCELLED` and `MAX_RECOVERY_ATTEMPTS_EXCEEDED`, once the
  cause is fixed (a missing row, a bad configuration, a deployed fix). The
  workflow runs again under the same id from its last completed step; completed
  steps are not repeated. It does nothing to a workflow in `ERROR`, although the
  command reports no failure.

  ```bash
  kubectl exec deploy/workflow-worker -n backend -- /worker workflow resume <workflow_id>
  ```

- **Fork from a step**, for `ERROR`, or when a completed step must run again (it
  recorded a wrong result). The fork is a new workflow with a new id that reuses
  the steps before `N` and runs from `N`; `N` is the `function_id` of the first
  step to run again, usually the failed one.

  ```bash
  kubectl exec deploy/workflow-worker -n backend -- /worker workflow fork <workflow_id> -step <N>
  ```

  The command prints the fork's `workflow_id`, which does not contain the
  business key of the original; the original's id is the fork's `forked_from`.
  Keep the original: the fork's work is done only when the fork is `SUCCESS`.
  Check for its row (the printed id, or `forked_from` equal to the original's
  id):

  ```bash
  kubectl exec deploy/workflow-worker -n backend -- /worker workflow list -status SUCCESS
  ```

  Only once that row is there, delete the original, and any fork of it that
  failed on the way:

  ```bash
  kubectl exec deploy/workflow-worker -n backend -- /worker workflow delete <workflow_id>
  ```

  A step that calls an external system uses an idempotency key named after
  the business operation (for example `refund:<order>`), so running it again
  does not repeat the effect at the provider. A provider forgets a key after 24
  hours (Stripe) and replays a stored failure before then, so check the provider
  before running such a step again.

- **Handle by hand and delete**, when the work must not complete (the concert
  was cancelled, the fan already got a refund). Do the business action first
  (for example in the Stripe dashboard), record it in the support ticket, then
  delete the workflow's record:

  ```bash
  kubectl exec deploy/workflow-worker -n backend -- /worker workflow delete <workflow_id>
  ```

## Deliveries of an announcement

When something happened (an Order was paid, a Concert was added), the workflow
`deliver-announcement` starts one workflow for each receiver of that event. A
receiver does one follow-up, such as sending the confirmation email.

| `workflow_name` | Workflow id | What did not happen |
|---|---|---|
| `deliver-announcement` | `deliver-announcement:<announcement>` | None or only some of the receivers started |
| `receive:<receiver>` | `receive:<receiver>:<announcement>` | The follow-up of this one receiver; the other receivers are not affected |

Resolve it as in [section 3](#3-resolve-it): fix the cause, then `fork` one in
`ERROR` from the failed step, or `resume` one that is `CANCELLED`. Both are safe
to repeat: a receiver that acts twice on one announcement has its effect once. A
delivery is `CANCELLED` when it still fails 7 days after it started, and
`receive:process-series-image` after 1 hour. Delete it instead when the follow-up
is no longer useful, for example a reminder of a Concert that is over.

A delivery that waits and has not started is not in this list. The alert
**Announcement Not Delivered** reports it, and its text says what to check.

## Disputes and payouts

These cases come from OpenSpec change `contest-disputes-and-serialize-payouts`.
A dispute notifies the admin twice over: every opened or escalated dispute
raises **Dispute Opened** (the log line `dispute opened`, with the answer the
platform chose), and the cases below also raise **Workflow Needs Admin**
because their workflow ends with an error. `<dispute>` is Stripe's dispute id
(`du_...`), `<due>` the evidence due time, `<claim>` a release claim.

| Workflow id | Case |
|---|---|
| `dispute-review:<dispute>:<due>` | [A dispute to review](#a-dispute-to-review) |
| `dispute-settle:<dispute>:lost` or `:won` | [A settlement of a dispute that needs an admin](#a-settlement-of-a-dispute-that-needs-an-admin) |
| `dispute-evidence:<dispute>:<due>` or `...:review` | [Evidence not submitted in time](#evidence-not-submitted-in-time) |
| `release:<claim>` | [A release that left its Settlement Releasing](#a-release-that-left-its-settlement-releasing) (the workflow `release:<order_id>` named `release-card-authorization` is [a purchase case](checkout-needs-operator.md)) |
| `refund-sold:<listing>` | [A resale refund refused on a disputed charge](#a-resale-refund-refused-on-a-disputed-charge) |

Inspect a case with the read-only commands of sections 1 and 2, the dispute in
the Stripe Dashboard (search for `<dispute>`), and the database through the
[read-only login](cloud-sql-access.md):

```sql
SELECT d.provider_dispute_id, d.order_id, d.inquiry, d.reason, d.amount,
       d.status, d.evidence_due_time, d.evidence_submit_time, d.settle_time,
       o.status AS order_status, s.id AS settlement_id,
       s.status AS settlement_status, s.release_claim
FROM app.disputes d
JOIN app.orders o ON o.id = d.order_id
LEFT JOIN app.settlements s ON s.order_id = d.order_id
WHERE d.provider_dispute_id = '<dispute>';
```

Dispute `status`: 1 Open, 2 Contested, 3 Accepted, 4 Won, 5 Lost. Settlement
`status`: 1 Held, 2 Released, 3 Reversed, 4 Releasing.

Never reverse a transfer in the Stripe Dashboard for a dispute: the platform
claws the Organizer's share back on its own, and a Dashboard reversal carries no
claw-back key, so the same money would be taken twice.

### A dispute to review

The records cannot settle the claim: a duplicate, not-as-described or
card-network-rule claim, or any claim on a concert at which no Ticket was
admitted within 24 hours of its start (the Organizer may not have scanned, or
the concert may not have taken place). Without an answer by 48 hours before the
due time, the platform contests it.

1. Find out what happened (the Order, other Orders of the same fan, the
   Organizer).
2. Answer it in the Stripe Dashboard before `<due>`:
   - to contest, submit evidence, or do nothing and let the platform submit
     its own;
   - to concede a **chargeback**, accept the dispute. The platform settles it
     when Stripe closes it;
   - for an **inquiry** (`inquiry = true`), do **not** refund the payment in
     the Dashboard. The platform would not record that refund: the Order would
     stay Paid, its Tickets valid and its payout due. Concede it only after it
     escalates to a chargeback, which is reviewed again.
3. Delete the workflow.

### A settlement of a dispute that needs an admin

Read the error of the failed step. In every case but the last two, the platform
has already applied the dispute's outcome.

- **The fan was paid twice** (a partial or whole dispute lost on an Order
  already refunded for a 中止): the money cannot be taken back from the
  cardholder. Contact the fan if the amount is worth it, then delete the
  workflow.
- **Late win** (`:won` on a Dispute recorded Lost): the money was clawed back
  from the Organizer and the Order refunded, and Stripe has now returned the
  disputed amount to the platform. Pay the Organizer the clawed-back amount with
  a transfer from the Stripe Dashboard to the Organizer's connected account,
  record it in the support ticket, then delete the workflow.
- **A cancellation refund is owed after a win**, or **after a partial dispute on
  a cancelled Event**: the refund was refused while the Order was disputed. Open
  the Event's concert in the admin console and refund its Orders (the admin
  refund returns only what the fan has not got back), then delete the workflow.
- **The Settlement stayed Releasing for 12 hours**: first resolve its release
  ([below](#a-release-that-left-its-settlement-releasing)), then `fork` this
  workflow with `-step 0`, which reads everything again, and
  delete the original once the fork is `SUCCESS` ([section 3](#3-resolve-it)).
- **The 14-day deadline passed** (`CANCELLED`): fix the cause, then `resume`.
- **Any other error**: fix the cause, then `fork -step 0`, and
  delete the original once the fork is `SUCCESS` ([section 3](#3-resolve-it)). Every
  step of a settlement is safe to run again.

### Evidence not submitted in time

1. Open the dispute in the Dashboard. While it still awaits a response, submit
   the evidence there, or fix the cause and `fork` the workflow from the failed
   step (`resume` if it is `CANCELLED`); for a fork,
   delete the original once the fork is `SUCCESS` ([section 3](#3-resolve-it)).
2. Once the evidence was submitted in the Dashboard, or the due time has passed
   (Stripe closes the dispute and the platform settles it), delete the
   workflow.

### A release that left its Settlement Releasing

A release stops without retrying when Stripe leaves a payout's outcome unknown,
fails after a split was paid, or keeps failing for 12 hours. No sweep pays a
Releasing Settlement again, and a dispute on its Order waits for it.

1. Read the steps. A payout step with a recorded transfer id (`tr_...`) was
   paid.
2. When a payout step has **no** recorded id, search the Stripe Dashboard for
   the transfer (the payment's page lists its transfers) before doing anything
   else. Never run that payout step again while a transfer exists that no step
   recorded: Stripe forgets the idempotency key after 24 hours, and the
   Organizer would be paid twice.
3. Resolve it, looking at every split together. "Run it again" means `fork`
   from the first split's payout step that has no recorded id (or the recording
   step when every split has one) for an `ERROR` release, and `resume` for a
   `CANCELLED` one. A release run again reuses the recorded payouts.
   - **Every split was paid and its id recorded** (the recording failed): run it
     again.
   - **No split has a transfer**, recorded or found in the Dashboard: fix the
     cause, then either run it again, or return the Settlement to Held so a
     later sweep claims it again:

     ```sql
     BEGIN;
     SET LOCAL ROLE app_writer;
     UPDATE app.settlements SET status = 1, release_claim = NULL
     WHERE id = '<settlement>' AND status = 4 AND release_claim = '<claim>';
     COMMIT;
     ```

   - **Some splits were paid and others were not**, with no transfer the steps
     missed: fix the cause and run it again. Never return such a Settlement to
     Held: a new release would pay the paid splits again.
   - **A transfer exists that no step recorded**, and every other split also has
     its transfer: record the release, with one `settlement_splits` update per
     split, so no split is left without its transfer id:

     ```sql
     BEGIN;
     SET LOCAL ROLE app_writer;
     UPDATE app.settlement_splits SET provider_payout_id = '<tr_...>'
     WHERE settlement_id = '<settlement>' AND payee_organizer_id = '<organizer>';
     UPDATE app.settlements
     SET status = 2, provider_charge_id = '<ch_...>', release_time = '<transfer creation time>'
     WHERE id = '<settlement>' AND status = 4 AND release_claim = '<claim>';
     COMMIT;
     ```

     If another split still has no transfer, do not record the release or run it
     again: pay that split with a transfer from the Dashboard first, then record
     all of them.

   Write as yourself with [`app_writer`](cloud-sql-access.md#write-as-yourself-with-app_writer).
   Check that each `UPDATE` reports 1 row.
4. Delete the failed `release:<claim>` workflow only once the Settlement is no
   longer Releasing (returned to Held, recorded, or Released by the fork): each
   sweep starts `release:<claim>` anew for a Settlement that is still Releasing,
   and a new run pays again.

### A resale refund refused on a disputed charge

A resale was allocated just before a dispute and completed during it, so Stripe
refuses the refund to the fan who listed the Ticket. Wait for the dispute to close:

- won: `fork` the workflow from the failed step, and
  delete the original once the fork is `SUCCESS` ([section 3](#3-resolve-it));
- lost or accepted: the card issuer already returned the money to that fan;
  delete the workflow.

## Background

OpenSpec change `introduce-durable-workflows` (capability
`components/infrastructure/backend/process/durable-workflows`). The workflow
rules for code are in `backend/AGENTS.md`, "Durable workflows". Deliveries come
from `deliver-events-through-dbos` (capability
`components/infrastructure/backend/process/event-delivery`).
