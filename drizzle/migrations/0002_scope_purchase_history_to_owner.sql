CREATE OR REPLACE FUNCTION public.get_user_purchases(_user_id uuid)
RETURNS TABLE(id uuid, book_id uuid, status text, created_at timestamp with time zone, amount numeric, currency text, access_validity_days integer, expires_at timestamp with time zone, is_expired boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $function$
 SELECT p.id, p.book_id, p.status, p.created_at, p.amount, p.currency,
 b.access_validity_days,
 CASE WHEN b.access_validity_days IS NULL THEN NULL ELSE p.created_at + (b.access_validity_days || ' days')::interval END,
 CASE WHEN b.access_validity_days IS NULL THEN false ELSE p.created_at + (b.access_validity_days || ' days')::interval <= now() END
 FROM public.purchases p JOIN public.books b ON b.id = p.book_id
 WHERE p.user_id = _user_id AND _user_id = (SELECT auth.uid());
$function$;
REVOKE ALL ON FUNCTION public.get_user_purchases(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_purchases(uuid) TO authenticated, service_role;