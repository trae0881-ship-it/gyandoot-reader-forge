-- 1. Scheduled publishing: scheduler / server only
REVOKE ALL ON FUNCTION public.publish_scheduled_posts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_scheduled_posts() TO service_role;

-- 2. Role checks answer only about the caller (or for the server / internal jobs)
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role app_role)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(
    (
      _user_id = auth.uid()
      OR COALESCE(auth.role(), '') = 'service_role'
      OR session_user <> 'authenticator'
    )
    AND EXISTS (
      SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role
    ), false)
$function$;

CREATE OR REPLACE FUNCTION public.has_admin_access(_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(
    (
      _user_id = auth.uid()
      OR COALESCE(auth.role(), '') = 'service_role'
      OR session_user <> 'authenticator'
    )
    AND EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = _user_id
        AND role IN (
          'admin'::public.app_role,
          'books_manager'::public.app_role,
          'seo_manager'::public.app_role,
          'payments_manager'::public.app_role,
          'users_manager'::public.app_role,
          'support'::public.app_role
        )
    ), false)
$function$;

CREATE OR REPLACE FUNCTION public.has_admin_area(_user_id uuid, _area text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(
    (
      _user_id = auth.uid()
      OR COALESCE(auth.role(), '') = 'service_role'
      OR session_user <> 'authenticator'
    )
    AND EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = _user_id
        AND (
          role = 'admin'::public.app_role
          OR (_area = 'books'    AND role = 'books_manager'::public.app_role)
          OR (_area = 'seo'      AND role = 'seo_manager'::public.app_role)
          OR (_area = 'payments' AND role = 'payments_manager'::public.app_role)
          OR (_area = 'users'    AND role = 'users_manager'::public.app_role)
        )
    ), false)
$function$;

-- 3. Send-for-review needs the matching staff role
CREATE OR REPLACE FUNCTION public.submit_chapter_for_review(_chapter_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT (
    public.has_role(auth.uid(), 'admin'::app_role)
    OR public.has_role(auth.uid(), 'books_manager'::app_role)
  ) THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  UPDATE public.book_chapters
     SET approval_status = 'pending_review',
         last_edited_by  = auth.uid(),
         last_edited_at  = now()
   WHERE id = _chapter_id;

  INSERT INTO public.content_audit_log (entity_type, entity_id, action, actor_id, notes)
  VALUES ('chapter', _chapter_id, 'submitted', auth.uid(), 'Submitted for review');
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_post_for_review(_post_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT (
    public.has_role(auth.uid(), 'admin'::app_role)
    OR public.has_role(auth.uid(), 'seo_manager'::app_role)
  ) THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  UPDATE public.posts
     SET approval_status = 'pending_review',
         last_edited_by  = auth.uid(),
         last_edited_at  = now()
   WHERE id = _post_id;

  INSERT INTO public.content_audit_log (entity_type, entity_id, action, actor_id, notes)
  VALUES ('post', _post_id, 'submitted', auth.uid(), 'Submitted for review');
END;
$function$;

-- 4. Only an admin (or the server) can mark an article approved
CREATE OR REPLACE FUNCTION public.block_non_admin_post_approval()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin'::app_role)
     AND NEW.approval_status = 'approved'
     AND (TG_OP = 'INSERT' OR OLD.approval_status IS DISTINCT FROM 'approved') THEN
    RAISE EXCEPTION 'Only an admin can approve content';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS block_non_admin_post_approval_trg ON public.posts;
CREATE TRIGGER block_non_admin_post_approval_trg
  BEFORE INSERT OR UPDATE ON public.posts
  FOR EACH ROW EXECUTE FUNCTION public.block_non_admin_post_approval();

-- 5. Referral records are created only by confirmed payments (server)
DROP POLICY IF EXISTS "Service and auth can insert referrals" ON public.referrals;

-- 6. Users managers can only hand out basic roles
DROP POLICY IF EXISTS "Users managers can assign non-admin roles" ON public.user_roles;
CREATE POLICY "Users managers can assign basic roles"
  ON public.user_roles FOR INSERT TO authenticated
  WITH CHECK (
    public.has_role(auth.uid(), 'users_manager'::app_role)
    AND role IN ('user'::app_role, 'support'::app_role)
  );

-- 7. Chapter writes need a server-verified staff sign-in code
CREATE OR REPLACE FUNCTION public.staff_otp_verified()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.admin_otp_sessions
    WHERE user_id = auth.uid() AND expires_at > now()
  )
$function$;
REVOKE ALL ON FUNCTION public.staff_otp_verified() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_otp_verified() TO authenticated, service_role;

CREATE POLICY "Chapter insert needs verified staff session"
  ON public.book_chapters AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (public.staff_otp_verified());
CREATE POLICY "Chapter update needs verified staff session"
  ON public.book_chapters AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (public.staff_otp_verified()) WITH CHECK (public.staff_otp_verified());
CREATE POLICY "Chapter delete needs verified staff session"
  ON public.book_chapters AS RESTRICTIVE FOR DELETE TO authenticated
  USING (public.staff_otp_verified());