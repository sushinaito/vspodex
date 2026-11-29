import { sql } from 'drizzle-orm';
/** Exactly one aggregate result; no identities or content cross SQL. */
export function usageQuery(scope: 'production' | 'preview', today: string) {
  return sql`
    with settings as (select (started_at at time zone 'Asia/Tokyo')::date as started from product_usage_control where scope=${scope}),
    ledger as (select d.*,d.capped or d.partial or d.day=(select started from settings) as incomplete
      from product_usage_day d where scope=${scope} and day between ${today}::date-30 and ${today}::date),
    data as (select u.* from product_usage_daily u where scope=${scope} and day between ${today}::date-30 and ${today}::date),
    daily as (
      select l.day,l.batches,l.incomplete,
        (select count(*) from data u where u.day=l.day and u.account and u.engaged) as accounts,
        (select count(*) from data u where u.day=l.day and not u.account and u.engaged) as browsers,
        (select jsonb_agg(jsonb_build_object('exposed',x.exposed,'attempted',x.attempted,'succeeded',x.succeeded,'failed',x.failed) order by x.i)
          from (select i,count(*) filter(where (u.exposed&(1<<i))>0) as exposed,
            count(*) filter(where (u.attempted&(1<<i))>0) as attempted,
            count(*) filter(where (u.succeeded&(1<<i))>0) as succeeded,
            count(*) filter(where (u.failed&(1<<i))>0) as failed
            from generate_series(0,6) i left join data u on u.day=l.day group by i) x) as features
      from ledger l
    ), account_days as (
      select r,i,u.subject,count(*) filter(where (u.succeeded&(1<<i))>0) as n
      from (values(7),(30)) ranges(r) cross join generate_series(0,6) i
      join data u on u.account and u.day>=${today}::date-r and u.day<${today}::date
      join ledger l on l.day=u.day and not l.incomplete
      group by r,i,u.subject
    ), periods as (
      select r,jsonb_agg(jsonb_build_object('users',users,'repeat',repeated,'activeDays',active_days) order by i) as features
      from (select r,i,count(*) filter(where n>0) as users,count(*) filter(where n>=2) as repeated,coalesce(sum(n),0) as active_days
        from (values(7),(30)) ranges(r) cross join generate_series(0,6) i
        left join account_days using(r,i) group by r,i) s group by r
    ) select jsonb_build_object(
      'trackingSince',(select started from settings),
      'days',coalesce((select jsonb_agg(jsonb_build_object('date',day,'accounts',accounts,'browsers',browsers,
        'partial',incomplete,'batches',batches,'features',features) order by day) from daily),'[]'::jsonb),
      'periods',(select jsonb_object_agg(r,features) from periods)) as snapshot`;
}
