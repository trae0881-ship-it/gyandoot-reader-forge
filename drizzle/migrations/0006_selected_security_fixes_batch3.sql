-- 1. Client-supplied timestamps are replaced by server time -----------------
CREATE OR REPLACE FUNCTION public.pin_client_created_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF COALESCE(auth.role(), '') IN ('anon', 'authenticated')
     AND NOT (auth.uid() IS NOT NULL AND public.has_role(auth.uid(), 'admin'::public.app_role)) THEN
    IF TG_OP = 'INSERT' THEN
      NEW.created_at := now();
    ELSE
      NEW.created_at := OLD.created_at;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.pin_client_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF COALESCE(auth.role(), '') IN ('anon', 'authenticated') THEN
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS pin_bookmarks_created_at ON public.bookmarks;
CREATE TRIGGER pin_bookmarks_created_at BEFORE INSERT ON public.bookmarks
  FOR EACH ROW EXECUTE FUNCTION public.pin_client_created_at();

DROP TRIGGER IF EXISTS pin_profiles_created_at ON public.profiles;
CREATE TRIGGER pin_profiles_created_at BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.pin_client_created_at();

DROP TRIGGER IF EXISTS pin_book_reviews_created_at ON public.book_reviews;
CREATE TRIGGER pin_book_reviews_created_at BEFORE INSERT OR UPDATE ON public.book_reviews
  FOR EACH ROW EXECUTE FUNCTION public.pin_client_created_at();

DROP TRIGGER IF EXISTS pin_contact_enquiries_created_at ON public.contact_enquiries;
CREATE TRIGGER pin_contact_enquiries_created_at BEFORE INSERT ON public.contact_enquiries
  FOR EACH ROW EXECUTE FUNCTION public.pin_client_created_at();

DROP TRIGGER IF EXISTS pin_reading_progress_updated_at ON public.reading_progress;
CREATE TRIGGER pin_reading_progress_updated_at BEFORE INSERT ON public.reading_progress
  FOR EACH ROW EXECUTE FUNCTION public.pin_client_updated_at();

-- 2. "Verified purchase" is recomputed on every review write ----------------
DROP TRIGGER IF EXISTS trg_book_reviews_verified ON public.book_reviews;
CREATE TRIGGER trg_book_reviews_verified BEFORE INSERT OR UPDATE ON public.book_reviews
  FOR EACH ROW EXECUTE FUNCTION public.set_review_verified_purchase();

-- 3. Donations: only checkout (server) creates rows; staff need the sign-in code
DROP POLICY IF EXISTS "Anonymous donations allowed" ON public.donations;
DROP POLICY IF EXISTS "Authenticated users can insert donations" ON public.donations;

DROP POLICY IF EXISTS "Donation read needs own row or verified staff session" ON public.donations;
CREATE POLICY "Donation read needs own row or verified staff session"
  ON public.donations AS RESTRICTIVE FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.staff_otp_verified()));

DROP POLICY IF EXISTS "Donation update needs verified staff session" ON public.donations;
CREATE POLICY "Donation update needs verified staff session"
  ON public.donations AS RESTRICTIVE FOR UPDATE TO authenticated
  USING ((SELECT public.staff_otp_verified()))
  WITH CHECK ((SELECT public.staff_otp_verified()));

-- 4. Content history is written only by server functions --------------------
DROP POLICY IF EXISTS "Authenticated users can insert audit rows" ON public.content_audit_log;

-- 5. Visitors read only published AND approved articles ---------------------
ALTER POLICY "Published posts are publicly readable" ON public.posts
  USING (
    (is_published = true AND approval_status = 'approved'::public.approval_status_t)
    OR public.has_role(auth.uid(), 'admin'::public.app_role)
  );

-- 6. Private book file locations: admins only; guest links respect expiry ---
DROP POLICY IF EXISTS "Books managers can manage book files" ON public.book_files;

CREATE OR REPLACE FUNCTION public.get_guest_book_file_url(_token text)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_book_id uuid;
  v_url text;
