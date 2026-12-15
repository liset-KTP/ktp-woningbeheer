-- ============================================================
-- KTP Interflex – Woningbeheer: HUUR VIA SALARIS OF MARGE
-- Per woning vastleggen hoe de huur verrekend wordt:
--   'salaris' = ingehouden op het loon van de medewerker
--   'marge'   = verwerkt in de marge/het tarief richting opdrachtgever
--   NULL      = nog niet vastgelegd (app toont een waarschuwing)
-- Eenmalig uitvoeren in Supabase > SQL Editor.
-- ============================================================
ALTER TABLE public.woningen ADD COLUMN IF NOT EXISTS huur_inhouding text;

ALTER TABLE public.woningen DROP CONSTRAINT IF EXISTS woningen_huur_inhouding_check;
ALTER TABLE public.woningen ADD CONSTRAINT woningen_huur_inhouding_check
  CHECK (huur_inhouding IS NULL OR huur_inhouding IN ('salaris', 'marge'));

-- Vakantie-begindatum (kamer.vakantieVan) zit in de kamers-JSON: geen migratie nodig.
