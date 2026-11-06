-- ============================================================
-- 047_contact_lists.sql — Contact Lists & CSV Import Segmentation
--
-- Adds support for first-class Contact Lists so contacts imported
-- from CSV files (or grouped manually) are organised into separate,
-- distinct lists that can be viewed, filtered, and managed.
--
-- What this migration does:
--   1. Creates `contact_lists` table (name, account_id, user_id, timestamps).
--   2. Creates `contact_list_members` junction table linking contacts to lists.
--   3. Enables RLS with account membership checks (viewer reads, agent+ writes).
--   4. Creates indexes for high-performance list querying.
--   5. Creates `filter_contacts_by_list` RPC for fast paginated & searchable
--      server-side list viewing.
-- ============================================================

-- 1. Contact lists table
CREATE TABLE IF NOT EXISTS public.contact_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Contact list members junction table
CREATE TABLE IF NOT EXISTS public.contact_list_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_list_id UUID NOT NULL REFERENCES public.contact_lists(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT contact_list_members_unique UNIQUE (contact_list_id, contact_id)
);

-- 3. Indexes
CREATE INDEX IF NOT EXISTS idx_contact_lists_account_id ON public.contact_lists(account_id);
CREATE INDEX IF NOT EXISTS idx_contact_list_members_list_id ON public.contact_list_members(contact_list_id);
CREATE INDEX IF NOT EXISTS idx_contact_list_members_contact_id ON public.contact_list_members(contact_id);
CREATE INDEX IF NOT EXISTS idx_contact_list_members_account_id ON public.contact_list_members(account_id);

-- 4. Enable RLS
ALTER TABLE public.contact_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_list_members ENABLE ROW LEVEL SECURITY;

-- 5. RLS Policies for contact_lists
DROP POLICY IF EXISTS contact_lists_select ON public.contact_lists;
CREATE POLICY contact_lists_select ON public.contact_lists
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS contact_lists_modify ON public.contact_lists;
CREATE POLICY contact_lists_modify ON public.contact_lists
  FOR ALL
  USING (is_account_member(account_id, 'agent'))
  WITH CHECK (is_account_member(account_id, 'agent'));

-- 6. RLS Policies for contact_list_members
DROP POLICY IF EXISTS contact_list_members_select ON public.contact_list_members;
CREATE POLICY contact_list_members_select ON public.contact_list_members
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS contact_list_members_modify ON public.contact_list_members;
CREATE POLICY contact_list_members_modify ON public.contact_list_members
  FOR ALL
  USING (is_account_member(account_id, 'agent'))
  WITH CHECK (is_account_member(account_id, 'agent'));

-- 7. Server-side RPC for paginated & searchable list filtering
CREATE OR REPLACE FUNCTION public.filter_contacts_by_list(
  p_list_id UUID,
  p_search TEXT DEFAULT NULL,
  p_limit INT DEFAULT 25,
  p_offset INT DEFAULT 0
)
RETURNS TABLE (contact public.contacts, total_count BIGINT)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH matched AS (
    SELECT DISTINCT c.id, c.created_at
    FROM public.contacts c
    JOIN public.contact_list_members clm ON clm.contact_id = c.id
    WHERE clm.contact_list_id = p_list_id
      AND (
        p_search IS NULL
        OR c.name ILIKE '%' || p_search || '%'
        OR c.phone ILIKE '%' || p_search || '%'
        OR c.email ILIKE '%' || p_search || '%'
      )
  ),
  page AS (
    SELECT id, count(*) OVER() AS total_count
    FROM matched
    ORDER BY created_at DESC, id
    LIMIT p_limit OFFSET p_offset
  )
  SELECT c AS contact, page.total_count
  FROM page
  JOIN public.contacts c ON c.id = page.id
  ORDER BY c.created_at DESC, c.id;
$$;

ALTER FUNCTION public.filter_contacts_by_list(UUID, TEXT, INT, INT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.filter_contacts_by_list(UUID, TEXT, INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.filter_contacts_by_list(UUID, TEXT, INT, INT) TO authenticated;