BEGIN
  SELECT p.book_id INTO v_book_id
  FROM public.purchases p
  JOIN public.books b ON b.id = p.book_id
  WHERE p.claim_token = _token
    AND p.status = 'completed'
    AND (
      b.access_validity_days IS NULL
      OR p.created_at + (b.access_validity_days || ' days')::interval > now()
    );
  IF v_book_id IS NULL THEN
    RAISE EXCEPTION 'Invalid, unclaimed or expired purchase link';
  END IF;
  SELECT file_url INTO v_url FROM public.book_files WHERE book_id = v_book_id;
  RETURN v_url;
END;
$function$;

-- 7. Only an admin can move a purchase to another account or book -----------
CREATE OR REPLACE FUNCTION public.block_purchase_reassignment()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin'::public.app_role)
     AND (
       NEW.user_id     IS DISTINCT FROM OLD.user_id
       OR NEW.book_id  IS DISTINCT FROM OLD.book_id
       OR NEW.guest_email IS DISTINCT FROM OLD.guest_email
       OR NEW.claim_token IS DISTINCT FROM OLD.claim_token
       OR NEW.created_at  IS DISTINCT FROM OLD.created_at
     ) THEN
    RAISE EXCEPTION 'Only an admin can reassign a purchase';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS block_purchase_reassignment_trg ON public.purchases;
CREATE TRIGGER block_purchase_reassignment_trg BEFORE UPDATE ON public.purchases
  FOR EACH ROW EXECUTE FUNCTION public.block_purchase_reassignment();

-- 8. Only an admin can change what a book costs -----------------------------
CREATE OR REPLACE FUNCTION public.block_non_admin_book_pricing()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin'::public.app_role)
     AND (
       NEW.price IS DISTINCT FROM OLD.price
       OR NEW.is_free IS DISTINCT FROM OLD.is_free
     ) THEN
    RAISE EXCEPTION 'Only an admin can change a book''s price or free status';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS block_non_admin_book_pricing_trg ON public.books;
CREATE TRIGGER block_non_admin_book_pricing_trg BEFORE UPDATE ON public.books
  FOR EACH ROW EXECUTE FUNCTION public.block_non_admin_book_pricing();

-- 9. "Last edited" is recorded by the server, never taken from the editor ---
CREATE OR REPLACE FUNCTION public.track_content_edit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  staff_client boolean := COALESCE(auth.role(), '') = 'authenticated'
    AND NOT public.has_role(auth.uid(), 'admin'::public.app_role);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF staff_client THEN
      NEW.last_edited_by := auth.uid();
      NEW.last_edited_at := now();
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.content IS DISTINCT FROM OLD.content
     OR NEW.title IS DISTINCT FROM OLD.title THEN
    NEW.last_edited_by := COALESCE(auth.uid(), NEW.last_edited_by);
    NEW.last_edited_at := now();
    -- Any edit after approval sends it back for review
    IF OLD.approval_status = 'approved' THEN
      NEW.approval_status := 'draft';
    END IF;
  ELSIF staff_client AND (
       NEW.last_edited_at IS DISTINCT FROM OLD.last_edited_at
    OR NEW.last_edited_by IS DISTINCT FROM OLD.last_edited_by
  ) THEN
    NEW.last_edited_by := auth.uid();
    NEW.last_edited_at := now();
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS track_chapter_edit_trg ON public.book_chapters;
CREATE TRIGGER track_chapter_edit_trg BEFORE INSERT OR UPDATE ON public.book_chapters
  FOR EACH ROW EXECUTE FUNCTION public.track_content_edit();

-- 10. Suspended accounts lose every staff permission at once ----------------
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role app_role)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
  SELECT COALESCE(
    (
      _user_id = auth.uid()
      OR COALESCE(auth.role(), '') = 'service_role'
      OR session_user <> 'authenticator'
    )
    AND EXISTS (
      SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth.users u
      WHERE u.id = _user_id AND u.banned_until IS NOT NULL AND u.banned_until > now()
    ), false)
$function$;

CREATE OR REPLACE FUNCTION public.has_admin_access(_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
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
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth.users u
      WHERE u.id = _user_id AND u.banned_until IS NOT NULL AND u.banned_until > now()
    ), false)
$function$;

CREATE OR REPLACE FUNCTION public.has_admin_area(_user_id uuid, _area text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $function$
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
    )
    AND NOT EXISTS (
      SELECT 1 FROM auth.users u
      WHERE u.id = _user_id AND u.banned_until IS NOT NULL AND u.banned_until > now()
    ), false)
$function$;