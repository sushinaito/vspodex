// SQL expressions only; callers supply static, validated column expressions.
// Same pinned scalar mapping as postgresLower(), including dotted-I and sigma.
export const postgresLowerSql=value=>'CASE WHEN length(CAST('+value+' AS BLOB))=length('+value+') THEN lower('+value+') ELSE ('+
  'WITH RECURSIVE chars(i,c) AS (SELECT 1,substr('+value+',1,1) UNION ALL SELECT i+1,substr('+value+',i+1,1) FROM chars WHERE i<length('+value+')) '+
  "SELECT group_concat(mapped,'') FROM(SELECT coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=unicode(c)),c) AS mapped FROM chars ORDER BY i)) END";
