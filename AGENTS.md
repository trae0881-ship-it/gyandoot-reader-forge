Use `supabase/functions/_shared/book-blog-target.ts` to choose the least-recently-covered catalogue book for automated articles; one shared selector keeps independent scheduled writers consistent.- Build backend URLs from `VITE_SUPABASE_URL`, never from the project id; the same build must work on Lovable Cloud and the self-hosted Railway backend (`deploy/backend/`).
- Scope phone OTP verification and attempt updates to a server-generated per-request challenge; sending a new code must not cancel another browser's challenge.
- Escape all dynamic receipt HTML through the shared receipt encoder and keep claim links request-local to prevent email injection and cross-request leakage.
- Purchase-history RPCs must require the requested user to equal the authenticated user, even when running as a security definer.
- Role helpers (`has_role`, `has_admin_access`, `has_admin_area`) answer only for the caller, the service role or internal jobs; never pass another user's id from a browser client, so staff membership cannot be probed.
- `mysql-sync` connects only to the server named by the `MYSQL_HOST`/`MYSQL_PORT` secrets; a request must never choose where stored credentials are sent.
- Enforce the staff sign-in code on the server with `public.staff_otp_verified()` in RLS; the browser's `admin_otp_verified` flag is only a hint.
- `verify-payment` captures a PayPal order only for its buyer: the owning account's session, or the guest order's claim token.
- Referral credit and approval are server decisions: `create-order` validates the referrer, only `verify-payment` inserts `referrals`, and only admins may set `posts.approval_status = 'approved'`.
- Public sign-in code sending validates the recipient and stays under per-recipient and site-wide ceilings (`OTP_MAX_PER_10_MIN`, `OTP_MAX_PER_DAY`) so the open form cannot run up provider bills.
