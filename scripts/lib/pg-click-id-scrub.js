'use strict';

/**
 * Postgres restore guard: a pg_dump backup (or a provider snapshot) can hold BookingRecord mirror
 * payloads with advertising click IDs that the live system has since purged (120-day limit) or that a
 * customer asked to remove. Restored data must never expose them.
 *
 *   scrubSql(at)       SQL that removes gclid/gbraid/wbraid from every BookingRecord payload's
 *                      adAttribution (top level, firstTouch, lastTouch), marks
 *                      clickIdsPurgeReason "restored_from_backup" and recomputes attributionClass: the
 *                      same result as scripts/lib/restore-click-id-scrub.js scrubValue() (parity is tested
 *                      on a disposable database).
 *   checkSql()         a DO block that raises (and so rolls the whole transaction back) when any json/jsonb
 *                      column of the public schema still holds a non-empty click ID.
 *   restoreScript()    restore SQL + scrub + check, to be run by psql with --single-transaction and
 *                      ON_ERROR_STOP: the restored rows become visible to other sessions only after the
 *                      scrub, or never.
 *
 * No dependencies; psql runs it.
 */

const CLICK_ID_KEYS = Object.freeze(['gclid', 'gbraid', 'wbraid']);
const TAG_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

const nonEmpty = (expr, k) => `coalesce(${expr}->>'${k}', '') <> ''`;
const anyOf = (expr, keys) => `(${keys.map((k) => nonEmpty(expr, k)).join(' OR ')})`;

function isoAt(at) {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) throw new Error('scrub time invalid');
  return d.toISOString();
}

function functionsSql() {
  const nulls = `'{${CLICK_ID_KEYS.map((k) => `"${k}":null`).join(',')}}'::jsonb`;
  const hasClick = `SELECT EXISTS (SELECT 1 FROM unnest(ARRAY[a, a->'firstTouch', a->'lastTouch']) AS t(v), unnest(ARRAY[${CLICK_ID_KEYS.map((k) => `'${k}'`).join(',')}]) AS k(name)
    WHERE jsonb_typeof(t.v) = 'object' AND jsonb_typeof(t.v->k.name) = 'string' AND t.v->>k.name <> '')`;
  // classWithoutClickIds(): the touch is lastTouch when it carries any tag, landing_page or referrer_domain,
  // else the top-level tags; "utm" when that touch has source, medium or campaign.
  const cls = `SELECT CASE WHEN t IS NOT NULL AND ${anyOf('t', ['utm_source', 'utm_medium', 'utm_campaign'])} THEN 'utm' ELSE 'unknown' END
    FROM (SELECT CASE
      WHEN jsonb_typeof(a->'lastTouch') = 'object' AND ${anyOf("a->'lastTouch'", [...TAG_KEYS, 'landing_page', 'referrer_domain'])} THEN a->'lastTouch'
      WHEN ${anyOf('a', TAG_KEYS)} THEN a
      ELSE NULL END AS t) AS x`;
  return [
    `CREATE FUNCTION pg_temp.cd1_has_click(a jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ ${hasClick} $f$;`,
    `CREATE FUNCTION pg_temp.cd1_strip(t jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$ SELECT CASE WHEN jsonb_typeof(t) = 'object' THEN t || ${nulls} ELSE t END $f$;`,
    `CREATE FUNCTION pg_temp.cd1_class(a jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $f$ ${cls} $f$;`,
    `CREATE FUNCTION pg_temp.cd1_scrub(a jsonb, at text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $f$
      SELECT y || jsonb_build_object('attributionClass', pg_temp.cd1_class(y)) FROM (
        SELECT CASE WHEN x ? 'lastTouch' THEN jsonb_set(x, '{lastTouch}', pg_temp.cd1_strip(x->'lastTouch')) ELSE x END AS y FROM (
          SELECT CASE WHEN w ? 'firstTouch' THEN jsonb_set(w, '{firstTouch}', pg_temp.cd1_strip(w->'firstTouch')) ELSE w END AS x FROM (
            SELECT a || ${nulls} || jsonb_build_object('clickIdsPurgedAt', at, 'clickIdsPurgeReason', 'restored_from_backup', 'clickSeenAt', NULL) AS w
          ) s1) s2) s3 $f$;`,
  ].join('\n');
}

/** Removes click IDs from every BookingRecord payload (inside the caller's transaction). */
function scrubSql(at) {
  const ts = isoAt(at);
  return `${functionsSql()}
UPDATE public."BookingRecord" SET payload = jsonb_set(payload, '{adAttribution}', pg_temp.cd1_scrub(payload->'adAttribution', '${ts}'))
  WHERE jsonb_typeof(payload->'adAttribution') = 'object' AND pg_temp.cd1_has_click(payload->'adAttribution');`;
}

/** Fails the transaction when any json/jsonb column of the public schema still holds a click ID. */
function checkSql() {
  const pattern = `"(${CLICK_ID_KEYS.join('|')})"\\s*:\\s*"[^"]`;
  return `DO $chk$
DECLARE r record; n bigint; total bigint := 0; hits text := '';
BEGIN
  FOR r IN SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = 'public' AND data_type IN ('json', 'jsonb') ORDER BY 1, 2 LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE %I::text ~ $1', r.table_name, r.column_name) INTO n USING '${pattern}';
    IF n > 0 THEN total := total + n; hits := hits || format(' %s.%s=%s', r.table_name, r.column_name, n); END IF;
  END LOOP;
  IF total > 0 THEN RAISE EXCEPTION 'cd1: click IDs still present after the restore scrub:%', hits; END IF;
  RAISE NOTICE 'cd1: click-id check passed (0 rows)';
END $chk$;`;
}

/** Restore + scrub + check, for psql --single-transaction -v ON_ERROR_STOP=1. */
function restoreScript(restoreSql, at) {
  return `${restoreSql}\n-- cd1: click-ID scrub (same transaction as the restore)\n${scrubSql(at)}\n${checkSql()}\n`;
}

/** Read-only count of BookingRecord rows that still carry a click ID. */
function countSql() {
  return `${functionsSql()}\nSELECT count(*) FROM public."BookingRecord" WHERE jsonb_typeof(payload->'adAttribution') = 'object' AND pg_temp.cd1_has_click(payload->'adAttribution');`;
}

module.exports = { scrubSql, checkSql, restoreScript, countSql, functionsSql, CLICK_ID_KEYS };
