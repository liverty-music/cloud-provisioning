# Runbook: the artist hero mirror job

> **Background:** The concert sheet shows an artist's background image. The
> app keeps its own copies of that image (four WebP widths, served from
> `cdn.liverty-music.app`) so fans do not depend on fanart.tv's host. One
> daily CronJob, `artist-hero-mirror-app` in the `backend` namespace, makes,
> replaces and removes those copies. OpenSpec change
> `serve-artist-hero-from-own-cdn`.

## What the job does

Every day at 19:30 JST (`30 10 * * *` UTC), 30 minutes after
`artist-image-sync`, the job reads every artist that has a background image or
a hero (`artists.hero_fanart_image_id`) and, for each artist whose hero is not
the one its best background asks for:

- **no hero, or a better background now:** downloads the background from
  `assets.fanart.tv`, renders four WebP images (640, 960, 1280 and 1920 px
  wide, never enlarged, no metadata), stores them under
  `cdn/artists/{artist_id}/{fanart_image_id}/{width}.webp` in the served bucket
  (`liverty-music-prod`), deletes the images of the hero it replaces, and
  records the new `fanart_image_id` last;
- **no background image any more** (the image catalog withdrew it, or the
  artist's MBID was corrected): deletes the hero's images and clears
  `hero_fanart_image_id`.

It acts on at most 2,000 artists a run and stops after 3 artists fail in a
row. Every step can be repeated, so the next run continues where a stopped run
ended. It runs as its own service account `artist-hero-mirror` (write access to
the served bucket only, and a database user that can read `artists` and update
only `hero_fanart_image_id`).

## Start one run now

```bash
kubectl create job --from=cronjob/artist-hero-mirror-app \
  artist-hero-mirror-manual-$(date +%Y%m%d%H%M) -n backend

# Follow it. A first run takes about 45 minutes; the Job's deadline is 2 hours.
kubectl logs -f job/artist-hero-mirror-manual-<suffix> -n backend

# Delete it when done (finished Jobs also vanish after a day).
kubectl delete job artist-hero-mirror-manual-<suffix> -n backend
```

`concurrencyPolicy: Forbid` applies to the CronJob's own runs only; do not
start a manual run while a scheduled one is running (`kubectl get jobs -n
backend`).

The last log line of a run is `artist hero mirror job complete` with the
counts: `artists_attempted`, `heroes_made`, `heroes_removed`,
`artists_skipped`, `failures`, `artists_waiting` (artists left for the next
run by the limit, the circuit breaker or a shutdown) and `circuit_broken`. A
healthy second run in a row shows `heroes_made=0`.

## Suspend and resume

ArgoCD self-heals the `backend` Application, so a `kubectl patch` of
`spec.suspend` is reverted within minutes. Suspend through Git: add to
`k8s/namespaces/backend/overlays/prod/kustomization.yaml`, under `patches:`,

```yaml
  - target:
      kind: CronJob
      name: artist-hero-mirror-app
    patch: |-
      - op: add
        path: /spec/suspend
        value: true
```

and merge. Resume by removing it. A suspended job leaves every hero as it is;
nothing is removed. To stop a run in progress, `kubectl delete job <name> -n
backend` after suspending.

## What a WARN skip means

An artist is skipped, not failed, when its best background cannot be used for
good. The job logs `artist hero skipped: the best background cannot be used`
at WARN with `artist_id`, `fanart_image_id` and a `reason`, and tries the
artist again the next day. The artist keeps the hero it had.

| `reason` | Meaning |
|----------|---------|
| `original no longer exists at the image catalog` | The host answered 404 or 410: the image was withdrawn but the cached list still names it. The next image check (`artist-image-sync`, every 7 days for a followed artist) drops it. |
| `original is not on the image catalog's host` | The cached address is on a host other than `assets.fanart.tv`. Nothing was fetched. |
| `the image catalog's host redirected` | The host answered with a redirect, which is never followed. |
| `original is larger than the size limit` | More than 10 MB. |
| `original failed an image safety check` | Not a JPEG, PNG or WebP, an edge over 8000 px, more than 50 million pixels, or corrupt. |
| `unsafe catalog image id` | The catalog's image id is not letters, digits, `_` and `-` (1 to 64), so it cannot go into an object key. |

A burst of `the image catalog's host redirected` or `original is not on ...`
for many artists means fanart.tv changed its image host or file naming: the
existing heroes keep being served, and no new one is made until the job is
changed.

An ERROR line (`failed to mirror hero for artist`) is a failure: the image
host cannot be reached or refused (a 429 included), or the storage or the
database failed. Three in a row stop the run (`circuit breaker activated`) and
the Job exits non-zero; the `Artist Hero Mirror` alert (ERROR logs) fires.
Read the error, then start one run once the cause is gone.

## Read the state in the database

Connect read-only as yourself ([`cloud-sql-access.md`](cloud-sql-access.md),
"Connect"), then:

```sql
-- How many artists have a hero, and how many have a background image to make one from.
SELECT count(*) FILTER (WHERE hero_fanart_image_id IS NOT NULL)           AS with_hero,
       count(*) FILTER (WHERE fanart->'artistbackground' @> '[{}]')       AS with_background
FROM artists;

-- Artists whose hero is not the one their best background asks for are the
-- ones the next run acts on. This lists the artists with a background and no hero.
SELECT id, name
FROM artists
WHERE fanart->'artistbackground' @> '[{}]' AND hero_fanart_image_id IS NULL
ORDER BY id
LIMIT 20;

-- One artist's hero and the images its fanart lists as backgrounds.
SELECT id, name, hero_fanart_image_id,
       jsonb_path_query_array(fanart, '$.artistbackground[*].id') AS listed_background_ids
FROM artists
WHERE id = '<artist-id>';
```

After a run, `with_hero` equals `with_background` minus the artists the log
shows as skipped (1,839 artists had a background and none a hero on 2026-12-02, before the first run).

Objects, read-only:

```bash
gcloud storage ls --configuration=liverty-music \
  gs://liverty-music-prod/cdn/artists/<artist-id>/<fanart-image-id>/
gcloud storage objects describe --configuration=liverty-music \
  gs://liverty-music-prod/cdn/artists/<artist-id>/<fanart-image-id>/1280.webp \
  --format='value(contentType, cacheControl)'
```

## Remove one artist's hero at once

Use this when an image must stop being served now (a takedown request, or an
image the catalog still lists). The job's own removal path does the work; you
only make the job see the image as no longer listed.

1. Connect as yourself and write with `app_writer`
   ([`cloud-sql-access.md`](cloud-sql-access.md#write-as-yourself-with-app_writer)).
2. Check that the `WHERE` below finds exactly the one artist you mean:

   ```sql
   SELECT id, name, hero_fanart_image_id FROM artists
   WHERE id = '<artist-id>' AND hero_fanart_image_id = '<fanart-image-id>';
   ```

3. Take that image out of the artist's cached background list:

   ```sql
   BEGIN;
   SET LOCAL ROLE app_writer;
   UPDATE artists
   SET fanart = jsonb_set(
         fanart, '{artistbackground}',
         COALESCE((SELECT jsonb_agg(e)
                   FROM jsonb_array_elements(fanart->'artistbackground') e
                   WHERE e->>'id' <> '<fanart-image-id>'), '[]'::jsonb))
   WHERE id = '<artist-id>' AND hero_fanart_image_id = '<fanart-image-id>';
   COMMIT;   -- after the UPDATE reports 1 row
   ```

   To leave the artist with no hero at all, empty the list instead:
   `SET fanart = jsonb_set(fanart, '{artistbackground}', '[]'::jsonb)`.
4. Start one run ([Start one run now](#start-one-run-now)). It deletes that
   image's copies, then serves the artist's next-best listed background as its
   hero, or clears `hero_fanart_image_id` when none qualifies.
5. Caches (the CDN and browsers) clear within 1 day, the lifetime the copies are
   served with.

The entry comes back at the artist's next image check while the catalog still
lists the image (`artist-image-sync` replaces `fanart` with the catalog's
answer), and the job would then make the hero again. So also report the image
to fanart.tv.

## See also

- [`cloud-sql-access.md`](cloud-sql-access.md): the database logins.
- [`prod-image-tag-pinning.md`](prod-image-tag-pinning.md): the job's image is
  pinned with the other backend images.
- `k8s/namespaces/backend/base/cronjob/artist-hero-mirror/`: the manifests.
