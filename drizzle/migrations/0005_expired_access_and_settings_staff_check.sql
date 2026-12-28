ALTER POLICY "Chapters accessible to entitled users" ON public.book_chapters
USING (
  public.has_role(auth.uid(), 'admin'::public.app_role)
  OR is_preview = true
  OR EXISTS (
    SELECT 1 FROM public.books b
    WHERE b.id = book_chapters.book_id
      AND book_chapters.chapter_number <= COALESCE(b.preview_chapters, 0)
  )
  OR EXISTS (
    SELECT 1 FROM public.books b
    WHERE b.id = book_chapters.book_id AND b.is_free = true
  )
  OR EXISTS (
    SELECT 1
    FROM public.purchases p
    JOIN public.books b ON b.id = p.book_id
    WHERE p.book_id = book_chapters.book_id
      AND p.user_id = auth.uid()
      AND p.status = 'completed'
      AND (
        b.access_validity_days IS NULL
        OR p.created_at + (b.access_validity_days || ' days')::interval > now()
      )
  )
);

CREATE POLICY "Settings insert needs verified staff session"
ON public.settings AS RESTRICTIVE FOR INSERT TO authenticated
WITH CHECK (public.staff_otp_verified());

CREATE POLICY "Settings update needs verified staff session"
ON public.settings AS RESTRICTIVE FOR UPDATE TO authenticated
USING (public.staff_otp_verified())
WITH CHECK (public.staff_otp_verified());