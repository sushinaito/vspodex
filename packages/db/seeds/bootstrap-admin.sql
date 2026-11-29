-- Bootstrap the first admin. Run AFTER signing in once via the web app
-- (which creates your user_profile row).
--
-- Usage:
--   psql "$DATABASE_URL" -v email="'your-email@example.com'" -f seeds/bootstrap-admin.sql
--
-- Or paste the contents into the Supabase SQL editor, replacing :email with
-- your literal email string.

INSERT INTO user_role_assignment (user_id, role)
SELECT up.id, 'admin'
FROM user_profile up
JOIN auth.users au ON au.id = up.supabase_user_id
WHERE au.email = :email
ON CONFLICT (user_id, role) DO NOTHING;

-- Verify
SELECT up.username, up.display_name, ura.role
FROM user_profile up
JOIN user_role_assignment ura ON ura.user_id = up.id
WHERE ura.role = 'admin';
