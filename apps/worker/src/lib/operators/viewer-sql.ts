/** Static SQL port of maintain_viewer_snapshots; all statements share one D1
 * transaction. Only the compact receipt is selected back to the caller. */
const ctx = (name: string) => `(SELECT ${name} FROM app_viewer_maintenance WHERE id=1)`;
const shift = (value: string, modifier: string) => `(strftime('%Y-%m-%dT%H:%M:%S',substr(${value},1,19)||'Z',${modifier})||substr(${value},20))`;
const bucket = (value: string) => `(substr(${value},1,14)||printf('%02d',CAST(substr(${value},15,2) AS INTEGER)/5*5)||':00.000000Z')`;
const raw = 'public__stream_viewer_snapshot', rollups = 'public__stream_viewer_rollup', state = 'public__viewer_retention_state';
const staged = 'app_viewer_maintenance_expected';
const picked = `SELECT json_extract(value,'$[0]') AS at,json_extract(value,'$[1]') AS viewers,json_extract(value,'$[2]') AS bucket FROM json_each(${ctx('picked')})`;
const complete = `SELECT * FROM (${picked}) WHERE ${ctx('picked_count')}<${ctx('remaining')} OR bucket<${ctx('picked_end')}`;
const columns = ['stream_id','bucket_start','first_at','first_viewers','last_at','last_viewers','min_at','min_viewers','max_at','max_viewers','sample_count','viewer_sum'];
const expected = `WITH points AS MATERIALIZED (${complete}), ordered AS (
 SELECT *,first_value(viewers) OVER(PARTITION BY bucket ORDER BY at) AS first_viewers,
 first_value(viewers) OVER(PARTITION BY bucket ORDER BY at DESC) AS last_viewers,
 first_value(at) OVER(PARTITION BY bucket ORDER BY viewers,at) AS min_at,
 first_value(at) OVER(PARTITION BY bucket ORDER BY viewers DESC,at) AS max_at FROM points
), grouped AS (
 SELECT bucket,min(at) first_at,max(at) last_at,max(first_viewers) first_viewers,max(last_viewers) last_viewers,
 max(min_at) min_at,max(max_at) max_at,min(viewers) min_viewers,max(viewers) max_viewers,
 count(*) sample_count,sum(viewers) viewer_sum FROM ordered GROUP BY bucket
)
SELECT ${ctx('selected_id')} AS stream_id,g.bucket AS bucket_start,
 min(g.first_at,coalesce(o.first_at,g.first_at)) AS first_at,
 CASE WHEN o.first_at<g.first_at THEN o.first_viewers ELSE g.first_viewers END AS first_viewers,
 max(g.last_at,coalesce(o.last_at,g.last_at)) AS last_at,
 CASE WHEN o.last_at>g.last_at THEN o.last_viewers ELSE g.last_viewers END AS last_viewers,
 CASE WHEN o.min_viewers<g.min_viewers OR (o.min_viewers=g.min_viewers AND o.min_at<g.min_at) THEN o.min_at ELSE g.min_at END AS min_at,
 min(g.min_viewers,coalesce(o.min_viewers,g.min_viewers)) AS min_viewers,
 CASE WHEN o.max_viewers>g.max_viewers OR (o.max_viewers=g.max_viewers AND o.max_at<g.max_at) THEN o.max_at ELSE g.max_at END AS max_at,
 max(g.max_viewers,coalesce(o.max_viewers,g.max_viewers)) AS max_viewers,
 g.sample_count+coalesce(o.sample_count,0) AS sample_count,g.viewer_sum+coalesce(o.viewer_sum,0) AS viewer_sum,
 g.sample_count AS added
FROM grouped g LEFT JOIN ${rollups} o ON o.stream_id=${ctx('selected_id')} AND o.bucket_start=g.bucket
WHERE g.sample_count>=4 OR o.stream_id IS NOT NULL`;
export const VIEWER_MAINTENANCE_SQL = [
 `INSERT INTO app_viewer_maintenance(id,row_limit,retention_days,allow_conversion,observed_enabled,observed_present,timeout_ms) VALUES(1,?,?,?,?,?,?)`,
 `UPDATE app_viewer_maintenance SET valid=CASE WHEN observed_present IS NULL OR
  ((SELECT count(*) FROM ${state} WHERE singleton=1)=observed_present AND
  (observed_present=0 OR (SELECT enabled FROM ${state} WHERE singleton=1)=observed_enabled)) THEN 1 ELSE 0 END WHERE id=1`,
 `UPDATE app_viewer_maintenance SET cursor_id=(SELECT last_stream_id FROM ${state} WHERE singleton=1),
  cursor_bucket=(SELECT last_bucket_start FROM ${state} WHERE singleton=1),
  active=coalesce((SELECT enabled FROM ${state} WHERE singleton=1),0) AND allow_conversion,
  expiry=${shift('at', "'-'||retention_days||' days'")},cutoff=${shift('at', "'-30 days'")} WHERE id=1`,
 `UPDATE app_viewer_maintenance SET selected_id=(SELECT min(stream_id) FROM (
  SELECT stream_id FROM (SELECT stream_id FROM ${raw} WHERE
   (${ctx('cursor_id')} IS NULL OR stream_id>${ctx('cursor_id')} OR (stream_id=${ctx('cursor_id')} AND ${ctx('cursor_bucket')} IS NOT NULL))
   AND sampled_at<CASE WHEN ${ctx('active')} THEN ${ctx('cutoff')} ELSE ${ctx('expiry')} END ORDER BY stream_id LIMIT 1)
  UNION ALL SELECT stream_id FROM (SELECT stream_id FROM ${rollups} WHERE
   (${ctx('cursor_id')} IS NULL OR stream_id>${ctx('cursor_id')})
   AND bucket_start<${shift(ctx('expiry'), "'-5 minutes'")} ORDER BY stream_id LIMIT 1))) WHERE id=1`,
 `DELETE FROM ${raw} WHERE stream_id=${ctx('selected_id')} AND sampled_at IN
  (SELECT sampled_at FROM ${raw} WHERE stream_id=${ctx('selected_id')} AND sampled_at<${ctx('expiry')} ORDER BY sampled_at LIMIT ${ctx('row_limit')})`,
 `UPDATE app_viewer_maintenance SET expired_raw=changes(),remaining=row_limit-changes() WHERE id=1`,
 `DELETE FROM ${rollups} WHERE stream_id=${ctx('selected_id')} AND bucket_start IN
  (SELECT bucket_start FROM ${rollups} WHERE stream_id=${ctx('selected_id')} AND bucket_start<${shift(ctx('expiry'), "'-5 minutes'")} ORDER BY bucket_start LIMIT ${ctx('remaining')})`,
 `UPDATE app_viewer_maintenance SET expired_rollups=changes(),remaining=remaining-changes() WHERE id=1`,
 `UPDATE app_viewer_maintenance SET picked=(SELECT coalesce(json_group_array(json_array(sampled_at,viewers,bucket)),'[]') FROM (
  SELECT sampled_at,viewers,${bucket('sampled_at')} AS bucket FROM ${raw}
  WHERE ${ctx('active')}=1 AND stream_id=${ctx('selected_id')} AND sampled_at>=${ctx('expiry')}
   AND (${ctx('selected_id')} IS NOT ${ctx('cursor_id')} OR ${ctx('cursor_bucket')} IS NULL OR sampled_at>=${shift(ctx('cursor_bucket'), "'+5 minutes'")})
   AND sampled_at<${bucket(ctx('cutoff'))} ORDER BY sampled_at LIMIT ${ctx('remaining')})) WHERE id=1`,
 `UPDATE app_viewer_maintenance SET picked_count=json_array_length(picked),picked_end=json_extract(picked,'$[#-1][2]') WHERE id=1`,
 `UPDATE app_viewer_maintenance SET complete_end=(SELECT max(bucket) FROM (${complete})) WHERE id=1`,
 `INSERT INTO ${staged}(${columns.join(',')},added) ${expected}`,
 `UPDATE app_viewer_maintenance SET expected_added=(SELECT coalesce(sum(added),0) FROM ${staged}),buckets=(SELECT count(*) FROM ${staged}) WHERE id=1`,
 `INSERT INTO ${rollups}(${columns.join(',')}) SELECT ${columns.join(',')} FROM ${staged} WHERE true
  ON CONFLICT(stream_id,bucket_start) DO UPDATE SET ${columns.slice(2).map(c=>`${c}=excluded.${c}`).join(',')}`,
 `UPDATE app_viewer_maintenance SET valid=CASE WHEN NOT EXISTS(
  SELECT 1 FROM ${staged} e LEFT JOIN ${rollups} r ON r.stream_id=e.stream_id AND r.bucket_start=e.bucket_start
  WHERE ${columns.map(c=>`r.${c} IS NOT e.${c}`).join(' OR ')}) THEN 1 ELSE 0 END WHERE id=1`,
 `DELETE FROM ${raw} WHERE stream_id=${ctx('selected_id')} AND sampled_at IN (SELECT at FROM (${picked})
  WHERE bucket IN(SELECT bucket_start FROM ${staged}))`,
 `UPDATE app_viewer_maintenance SET rolled=changes(),valid=CASE WHEN changes()=expected_added THEN 1 ELSE 0 END WHERE id=1`,
 `UPDATE ${state} SET last_stream_id=${ctx('selected_id')},last_bucket_start=(SELECT CASE WHEN active=1 AND picked_count=remaining AND remaining>0
  THEN coalesce(complete_end,picked_end) ELSE NULL END FROM app_viewer_maintenance WHERE id=1) WHERE singleton=1`,
 `SELECT CASE WHEN selected_id IS NULL THEN json_object('state','cycle_complete') ELSE
  json_object('state','ok','streamId',selected_id,'rolled',rolled,'buckets',buckets,'expiredRaw',expired_raw,'expiredRollups',expired_rollups) END AS receipt FROM app_viewer_maintenance WHERE id=1`,
 `UPDATE app_viewer_maintenance SET valid=CASE WHEN CAST(unixepoch('subsec')*1000 AS INTEGER)>=started_ms
  AND CAST(unixepoch('subsec')*1000 AS INTEGER)<started_ms+timeout_ms THEN 1 ELSE 0 END WHERE id=1`,
 `DELETE FROM ${staged}`,
 'DELETE FROM app_viewer_maintenance WHERE id=1',
] as const;
export const VIEWER_RECEIPT_INDEX = 18;
