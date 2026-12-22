-- Purchases: staff access requires the verified staff sign-in code; buyers keep reading their own rows.
CREATE POLICY "Purchase read needs own row or verified staff session"
  ON public.purchases AS RESTRICTIVE FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.staff_otp_verified()));

CREATE POLICY "Purchase update needs verified staff session"
  ON public.purchases AS RESTRICTIVE FOR UPDATE TO authenticated
  USING ((SELECT public.staff_otp_verified()))
  WITH CHECK ((SELECT public.staff_otp_verified()));

-- Payments managers may not edit their own purchases.
DROP POLICY IF EXISTS "Payments managers can update purchases" ON public.purchases;
CREATE POLICY "Payments managers can update purchases"
  ON public.purchases FOR UPDATE TO authenticated
  USING ((SELECT public.has_role((SELECT auth.uid()), 'payments_manager'::public.app_role))
         AND user_id IS DISTINCT FROM (SELECT auth.uid()))
  WITH CHECK ((SELECT public.has_role((SELECT auth.uid()), 'payments_manager'::public.app_role))
         AND user_id IS DISTINCT FROM (SELECT auth.uid()));

-- A purchase becomes "completed" only through verified payment (server) or an admin.
CREATE OR REPLACE FUNCTION public.block_manual_purchase_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin'::public.app_role)
     AND NEW.status = 'completed'
     AND OLD.status IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'Only a verified payment or an admin can complete a purchase';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.block_manual_purchase_completion() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS block_manual_purchase_completion_trg ON public.purchases;
CREATE TRIGGER block_manual_purchase_completion_trg
  BEFORE UPDATE ON public.purchases
  FOR EACH ROW EXECUTE FUNCTION public.block_manual_purchase_completion();

-- Chapters: only an admin may set approval_status = 'approved' (same rule as posts).
DROP TRIGGER IF EXISTS block_non_admin_chapter_approval_trg ON public.book_chapters;
CREATE TRIGGER block_non_admin_chapter_approval_trg
  BEFORE INSERT OR UPDATE ON public.book_chapters
  FOR EACH ROW EXECUTE FUNCTION public.block_non_admin_post_approval();

-- Posts: originality results are written by the server check, never by a manager's own edit.
CREATE OR REPLACE FUNCTION public.guard_post_originality()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF auth.uid() IS NULL OR public.has_role(auth.uid(), 'admin'::public.app_role) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT'
     OR NEW.content IS DISTINCT FROM OLD.content
     OR NEW.title   IS DISTINCT FROM OLD.title THEN
    -- New or changed text has not been checked yet.
    NEW.originality_score      := NULL;
    NEW.originality_report     := NULL;
    NEW.originality_checked_at := NULL;
  ELSE
    NEW.originality_score      := OLD.originality_score;
    NEW.originality_report     := OLD.originality_report;
    NEW.originality_checked_at := OLD.originality_checked_at;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guard_post_originality() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_post_originality_trg ON public.posts;
CREATE TRIGGER guard_post_originality_trg
  BEFORE INSERT OR UPDATE ON public.posts
  FOR EACH ROW EXECUTE FUNCTION public.guard_post_originality();

-- Review decisions require the verified staff sign-in code as well as the admin role.
CREATE OR REPLACE FUNCTION public.review_chapter(_chapter_id uuid, _decision text, _notes text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  new_status public.approval_status_t;
BEGIN
  IF auth.uid() IS NULL
     OR NOT public.has_role(auth.uid(), 'admin'::app_role)
     OR NOT public.staff_otp_verified() THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  IF _decision NOT IN ('approved','rejected','needs_rewrite') THEN
    RAISE EXCEPTION 'Invalid decision: %', _decision;
  END IF;

  new_status := _decision::public.approval_status_t;

  UPDATE public.book_chapters
     SET approval_status = new_status,
         approval_notes  = _notes,
         reviewed_by     = auth.uid(),
         reviewed_at     = now()
   WHERE id = _chapter_id;

  INSERT INTO public.content_audit_log (entity_type, entity_id, action, actor_id, notes)
  VALUES ('chapter', _chapter_id, _decision, auth.uid(), _notes);
END;
$function$;

CREATE OR REPLACE FUNCTION public.review_post(_post_id uuid, _decision text, _notes text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  new_status public.approval_status_t;
BEGIN
  IF auth.uid() IS NULL
     OR NOT public.has_role(auth.uid(), 'admin'::app_role)
     OR NOT public.staff_otp_verified() THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  IF _decision NOT IN ('approved','rejected','needs_rewrite') THEN
    RAISE EXCEPTION 'Invalid decision: %', _decision;
  END IF;

  new_status := _decision::public.approval_status_t;

  UPDATE public.posts
     SET approval_status = new_status,
         approval_notes  = _notes,
         reviewed_by     = auth.uid(),
         reviewed_at     = now()
   WHERE id = _post_id;

  INSERT INTO public.content_audit_log (entity_type, entity_id, action, actor_id, notes)
  VALUES ('post', _post_id, _decision, auth.uid(), _notes);
END;
$function$;