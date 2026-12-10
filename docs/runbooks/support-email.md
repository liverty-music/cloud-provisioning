# Support mail (support@liverty-music.app)

Fans write to `support@liverty-music.app`. Cloudflare Email Routing receives the
mail and forwards it to the owner's mailbox. The app never sends from this
address: its mail goes out through Postmark from `mail.liverty-music.app`, with
the support address as Reply-To.

The resources are in `src/cloudflare/components/support-email-routing.ts`,
managed by the prod stack only, because the `liverty-music.app` zone is shared
by every environment.

## Before the first `pulumi up`

1. The Cloudflare API token in ESC (`liverty-music/common`,
   `pulumiConfig.cloudflare.apiToken`) needs these permissions in addition to
   the DNS ones. Add them in the Cloudflare dashboard, under My Profile → API
   Tokens → the token → Edit:

   | Scope   | Permission              | Access |
   | ------- | ----------------------- | ------ |
   | Account | Email Routing Addresses | Edit   |
   | Zone    | Email Routing Rules     | Edit   |
   | Zone    | Zone Settings           | Edit   |

   Editing a token keeps its value, so ESC needs no update.

2. The forwarding destination is in ESC:

   ```bash
   pulumi env set liverty-music/prod pulumiConfig.supportEmailForwardTo --file - --secret --string
   ```

## Verify the destination (once, by hand)

Cloudflare sends a verification email to a new destination address, and only a
click in that email verifies it: there is no API for it (a one-time action).
After `pulumi up`, click the link. If the update failed on the routing rule
because the destination was not verified yet, run `pulumi up` again after the
click.

## Check it works

Send a mail to `support@liverty-music.app` from an account other than the
destination, and confirm it arrives.

## Changing the destination

Set the new value in ESC and run `pulumi up`, then verify the new address as
above.
